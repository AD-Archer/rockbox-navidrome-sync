import { existsSync, readdirSync } from "node:fs";
import { acquireLock, db, listPicks, releaseLock, savePick, setMeta, type Pick } from "./db";
import { isConnected, useDevice, type Device } from "./device";
import { allFiles, linkFile, loadIndex, scan, type IpodFile } from "./files";
import { sameTitle } from "./keys";
import { clean, playlistDir } from "./layout";
import { albumSongs, listPlaylists, recogniseAlbum, recogniseSong } from "./library";
import type { Song } from "./sources/types";

// Builds your list from what's already on a player: for a player filled by another computer (or by hand)
// when this computer's list is empty. Runs on its own when that's the case, or from "Build my list from
// this player".
//
//   - an album that's (mostly) on the player and in your library -> the album
//   - otherwise each song on it that's in your library -> the song
//   - a playlist file named like a library playlist -> the playlist
// Nothing is copied or removed; it only fills in the list.

export type ImportResult = { albums: number; songs: number; playlists: number; notInLibrary: number; at: number };

type Progress = { phase: string; done: number; total: number };

// Songs without an album card get looked up one by one; keep that bounded on huge players
const SONG_LOOKUPS = 600;
// Music that wasn't found in the library is looked for again after a week (you may have added it since)
const RECHECK = 7 * 24 * 3600 * 1000;

db.exec("CREATE TABLE IF NOT EXISTS adopt_checked (key TEXT PRIMARY KEY, checked_at INTEGER NOT NULL)");
const checkedAt = (key: string) => db.query<{ checked_at: number }, [string]>("SELECT checked_at FROM adopt_checked WHERE key = ?").get(key)?.checked_at ?? 0;
const markChecked = (key: string) => db.run("INSERT OR REPLACE INTO adopt_checked (key, checked_at) VALUES (?, ?)", [key, Date.now()]);
const due = (key: string, all: boolean) => all || Date.now() - checkedAt(key) > RECHECK;

// Is there music on the player that isn't linked to the library and is due a look? (cheap, no network)
export const adoptDue = () => allFiles().some((f) => !f.song_id && due(f.album ? `album:${f.album_key}` : `song:${f.rec_key}`, false));

// `all`: look at everything again (the "Build my list" button); otherwise only music not yet linked to the
// library and not looked for in the last week, so it can run on every sync
export async function buildList(device: Device, progress: Progress, log: (s: string) => void = () => {}, all = true): Promise<ImportResult> {
  const have = new Set(listPicks().map((p) => `${p.kind}:${p.id}`));
  const picks: Pick[] = [];
  const add = (p: Pick) => {
    if (have.has(`${p.kind}:${p.id}`)) return;
    have.add(`${p.kind}:${p.id}`);
    picks.push(p);
  };
  const songPick = (s: Song): Pick => ({ kind: "song", id: s.id, name: s.title, sub: s.artist, art: s.albumId, song: s });

  // Group what's on the player by album
  const groups = new Map<string, { key: string; artist: string; album: string; files: IpodFile[] }>();
  const loose: IpodFile[] = [];
  for (const f of allFiles()) {
    if (!all && f.song_id) continue; // already known to be library music
    if (!f.album) {
      if (due(`song:${f.rec_key}`, all)) loose.push(f);
      continue;
    }
    if (!due(`album:${f.album_key}`, all)) continue;
    const g = groups.get(f.album_key) ?? { key: f.album_key, artist: f.album_artist, album: f.album, files: [] };
    g.files.push(f);
    groups.set(f.album_key, g);
  }

  Object.assign(progress, { phase: `Matching ${device.name}'s albums to your library`, done: 0, total: groups.size });
  log(progress.phase);
  let notInLibrary = 0;
  const queue = [...groups.values()];
  // A few at a time: quick on a big player without hammering the server
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let g; (g = queue.shift()); progress.done++) {
        const card = await recogniseAlbum(g.artist, g.album).catch(() => undefined);
        if (card === undefined) continue; // the library didn't answer: no verdict, try again next sync
        markChecked(`album:${g.key}`);
        if (!card) {
          loose.push(...g.files);
          continue;
        }
        const tracks = await albumSongs(card.id).catch(() => [] as Song[]);
        const found = tracks.filter((t) => g.files.some((f) => sameTitle(f.title, t.title)));
        for (const f of g.files) {
          const t = tracks.find((t) => sameTitle(f.title, t.title));
          if (t) linkFile(f.path, t.id);
        }
        // Most of the album is there: you wanted the album. A few songs: you wanted those songs.
        if (found.length && found.length >= Math.ceil(tracks.length / 2)) add({ kind: "album", id: card.id, name: card.name, sub: card.sub, art: card.art });
        else found.forEach((s) => add(songPick(s)));
        notInLibrary += g.files.filter((f) => !tracks.some((t) => sameTitle(f.title, t.title))).length;
      }
    }),
  );

  const lookups = loose.slice(0, SONG_LOOKUPS);
  Object.assign(progress, { phase: "Matching single songs", done: 0, total: lookups.length });
  for (const f of lookups) {
    progress.done++;
    const s = await recogniseSong(f.artist, f.title, f.duration ?? undefined).catch(() => undefined);
    if (s === undefined) continue;
    markChecked(`song:${f.rec_key}`);
    if (s) {
      add(songPick(s));
      linkFile(f.path, s.id);
    }
    else notInLibrary++;
  }
  notInLibrary += loose.length - lookups.length;

  // Playlists the player has that your library has too
  let playlists = 0;
  try {
    const dir = playlistDir();
    const names = existsSync(dir) ? readdirSync(dir).filter((n) => /\.m3u8?$/i.test(n) && !n.startsWith("._")) : [];
    const onPlayer = new Set(names.map((n) => n.replace(/( \(synced\))?\.m3u8?$/i, "").toLowerCase()));
    for (const l of await listPlaylists()) {
      if (!onPlayer.has(clean(l.name).toLowerCase())) continue;
      add({ kind: "playlist", id: l.id, name: l.name, sub: `${l.songCount} songs`, art: l.art, withAlbums: false });
      playlists++;
    }
  } catch {}

  picks.forEach((p) => savePick(p));
  const result: ImportResult = {
    albums: picks.filter((p) => p.kind === "album").length,
    songs: picks.filter((p) => p.kind === "song").length,
    playlists, notInLibrary, at: Date.now(),
  };
  setMeta(`import:${device.root}`, JSON.stringify(result));
  log(`Built your list from ${device.name}: ${result.albums} albums, ${result.songs} songs, ${result.playlists} playlists (${notInLibrary} files aren't in your library)`);
  return result;
}

// On its own (the "Build my list" button): scan the player first
export async function importFromPlayer(device: Device, progress: Progress & { running: boolean; device: string }, log?: (s: string) => void) {
  useDevice(device);
  loadIndex();
  if (!isConnected(device)) throw new Error(`${device.name} isn't connected`);
  if (!acquireLock()) throw new Error("A sync is running; try again when it's done");
  Object.assign(progress, { running: true, device: device.name, phase: `Scanning ${device.name}`, done: 0, total: 0 });
  try {
    await scan((n) => (progress.done = n));
    return await buildList(device, progress, log);
  } finally {
    Object.assign(progress, { running: false, phase: "", done: 0, total: 0, device: "" });
    releaseLock();
  }
}
