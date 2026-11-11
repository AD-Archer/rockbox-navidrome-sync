import { existsSync, openSync, readSync, closeSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { parseFile } from "music-metadata";
import { db } from "./db";
import { albumKey, recKey, sameLength } from "./keys";
import { musicDir } from "./layout";
import type { Song } from "./sources/types";

// What's actually on the player, including music you copied there yourself. Tags are cached in the
// database by size + mtime, so only new or changed files are read on later scans.

export const AUDIO = new Set([".flac", ".mp3", ".m4a", ".aac", ".alac", ".ogg", ".oga", ".opus", ".wav", ".aiff", ".aif", ".wma", ".ape", ".wv", ".mpc"]);

export type IpodFile = {
  path: string;
  size: number;
  mtime: number;
  artist: string;
  album_artist: string;
  album: string;
  title: string;
  duration: number | null;
  rec_key: string;
  album_key: string;
  song_id: string | null;
  by_app: number;
  lyrics_checked: number;
};

const byPath = new Map<string, IpodFile>();
const byKey = new Map<string, IpodFile[]>();

function index(f: IpodFile) {
  const old = byPath.get(f.path);
  if (old) byKey.set(old.rec_key, (byKey.get(old.rec_key) ?? []).filter((x) => x.path !== f.path));
  byPath.set(f.path, f);
  byKey.set(f.rec_key, [...(byKey.get(f.rec_key) ?? []), f]);
}

function unindex(path: string) {
  const old = byPath.get(path);
  if (!old) return;
  byPath.delete(path);
  byKey.set(old.rec_key, (byKey.get(old.rec_key) ?? []).filter((x) => x.path !== path));
}

// Load what we already know about the current music folder
export function loadIndex() {
  byPath.clear();
  byKey.clear();
  if (!musicDir()) return;
  const prefix = musicDir().replace(/\/+$/, "") + "/";
  const rows = db.query<IpodFile, [string]>("SELECT * FROM ipod_files WHERE substr(path, 1, length(?1)) = ?1").all(prefix);
  rows.forEach(index);
}

const upsert = db.prepare(`
  INSERT OR REPLACE INTO ipod_files (path, size, mtime, artist, album_artist, album, title, duration, rec_key, album_key, song_id, by_app, lyrics_checked)
  VALUES ($path, $size, $mtime, $artist, $album_artist, $album, $title, $duration, $rec_key, $album_key, $song_id, $by_app, $lyrics_checked)
`);

export function remember(f: IpodFile) {
  upsert.run(f);
  index(f);
}

// Record a file this app just copied, using Navidrome's tags instead of re-reading the file
export function rememberCopied(path: string, s: Song) {
  const st = statSync(path);
  remember({
    path, size: st.size, mtime: Math.floor(st.mtimeMs),
    artist: s.artist, album_artist: s.albumArtist || s.artist, album: s.album, title: s.title, duration: s.duration ?? null,
    rec_key: recKey(s.artist, s.title), album_key: albumKey(s.albumArtist || s.artist, s.album),
    song_id: s.id, by_app: 1, lyrics_checked: 0,
  });
}

// A file found to be a library song (copied by another computer, or before this one knew it): link them,
// so it shows as synced music with its cover, and gets lyrics
export function linkFile(path: string, songId: string) {
  const f = byPath.get(path);
  if (!f || f.song_id === songId) return;
  db.run("UPDATE ipod_files SET song_id = ?, by_app = 1 WHERE path = ?", [songId, path]);
  Object.assign(f, { song_id: songId, by_app: 1 });
}

export const markLyricsChecked = (path: string) => {
  db.run("UPDATE ipod_files SET lyrics_checked = 1 WHERE path = ?", [path]);
  const f = byPath.get(path);
  if (f) f.lyrics_checked = 1;
};

function* walk(dir: string): Generator<string> {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue; // ._ junk, .DS_Store, hidden folders
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (AUDIO.has(extname(e.name).toLowerCase())) yield p;
  }
}

export async function scan(onProgress: (done: number) => void = () => {}) {
  loadIndex();
  const seen = new Set<string>();
  let read = 0;
  for (const path of walk(musicDir())) {
    seen.add(path);
    const st = statSync(path);
    const known = byPath.get(path);
    if (known && known.size === st.size && known.mtime === Math.floor(st.mtimeMs)) continue;
    let tags: any = {};
    let duration: number | null = null;
    try {
      const meta = await parseFile(path, { skipCovers: true, duration: false });
      tags = meta.common;
      duration = meta.format.duration ?? null;
    } catch {}
    const title = tags.title || basename(path, extname(path)).replace(/^\d+(-\d+)?\s+/, "");
    const artist = tags.artist || tags.albumartist || "Unknown";
    const albumArtist = tags.albumartist || artist;
    remember({
      path, size: st.size, mtime: Math.floor(st.mtimeMs),
      artist, album_artist: albumArtist, album: tags.album || "", title, duration,
      rec_key: recKey(artist, title), album_key: albumKey(albumArtist, tags.album || ""),
      song_id: known?.song_id ?? null, by_app: known?.by_app ?? 0, lyrics_checked: known?.lyrics_checked ?? 0,
    });
    if (++read % 25 === 0) onProgress(read);
  }
  // Forget files that are gone (the database only; nothing on the player is deleted)
  for (const path of [...byPath.keys()]) {
    if (!seen.has(path)) {
      db.run("DELETE FROM ipod_files WHERE path = ?", [path]);
      unindex(path);
    }
  }
  return { files: seen.size, read };
}

export const fileAt = (path: string) => byPath.get(path);
export const allFiles = () => [...byPath.values()];

// A copy of this recording already on the player, optionally from a specific album
export function findCopy(artist: string, title: string, duration?: number | null, album?: string) {
  const hits = (byKey.get(recKey(artist, title)) ?? []).filter((f) => sameLength(f.duration, duration) && existsSync(f.path));
  return album === undefined ? hits[0] : hits.find((f) => f.album_key === album);
}

export const hasCopy = (s: Song) => !!findCopy(s.artist, s.title, s.duration) || !!findCopy(s.albumArtist, s.title, s.duration);

// ---- Junk cleanup: macOS ._ files, .DS_Store and half-finished downloads ----

const isAppleDouble = (path: string) => {
  try {
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(4);
    readSync(fd, buf, 0, 4, 0);
    closeSync(fd);
    return buf.readUInt32BE(0) === 0x00051607;
  } catch {
    return false;
  }
};

export function cleanupJunk(dirs: string[]) {
  let removed = 0;
  const visit = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith(".")) visit(p);
        continue;
      }
      const junk =
        (e.name.startsWith("._") && isAppleDouble(p)) || e.name === ".DS_Store" || e.name.endsWith(".part");
      if (junk) {
        try {
          unlinkSync(p);
          removed++;
        } catch {}
      }
    }
  };
  dirs.filter((d) => d && existsSync(d)).forEach(visit);
  return removed;
}
