import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { env, ROOT } from "./env";
import type { Song } from "./navidrome";

const freshDb = !existsSync(env.dbFile);
export const db = new Database(env.dbFile, { create: true, strict: true });
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS picks (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    sub TEXT NOT NULL,
    art TEXT NOT NULL,
    song TEXT,
    with_albums INTEGER NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (kind, id)
  );
  CREATE TABLE IF NOT EXISTS albums (id TEXT PRIMARY KEY, single INTEGER NOT NULL);
  -- Everything found on the iPod, so rescans only re-read changed files
  CREATE TABLE IF NOT EXISTS ipod_files (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    artist TEXT NOT NULL,
    album_artist TEXT NOT NULL,
    album TEXT NOT NULL,
    title TEXT NOT NULL,
    duration REAL,
    rec_key TEXT NOT NULL,
    album_key TEXT NOT NULL,
    song_id TEXT,
    by_app INTEGER NOT NULL DEFAULT 0,
    lyrics_checked INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS ipod_files_rec ON ipod_files (rec_key);
  -- Last.fm track -> Navidrome song (song_id NULL = not in the library when last checked)
  CREATE TABLE IF NOT EXISTS lastfm_matches (key TEXT PRIMARY KEY, song_id TEXT, checked_at INTEGER NOT NULL);
  -- Last.fm tracks you play that aren't in the library: a shopping list for buying or ripping
  CREATE TABLE IF NOT EXISTS missing (
    key TEXT PRIMARY KEY,
    artist TEXT NOT NULL,
    title TEXT NOT NULL,
    lists TEXT NOT NULL DEFAULT '[]',
    plays INTEGER NOT NULL DEFAULT 0,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    dismissed INTEGER NOT NULL DEFAULT 0
  );
  -- Lines of the Rockbox play log already handled
  CREATE TABLE IF NOT EXISTS scrobbles (hash TEXT PRIMARY KEY, song_id TEXT, played_at INTEGER NOT NULL);
  -- Playlist files this app wrote, so it never overwrites ones you made
  CREATE TABLE IF NOT EXISTS playlist_files (path TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, report TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS locks (name TEXT PRIMARY KEY, pid INTEGER NOT NULL, at INTEGER NOT NULL);
`);

// ---- Settings ----

export type LastfmLists = { top7: boolean; top30: boolean; top365: boolean; heavy: boolean; discovery: boolean; loved: boolean };
export type Settings = {
  musicDir: string;
  playlistDir: string; // empty = <drive>/Playlists
  pathStyle: "absolute" | "relative";
  mountRoot: string; // empty = detect from musicDir
  devicePrefix: string; // what the iPod calls the drive root in playlists, e.g. "/<HDD0>"; empty = "/"
  auto: boolean; // sync when the iPod is plugged in
  nightlyAt: string; // "HH:MM", empty = off
  topAlbums: number;
  allPlaylists: boolean;
  lastfm: LastfmLists;
  lyrics: boolean;
  scrobble: boolean;
  cleanup: boolean;
};

const defaults: Settings = {
  musicDir: "",
  playlistDir: "",
  pathStyle: "absolute",
  mountRoot: "",
  devicePrefix: "",
  auto: false,
  nightlyAt: "03:00",
  topAlbums: 0,
  allPlaylists: false,
  lastfm: { top7: true, top30: true, top365: true, heavy: true, discovery: true, loved: false },
  lyrics: true,
  scrobble: true,
  cleanup: true,
};

export const settings: Settings = structuredClone(defaults);
for (const { key, value } of db.query<{ key: string; value: string }, []>("SELECT key, value FROM settings").all()) {
  if (key === "targetDir") settings.musicDir ||= JSON.parse(value); // renamed
  else if (key === "lastfm") settings.lastfm = { ...defaults.lastfm, ...JSON.parse(value) };
  else if (key in settings) (settings as any)[key] = JSON.parse(value);
}

const putSetting = db.prepare("INSERT INTO settings (key, value) VALUES ($key, $value) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
export const saveSettings = () =>
  db.transaction(() => {
    for (const [key, value] of Object.entries(settings)) putSetting.run({ key, value: JSON.stringify(value) });
  })();

// Apply a settings change from the UI, keeping only well-formed values
export function updateSettings(body: any) {
  const str = (k: keyof Settings) => typeof body[k] === "string" && ((settings as any)[k] = body[k].trim());
  const bool = (k: keyof Settings) => typeof body[k] === "boolean" && ((settings as any)[k] = body[k]);
  ["musicDir", "playlistDir", "mountRoot", "devicePrefix"].forEach((k) => str(k as keyof Settings));
  ["auto", "allPlaylists", "lyrics", "scrobble", "cleanup"].forEach((k) => bool(k as keyof Settings));
  if (body.pathStyle === "absolute" || body.pathStyle === "relative") settings.pathStyle = body.pathStyle;
  if (typeof body.nightlyAt === "string" && /^(\d\d:\d\d)?$/.test(body.nightlyAt)) settings.nightlyAt = body.nightlyAt;
  if (Number.isFinite(body.topAlbums)) settings.topAlbums = Math.max(0, Math.min(500, Math.floor(body.topAlbums)));
  if (body.lastfm && typeof body.lastfm === "object") {
    for (const k of Object.keys(defaults.lastfm) as (keyof LastfmLists)[]) {
      if (typeof body.lastfm[k] === "boolean") settings.lastfm[k] = body.lastfm[k];
    }
  }
  saveSettings();
}

// ---- Picks: things you added to your list ----

export type Pick = {
  kind: "song" | "album" | "artist" | "playlist";
  id: string;
  name: string;
  sub: string;
  art: string;
  song?: Song;
  withAlbums?: boolean;
};

type PickRow = { kind: Pick["kind"]; id: string; name: string; sub: string; art: string; song: string | null; with_albums: number };
export const listPicks = (): Pick[] =>
  db.query<PickRow, []>("SELECT * FROM picks ORDER BY added_at, rowid").all().map((r) => ({
    kind: r.kind, id: r.id, name: r.name, sub: r.sub, art: r.art,
    ...(r.song && { song: JSON.parse(r.song) }),
    ...(r.kind === "playlist" && { withAlbums: !!r.with_albums }),
  }));

export const countPicks = () => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM picks").get()!.n;

// Re-adding an existing pick updates it in place (e.g. a playlist's "with albums" choice)
const upsertPick = db.prepare(`
  INSERT INTO picks (kind, id, name, sub, art, song, with_albums, added_at)
  VALUES ($kind, $id, $name, $sub, $art, $song, $withAlbums, $addedAt)
  ON CONFLICT(kind, id) DO UPDATE SET name = excluded.name, sub = excluded.sub, art = excluded.art, with_albums = excluded.with_albums
`);
export const savePick = (p: Pick) =>
  upsertPick.run({
    kind: p.kind, id: p.id, name: p.name, sub: p.sub, art: p.art,
    song: p.song ? JSON.stringify(p.song) : null,
    withAlbums: p.withAlbums ? 1 : 0,
    addedAt: Date.now(),
  });

export const deletePick = (kind: string, id: string) => db.run("DELETE FROM picks WHERE kind = ? AND id = ?", [kind, id]);

// Keeps a pick (and its place in your list) when the thing it points at gets a new id
export function movePick(kind: string, from: string, to: string, art: string) {
  db.run("UPDATE OR IGNORE picks SET id = ?, art = ? WHERE kind = ? AND id = ?", [to, art, kind, from]);
  deletePick(kind, from); // already picked under the new id
}

// One-time import from the old config.json
const legacy = join(ROOT, "config.json");
if (freshDb && existsSync(legacy)) {
  const old = await Bun.file(legacy).json();
  settings.musicDir = old.targetDir ?? "";
  settings.auto = !!old.auto;
  saveSettings();
  db.transaction(() => {
    for (const p of old.picks ?? []) {
      savePick(p.kind ? p : { kind: "song", id: p.id, name: p.title, sub: p.artist, art: p.albumId, song: p });
    }
  })();
  console.log("Imported settings from config.json (you can delete it now)");
}

// ---- Missing songs ----

export type Missing = { key: string; artist: string; title: string; lists: string[]; plays: number; first_seen: number; last_seen: number };

const upsertMissing = db.prepare(`
  INSERT INTO missing (key, artist, title, lists, plays, first_seen, last_seen)
  VALUES ($key, $artist, $title, $lists, $plays, $now, $now)
  ON CONFLICT(key) DO UPDATE SET
    lists = (SELECT json_group_array(DISTINCT value) FROM (SELECT value FROM json_each(missing.lists) UNION SELECT value FROM json_each(excluded.lists))),
    plays = max(missing.plays, excluded.plays),
    last_seen = excluded.last_seen
`);
export const noteMissing = (key: string, artist: string, title: string, list: string, plays = 0) =>
  upsertMissing.run({ key, artist, title, lists: JSON.stringify([list]), plays, now: Date.now() });

// Now in the library (bought or ripped): off the list
export const foundMissing = (key: string) => db.run("DELETE FROM missing WHERE key = ?", [key]);

export const listMissing = (): Missing[] =>
  db.query<any, []>("SELECT * FROM missing WHERE dismissed = 0 ORDER BY plays DESC, last_seen DESC").all()
    .map((r) => ({ ...r, lists: JSON.parse(r.lists) }));

export const countDismissed = () => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM missing WHERE dismissed = 1").get()!.n;
export const dismissMissing = (key: string) => db.run("UPDATE missing SET dismissed = 1 WHERE key = ?", [key]);
export const restoreDismissed = () => db.run("UPDATE missing SET dismissed = 0");

// ---- Sync lock, shared by the web server and the CLI ----

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
};

export const acquireLock = () =>
  db.transaction(() => {
    const row = db.query<{ pid: number }, []>("SELECT pid FROM locks WHERE name = 'sync'").get();
    if (row && row.pid !== process.pid && alive(row.pid)) return false;
    db.run("INSERT OR REPLACE INTO locks (name, pid, at) VALUES ('sync', ?, ?)", [process.pid, Date.now()]);
    return true;
  })();

export const releaseLock = () => db.run("DELETE FROM locks WHERE name = 'sync' AND pid = ?", [process.pid]);
