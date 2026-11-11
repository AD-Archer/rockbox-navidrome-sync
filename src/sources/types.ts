// What every music library (Navidrome, Jellyfin, files you uploaded) provides.
//
// Ids are namespaced so they can live side by side in one list:
//   Navidrome  unprefixed (as in older versions), art ids are Navidrome's own (album id, "mf-…", "pl-…", "ar-…")
//   Jellyfin   "jf:<item id>" for songs, albums, artists, playlists and art
//   Uploads    "file:<hash>" for songs and art

export type SourceKey = "navidrome" | "jellyfin" | "local";

export type Song = {
  id: string;
  source?: SourceKey; // missing on songs saved by older versions: those are Navidrome's
  title: string;
  artist: string;
  albumArtist: string;
  album: string;
  albumId: string;
  trackNumber: number;
  discNumber: number;
  suffix: string; // the original file's extension, lower case, no dot ("flac")
  playCount: number;
  duration?: number; // seconds
  bitRate?: number; // kbps
  year?: number;
};

// An album, artist or playlist to show and pick
export type Card = { kind: "album" | "artist" | "playlist"; id: string; name: string; sub: string; art: string; plays?: number };

export type PlaylistInfo = { id: string; name: string; songCount: number; art: string };

export type Lyrics = { synced: boolean; lines: { start?: number; value: string }[] }; // start in ms

// Formats a player might want files converted to
export type Format = "mp3" | "m4a" | "ogg" | "opus" | "flac";
export type Convert = { format: Format; bitrate: number }; // kbps

export interface Source {
  key: SourceKey;
  label: string; // "Navidrome", "Jellyfin"
  owns(id: string): boolean; // song, album, artist, playlist or art id
  getSong(id: string): Promise<Song | null>;
  albumSongs(albumId: string): Promise<Song[]>; // in disc/track order
  artistAlbumIds(artistId: string): Promise<string[]>; // the artist's own releases
  // Learn whether albums are singles (see albums.ts rememberAlbum) for any ids not yet known
  ensureAlbums(albumIds: string[]): Promise<void>;
  listPlaylists(): Promise<PlaylistInfo[]>;
  playlistSongs(id: string): Promise<Song[]>; // throws if the playlist is gone
  topSongs(): Promise<Song[]>; // most played first, only ones played at least once
  topAlbums(): Promise<Card[]>;
  topArtists(): Promise<Card[]>;
  search(q: string): Promise<{ artists: Card[]; albums: Card[]; songs: Song[] }>;
  findSong(artist: string, title: string, duration?: number): Promise<Song | null>; // best library copy of a recording
  // The library's copy of an album, by its album artist and name (for building a list from a player)
  findAlbum(albumArtist: string, album: string): Promise<Card | null>;
  lyrics(id: string): Promise<Lyrics | null>;
  scrobble(id: string, playedAtMs: number): Promise<void>; // record a play
  // The song's audio: the original file, or converted by the server when `convert` is given.
  // Throw an Error with { retry: false } when the song itself is the problem (4xx, not allowed).
  audio(song: Song, convert?: Convert): Promise<Response>;
  // Cover art by art id, any image type
  art(id: string, size: number): Promise<Response>;
  // The art id for a song's album cover (used for cover.jpg next to albums)
  albumArt(song: Song): string;
  canConvert: boolean; // whether audio() supports `convert`
}

// Just the Song fields, e.g. from a song the UI sent back with its own flags added
export const keepSong = (s: any): Song => ({
  id: String(s.id), source: s.source, title: s.title, artist: s.artist, albumArtist: s.albumArtist, album: s.album,
  albumId: s.albumId, trackNumber: s.trackNumber, discNumber: s.discNumber, suffix: s.suffix, playCount: s.playCount ?? 0,
  duration: s.duration, bitRate: s.bitRate, year: s.year,
});

export const failForGood = (message: string) => Object.assign(new Error(message), { retry: false });
