import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { acquireLock, db, releaseLock, settings } from "./db";
import { allFiles, cleanupJunk, markLyricsChecked, rememberCopied, scan } from "./ipod";
import { clean, connected, playlistDir, playlistEntry, resolveEntry } from "./layout";
import { isSingle, lyrics, rest, type Song } from "./navidrome";
import { buildPlan, type Plan } from "./plan";
import { importScrobbles } from "./scrobble";

export type Report = {
  startedAt: number;
  finishedAt?: number;
  dryRun: boolean;
  ok: boolean;
  error?: string;
  filesOnIpod?: number;
  copied: number;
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

export const progress = { running: false, phase: "", done: 0, total: 0, current: [] as Song[] };

export const lastReport = (): Report | null => {
  const row = db.query<{ report: string }, []>("SELECT report FROM runs ORDER BY id DESC LIMIT 1").get();
  return row ? JSON.parse(row.report) : null;
};

async function download(s: Song, file: string) {
  mkdirSync(dirname(file), { recursive: true });
  const res = await rest("download", `id=${s.id}`);
  // A 4xx or a Subsonic error means the song itself is the problem; trying again won't help
  if (res.status >= 400 && res.status < 500) throw Object.assign(new Error(`Navidrome said ${res.status}`), { retry: false });
  if (res.headers.get("content-type")?.includes("xml")) throw Object.assign(new Error("Navidrome wouldn't send this song"), { retry: false });
  if (!res.ok) throw new Error(`Navidrome said ${res.status}`);
  const tmp = file + ".part";
  try {
    await Bun.write(tmp, res);
    renameSync(tmp, file);
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw e;
  }
  rememberCopied(file, s);

  // Folder art for players that don't read embedded art (Rockbox likes cover.jpg). Singles share a folder.
  const cover = join(dirname(file), "cover.jpg");
  if (!isSingle(s.albumId) && !existsSync(cover)) {
    const art = await rest("getCoverArt", `id=${s.albumId}&size=500`);
    if (art.ok && art.headers.get("content-type")?.startsWith("image/jpeg")) await Bun.write(cover, art);
  }
}

// Ends the copying early: nothing after this can succeed
class Stop extends Error {}

// Network hiccups, Navidrome restarting and a busy iPod usually clear up, so each song gets three tries
const WAITS = [5_000, 30_000];
async function copy(s: Song, file: string, log: (s: string) => void) {
  for (let attempt = 0; ; attempt++) {
    if (!connected()) throw new Stop("The iPod was disconnected");
    try {
      return await download(s, file);
    } catch (e: any) {
      if (e.code === "ENOSPC") throw new Stop("The iPod is full");
      if (e.code === "SQLITE_FULL") throw new Stop("This computer's disk is full");
      if (!connected()) throw new Stop("The iPod was disconnected");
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
    // Never overwrite a playlist you made on the iPod yourself
    if (existsSync(file) && !mine.has(file)) file = join(dir, `${clean(pl.name)} (synced).m3u8`);
    const lines = targets.map((t) => `#EXTINF:${Math.round(t.duration ?? -1)},${t.artist} - ${t.title}\n${playlistEntry(t.path)}`);
    const body = `﻿#EXTM3U\n${lines.join("\n")}\n`;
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

export async function runSync({ dryRun = false, log = (_: string) => {} } = {}): Promise<Report> {
  const report: Report = {
    startedAt: Date.now(), dryRun, ok: false, copied: 0, failed: [], present: 0, duplicates: 0,
    junkRemoved: 0, lyricsWritten: 0, playlists: [], otherPlaylists: [], warnings: [],
  };
  if (!connected()) return { ...report, error: "iPod not connected" };
  if (!acquireLock()) return { ...report, error: "Another sync is already running" };

  const phase = (name: string, total = 0) => {
    Object.assign(progress, { phase: name, done: 0, total, current: [] });
    log(name);
  };
  progress.running = true;
  try {
    if (settings.cleanup && !dryRun) {
      phase("Cleaning up junk files");
      report.junkRemoved = cleanupJunk([settings.musicDir, playlistDir()]);
    }

    phase("Scanning your iPod");
    report.filesOnIpod = (await scan((n) => (progress.done = n))).files;

    if (settings.scrobble) {
      phase("Sending iPod plays to Navidrome");
      report.scrobbles = await importScrobbles(dryRun);
    }

    phase("Working out what to copy");
    const plan = await buildPlan();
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
    // Two at a time keeps the iPod's slow storage busy without thrashing it
    const queue = [...plan.downloads];
    let stop = "";
    let streak = 0; // songs failed in a row: Navidrome is probably down
    const worker = async () => {
      for (let d; !stop && (d = queue.shift()); ) {
        progress.current.push(d.song);
        try {
          await copy(d.song, d.path, log);
          report.copied++;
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
    if (!connected()) throw new Error(`The iPod was disconnected with ${queue.length} songs still to copy`);
    if (stop) report.warnings.push(`${stop}, so copying stopped; ${queue.length} songs weren't copied`);

    if (settings.lyrics) {
      phase("Fetching lyrics");
      report.lyricsWritten = await writeLyrics(log);
    }

    phase("Writing playlists");
    report.playlists = writePlaylists(plan);
    const mine = new Set(db.query<{ path: string }, []>("SELECT path FROM playlist_files").all().map((r) => r.path));
    report.otherPlaylists = checkPlaylists(mine);
    report.ok = !report.failed.length && !stop;
  } catch (e) {
    report.error = (e as Error).message;
  } finally {
    report.finishedAt = Date.now();
    Object.assign(progress, { running: false, phase: "", done: 0, total: 0, current: [] });
    releaseLock();
    db.run("INSERT INTO runs (started_at, report) VALUES (?, ?)", [report.startedAt, JSON.stringify(report)]);
  }
  return report;
}
