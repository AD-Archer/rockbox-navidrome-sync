// Things that aren't music: audiobooks, podcasts and video. They have their own folders on the player and
// their own sync step (media.ts in src/), apart from the music plan's matching and de-duplicating.
//
// Ids are namespaced like music ids: "abs:<item id>" (Audiobookshelf), "jf:<item id>" (Jellyfin),
// "file:<hash>" (files you dropped in).

export type MediaKind = "book" | "podcast" | "video" | "series" | "season";

// How a show or podcast keeps itself up to date (per pick; missing values fall back to Settings)
export type Rolling = {
  latest?: number; // how many episodes to keep on the player
  order?: "newest" | "unwatched"; // the newest aired, or your next unwatched (Jellyfin knows what you've watched)
  rolling?: boolean; // remove episodes this app copied once they drop out of that window
  folder?: string[]; // where a single episode or extra goes (e.g. ["Show name", "Extras"])
};

// A show with its seasons, episodes and extras, for picking parts of it
export type ShowDetail = {
  id: string;
  name: string;
  art: string;
  seasons: { id: string; name: string; number: number; episodes: Episode[] }[];
  extras: { id: string; name: string; kind: string }[];
};
export type Episode = { id: string; name: string; season: number; number: number; played: boolean; premiered?: string };
// What the UI browses: books and podcasts (Audiobookshelf, uploads), movies and shows (Jellyfin), uploaded videos
export type Shelf = "book" | "podcast" | "movie" | "series";

export type MediaCard = {
  kind: MediaKind; // what picking it adds to your list
  id: string;
  name: string;
  sub: string; // author / show / year, for display
  art: string; // art id, served by /art/<id>
  count?: number; // tracks, episodes
};

// One file to put on the player
export type MediaFile = {
  id: string; // stable, e.g. "abs:<item>:<ino>"
  folder: string[]; // folders under the category folder, e.g. ["Author", "Book title"]
  name: string; // file name without extension, e.g. "01 Chapter One"
  suffix: string; // the original's extension, lower case ("m4b", "mp3", "mkv")
  type: "audio" | "video";
  // Where to read it from: an http(s) URL (with headers if needed) or a local path. ffmpeg reads either directly,
  // so a movie is never downloaded to this computer whole.
  input(): Promise<{ url: string; headers?: Record<string, string> }>;
  // Where an earlier version put it, so it's moved rather than copied again
  formerly?: string[];
  // Video: the untouched original, tried when `input` (a stream the server converted) doesn't work
  original?(): Promise<{ url: string; headers?: Record<string, string> }>;
};

export interface MediaSource {
  key: "audiobookshelf" | "jellyfin" | "local";
  label: string;
  shelves: Shelf[]; // which shelves it fills
  owns(id: string): boolean;
  browse(shelf: Shelf): Promise<MediaCard[]>; // newest or most relevant first, at most a few hundred
  search(shelf: Shelf, q: string): Promise<MediaCard[]>;
  // The files a pick puts on the player. `latest`/`order`: for podcasts and shows, which episodes to keep there
  files(pick: { kind: MediaKind; id: string }, opts: Required<Pick<Rolling, "latest" | "order">> & Pick<Rolling, "folder">): Promise<MediaFile[]>;
  show?(id: string): Promise<ShowDetail>; // sources with shows (Jellyfin)
  art(id: string, size: number): Promise<Response>;
}

// Category folders on the player
export const CATEGORY: Record<MediaKind, "audiobooks" | "podcasts" | "videos"> = {
  book: "audiobooks", podcast: "podcasts", video: "videos", series: "videos", season: "videos",
};
