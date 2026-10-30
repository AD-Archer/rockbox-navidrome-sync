import { db } from "./db";
import { env } from "./env";
import { artistKeys, baseTitle, norm, sameTitle } from "./keys";

// The native API (JWT) gives us play-count sorting and filters; the Subsonic API serves files, art, search,
// lyrics and scrobbles.

export type Song = {
  id: string;
  title: string;
  artist: string;
  albumArtist: string;
  album: string;
  albumId: string;
  trackNumber: number;
  discNumber: number;
  suffix: string;
  playCount: number;
  duration?: number;
  bitRate?: number;
};

export function slim(s: any): Song {
  return {
    id: s.id,
    title: s.title,
    artist: s.artist,
    albumArtist: s.albumArtist,
    album: s.album,
    albumId: s.albumId,
    trackNumber: s.trackNumber,
    discNumber: s.discNumber,
    suffix: s.suffix,
    playCount: s.playCount ?? 0,
    duration: s.duration,
    bitRate: s.bitRate,
  };
}

// FLAC beats everything, then higher bitrate
export const quality = (s: Song) => (s.suffix === "flac" ? 100_000 : 0) + (s.bitRate ?? 0);

let session: { token: string; subsonic: string; at: number } | null = null;

export async function auth() {
  if (session && Date.now() - session.at < 60 * 60 * 1000) return session;
  const res = await fetch(`${env.navidromeUrl}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: env.user, password: env.password }),
  });
  if (!res.ok) throw new Error(`Navidrome login failed (${res.status})`);
  const j: any = await res.json();
  const subsonic = new URLSearchParams({ u: env.user, t: j.subsonicToken, s: j.subsonicSalt, v: "1.16.1", c: "rockbox-navidrome-sync" });
  session = { token: j.token, subsonic: subsonic.toString(), at: Date.now() };
  return session;
}

export async function nd(path: string): Promise<any> {
  const { token } = await auth();
  const res = await fetch(`${env.navidromeUrl}${path}`, { headers: { "x-nd-authorization": `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Navidrome returned ${res.status}`);
  return res.json();
}

export async function subsonic(method: string, params = ""): Promise<any> {
  const { subsonic } = await auth();
  const j: any = await (await fetch(`${env.navidromeUrl}/rest/${method}?${params}&f=json&${subsonic}`)).json();
  const r = j["subsonic-response"];
  if (r?.status !== "ok") throw new Error(r?.error?.message ?? `${method} failed`);
  return r;
}

export async function rest(method: string, params: string) {
  const { subsonic } = await auth();
  return fetch(`${env.navidromeUrl}/rest/${method}?${params}&${subsonic}`);
}

export const songs = async (query: string, sort = "_sort=play_count&_order=DESC"): Promise<Song[]> =>
  ((await nd(`/api/song?${sort}&${query}`)) as any[]).map(slim);

const songCache = new Map<string, Song | null>();
export async function getSong(id: string) {
  if (!songCache.has(id)) songCache.set(id, await nd(`/api/song/${id}`).then(slim, () => null));
  return songCache.get(id)!;
}

// ---- Albums ----

// One-track releases and releases tagged as singles go in <Artist>/Singles
const albumInfo = new Map<string, { single: boolean }>(
  db.query<{ id: string; single: number }, []>("SELECT id, single FROM albums").all().map((r) => [r.id, { single: !!r.single }]),
);
const saveAlbum = db.prepare("INSERT OR REPLACE INTO albums (id, single) VALUES ($id, $single)");
export function rememberAlbum(a: any) {
  const single = a.songCount <= 1 || !!a.tags?.releasetype?.some((t: string) => /single/i.test(t));
  albumInfo.set(a.id, { single });
  saveAlbum.run({ id: a.id, single: single ? 1 : 0 });
}
export const isSingle = (albumId: string) => albumInfo.get(albumId)?.single ?? false;

export async function ensureAlbums(ids: string[]) {
  const missing = [...new Set(ids)].filter((id) => id && !albumInfo.has(id));
  for (let i = 0; i < missing.length; i += 8) {
    await Promise.all(missing.slice(i, i + 8).map(async (id) => rememberAlbum(await nd(`/api/album/${id}`))));
  }
}

export const albumSongs = (id: string) => songs(`album_id=${id}&_start=0&_end=1000`, "_sort=album&_order=ASC");

// An artist's own releases, not every album they feature on
export async function artistAlbumIds(id: string): Promise<string[]> {
  const albums: any[] = await nd(`/api/album?artist_id=${id}&_start=0&_end=500`);
  albums.forEach(rememberAlbum);
  const own = albums.filter((a) => a.albumArtistId === id);
  return (own.length ? own : albums).map((a) => a.id);
}

// ---- Playlists ----

export const listPlaylists = async (): Promise<any[]> => nd("/api/playlist?_start=0&_end=500&_sort=name&_order=ASC");

export async function playlistSongs(id: string): Promise<Song[]> {
  const tracks: any[] = await nd(`/api/playlist/${id}/tracks?_start=0&_end=10000`);
  return tracks.map((t) => slim({ ...t, id: t.mediaFileId }));
}

// ---- Most played (for picking from in the UI) ----

const topCache = new Map<string, { at: number; data: any[] }>();
async function cached<T>(key: string, load: () => Promise<T[]>): Promise<T[]> {
  const hit = topCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.data;
  const data = await load();
  topCache.set(key, { at: Date.now(), data });
  return data;
}

const TOP_COUNT = 100;

export const topSongs = () =>
  cached("songs", async () => (await songs(`_start=0&_end=${TOP_COUNT}`)).filter((s) => s.playCount > 0));

export const topAlbums = () =>
  cached("albums", async () => {
    const albums: any[] = await nd(`/api/album?_sort=play_count&_order=DESC&_start=0&_end=${Math.max(TOP_COUNT, 500)}`);
    albums.forEach(rememberAlbum);
    return albums.filter((a) => a.playCount > 0).map((a) => ({
      kind: "album" as const, id: a.id, name: a.name, art: a.id, plays: a.playCount,
      sub: `${a.albumArtist}${a.maxYear ? `, ${a.maxYear}` : ""}`,
    }));
  });

export const topArtists = () =>
  cached("artists", async () => {
    const artists: any[] = await nd(`/api/artist?_sort=play_count&_order=DESC&_start=0&_end=${TOP_COUNT}`);
    // Only artists with albums of their own; features alone would add nothing when picked
    return artists.filter((a) => a.playCount > 0 && a.stats?.albumartist?.albumCount).map((a) => {
      const n = a.stats.albumartist.albumCount;
      return { kind: "artist" as const, id: a.id, name: a.name, art: `ar-${a.id}`, plays: a.playCount, sub: `${n} ${n === 1 ? "album" : "albums"}` };
    });
  });

// ---- Search ----

export async function search(q: string) {
  const [res, found] = await Promise.all([
    subsonic("search3", `query=${encodeURIComponent(q)}&artistCount=40&albumCount=12&songCount=0`),
    songs(`_start=0&_end=50&title=${encodeURIComponent(q)}`),
  ]);
  const r = res.searchResult3 ?? {};
  // Navidrome ranks "Drake, Lil Baby" above "Drake"; prefer exact names, then artists with real albums
  const exact = (a: any) => (a.name.toLowerCase() === q.toLowerCase() ? 1 : 0);
  const artists = (r.artist ?? [])
    .filter((a: any) => a.albumCount > 0)
    .sort((a: any, b: any) => exact(b) - exact(a) || b.albumCount - a.albumCount)
    .slice(0, 6)
    .map((a: any) => ({
      kind: "artist" as const, id: a.id, name: a.name, art: `ar-${a.id}`,
      sub: `${a.albumCount} ${a.albumCount === 1 ? "album" : "albums"}`,
    }));
  const albums = (r.album ?? []).map((a: any) => ({
    kind: "album" as const, id: a.id, name: a.name, art: a.id,
    sub: `${a.artist}${a.year ? `, ${a.year}` : ""}`,
  }));
  return { artists, albums, songs: found };
}

// Best library copy of a recording (used for Last.fm and iPod scrobbles). Tried in order:
//  1. same title by the same artist (any credited artist counts)
//  2. same title and the same length to within 2s: catches "Kanye West" vs "Ye", or a cast album
//     credited to the singers where Last.fm says the show
//  3. same title including its "feat." credit, or an album named after the artist
export async function findSong(artist: string, title: string, duration?: number): Promise<Song | null> {
  // Navidrome's search chokes on symbols ("Ni**as In Paris"), so fall back to simpler queries
  const queries = [title, baseTitle(title), baseTitle(title).replace(/\S*[^\p{L}\p{N}\s'’]\S*/gu, " ").trim()];
  const found = new Map<string, Song>();
  for (const q of new Set(queries.filter(Boolean))) {
    for (const s of await songs(`_start=0&_end=25&title=${encodeURIComponent(q)}`)) found.set(s.id, s);
    if ([...found.values()].some((s) => sameTitle(title, s.title))) break;
  }
  const pool = [...found.values()].filter((s) => sameTitle(title, s.title));
  const best = (xs: Song[]) => xs.sort((a, b) => quality(b) - quality(a))[0] ?? null;

  // Last.fm's lengths are often off (226s for a 174s song), so length only ever adds matches, never rejects one
  const wanted = artistKeys(artist);
  const byArtist = pool.filter((s) => [...artistKeys(s.artist), ...artistKeys(s.albumArtist)].some((k) => wanted.has(k)));
  const byLength = duration ? pool.filter((s) => s.duration && Math.abs(s.duration - duration) <= 2) : [];
  const byCredit = pool.filter(
    (s) => (baseTitle(title) !== title && norm(s.title) === norm(title)) || (norm(artist) && norm(s.album).includes(norm(artist))),
  );
  return best(byArtist) ?? best(byLength) ?? best(byCredit);
}

// ---- Lyrics and scrobbles ----

export async function lyrics(id: string): Promise<{ synced: boolean; lines: { start?: number; value: string }[] } | null> {
  const r = await subsonic("getLyricsBySongId", `id=${id}`);
  const all: any[] = r.lyricsList?.structuredLyrics ?? [];
  const best = all.find((l) => l.synced) ?? all[0];
  return best?.line?.length ? { synced: !!best.synced, lines: best.line } : null;
}

export const scrobble = (id: string, playedAtMs: number) =>
  subsonic("scrobble", `id=${id}&time=${playedAtMs}&submission=true`);
