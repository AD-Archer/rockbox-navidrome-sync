import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { ffmpegAudio, ffmpegVideo, hasFfmpeg } from "./convert";
import { db, listPicks, settings, type Pick } from "./db";
import { isConnected, playable, type Device } from "./device";
import { hasAudiobookshelf, hasJellyfin } from "./env";
import { clean } from "./layout";
import { audiobookshelf } from "./sources/audiobookshelf";
import { jellyfinVideo, seasonFolder, SHOWS } from "./sources/jellyfin-video";
import { listUploads, localMedia } from "./sources/local";
import { CATEGORY, type MediaCard, type MediaFile, type MediaKind, type MediaSource, type Shelf, type ShowDetail } from "./sources/media";

// Audiobooks, podcasts and video: their own folders on the player, filled after the music.
//   <Audiobooks>/<Author>/<Book>/01 Chapter.m4b
//   <Podcasts>/<Show>/2026-11-02 Episode.mp3
//   <Videos>/Movies/<Title (Year)>.mpg, <Videos>/<Show>/S01E02 Title.mpg
// Shows and podcasts can keep just their newest episodes ("rolling"): episodes that drop out of that window
// are removed, but only files this app copied for that show or podcast (recorded in media_files), never
// anything you put there yourself, and never when the library couldn't be asked.

export const MEDIA_KINDS = new Set<string>(["book", "podcast", "video", "series", "season"]);

const sources = (): MediaSource[] => [...(hasAudiobookshelf ? [audiobookshelf] : []), ...(hasJellyfin ? [jellyfinVideo] : []), localMedia];
const sourceOf = (id: string) => {
  const s = sources().find((x) => x.owns(id));
  if (!s) throw new Error("That library isn't set up in .env");
  return s;
};

// The shelves worth showing: what the configured servers offer, plus categories you've uploaded to
export function shelves(): Shelf[] {
  const out = new Set<Shelf>();
  for (const s of sources()) if (s !== localMedia) s.shelves.forEach((x) => out.add(x));
  const cats = new Set(listUploads().map((u) => u.category));
  if (cats.has("audiobook")) out.add("book");
  if (cats.has("podcast")) out.add("podcast");
  if (cats.has("video")) out.add("movie");
  return (["book", "podcast", "movie", "series"] as Shelf[]).filter((s) => out.has(s));
}

export async function browse(shelf: Shelf, q?: string): Promise<MediaCard[]> {
  const found = await Promise.allSettled(sources().filter((s) => s.shelves.includes(shelf)).map((s) => (q ? s.search(shelf, q) : s.browse(shelf))));
  const ok = found.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  if (!ok.length && found.some((r) => r.status === "rejected")) throw (found.find((r) => r.status === "rejected") as PromiseRejectedResult).reason;
  return ok;
}

export const mediaArt = (id: string, size: number) => sourceOf(id).art(id, size);
export const ownsMedia = (id: string) => id.startsWith("abs:");

const dirFor = (d: Device, kind: MediaKind) =>
  ({ audiobooks: d.audiobooksDir, podcasts: d.podcastsDir, videos: d.videosDir })[CATEGORY[kind]];

const VIDEO_READY = new Set(["mpg", "mpeg", "mpv"]);
const targetOf = (d: Device, f: MediaFile) =>
  f.type === "video" ? (VIDEO_READY.has(f.suffix) ? f.suffix : "mpg") : playable(d, f.suffix) ? f.suffix : d.convertTo;

export type MediaReport = { copied: number; converted: number; removed: number; failed: string[]; skipped: string[] };

const pathFor = (d: Device, kind: MediaKind, f: MediaFile, folder = f.folder) =>
  join(dirFor(d, kind), ...folder.map(clean), `${clean(f.name)}.${targetOf(d, f)}`);

// Copied under an earlier layout (e.g. shows before they had their own folder): move it, don't copy again
function moveFromFormer(d: Device, kind: MediaKind, f: MediaFile, path: string) {
  if (!f.formerly) return false;
  const old = pathFor(d, kind, f, f.formerly);
  try {
    if (existsSync(old) && !existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      renameSync(old, path);
      db.run("UPDATE OR REPLACE media_files SET path = ? WHERE root = ? AND path = ?", [path, d.root, old]);
    }
    rmdirSync(dirname(old)); // the old folder, once it's empty
  } catch {}
  return existsSync(path);
}

// Which episodes a pick wants, using its own options or the Settings defaults
const optionsOf = (p: Pick) => {
  const o = p.options ?? {};
  return {
    latest: o.latest ?? (p.kind === "podcast" ? settings.podcastEpisodes : settings.showEpisodes),
    order: p.kind === "series" ? o.order ?? settings.showOrder : ("newest" as const),
    rolling: (p.kind === "series" || p.kind === "podcast") && (o.rolling ?? settings.rolling),
    folder: o.folder,
  };
};

const record = (d: Device, path: string, p: Pick, fileId: string) =>
  db.run("INSERT OR IGNORE INTO media_files (root, path, pick_kind, pick_id, file_id, added_at) VALUES (?, ?, ?, ?, ?, ?)", [
    d.root, path, p.kind, p.id, fileId, Date.now(),
  ]);

// Remove what this app copied for a rolling pick that's no longer wanted, and folders left empty
function roll(d: Device, p: Pick, keep: Set<string>) {
  let removed = 0;
  const mine = db.query<{ path: string }, [string, string, string]>("SELECT path FROM media_files WHERE root = ? AND pick_kind = ? AND pick_id = ?")
    .all(d.root, p.kind, p.id);
  for (const { path } of mine) {
    if (keep.has(path)) continue;
    try {
      if (existsSync(path)) {
        unlinkSync(path);
        removed++;
      }
      db.run("DELETE FROM media_files WHERE root = ? AND path = ?", [d.root, path]);
      rmdirSync(dirname(path)); // only succeeds when it's empty
    } catch {}
  }
  return removed;
}

async function put(d: Device, f: MediaFile, path: string) {
  const part = path + ".part";
  const input = await f.input();
  try {
    const ext = targetOf(d, f);
    if (ext === f.suffix) {
      // Copy as is
      if (/^https?:/.test(input.url)) {
        const res = await fetch(input.url, { headers: input.headers });
        if (!res.ok) throw new Error(`the server said ${res.status}`);
        await Bun.write(part, res);
      } else await Bun.write(part, Bun.file(input.url));
    } else {
      if (!hasFfmpeg) throw new Error("install ffmpeg to convert it");
      if (f.type === "video") {
        try {
          await ffmpegVideo(input, part, d.videoSize);
        } catch (e) {
          if (!f.original) throw e;
          // The server wouldn't convert it: read the original (needs an ffmpeg that decodes its codec)
          await ffmpegVideo(await f.original(), part, d.videoSize).catch((e2) => {
            throw new Error(`${(e2 as Error).message} (and the server's converted stream failed: ${(e as Error).message})`);
          });
        }
      }
      else await ffmpegAudio(input, part, { format: d.convertTo, bitrate: d.bitrate });
    }
    renameSync(part, path);
    return ext !== f.suffix;
  } catch (e) {
    if (existsSync(part)) unlinkSync(part);
    throw e;
  }
}

export async function syncMedia(
  d: Device,
  progress: { phase: string; done: number; total: number; current: any[] },
  log: (s: string) => void = () => {},
): Promise<MediaReport> {
  const report: MediaReport = { copied: 0, converted: 0, removed: 0, failed: [], skipped: [] };
  const picks = listPicks().filter((p) => MEDIA_KINDS.has(p.kind));
  if (!picks.length) return report;

  // Work out every file first, so progress has a total
  const todo: { f: MediaFile; path: string; pick: Pick }[] = [];
  // Everything any pick wants: a show moving on never removes an episode a season or episode pick still wants
  const wantedAll = new Set<string>();
  const rollers: Pick[] = [];
  for (const p of picks) {
    const kind = p.kind as MediaKind;
    // Left off this player (Player settings › What goes on it): said once per kind, not per item
    const content = CATEGORY[kind] === "videos" ? "video" : CATEGORY[kind];
    if (!d.content.includes(content)) {
      const note = `${content[0].toUpperCase()}${content.slice(1)} are off for ${d.name}`.replace("Video are", "Videos are");
      if (!report.skipped.includes(note)) report.skipped.push(note);
      continue;
    }
    try {
      const o = optionsOf(p);
      const wanted = await sourceOf(p.id).files({ kind, id: p.id }, o);
      for (const f of wanted) {
        const path = pathFor(d, kind, f);
        wantedAll.add(path);
        if (existsSync(path) || moveFromFormer(d, kind, f, path)) record(d, path, p, f.id); // there already: it's this pick's
        else todo.push({ f, path, pick: p });
      }
      // Only once the library answered: an outage must never empty the player
      if (o.rolling) rollers.push(p);
    } catch (e) {
      report.failed.push(`${p.name}: ${(e as Error).message}`);
    }
  }
  for (const p of rollers) report.removed += roll(d, p, wantedAll);
  if (!todo.length) return report;

  Object.assign(progress, { phase: "Copying audiobooks, podcasts and video", done: 0, total: todo.length, current: [] });
  log(progress.phase);
  // One at a time: a video conversion already keeps the machine busy
  for (const { f, path, pick } of todo) {
    if (!isConnected(d)) {
      report.failed.push(`${d.name} was disconnected; the rest will be copied next time`);
      break;
    }
    progress.current = [{ title: f.name, artist: pick.name, album: "", albumId: "", id: f.id }];
    try {
      mkdirSync(dirname(path), { recursive: true });
      if (await put(d, f, path)) report.converted++;
      record(d, path, pick, f.id);
      report.copied++;
      log(`  + ${pick.name}: ${f.name}`);
    } catch (e: any) {
      if (e.code === "ENOSPC") {
        report.failed.push(`${d.name} is full`);
        break;
      }
      report.failed.push(`${pick.name} - ${f.name}: ${e.message}`);
    }
    progress.done++;
  }
  progress.current = [];
  return report;
}

// What's in the media folders, for the "On <player>" tab: each top folder and how many files it holds
export function mediaOnPlayer(d: Device) {
  const out: { category: string; name: string; files: number }[] = [];
  const count = (dir: string): number => {
    let n = 0;
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".")) continue;
        n += e.isDirectory() ? count(join(dir, e.name)) : 1;
      }
    } catch {}
    return n;
  };
  for (const [category, dir] of [["audiobooks", d.audiobooksDir], ["podcasts", d.podcastsDir], ["videos", d.videosDir]] as const) {
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".")) continue;
        out.push({ category, name: e.name, files: e.isDirectory() ? count(join(dir, e.name)) : statSync(join(dir, e.name)).isFile() ? 1 : 0 });
      }
    } catch {}
  }
  return out;
}

// Whether everything a pick puts on the player is there (for audiobooks, podcasts and videos you uploaded)
export async function onPlayer(d: Device, pick: { kind: MediaKind; id: string; options?: Pick["options"] }) {
  try {
    const files = await sourceOf(pick.id).files(pick, { latest: 1, order: "newest", folder: pick.options?.folder });
    return files.length > 0 && files.every((f) => existsSync(pathFor(d, pick.kind, f)));
  } catch {
    return false;
  }
}

// A show with what's on your list and on the player, for the show dialog
export async function showDetail(id: string, d: Device | null) {
  const src = sourceOf(id);
  if (!src.show) throw new Error(`${src.label} has no shows`);
  const detail: ShowDetail = await src.show(id);
  const picks = new Map(listPicks().map((p) => [`${p.kind}:${p.id}`, p]));
  const series = picks.get(`series:${id}`);
  // Episodes go under <Videos>/<Show>/S01E02 Name.mpg; extras under <Videos>/<Show>/Extras
  const on = (folder: string[], name: string) =>
    // (the layout jellyfin-video.ts writes: TV Shows/<Show>/Season NN, Specials, Extras)
    !!d && ["mpg", "mpeg", "mpv"].some((ext) => existsSync(join(d.videosDir, ...folder.map(clean), `${clean(name)}.${ext}`)));
  const code = (e: { season: number; number: number }) => `S${String(e.season).padStart(2, "0")}E${String(e.number).padStart(2, "0")}`;
  return {
    ...detail,
    picked: !!series,
    options: series?.options ?? null,
    seasons: detail.seasons.map((s) => ({
      ...s,
      picked: picks.has(`season:${s.id}`),
      episodes: s.episodes.map((e) => ({
        ...e, picked: picks.has(`video:${e.id}`), onPlayer: on([SHOWS, detail.name, seasonFolder(e.season)], `${code(e)} ${e.name}`.trim()),
      })),
    })),
    extras: detail.extras.map((x) => ({ ...x, picked: picks.has(`video:${x.id}`), onPlayer: on([SHOWS, detail.name, "Extras"], x.name) })),
  };
}
