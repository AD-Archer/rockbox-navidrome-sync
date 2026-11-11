import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { env, ROOT } from "./env";
import type { MediaKind, Rolling } from "./sources/media";
import type { Song } from "./sources/types";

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
  -- Files you dropped into the app, kept on this machine and copied to every player
  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    name TEXT NOT NULL,
    song TEXT NOT NULL,
    added_at INTEGER NOT NULL
  );
  -- Picks you removed, so a player carrying an older list doesn't bring them back (see state.ts)
  CREATE TABLE IF NOT EXISTS removed (kind TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, id));
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- Episodes and other media files this app copied, per player and pick: the only files it may remove
  -- (when a show or podcast keeps just its newest episodes)
  CREATE TABLE IF NOT EXISTS media_files (
    root TEXT NOT NULL,
    path TEXT NOT NULL,
    pick_kind TEXT NOT NULL,
    pick_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (root, path)
  );
`);
// Per-pick options (how a show or podcast keeps itself up to date)
if (!db.query<{ name: string }, []>("PRAGMA table_info(picks)").all().some((c) => c.name === "options")) {
  db.exec("ALTER TABLE picks ADD COLUMN options TEXT");
}
// Uploads got categories (music, audiobook, podcast, video)
if (!db.query<{ name: string }, []>("PRAGMA table_info(uploads)").all().some((c) => c.name === "category")) {
  db.exec("ALTER TABLE uploads ADD COLUMN category TEXT NOT NULL DEFAULT 'music'");
}
// When each pick last changed, for merging lists between computers
if (!db.query<{ name: string }, []>("PRAGMA table_info(picks)").all().some((c) => c.name === "updated_at")) {
  db.exec("ALTER TABLE picks ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0; UPDATE picks SET updated_at = added_at;");
}

export const getMeta = (key: string) => db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value;
export const setMeta = (key: string, value: string | number) =>
  db.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, String(value)]);

// ---- Settings ----

export type LastfmLists = { top7: boolean; top30: boolean; top365: boolean; heavy: boolean; discovery: boolean; loved: boolean };
export type Settings = {
  // Older versions picked the iPod's folders by hand; players now describe themselves in nightly-sync.txt
  musicDir: string;
  playlistDir: string;
  pathStyle: "absolute" | "relative";
  mountRoot: string;
  devicePrefix: string;
  auto: boolean; // sync when a player is plugged in
  notify: boolean; // desktop notifications when a sync starts and ends
  convertWith: "server" | "computer"; // who converts songs the player can't play (uploads always use this computer)
  library: "" | "navidrome" | "jellyfin"; // with both set up, the one search and Most played use ("" = the first)
  podcastEpisodes: number; // newest episodes of each podcast to keep on the player
  showEpisodes: number; // episodes of each show to keep
  showOrder: "newest" | "unwatched"; // which ones: the newest aired, or your next unwatched
  rolling: boolean; // remove episodes this app copied once they drop out of that window
  adopt: boolean; // music found on a player that's in your library joins your list (so it's kept and synced)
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
  auto: true,
  notify: true,
  convertWith: "server",
  library: "",
  podcastEpisodes: 5,
  showEpisodes: 3,
  showOrder: "newest",
  rolling: true,
  adopt: true,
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
  ["auto", "notify", "allPlaylists", "lyrics", "scrobble", "cleanup"].forEach((k) => bool(k as keyof Settings));
  if (body.pathStyle === "absolute" || body.pathStyle === "relative") settings.pathStyle = body.pathStyle;
  if (body.convertWith === "server" || body.convertWith === "computer") settings.convertWith = body.convertWith;
  if (["", "navidrome", "jellyfin"].includes(body.library)) settings.library = body.library;
  if (body.showOrder === "newest" || body.showOrder === "unwatched") settings.showOrder = body.showOrder;
  if (typeof body.rolling === "boolean") settings.rolling = body.rolling;
  if (typeof body.adopt === "boolean") settings.adopt = body.adopt;
  for (const k of ["podcastEpisodes", "showEpisodes"] as const) {
    if (Number.isFinite(body[k])) settings[k] = Math.max(1, Math.min(50, Math.floor(body[k])));
  }
  if (typeof body.nightlyAt === "string" && /^(\d\d:\d\d)?$/.test(body.nightlyAt)) settings.nightlyAt = body.nightlyAt;
  if (Number.isFinite(body.topAlbums)) settings.topAlbums = Math.max(0, Math.min(500, Math.floor(body.topAlbums)));
  if (body.lastfm && typeof body.lastfm === "object") {
    for (const k of Object.keys(defaults.lastfm) as (keyof LastfmLists)[]) {
      if (typeof body.lastfm[k] === "boolean") settings.lastfm[k] = body.lastfm[k];
    }
  }
  const before = JSON.stringify(sharedRules());
  saveSettings();
  if (JSON.stringify(sharedRules()) !== before) setMeta("rulesAt", Date.now());
}

// What to sync travels with your players (state.ts); how this computer runs (notifications, nightly time,
// converting) stays here
export const sharedRules = () => ({
  topAlbums: settings.topAlbums, allPlaylists: settings.allPlaylists, lastfm: { ...settings.lastfm },
  podcastEpisodes: settings.podcastEpisodes, showEpisodes: settings.showEpisodes, showOrder: settings.showOrder, rolling: settings.rolling,
});
export function applyRules(r: any) {
  if (Number.isFinite(r?.topAlbums)) settings.topAlbums = Math.max(0, Math.min(500, Math.floor(r.topAlbums)));
  if (typeof r?.allPlaylists === "boolean") settings.allPlaylists = r.allPlaylists;
  for (const k of ["podcastEpisodes", "showEpisodes"] as const) if (Number.isFinite(r?.[k])) settings[k] = Math.max(1, Math.min(50, r[k]));
  if (r?.showOrder === "newest" || r?.showOrder === "unwatched") settings.showOrder = r.showOrder;
  if (typeof r?.rolling === "boolean") settings.rolling = r.rolling;
  if (r?.lastfm && typeof r.lastfm === "object") {
    for (const k of Object.keys(defaults.lastfm) as (keyof LastfmLists)[]) if (typeof r.lastfm[k] === "boolean") settings.lastfm[k] = r.lastfm[k];
  }
  saveSettings();
}

// ---- Picks: things you added to your list ----

export type Pick = {
  kind: "song" | "album" | "artist" | "playlist" | MediaKind;
  id: string;
  name: string;
  sub: string;
  art: string;
  song?: Song;
  withAlbums?: boolean;
  options?: Rolling;
};

// Only well-formed options are kept
export function cleanOptions(o: any): Rolling | undefined {
  if (!o || typeof o !== "object") return undefined;
  const out: Rolling = {};
  if (Number.isFinite(o.latest)) out.latest = Math.max(1, Math.min(50, Math.floor(o.latest)));
  if (o.order === "newest" || o.order === "unwatched") out.order = o.order;
  if (typeof o.rolling === "boolean") out.rolling = o.rolling;
  if (Array.isArray(o.folder)) out.folder = o.folder.map(String).filter(Boolean).slice(0, 4);
  return Object.keys(out).length ? out : undefined;
}

type PickRow = { kind: Pick["kind"]; id: string; name: string; sub: string; art: string; song: string | null; with_albums: number; options: string | null };
export const listPicks = (): Pick[] =>
  db.query<PickRow, []>("SELECT * FROM picks ORDER BY added_at, rowid").all().map((r) => ({
    kind: r.kind, id: r.id, name: r.name, sub: r.sub, art: r.art,
    ...(r.song && { song: JSON.parse(r.song) }),
    ...(r.kind === "playlist" && { withAlbums: !!r.with_albums }),
    ...(r.options && { options: JSON.parse(r.options) }),
  }));

export const countPicks = () => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM picks").get()!.n;

// Re-adding an existing pick updates it in place (e.g. a playlist's "with albums" choice)
const upsertPick = db.prepare(`
  INSERT INTO picks (kind, id, name, sub, art, song, with_albums, options, added_at, updated_at)
  VALUES ($kind, $id, $name, $sub, $art, $song, $withAlbums, $options, $addedAt, $updatedAt)
  ON CONFLICT(kind, id) DO UPDATE SET name = excluded.name, sub = excluded.sub, art = excluded.art,
    with_albums = excluded.with_albums, song = coalesce(excluded.song, picks.song), options = excluded.options, updated_at = excluded.updated_at
`);
// `at` lets a merge keep the time a change was made on another computer
export const savePick = (p: Pick, at = Date.now(), addedAt = at) => {
  upsertPick.run({
    kind: p.kind, id: p.id, name: p.name, sub: p.sub, art: p.art,
    song: p.song ? JSON.stringify(p.song) : null,
    withAlbums: p.withAlbums ? 1 : 0,
    options: p.options ? JSON.stringify(p.options) : null,
    addedAt, updatedAt: at,
  });
  db.run("DELETE FROM removed WHERE kind = ? AND id = ? AND at <= ?", [p.kind, p.id, at]);
};

export const deletePick = (kind: string, id: string, at = Date.now()) => {
  db.run("DELETE FROM picks WHERE kind = ? AND id = ?", [kind, id]);
  db.run("INSERT INTO removed (kind, id, at) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET at = max(at, excluded.at)", [kind, id, at]);
};

// Keeps a pick (and its place in your list) when the thing it points at gets a new id
export function movePick(kind: string, from: string, to: string, art: string) {
  db.run("UPDATE OR IGNORE picks SET id = ?, art = ?, updated_at = ? WHERE kind = ? AND id = ?", [to, art, Date.now(), kind, from]);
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
