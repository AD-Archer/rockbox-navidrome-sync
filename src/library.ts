import { settings } from "./db";
import { hasJellyfin, hasNavidrome } from "./env";
import { jellyfin } from "./sources/jellyfin";
import { local } from "./sources/local";
import { navidrome } from "./sources/navidrome";
import type { Card, Song, Source } from "./sources/types";

// Every configured music library behind one set of functions. Each id names its library (see
// sources/types.ts), so a list can mix Navidrome, Jellyfin and uploaded songs.

// Every configured music server; songs on your list sync from whichever one they came from
const configured: Source[] = [...(hasNavidrome ? [navidrome] : []), ...(hasJellyfin ? [jellyfin] : [])];
const all: Source[] = [...configured, local];

// With both set up, browsing uses one at a time (Settings › Library): showing both lists the same music twice
const browsing = () => [configured.find((s) => s.key === settings.library) ?? configured[0]].filter(Boolean) as Source[];
export const libraries = () => ({ available: configured.map((s) => s.label), active: browsing()[0]?.label ?? "" });

export function sourceOf(id: string): Source {
  const s = [local, jellyfin, navidrome].find((x) => x.owns(id))!;
  if (!all.includes(s)) throw new Error(`${s.label} isn't set up in .env`);
  return s;
}
export const sourceOfSong = (s: Song) => sourceOf(s.id);

// FLAC beats everything, then higher bitrate
export const quality = (s: Song) => (s.suffix === "flac" ? 100_000 : 0) + (s.bitRate ?? 0);

// Ask every server, keep what answers; one being down doesn't take the others with it
async function each<T>(fn: (s: Source) => Promise<T>): Promise<T[]> {
  const results = await Promise.allSettled(browsing().map(fn));
  const ok = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (!ok.length && results.length) throw (results[0] as PromiseRejectedResult).reason;
  return ok;
}

// Interleave so two libraries' top lists read as one
const merge = <T extends { playCount?: number; plays?: number }>(lists: T[][]) =>
  lists.length === 1 ? lists[0] : lists.flat().sort((a, b) => (b.plays ?? b.playCount ?? 0) - (a.plays ?? a.playCount ?? 0));

export const getSong = (id: string) => sourceOf(id).getSong(id);
export const albumSongs = (id: string) => sourceOf(id).albumSongs(id);
export const artistAlbumIds = (id: string) => sourceOf(id).artistAlbumIds(id);
export const playlistSongs = (id: string) => sourceOf(id).playlistSongs(id);
export const lyrics = (id: string) => sourceOf(id).lyrics(id);
export const scrobble = (id: string, at: number) => sourceOf(id).scrobble(id, at);
export const art = (id: string, size: number) => sourceOf(id).art(id, size);

export async function ensureAlbums(ids: string[]) {
  for (const s of all) {
    const mine = ids.filter((id) => id && s.owns(id));
    if (mine.length && all.includes(s)) await s.ensureAlbums(mine);
  }
}

export const listPlaylists = async () => (await each((s) => s.listPlaylists())).flat();
export const topSongs = async () => merge(await each((s) => s.topSongs()));
export const topAlbums = async (): Promise<Card[]> => merge(await each((s) => s.topAlbums()));
export const topArtists = async (): Promise<Card[]> => merge(await each((s) => s.topArtists()));

export async function search(q: string) {
  const r = await each((s) => s.search(q));
  const files = await local.search(q);
  return {
    artists: r.flatMap((x) => x.artists),
    albums: r.flatMap((x) => x.albums),
    songs: [...files.songs, ...r.flatMap((x) => x.songs)],
  };
}

// Best copy of a recording in any library
export async function findSong(artist: string, title: string, duration?: number) {
  const found = (await each((s) => s.findSong(artist, title, duration))).filter((s): s is Song => !!s);
  return found.sort((a, b) => quality(b) - quality(a))[0] ?? null;
}

// The library's copy of an album, from whichever server has it (the best-quality one isn't knowable cheaply)
export async function findAlbum(albumArtist: string, album: string) {
  return (await each((s) => s.findAlbum(albumArtist, album))).find((a): a is Card => !!a) ?? null;
}

// For recognising music already on a player: your chosen library first, then any other one, since the
// player may have been filled from the other (the old app only knew Navidrome). null = in none of them;
// throws only when no library answered, so "not found" is never decided during an outage.
export async function recognise<T>(find: (s: Source) => Promise<T | null>): Promise<T | null> {
  const order = [...browsing(), ...configured.filter((s) => !browsing().includes(s))];
  let answered = false, last: unknown;
  for (const s of order) {
    try {
      const hit = await find(s);
      answered = true;
      if (hit) return hit;
    } catch (e) {
      last = e;
    }
  }
  if (!answered && order.length) throw last;
  return null;
}
export const recogniseAlbum = (artist: string, album: string) => recognise((s) => s.findAlbum(artist, album));
export const recogniseSong = (artist: string, title: string, duration?: number) => recognise((s) => s.findSong(artist, title, duration));

export const sourceLabels = () => browsing().map((s) => s.label);
