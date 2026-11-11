import { env } from "../env";
import type { MediaCard, MediaFile, MediaKind, MediaSource, Shelf } from "./media";

// Audiobookshelf 2.x: audiobooks and podcasts. Every id we hand out is "abs:<library item id>";
// files are "abs:<item id>:<file ino>".

const abs = (id: string) => `abs:${id}`;
const raw = (id: string) => id.replace(/^abs:/, "");

// ---- Auth ----

let session: Promise<string> | null = null;

async function login(): Promise<string> {
  if (env.audiobookshelfToken) return env.audiobookshelfToken;
  const res = await fetch(`${env.audiobookshelfUrl}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: env.audiobookshelfUser, password: env.audiobookshelfPassword }),
  });
  if (!res.ok) throw new Error(`Audiobookshelf login failed (${res.status})`);
  const user = ((await res.json()) as any).user ?? {};
  // 2.26+ hands out short-lived access tokens next to the old never-expiring `token`; prefer the new kind
  const token = user.accessToken ?? user.token;
  if (!token) throw new Error("Audiobookshelf login returned no token");
  return token as string;
}

const auth = () => (session ??= login().catch((e) => ((session = null), Promise.reject(e))));

// Access tokens expire (and sessions can be revoked), so log in again once on a 401. A fixed API token can't be renewed.
async function req(path: string, retried = false): Promise<Response> {
  const token = await auth();
  const res = await fetch(`${env.audiobookshelfUrl}${path}`, { headers: { authorization: `Bearer ${token}` } });
  if (res.status === 401 && !retried && !env.audiobookshelfToken) {
    session = null;
    return req(path, true);
  }
  return res;
}

async function api(path: string): Promise<any> {
  const res = await req(path);
  if (res.status === 401) throw new Error("Audiobookshelf rejected the token (401)");
  if (!res.ok) throw new Error(`Audiobookshelf returned ${res.status}`);
  return res.json();
}

// ---- Libraries ----

const SHELF_TYPE: Partial<Record<Shelf, "book" | "podcast">> = { book: "book", podcast: "podcast" };

// Libraries rarely change, but cache only briefly so a newly added one shows up
let libCache: { at: number; data: Promise<any[]> } | null = null;
function libraries(): Promise<any[]> {
  if (!libCache || Date.now() - libCache.at > 60_000) {
    const data = api("/api/libraries").then((r) => r.libraries ?? []);
    data.catch(() => (libCache = null));
    libCache = { at: Date.now(), data };
  }
  return libCache.data;
}

const librariesOf = async (shelf: Shelf) => {
  const type = SHELF_TYPE[shelf];
  return type ? (await libraries()).filter((l) => l.mediaType === type) : [];
};

// ---- Cards ----

// Books carry authorName (minified) or authors[] (expanded); podcasts just `author`
const authorOf = (m: any) => m?.authorName ?? m?.authors?.[0]?.name ?? m?.author ?? "";

function card(item: any): MediaCard {
  const media = item.media ?? {};
  const kind: MediaKind = item.mediaType === "podcast" ? "podcast" : "book";
  const count =
    kind === "podcast"
      ? (media.numEpisodes ?? media.episodes?.length)
      : (media.numTracks ?? media.tracks?.length ?? media.numAudioFiles ?? media.audioFiles?.length);
  return { kind, id: abs(item.id), name: media.metadata?.title ?? "", sub: authorOf(media.metadata), art: abs(item.id), count: count || undefined };
}

async function browse(shelf: Shelf): Promise<MediaCard[]> {
  const libs = await librariesOf(shelf);
  const lists = await Promise.all(libs.map((l) => api(`/api/libraries/${l.id}/items?limit=200&sort=addedAt&desc=1`)));
  // Several libraries: merge newest first
  return lists
    .flatMap((r) => r.results ?? [])
    .sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0))
    .map(card);
}

async function search(shelf: Shelf, q: string): Promise<MediaCard[]> {
  const libs = await librariesOf(shelf);
  const found = await Promise.all(libs.map((l) => api(`/api/libraries/${l.id}/search?q=${encodeURIComponent(q)}&limit=25`)));
  const key = shelf === "podcast" ? "podcast" : "book";
  return found.flatMap((r) => (r[key] ?? []).map((hit: any) => card(hit.libraryItem ?? hit)));
}

// ---- Files ----

const ext = (f: any) => (f?.metadata?.ext ?? "").replace(/^\./, "").toLowerCase();
const base = (name = "") => name.replace(/\.[^.]+$/, "");
const day = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : "");

// The plain file route streams the original without needing ABS's download permission; …/download does
function input(itemId: string, ino: string): MediaFile["input"] {
  return async () => ({
    url: `${env.audiobookshelfUrl}/api/items/${itemId}/file/${ino}`,
    headers: { Authorization: `Bearer ${await auth()}` },
  });
}

async function files(pick: { kind: MediaKind; id: string }, { latest }: { latest: number }): Promise<MediaFile[]> {
  const id = raw(pick.id);
  const res = await req(`/api/items/${id}?expanded=1`);
  if (res.status === 404) throw new Error("Audiobookshelf has no such item (404)");
  if (!res.ok) throw new Error(`Audiobookshelf returned ${res.status}`);
  const item: any = await res.json();
  const media = item.media ?? {};
  const title = media.metadata?.title || "Untitled";

  if (item.mediaType === "podcast") {
    return (media.episodes ?? [])
      .filter((e: any) => e.audioFile?.ino)
      .sort((a: any, b: any) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0))
      .slice(0, Math.max(0, latest))
      .map((e: any) => ({
        id: `${pick.id}:${e.audioFile.ino}`,
        folder: [title],
        name: [day(e.publishedAt), e.title || base(e.audioFile.metadata?.filename)].filter(Boolean).join(" "),
        suffix: ext(e.audioFile),
        type: "audio" as const,
        input: input(id, e.audioFile.ino),
      }));
  }

  // audioFiles is the book's own track order; excluded files are ones the user hid in ABS
  const audio = (media.audioFiles ?? [])
    .filter((f: any) => !f.exclude && !f.invalid && f.ino)
    .sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0));
  const width = Math.max(2, String(audio.length).length);
  const author = authorOf(media.metadata);
  return audio.map((f: any, i: number) => ({
    id: `${pick.id}:${f.ino}`,
    folder: author ? [author, title] : [title],
    name: audio.length === 1 ? title : `${String(i + 1).padStart(width, "0")} ${base(f.metadata?.filename) || title}`,
    suffix: ext(f),
    type: "audio" as const,
    input: input(id, f.ino),
  }));
}

// ---- Art ----

const art = (id: string, size: number) => req(`/api/items/${raw(id)}/cover?width=${size}&format=jpeg`);

export const audiobookshelf: MediaSource = {
  key: "audiobookshelf",
  label: "Audiobookshelf",
  shelves: ["book", "podcast"],
  owns: (id) => id.startsWith("abs:"),
  browse,
  search,
  files,
  art,
};
