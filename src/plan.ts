import { existsSync } from "node:fs";
import { db, foundMissing, listPicks, movePick, noteMissing, settings } from "./db";
import { fileAt, findCopy, linkFile, type IpodFile } from "./files";
import { albumKey, primaryArtist, recKey, sameLength } from "./keys";
import { lastfmPlaylists } from "./lastfm";
import { songPath } from "./layout";
import {
  albumSongs, artistAlbumIds, ensureAlbums, findSong, getSong, listPlaylists, playlistSongs, quality, topAlbums,
} from "./library";
import type { Song } from "./sources/types";

// Works out what belongs on the player and where each song lives, without copying anything.
//
// Duplicates: albums stay complete in their own folder, but anything else (single songs, playlist
// and Last.fm tracks) reuses a copy that's already there, whether this app copied it or you did, and
// otherwise takes the best version in the library (FLAC over MP3).

export type Target = { path: string; title: string; artist: string; duration?: number | null };
export type PlannedPlaylist = { name: string; source: "library" | "lastfm"; targets: Target[]; unmatched: string[] };
export type Plan = {
  downloads: { song: Song; path: string }[];
  present: number; // already on the player
  duplicates: number; // covered by another copy, so not copied again
  playlists: PlannedPlaylist[];
  songIds: Set<string>;
  warnings: string[];
};

const DAY = 24 * 3600 * 1000;

// A Last.fm track -> a library song, or a file already on the player (cached, misses retried weekly)
async function matchLastfm(artist: string, title: string, duration?: number): Promise<Song | IpodFile | null> {
  // Bump the version when matching improves, so earlier misses are retried straight away
  const key = `v3|${recKey(artist, title)}`;
  const hit = db.query<{ song_id: string | null; checked_at: number }, [string]>(
    "SELECT song_id, checked_at FROM lastfm_matches WHERE key = ?",
  ).get(key);
  if (hit?.song_id) {
    const s = await getSong(hit.song_id).catch(() => null);
    if (s) return s;
  }
  const copy = findCopy(artist, title) ?? null;
  if (hit && !hit.song_id && Date.now() - hit.checked_at < 7 * DAY) return copy;
  const s = await findSong(artist, title, duration);
  db.run("INSERT OR REPLACE INTO lastfm_matches (key, song_id, checked_at) VALUES (?, ?, ?)", [key, s?.id ?? null, Date.now()]);
  return s ?? copy;
}

export async function buildPlan({ withLastfm = true } = {}): Promise<Plan> {
  const warnings: string[] = [];
  const albumIds: string[] = [];
  const loose: Song[] = [];
  const navLists: { id: string; name: string; withAlbums: boolean }[] = [];

  // ---- Gather: your picks first, then the auto rules ----
  for (const p of listPicks()) {
    try {
      if (p.kind === "song" && p.song) loose.push(p.song);
      if (p.kind === "album") albumIds.push(p.id);
      if (p.kind === "artist") albumIds.push(...(await artistAlbumIds(p.id)));
      if (p.kind === "playlist") navLists.push({ id: p.id, name: p.name, withAlbums: !!p.withAlbums });
    } catch (e) {
      warnings.push(`${p.name}: ${(e as Error).message}`);
    }
  }
  if (settings.topAlbums) albumIds.push(...(await topAlbums()).slice(0, settings.topAlbums).map((a) => a.id));
  if (settings.allPlaylists) {
    for (const pl of await listPlaylists()) {
      if (!navLists.some((l) => l.id === pl.id)) navLists.push({ id: pl.id, name: pl.name, withAlbums: false });
    }
  }

  // Generated playlists (ListenBrainz's Daily-Jams, Weekly-Exploration…) are recreated with a new id;
  // a picked one that's gone follows its name to the new copy
  const followName = async (pl: (typeof navLists)[number], e: Error) => {
    const now = (await listPlaylists()).find((l) => l.name === pl.name && l.id !== pl.id);
    if (!now) throw new Error(`no longer in your library, remove it from your list (${e.message})`);
    movePick("playlist", pl.id, now.id, `pl-${now.id}`);
    pl.id = now.id;
    return playlistSongs(now.id);
  };

  const navTracks = new Map<string, Song[]>();
  for (const pl of navLists) {
    try {
      const tracks = await playlistSongs(pl.id).catch((e) => followName(pl, e));
      navTracks.set(pl.id, tracks);
      if (pl.withAlbums) albumIds.push(...tracks.map((t) => t.albumId));
    } catch (e) {
      warnings.push(`Playlist ${pl.name}: ${(e as Error).message}`);
    }
  }

  // One copy per album when the library has it twice (e.g. a FLAC and an MP3 rip)
  const albums = new Map<string, Song[]>();
  const flacFirst = (t: Song[]) => t.filter((s) => s.suffix === "flac").length * 1000 + t.length;
  for (const id of new Set(albumIds)) {
    const tracks = await albumSongs(id).catch(() => [] as Song[]);
    if (!tracks.length) continue;
    const key = albumKey(tracks[0].albumArtist || tracks[0].artist, tracks[0].album);
    const prev = albums.get(key);
    if (prev) warnings.push(`"${tracks[0].album}" is in your library more than once; syncing one copy`);
    if (!prev || flacFirst(tracks) > flacFirst(prev)) albums.set(key, tracks);
  }

  // Last.fm playlists, matched against the library and the player
  const lfLists: { name: string; items: (Song | IpodFile)[]; unmatched: string[] }[] = [];
  if (withLastfm) {
    try {
      for (const l of await lastfmPlaylists(settings.lastfm)) {
        const items: (Song | IpodFile)[] = [];
        const unmatched: string[] = [];
        const perArtist = new Map<string, number>();
        for (const t of l.tracks) {
          const m = await matchLastfm(t.artist, t.title, t.duration).catch(() => undefined);
          if (m === undefined) continue; // lookup failed; no verdict either way
          // Discovery suggestions aren't songs you play, so they stay off the missing list
          if (!m) {
            unmatched.push(`${t.artist} - ${t.title}`);
            if (!l.rareOnly) noteMissing(recKey(t.artist, t.title), t.artist, t.title, l.name, t.plays);
            continue;
          }
          foundMissing(recKey(t.artist, t.title));
          if (l.rareOnly) {
            // Discovery: songs you rarely play, at most 2 per artist, 40 total
            const a = primaryArtist(t.artist).toLowerCase();
            if (("playCount" in m && m.playCount > 2) || (perArtist.get(a) ?? 0) >= 2) continue;
            perArtist.set(a, (perArtist.get(a) ?? 0) + 1);
          }
          items.push(m);
          if (l.rareOnly && items.length >= 40) break;
        }
        lfLists.push({ name: l.name, items, unmatched: l.rareOnly ? [] : unmatched });
      }
    } catch (e) {
      warnings.push((e as Error).message);
    }
  }

  const isSong = (x: Song | IpodFile): x is Song => "albumId" in x;
  const lfSongs = lfLists.flatMap((l) => l.items.filter(isSong));
  const playlistTracks = [...navTracks.values()].flat();
  await ensureAlbums([...loose, ...playlistTracks, ...lfSongs, ...[...albums.values()].flat()].map((s) => s.albumId));

  // ---- Place every song ----
  const downloads: Plan["downloads"] = [];
  let present = 0, duplicates = 0;
  const placed = new Map<string, Target>(); // song id -> where it lives
  const byKey = new Map<string, Target[]>(); // recording -> places chosen so far
  const atPath = new Map<string, Target>(); // file -> the song placed there

  const place = (s: Song, path: string) => {
    const t = { path, title: s.title, artist: s.artist, duration: s.duration };
    placed.set(s.id, t);
    atPath.set(path, t);
    const k = recKey(s.artist, s.title);
    byKey.set(k, [...(byKey.get(k) ?? []), t]);
    return t;
  };

  for (const tracks of albums.values()) {
    let listedTwice = 0;
    for (const s of tracks) {
      if (placed.has(s.id)) continue;
      const own = songPath(s).file;
      // Navidrome sometimes lists one file under several ids; copying it twice at once breaks both copies
      const same = atPath.get(own);
      if (same) {
        listedTwice++;
        placed.set(s.id, same);
        continue;
      }
      const copy = existsSync(own) ? null : findCopy(s.artist, s.title, s.duration, albumKey(s.albumArtist || s.artist, s.album));
      if (existsSync(own)) present++;
      else if (copy) duplicates++;
      else downloads.push({ song: s, path: own });
      if (!fileAt(copy?.path ?? own)?.song_id) linkFile(copy?.path ?? own, s.id);
      place(s, copy?.path ?? own);
    }
    if (listedTwice) warnings.push(`Navidrome lists songs on "${tracks[0].album}" more than once; a full rescan in Navidrome usually fixes this`);
  }

  // Best version of each loose recording across everything requested
  const versions = new Map<string, Song[]>();
  for (const s of [...loose, ...playlistTracks, ...lfSongs]) {
    const k = recKey(s.artist, s.title);
    versions.set(k, [...(versions.get(k) ?? []), s]);
  }
  const bestOf = (s: Song) =>
    (versions.get(recKey(s.artist, s.title)) ?? [])
      .filter((o) => sameLength(o.duration, s.duration))
      .reduce((a, b) => (quality(b) > quality(a) ? b : a), s);

  const resolve = (s: Song): Target => {
    if (placed.has(s.id)) return placed.get(s.id)!;
    const twin = (byKey.get(recKey(s.artist, s.title)) ?? []).find((t) => sameLength(t.duration, s.duration));
    if (twin) {
      duplicates++;
      placed.set(s.id, twin);
      return twin;
    }
    const best = bestOf(s);
    const own = songPath(best).file;
    if (atPath.has(own)) {
      placed.set(s.id, atPath.get(own)!);
      return atPath.get(own)!;
    }
    const copy = existsSync(own) ? null : findCopy(s.artist, s.title, s.duration) ?? findCopy(s.albumArtist, s.title, s.duration);
    if (existsSync(own)) present++;
    else if (copy) duplicates++;
    else downloads.push({ song: best, path: own });
    if (!fileAt(copy?.path ?? own)?.song_id) linkFile(copy?.path ?? own, best.id);
    const t = place(best, copy?.path ?? own);
    placed.set(s.id, t);
    return t;
  };

  const uniquePaths = (targets: Target[]) => targets.filter((t, i) => targets.findIndex((o) => o.path === t.path) === i);
  loose.forEach(resolve);
  const playlists: PlannedPlaylist[] = [];
  for (const pl of navLists) {
    const tracks = navTracks.get(pl.id);
    if (tracks) playlists.push({ name: pl.name, source: "library", targets: uniquePaths(tracks.map(resolve)), unmatched: [] });
  }
  for (const l of lfLists) {
    const targets = l.items.map((m) =>
      isSong(m) ? resolve(m) : { path: m.path, title: m.title, artist: m.artist, duration: m.duration },
    );
    playlists.push({ name: l.name, source: "lastfm", targets: uniquePaths(targets), unmatched: l.unmatched });
  }

  return { downloads, present, duplicates, playlists, songIds: new Set(placed.keys()), warnings };
}
