import { existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { extname, join } from "node:path";
import { parseFile } from "music-metadata";
import { rememberAlbum } from "../albums";
import { db, deletePick, savePick } from "../db";
import { env } from "../env";
import { albumKey, sameTitle, artistKeys } from "../keys";
import type { MediaFile, MediaKind, MediaSource, Shelf } from "./media";
import type { Source, Song } from "./types";

// Files you drop into the app. They're kept on this machine (DATA_DIR/uploads) and copied to every
// player like any other song on your list; anything a player can't play is converted with ffmpeg.

const AUDIO = /\.(flac|mp3|m4a|m4b|aac|alac|ogg|oga|opus|wav|aiff?|wma|ape|wv|mpc)$/i;
const VIDEO = /\.(mp4|m4v|mkv|avi|mov|webm|mpe?g|mpv|wmv|ts|flv|3gp)$/i;

export type Category = "music" | "audiobook" | "podcast" | "video";
const KIND: Record<Exclude<Category, "music">, MediaKind> = { audiobook: "book", podcast: "podcast", video: "video" };
// No category given: videos by extension, .m4b is an audiobook, the rest is music
export const guessCategory = (name: string): Category => (VIDEO.test(name) ? "video" : /\.m4b$/i.test(name) ? "audiobook" : "music");

type Row = { id: string; path: string; name: string; song: string; added_at: number; category: Category };
const rows = () => db.query<Row, []>("SELECT * FROM uploads ORDER BY added_at DESC").all();
const row = (id: string) => db.query<Row, [string]>("SELECT * FROM uploads WHERE id = ?").get(id);
const pathOf = (id: string) => row(id)?.path;

export const listUploads = () =>
  rows().map((r) => ({
    ...(JSON.parse(r.song) as Song), name: r.name, category: r.category, addedAt: r.added_at, size: existsSync(r.path) ? statSync(r.path).size : 0,
  }));

// Save an upload, read its tags and put it on your list
export async function addUpload(name: string, body: ReadableStream<Uint8Array>, category: Category = guessCategory(name)) {
  if (!AUDIO.test(name) && !VIDEO.test(name)) throw new Error(`${name} isn't an audio or video file`);
  if (VIDEO.test(name) && category !== "video") category = "video";
  mkdirSync(env.uploadsDir, { recursive: true });
  const tmp = join(env.uploadsDir, `.incoming-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  // Streamed to disk chunk by chunk, so a big file is never held in memory whole
  const out = Bun.file(tmp).writer();
  for await (const chunk of body) out.write(chunk);
  await out.end();
  try {
    // Tags are a bonus for videos (music-metadata doesn't read every container)
    const meta = await parseFile(tmp, { skipCovers: true }).catch((e) => {
      if (category === "video") return { common: { track: {}, disk: {} } as any, format: {} as any };
      throw e;
    });
    const t = meta.common;
    const suffix = extname(name).slice(1).toLowerCase();
    const title = t.title || name.replace(/\.[^.]+$/, "").replace(/^\d+(-\d+)?[\s.-]+/, "");
    const artist = t.artist || t.albumartist || (category === "music" ? "Unknown" : "");
    const albumArtist = t.albumartist || artist;
    const size = statSync(tmp).size;
    const id = `file:${Bun.hash(`${artist}|${t.album}|${title}|${size}`).toString(36)}`;
    const albumId = t.album ? `file:album:${Bun.hash(albumKey(albumArtist, t.album)).toString(36)}` : `file:single:${id.slice(5)}`;
    rememberAlbum(albumId, !t.album);
    const song: Song = {
      id, source: "local", title, artist, albumArtist, album: t.album || "", albumId,
      trackNumber: t.track.no ?? 0, discNumber: t.disk.no ?? 1, suffix, playCount: 0,
      duration: meta.format.duration, bitRate: meta.format.bitrate ? Math.round(meta.format.bitrate / 1000) : undefined,
      year: t.year,
    };
    const path = join(env.uploadsDir, `${id.slice(5)}.${suffix}`);
    renameSync(tmp, path);
    db.run("INSERT OR REPLACE INTO uploads (id, path, name, song, added_at, category) VALUES (?, ?, ?, ?, ?, ?)", [
      id, path, name, JSON.stringify(song), Date.now(), category,
    ]);
    if (category === "music") savePick({ kind: "song", id, name: title, sub: artist, art: id, song });
    else savePick({ kind: KIND[category], id, name: title, sub: category === "video" ? "Your video" : artist, art: id });
    return song;
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw new Error(`Couldn't read ${name}: ${(e as Error).message}`);
  }
}

// Forget an upload (copies already on players stay there, like everything else)
export function removeUpload(id: string) {
  const r = row(id);
  if (r && existsSync(r.path)) unlinkSync(r.path);
  db.run("DELETE FROM uploads WHERE id = ?", [id]);
  for (const kind of ["song", "book", "podcast", "video"]) deletePick(kind, id);
}

const songs = () => rows().filter((r) => r.category === "music").map((r) => JSON.parse(r.song) as Song);
const getSong = async (id: string) => {
  const r = row(id);
  return r && existsSync(r.path) ? (JSON.parse(r.song) as Song) : null;
};

// Embedded cover art, read on demand
async function art(id: string) {
  const file = id.startsWith("file:album:")
    ? songs().filter((s) => s.albumId === id).map((s) => pathOf(s.id)).find(Boolean)
    : pathOf(id.replace(/^file:single:/, "file:")); // a single's "album" is the song itself
  if (!file || !existsSync(file)) return new Response(null, { status: 404 });
  const pic = (await parseFile(file).catch(() => null))?.common.picture?.[0];
  return pic ? new Response(Buffer.from(pic.data), { headers: { "content-type": pic.format } }) : new Response(null, { status: 404 });
}

export const local: Source = {
  key: "local",
  label: "Your files",
  owns: (id) => id.startsWith("file:"),
  getSong,
  albumSongs: async (albumId) => songs().filter((s) => s.albumId === albumId).sort((a, b) => a.discNumber - b.discNumber || a.trackNumber - b.trackNumber),
  artistAlbumIds: async () => [],
  ensureAlbums: async () => {},
  listPlaylists: async () => [],
  playlistSongs: async () => [],
  topSongs: async () => [],
  topAlbums: async () => [],
  topArtists: async () => [],
  search: async (q) => {
    const n = q.toLowerCase();
    return { artists: [], albums: [], songs: songs().filter((s) => `${s.artist} ${s.title} ${s.album}`.toLowerCase().includes(n)) };
  },
  findSong: async (artist, title) => {
    const want = artistKeys(artist);
    return songs().find((s) => sameTitle(title, s.title) && [...artistKeys(s.artist)].some((k) => want.has(k))) ?? null;
  },
  findAlbum: async () => null,
  lyrics: async () => null,
  scrobble: async () => {},
  audio: async (s) => {
    const p = pathOf(s.id);
    if (!p || !existsSync(p)) throw Object.assign(new Error("The uploaded file is gone"), { retry: false });
    return new Response(Bun.file(p));
  },
  art: (id) => art(id),
  albumArt: (s) => s.id,
  canConvert: false,
};

export const uploadPath = pathOf;

// Audiobooks, podcasts and videos you dropped in
const SHELF: Record<Shelf, Category> = { book: "audiobook", podcast: "podcast", movie: "video", series: "video" };
const mediaCard = (r: Row) => {
  const s = JSON.parse(r.song) as Song;
  return { kind: KIND[r.category as Exclude<Category, "music">], id: r.id, name: s.title, sub: s.artist || "Your file", art: r.id };
};
export const localMedia: MediaSource = {
  key: "local",
  label: "Your files",
  shelves: ["book", "podcast", "movie"],
  owns: (id) => id.startsWith("file:"),
  browse: async (shelf) => (shelf === "series" ? [] : rows().filter((r) => r.category === SHELF[shelf]).map(mediaCard)),
  search: async (shelf, q) => (await localMedia.browse(shelf)).filter((c) => `${c.name} ${c.sub}`.toLowerCase().includes(q.toLowerCase())),
  files: async (pick) => {
    const r = row(pick.id);
    if (!r || !existsSync(r.path)) return [];
    const s = JSON.parse(r.song) as Song;
    const file: MediaFile = {
      id: r.id,
      folder: r.category === "video" ? ["Your videos"] : [s.artist || "Your files", ...(s.album ? [s.album] : [])],
      name: s.title, suffix: s.suffix, type: r.category === "video" ? "video" : "audio",
      input: async () => ({ url: r.path }),
    };
    return [file];
  },
  art: (id) => art(id),
};
