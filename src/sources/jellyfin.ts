import { hostname } from "node:os";
import { albumKnown, rememberAlbum } from "../albums";
import { APP, env, VERSION } from "../env";
import { artistKeys, baseTitle, norm, sameAlbum, sameTitle } from "../keys";
import { failForGood, type Card, type Convert, type Lyrics, type Song, type Source } from "./types";

// Jellyfin 10.9+. Every id we hand out is "jf:<item id>" so it can sit next to Navidrome's and uploads' ids.

const jf = (id: string) => `jf:${id}`;
const raw = (id: string) => id.replace(/^jf:/, "");
const FIELDS = "Fields=MediaSources,Path,ParentId,ChildCount";

// ---- Auth ----

const device = hostname() || "server";
const deviceId = Bun.hash(`${APP}|${device}`).toString(16);
const authHeader = (token = "") =>
  `MediaBrowser Client="${APP}", Device="${device}", DeviceId="${deviceId}", Version="${VERSION}"${token ? `, Token="${token}"` : ""}`;

let session: Promise<{ token: string; userId: string }> | null = null;

async function login() {
  if (env.jellyfinApiKey) {
    // API keys aren't tied to a user, so act as JELLYFIN_USER
    const res = await fetch(`${env.jellyfinUrl}/Users`, { headers: { authorization: authHeader(env.jellyfinApiKey) } });
    if (!res.ok) throw new Error(`Jellyfin rejected the API key (${res.status})`);
    const user = ((await res.json()) as any[]).find((u) => u.Name.toLowerCase() === env.jellyfinUser.toLowerCase());
    if (!user) throw new Error(`Jellyfin has no user named ${env.jellyfinUser}`);
    return { token: env.jellyfinApiKey, userId: user.Id as string };
  }
  const res = await fetch(`${env.jellyfinUrl}/Users/AuthenticateByName`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: authHeader() },
    body: JSON.stringify({ Username: env.jellyfinUser, Pw: env.jellyfinPassword }),
  });
  if (!res.ok) throw new Error(`Jellyfin login failed (${res.status})`);
  const j: any = await res.json();
  return { token: j.AccessToken as string, userId: j.User.Id as string };
}

const auth = () => (session ??= login().catch((e) => ((session = null), Promise.reject(e))));

// `path` may use {user} for the user id. Sessions can be revoked from Jellyfin's dashboard, so log in again once on a 401.
async function req(path: string, init: RequestInit = {}, retried = false): Promise<Response> {
  const { token, userId } = await auth();
  const res = await fetch(`${env.jellyfinUrl}${path.replaceAll("{user}", userId)}`, {
    ...init,
    headers: { ...init.headers, authorization: authHeader(token) },
  });
  if (res.status === 401 && !retried) {
    session = null;
    return req(path, init, true);
  }
  return res;
}

async function api(path: string): Promise<any> {
  const res = await req(path);
  if (!res.ok) throw new Error(`Jellyfin returned ${res.status}`);
  return res.json();
}

const items = async (query: string): Promise<any[]> => (await api(`/Items?userId={user}&enableUserData=true&${query}`)).Items ?? [];

// ---- Songs ----

// Prefer the file's own extension; Jellyfin's container names are ffmpeg's ("mpeg", "mov,mp4,m4a,…")
function suffixOf(s: any) {
  const ext = s.Path?.match(/\.(\w+)$/)?.[1] ?? s.MediaSources?.[0]?.Container ?? s.Container ?? "";
  const c = ext.toLowerCase().split(",")[0];
  return c === "mpeg" ? "mp3" : c === "mov" || c === "mp4" ? "m4a" : c;
}

function slim(s: any): Song {
  const bitrate = s.MediaSources?.[0]?.Bitrate;
  return {
    id: jf(s.Id),
    source: "jellyfin",
    title: s.Name ?? "",
    artist: s.Artists?.length ? s.Artists.join(", ") : (s.AlbumArtist ?? ""),
    albumArtist: s.AlbumArtist ?? s.Artists?.[0] ?? "",
    album: s.Album ?? "",
    albumId: s.AlbumId ? jf(s.AlbumId) : "",
    trackNumber: s.IndexNumber || 0,
    discNumber: s.ParentIndexNumber || 1,
    suffix: suffixOf(s),
    playCount: s.UserData?.PlayCount || 0,
    duration: s.RunTimeTicks ? s.RunTimeTicks / 1e7 : undefined,
    bitRate: bitrate ? Math.round(bitrate / 1000) : undefined,
    year: s.ProductionYear,
  };
}

const songs = async (query: string) => (await items(`IncludeItemTypes=Audio&Recursive=true&${FIELDS}&${query}`)).map(slim);

// FLAC beats everything, then higher bitrate
const quality = (s: Song) => (s.suffix === "flac" ? 100_000 : 0) + (s.bitRate ?? 0);

const songCache = new Map<string, Song | null>();
async function getSong(id: string) {
  if (!songCache.has(id)) {
    const [s] = await items(`ids=${raw(id)}&${FIELDS}`).catch(() => []);
    songCache.set(id, s?.Type === "Audio" ? slim(s) : null);
  }
  return songCache.get(id)!;
}

// ---- Albums and artists ----

// Jellyfin has no release-type tags we can rely on, so a single is a one-track album
const remember = (a: any) => a.ChildCount != null && rememberAlbum(jf(a.Id), a.ChildCount <= 1);

const albumCard = (a: any, plays?: number): Card => ({
  kind: "album", id: jf(a.Id), name: a.Name, art: jf(a.Id), plays,
  sub: `${a.AlbumArtist ?? ""}${a.ProductionYear ? `, ${a.ProductionYear}` : ""}`,
});

async function ensureAlbums(ids: string[]) {
  const missing = [...new Set(ids)].filter((id) => id && !albumKnown(id)).map(raw);
  for (let i = 0; i < missing.length; i += 50) {
    (await items(`ids=${missing.slice(i, i + 50).join(",")}&Fields=ChildCount`)).forEach(remember);
  }
}

// How many albums each artist has as album artist; features alone would add nothing when picked
async function albumCounts(artistIds: string[]) {
  const counts = new Map<string, number>();
  if (!artistIds.length) return counts;
  for (const a of await items(`IncludeItemTypes=MusicAlbum&Recursive=true&Fields=ChildCount&AlbumArtistIds=${artistIds.join(",")}`)) {
    remember(a);
    for (const ar of a.AlbumArtists ?? []) counts.set(ar.Id, (counts.get(ar.Id) ?? 0) + 1);
  }
  return counts;
}

async function artistCards(artists: { id: string; name: string; plays?: number }[]): Promise<Card[]> {
  const counts = await albumCounts(artists.map((a) => a.id));
  return artists
    .filter((a) => counts.get(a.id))
    .map((a) => {
      const n = counts.get(a.id)!;
      return { kind: "artist" as const, id: jf(a.id), name: a.name, art: jf(a.id), plays: a.plays, sub: `${n} ${n === 1 ? "album" : "albums"}` };
    });
}

const albumSongs = (id: string) => songs(`ParentId=${raw(id)}&SortBy=ParentIndexNumber,IndexNumber,SortName`);

// An artist's own releases, not every album they feature on
async function artistAlbumIds(id: string): Promise<string[]> {
  let albums = await items(`IncludeItemTypes=MusicAlbum&Recursive=true&Fields=ChildCount&AlbumArtistIds=${raw(id)}`);
  if (!albums.length) albums = await items(`IncludeItemTypes=MusicAlbum&Recursive=true&Fields=ChildCount&ArtistIds=${raw(id)}`);
  albums.forEach(remember);
  return albums.map((a) => jf(a.Id));
}

// ---- Most played ----

const topCache = new Map<string, { at: number; data: any[] }>();
async function cached<T>(key: string, load: () => Promise<T[]>): Promise<T[]> {
  const hit = topCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.data;
  const data = await load();
  topCache.set(key, { at: Date.now(), data });
  return data;
}

const TOP_COUNT = 100;
const byPlays = `SortBy=PlayCount,SortName&SortOrder=Descending,Ascending&Limit=${TOP_COUNT}`;

// Raw items, since deriving top albums and artists needs ids the Song type doesn't carry
const topItems = () =>
  cached("items", async () => (await items(`IncludeItemTypes=Audio&Recursive=true&${FIELDS}&${byPlays}`)).filter((s) => s.UserData?.PlayCount > 0));

const topSongs = () => cached("songs", async () => (await topItems()).map(slim));

// Sum song plays per key, most played first (Jellyfin rarely counts plays on albums and artists themselves)
function tally(songs: any[], key: (s: any) => { id: string; name: string } | undefined) {
  const sums = new Map<string, { id: string; name: string; plays: number }>();
  for (const s of songs) {
    const k = key(s);
    if (!k?.id) continue;
    const e = sums.get(k.id) ?? { ...k, plays: 0 };
    e.plays += s.UserData.PlayCount;
    sums.set(k.id, e);
  }
  return [...sums.values()].sort((a, b) => b.plays - a.plays).slice(0, TOP_COUNT);
}

const topAlbums = () =>
  cached("albums", async () => {
    const albums = await items(`IncludeItemTypes=MusicAlbum&Recursive=true&Fields=ChildCount&${byPlays}`);
    albums.forEach(remember);
    const played = albums.filter((a) => a.UserData?.PlayCount > 0);
    if (played.length) return played.map((a) => albumCard(a, a.UserData.PlayCount));
    const sums = tally(await topItems(), (s) => ({ id: s.AlbumId, name: s.Album }));
    if (!sums.length) return []; // an empty ids= would list everything
    const info = new Map((await items(`ids=${sums.map((a) => a.id).join(",")}&Fields=ChildCount`)).map((a) => [a.Id, a]));
    info.forEach(remember);
    return sums.map((a) => albumCard(info.get(a.id) ?? { Id: a.id, Name: a.name }, a.plays));
  });

const topArtists = () =>
  cached("artists", async () => {
    const all = (await api(`/Artists/AlbumArtists?userId={user}&enableUserData=true&${byPlays}`)).Items ?? [];
    const played = all.filter((a: any) => a.UserData?.PlayCount > 0).map((a: any) => ({ id: a.Id, name: a.Name, plays: a.UserData.PlayCount }));
    return artistCards(played.length ? played : tally(await topItems(), (s) => s.AlbumArtists?.[0] && { id: s.AlbumArtists[0].Id, name: s.AlbumArtists[0].Name }));
  });

// ---- Search ----

async function search(q: string) {
  const term = `searchTerm=${encodeURIComponent(q)}`;
  const [found, albums, songsFound] = await Promise.all([
    api(`/Artists/AlbumArtists?userId={user}&${term}&Limit=40`).then((r) => r.Items ?? []),
    items(`IncludeItemTypes=MusicAlbum&Recursive=true&Fields=ChildCount&${term}&Limit=12`),
    songs(`${term}&Limit=50`),
  ]);
  albums.forEach(remember);
  // Search ranks "Drake, Lil Baby" next to "Drake"; prefer exact names, then artists with more albums
  const cards = await artistCards(found.map((a: any) => ({ id: a.Id, name: a.Name })));
  const exact = (c: Card) => (c.name.toLowerCase() === q.toLowerCase() ? 1 : 0);
  const count = (c: Card) => parseInt(c.sub) || 0;
  const artists = cards.sort((a, b) => exact(b) - exact(a) || count(b) - count(a)).slice(0, 6);
  return { artists, albums: albums.map((a) => albumCard(a)), songs: songsFound };
}

// Best library copy of a recording (used for Last.fm and iPod scrobbles); same rules as navidrome.ts:
//  1. same title by the same artist (any credited artist counts)
//  2. same title and the same length to within 2s
//  3. same title including its "feat." credit, or an album named after the artist
async function findSong(artist: string, title: string, duration?: number): Promise<Song | null> {
  // Searches choke on symbols ("Ni**as In Paris"), so fall back to simpler queries
  const queries = [title, baseTitle(title), baseTitle(title).replace(/\S*[^\p{L}\p{N}\s'’]\S*/gu, " ").trim()];
  const found = new Map<string, Song>();
  for (const q of new Set(queries.filter(Boolean))) {
    for (const s of await songs(`searchTerm=${encodeURIComponent(q)}&Limit=25`)) found.set(s.id, s);
    if ([...found.values()].some((s) => sameTitle(title, s.title))) break;
  }
  const pool = [...found.values()].filter((s) => sameTitle(title, s.title));
  const best = (xs: Song[]) => xs.sort((a, b) => quality(b) - quality(a))[0] ?? null;

  // Last.fm's lengths are often off, so length only ever adds matches, never rejects one
  const wanted = artistKeys(artist);
  const byArtist = pool.filter((s) => [...artistKeys(s.artist), ...artistKeys(s.albumArtist)].some((k) => wanted.has(k)));
  const byLength = duration ? pool.filter((s) => s.duration && Math.abs(s.duration - duration) <= 2) : [];
  const byCredit = pool.filter(
    (s) => (baseTitle(title) !== title && norm(s.title) === norm(title)) || (norm(artist) && norm(s.album).includes(norm(artist))),
  );
  return best(byArtist) ?? best(byLength) ?? best(byCredit);
}

// ---- Lyrics and scrobbles ----

async function lyrics(id: string): Promise<Lyrics | null> {
  const res = await req(`/Audio/${raw(id)}/Lyrics`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Jellyfin returned ${res.status}`);
  const all: any[] = ((await res.json()) as any).Lyrics ?? [];
  if (!all.length) return null;
  const synced = all.some((l) => l.Start != null);
  // Start is in ticks (100ns)
  return { synced, lines: all.map((l) => ({ value: l.Text ?? "", ...(synced && l.Start != null ? { start: Math.round(l.Start / 1e4) } : {}) })) };
}

async function scrobble(id: string, playedAtMs: number) {
  const res = await req(`/UserPlayedItems/${raw(id)}?userId={user}&datePlayed=${new Date(playedAtMs).toISOString()}`, { method: "POST" });
  if (!res.ok) throw new Error(`Jellyfin scrobble failed (${res.status})`);
}

// ---- Files and art ----

// Container and codec for Jellyfin's progressive (non-HLS) transcode
const FORMATS: Record<Convert["format"], [container: string, codec: string]> = {
  mp3: ["mp3", "mp3"],
  m4a: ["m4a", "aac"],
  ogg: ["ogg", "vorbis"],
  opus: ["ogg", "opus"],
  flac: ["flac", "flac"],
};

function checkAudio(res: Response, what: string) {
  if (res.status >= 400 && res.status < 500) throw failForGood(`Jellyfin refused ${what} (${res.status})`);
  if (!res.ok) throw new Error(`Jellyfin returned ${res.status} for ${what}`);
  // An error page with a 200 must not end up on the player as a song
  if (/json|xml|html|text\//.test(res.headers.get("content-type") ?? "")) throw new Error(`Jellyfin sent an error instead of ${what}`);
  return res;
}

async function audio(song: Song, convert?: Convert): Promise<Response> {
  const id = raw(song.id);
  if (convert) {
    const [container, codec] = FORMATS[convert.format];
    const q = `static=false&audioCodec=${codec}&audioBitRate=${convert.bitrate * 1000}&audioChannels=2`;
    return checkAudio(await req(`/Audio/${id}/stream.${container}?${q}`), song.title);
  }
  // Download needs the user's download permission; a static stream is the same bytes without it
  let res = await req(`/Items/${id}/Download`);
  if (res.status === 403 || res.status === 404) res = await req(`/Audio/${id}/stream?static=true`);
  return checkAudio(res, song.title);
}

async function findAlbum(albumArtist: string, album: string): Promise<Card | null> {
  const found = await items(`IncludeItemTypes=MusicAlbum&Recursive=true&Fields=ChildCount&searchTerm=${encodeURIComponent(album)}&Limit=40`);
  const a = found.find((a) => sameAlbum(albumArtist, album, a.AlbumArtist ?? (a.AlbumArtists ?? []).map((x: any) => x.Name).join(", "), a.Name ?? ""));
  if (a) remember(a);
  return a ? albumCard(a) : null;
}

const art = (id: string, size: number) =>
  req(`/Items/${raw(id)}/Images/Primary?maxWidth=${size}&maxHeight=${size}&quality=90&format=Jpg`);

export const jellyfin: Source = {
  key: "jellyfin",
  label: "Jellyfin",
  owns: (id) => id.startsWith("jf:"),
  getSong,
  albumSongs,
  artistAlbumIds,
  ensureAlbums,
  listPlaylists: async () =>
    (await items("IncludeItemTypes=Playlist&Recursive=true&Fields=ChildCount&SortBy=SortName")).map((p) => ({
      id: jf(p.Id), name: p.Name, songCount: p.ChildCount ?? 0, art: jf(p.Id),
    })),
  playlistSongs: async (id) => {
    const res = await req(`/Playlists/${raw(id)}/Items?userId={user}&enableUserData=true&${FIELDS}`);
    if (!res.ok) throw new Error(res.status === 404 ? "Playlist not found" : `Jellyfin returned ${res.status}`);
    return (((await res.json()) as any).Items ?? []).filter((s: any) => s.Type === "Audio").map(slim);
  },
  topSongs,
  topAlbums,
  topArtists,
  search,
  findSong,
  findAlbum,
  lyrics,
  scrobble,
  audio,
  art,
  albumArt: (song) => song.albumId || song.id,
  canConvert: true,
};

// Shared with the video side (jellyfin-video.ts): same login, same item queries
export { art as jfArt, auth as jfAuth, items as jfItems, req as jfReq };
