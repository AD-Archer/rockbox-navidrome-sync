import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { db } from "./db";
import { fileAt, findCopy } from "./files";
import { mountRoot, resolveEntry } from "./layout";
import { findSong, scrobble } from "./library";

// Plays logged on the player are sent to the library the song came from (Navidrome forwards them to
// Last.fm if you've linked it), so listening away from home counts toward Most played. The logs are left untouched; lines already handled are
// remembered in the database.
//
// Rockbox 4 writes .rockbox/playback.log when its play log is on:
//   timestamp:elapsed ms:length ms:/<HDD0>/Music/Artist/Album/01 Song.flac
// Older builds (and the Last.fm scrobbler plugin) write /.scrobbler.log, AUDIOSCROBBLER/1.1:
//   artist \t album \t title \t track \t length \t L|S \t timestamp \t mbid
// The plugin builds .scrobbler.log from playback.log, so when both exist only playback.log is read.

type Play = { hash: string; stamp: number; artist: string; title: string; length: number; songId?: string | null };

// Rockbox's clock starts at 1 January 2000 when it has never been set
const CLOCK_SET = Date.UTC(2010, 0, 1) / 1000;

function playbackLog(file: string): Play[] {
  const plays: Play[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^(\d+):(\d+):(\d+):(.+)$/);
    if (!m) continue;
    const [, stamp, elapsed, length, entry] = m;
    // Last.fm's rule: a play counts once you've heard half the song or 4 minutes, and the song is over 30s
    if (Number(length) < 30_000 || Number(elapsed) < Math.min(Number(length) / 2, 240_000)) continue;
    const f = fileAt(resolveEntry(entry));
    const name = entry.split("/").pop()!.replace(/\.[^.]+$/, "").replace(/^(\d+-)?\d+\s+/, "");
    plays.push({
      hash: String(Bun.hash(line)), stamp: Number(stamp), length: Number(length) / 1000,
      artist: f?.artist ?? entry.split("/").at(-3) ?? "", title: f?.title ?? name, songId: f?.song_id,
    });
  }
  return plays;
}

function scrobblerLog(file: string): Play[] {
  const plays: Play[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const [artist, , title, , length, rating, ts] = line.split("\t");
    if (rating !== "L" || !ts) continue; // S = skipped
    plays.push({ hash: String(Bun.hash(line)), stamp: Number(ts), artist, title, length: Number(length) });
  }
  return plays;
}

export async function importScrobbles(dryRun: boolean) {
  const newer = join(mountRoot(), ".rockbox", "playback.log");
  const older = join(mountRoot(), ".scrobbler.log");
  const file = existsSync(newer) ? newer : existsSync(older) ? older : null;
  const result = { logFound: !!file, submitted: 0, unmatched: 0, pending: 0, clockUnset: false };
  if (!file) return result;

  const seen = db.query<{ hash: string }, [string]>("SELECT hash FROM scrobbles WHERE hash = ?");
  const plays = (file === newer ? playbackLog(file) : scrobblerLog(file)).filter((p) => !seen.get(p.hash));
  // The iPod logs its own clock, which we take to be this machine's local time, unless it says "#TZ/UTC"
  const utc = file === older && /^#TZ\/UTC/m.test(readFileSync(file, "utf8"));
  // With the clock never set, the gaps between plays are still right, so line the newest up with now
  const last = Math.max(...plays.map((p) => p.stamp));
  result.clockUnset = plays.length > 0 && last < CLOCK_SET;

  for (const p of plays) {
    const playedAt = result.clockUnset
      ? Date.now() - (last - p.stamp) * 1000
      : (utc ? p.stamp : p.stamp + new Date(p.stamp * 1000).getTimezoneOffset() * 60) * 1000;
    if (dryRun) {
      result.pending++;
      continue;
    }
    try {
      const id = p.songId ?? findCopy(p.artist, p.title, p.length)?.song_id ?? (await findSong(p.artist, p.title, p.length))?.id ?? null;
      if (id) {
        await scrobble(id, playedAt);
        result.submitted++;
      } else result.unmatched++;
      db.run("INSERT OR IGNORE INTO scrobbles (hash, song_id, played_at) VALUES (?, ?, ?)", [p.hash, id, playedAt]);
    } catch {
      break; // Navidrome unreachable: leave the rest for next time
    }
  }
  return result;
}
