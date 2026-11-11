import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { isSingle } from "./albums";
import { transfer } from "./convert";
import { acquireLock, countPicks, db, releaseLock, settings } from "./db";
import { adoptDue, buildList, type ImportResult } from "./importer";
import { active, ensureFolders, playable, useDevice, type Device } from "./device";
import { allFiles, cleanupJunk, loadIndex, markLyricsChecked, rememberCopied, scan } from "./files";
import { clean, connected, playlistDir, playlistEntry, resolveEntry } from "./layout";
import { art, lyrics, sourceOfSong } from "./library";
import { buildPlan, type Plan } from "./plan";
import { importScrobbles } from "./scrobble";
import { syncMedia, type MediaReport } from "./media";
import { playerListInfo, pullFromPlayer, pushToPlayer } from "./state";
import type { Song } from "./sources/types";

export type Report = {
  startedAt: number;
  finishedAt?: number;
  device?: { name: string; root: string; type: string };
  // Your list merged with the copy the player carries (from another computer)
  shared?: { added: number; removed: number; rules: boolean; from: string | null };
  imported?: ImportResult; // the list was empty, so it was built from what's on the player
  media?: MediaReport; // audiobooks, podcasts and video
  dryRun: boolean;
  ok: boolean;
  error?: string;
  filesOnIpod?: number;
  copied: number;
  converted: number; // of those copied, how many were converted to a format the player plays
  ejected?: boolean;
  wouldCopy?: string[];
  failed: string[];
  remaining?: number; // left uncopied when copying stopped early
  present: number;
  duplicates: number;
  junkRemoved: number;
  lyricsWritten: number;
  scrobbles?: Awaited<ReturnType<typeof importScrobbles>>;
  playlists: { name: string; tracks: number; missing: number; unmatched: string[] }[];
  otherPlaylists: { name: string; entries: number; broken: number }[];
  warnings: string[];
};


export const progress = { running: false, phase: "", done: 0, total: 0, current: [] as Song[], device: "" };

export const lastReport = (root?: string): Report | null => {
  // The newest report, or the newest for one player
  for (const { report } of db.query<{ report: string }, []>("SELECT report FROM runs ORDER BY id DESC LIMIT 50").all()) {
    const r: Report = JSON.parse(report);
    if (!root || r.device?.root === root) return r;
  }
  return null;
};

async function download(s: Song, file: string) {
  mkdirSync(dirname(file), { recursive: true });
  await transfer(s, file);
  rememberCopied(file, s);

  // Folder art for players that don't read embedded art (Rockbox likes cover.jpg). Singles share a folder.
  const cover = join(dirname(file), "cover.jpg");
  if (active()?.art && !isSingle(s.albumId) && !existsSync(cover)) {
    const pic = await art(sourceOfSong(s).albumArt(s), 500).catch(() => null);
    if (pic?.ok && pic.headers.get("content-type")?.startsWith("image/jpeg")) await Bun.write(cover, pic);
  }
}

// Ends the copying early: nothing after this can succeed
class Stop extends Error {}

// Network hiccups, a music server restarting and a busy player usually clear up, so each song gets three tries
const WAITS = [5_000, 30_000];
async function copy(s: Song, file: string, log: (s: string) => void) {
  for (let attempt = 0; ; attempt++) {
    if (!connected()) throw new Stop("The player was disconnected");
    try {
      return await download(s, file);
    } catch (e: any) {
      if (e.code === "ENOSPC") throw new Stop(`${active()?.name ?? "The player"} is full`);
      if (e.code === "SQLITE_FULL") throw new Stop("This computer's disk is full");
      if (!connected()) throw new Stop("The player was disconnected");
      if (e.retry === false || attempt >= WAITS.length) throw e;
      log(`  ${s.title} failed (${e.message}), trying again`);
      await Bun.sleep(WAITS[attempt]);
    }
  }
}

const stamp = (ms = 0) => {
  const m = Math.floor(ms / 60000);
  return `[${String(m).padStart(2, "0")}:${((ms % 60000) / 1000).toFixed(2).padStart(5, "0")}]`;
};

// Synced lyrics as .lrc, plain lyrics as .txt, next to the song (Rockbox's Lrcplayer reads both)
async function writeLyrics(log: (s: string) => void) {
  let written = 0;
  const todo = allFiles().filter((f) => f.song_id && !f.lyrics_checked).slice(0, 300);
  progress.total = todo.length;
  progress.done = 0;
  for (const f of todo) {
    progress.done++;
    if (!connected()) break;
    const ly = await lyrics(f.song_id!).catch(() => undefined);
    if (ly === undefined) continue; // try again next sync
    if (ly) {
      const base = f.path.slice(0, -extname(f.path).length);
      const body = ly.synced ? ly.lines.map((l) => stamp(l.start) + l.value) : ly.lines.map((l) => l.value);
      try {
        writeFileSync(`${base}${ly.synced ? ".lrc" : ".txt"}`, "﻿" + body.join("\n") + "\n");
      } catch {
        continue; // the song may have been moved; try again next sync
      }
      written++;
    }
    markLyricsChecked(f.path);
  }
  if (written) log(`Wrote lyrics for ${written} songs`);
  return written;
}

// Playlists this app writes say so inside, so another computer syncing the same player knows they're
// the app's to update, not ones you made (which are never overwritten)
const MARK = "#PLAYLIST-BY:Nightly Player Sync";
const markedOurs = (file: string) => {
  try {
    return readFileSync(file, "utf8").slice(0, 200).includes(MARK);
  } catch {
    return false;
  }
};

function writePlaylists(plan: Plan) {
  const dir = playlistDir();
  mkdirSync(dir, { recursive: true });
  const mine = new Set(db.query<{ path: string }, []>("SELECT path FROM playlist_files").all().map((r) => r.path));
  const out: Report["playlists"] = [];
  for (const pl of plan.playlists) {
    const targets = pl.targets.filter((t) => existsSync(t.path));
    out.push({ name: pl.name, tracks: targets.length, missing: pl.targets.length - targets.length, unmatched: pl.unmatched });
    if (!targets.length) continue;
    let file = join(dir, `${clean(pl.name)}.m3u8`);
    // Never overwrite a playlist you made on the player yourself
    if (existsSync(file) && !mine.has(file) && !markedOurs(file)) file = join(dir, `${clean(pl.name)} (synced).m3u8`);
    const lines = targets.map((t) => `#EXTINF:${Math.round(t.duration ?? -1)},${t.artist} - ${t.title}\n${playlistEntry(t.path)}`);
    const body = `﻿#EXTM3U\n${MARK}\n${lines.join("\n")}\n`;
    if (!existsSync(file) || readFileSync(file, "utf8") !== body) writeFileSync(file, body);
    db.run("INSERT OR REPLACE INTO playlist_files (path, name) VALUES (?, ?)", [file, pl.name]);
  }
  return out;
}

// Every playlist in the folder, including ones you made: how many entries point at missing files
export function checkPlaylists(skip: Set<string> = new Set()) {
  const dir = playlistDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => /\.m3u8?$/i.test(n) && !n.startsWith("._") && !skip.has(join(dir, n)))
    .map((name) => {
      const entries = readFileSync(join(dir, name), "utf8").replace(/^﻿/, "").split(/\r?\n/)
        .map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
      return { name, entries: entries.length, broken: entries.filter((e) => !existsSync(resolveEntry(e))).length };
    });
}

export async function runSync({ device, dryRun = false, log = (_: string) => {} }: { device: Device; dryRun?: boolean; log?: (s: string) => void }): Promise<Report> {
  const report: Report = {
    startedAt: Date.now(), dryRun, ok: false, copied: 0, converted: 0, failed: [], present: 0, duplicates: 0,
    junkRemoved: 0, lyricsWritten: 0, playlists: [], otherPlaylists: [], warnings: [],
    device: { name: device.name, root: device.root, type: device.type },
  };
  useDevice(device);
  loadIndex();
  if (!connected()) return { ...report, error: `${device.name} isn't connected` };
  if (!acquireLock()) return { ...report, error: "Another sync is already running" };

  const phase = (name: string, total = 0) => {
    Object.assign(progress, { phase: name, done: 0, total, current: [] });
    log(name);
  };
  progress.running = true;
  progress.device = device.name;
  try {
    // First take in anything another computer added to (or removed from) the list on this player
    const merged = pullFromPlayer(device);
    if (merged.added || merged.removed || merged.rules) {
      report.shared = merged;
      log(`List from ${merged.from}: ${merged.added} added, ${merged.removed} removed${merged.rules ? ", rules updated" : ""}`);
    }

    if (!dryRun) ensureFolders(device);

    if (settings.cleanup && !dryRun) {
      phase("Cleaning up junk files");
      report.junkRemoved = cleanupJunk([device.musicDir, playlistDir()]);
    }

    phase(`Scanning ${device.name}`);
    report.filesOnIpod = (await scan((n) => (progress.done = n))).files;

    // Music on the player that's in your library joins your list, so it's kept, linked (covers, lyrics) and
    // goes to your other players too: music copied by another computer, the old app, or by hand. Only
    // music not linked yet, and what wasn't found is looked for again weekly. An empty list on a player
    // that carries none always gets this, whatever the setting.
    const fresh = countPicks() === 0 && !playerListInfo(device);
    const music = device.content.includes("music"); // off: a player for podcasts or audiobooks only
    if (music && !dryRun && report.filesOnIpod && (fresh || (settings.adopt && adoptDue()))) {
      const r = await buildList(device, progress, log, fresh);
      if (r.albums || r.songs || r.playlists) report.imported = r;
    }

    if (settings.scrobble) {
      phase(`Sending ${device.name}'s plays to your library`);
      report.scrobbles = await importScrobbles(dryRun);
    }

    phase("Working out what to copy");
    const plan: Plan = music
      ? await buildPlan()
      : { downloads: [], present: 0, duplicates: 0, playlists: [], songIds: new Set(), warnings: [`Music is off for ${device.name}`] };
    Object.assign(report, { present: plan.present, duplicates: plan.duplicates, warnings: plan.warnings });

    if (dryRun) {
      report.wouldCopy = plan.downloads.map((d) => `${d.song.artist} - ${d.song.title}`);
      report.playlists = plan.playlists.map((p) => ({
        name: p.name, tracks: p.targets.length, missing: 0, unmatched: p.unmatched,
      }));
      report.ok = true;
      return report;
    }

    phase("Copying", plan.downloads.length);
    // Two at a time keeps a player's slow storage busy without thrashing it
    const queue = [...plan.downloads];
    let stop = "";
    let streak = 0; // songs failed in a row: Navidrome is probably down
    const worker = async () => {
      for (let d; !stop && (d = queue.shift()); ) {
        progress.current.push(d.song);
        try {
          await copy(d.song, d.path, log);
          report.copied++;
          if (!playable(device, d.song.suffix)) report.converted++;
          streak = 0;
          log(`  + ${d.song.artist} - ${d.song.title}`);
        } catch (e: any) {
          if (e instanceof Stop) {
            stop ||= e.message;
            queue.unshift(d);
          } else {
            report.failed.push(`${d.song.artist} - ${d.song.title}: ${e.message}`);
            if (++streak >= 5) stop ||= `${streak} songs in a row couldn't be copied`;
          }
        }
        progress.current = progress.current.filter((c) => c !== d.song);
        progress.done++;
      }
    };
    await Promise.all([worker(), worker()]);
    if (queue.length) report.remaining = queue.length;
    if (!connected()) throw new Error(`${device.name} was disconnected with ${queue.length} songs still to copy`);
    if (stop) report.warnings.push(`${stop}, so copying stopped; ${queue.length} songs weren't copied`);

    if (music && device.lyrics) {
      phase("Fetching lyrics");
      report.lyricsWritten = await writeLyrics(log);
    }

    if (music) {
      phase("Writing playlists");
      report.playlists = writePlaylists(plan);
      const mine = new Set(db.query<{ path: string }, []>("SELECT path FROM playlist_files").all().map((r) => r.path));
      report.otherPlaylists = checkPlaylists(mine).filter((p) => !markedOurs(join(playlistDir(), p.name)));
    }
    if (!stop) {
      report.media = await syncMedia(device, progress, log);
      report.warnings.push(...report.media.skipped); // "Audiobooks are off for Clip": shown with the other notes
      if (!report.media.copied && !report.media.failed.length && !report.media.skipped.length) delete report.media;
    }
    report.ok = !report.failed.length && !stop && !report.media?.failed.length;
    pushToPlayer(device); // the merged list goes back with the player
  } catch (e) {
    report.error = (e as Error).message;
  } finally {
    report.finishedAt = Date.now();
    Object.assign(progress, { running: false, phase: "", done: 0, total: 0, current: [], device: "" });
    releaseLock();
    db.run("INSERT INTO runs (started_at, report) VALUES (?, ?)", [report.startedAt, JSON.stringify(report)]);
  }
  return report;
}
