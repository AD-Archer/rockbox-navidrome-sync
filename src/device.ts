import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { settings } from "./db";
import { APP, env } from "./env";
import type { Format } from "./sources/types";

// A player is a drive with a nightly-sync.txt file in its root (any player), or a .rockbox folder
// (a Rockbox iPod, which works without the file). The file says what the player is and how to fill it:
//
//   name = Antonio's iPod
//   type = rockbox                 # rockbox or generic
//   music = Music                  # folders, relative to the drive
//   playlists = Playlists
//   formats = flac, mp3, m4a, ogg  # what it plays; anything else is converted
//   convert_to = mp3               # mp3, m4a, ogg, opus or flac
//   bitrate = 320
//   eject = yes                    # safely eject when a sync is done

export const CONFIG_NAME = "nightly-sync.txt";

export type Content = "music" | "audiobooks" | "podcasts" | "video";
export const CONTENT: Content[] = ["music", "audiobooks", "podcasts", "video"];

// "sync = music, podcasts" (older files only had "video = yes/no"). Rockbox plays video on a colour iPod;
// other players vary, so they opt in.
function contentOf(c: Record<string, string>, type: string): Content[] {
  if (c.sync !== undefined) {
    const want = c.sync.toLowerCase().split(/[\s,;]+/).map((w) => (w === "audiobook" || w === "books" ? "audiobooks" : w === "podcast" ? "podcasts" : w === "videos" ? "video" : w));
    return CONTENT.filter((x) => want.includes(x));
  }
  const video = yes(c.video, type === "rockbox");
  return CONTENT.filter((x) => x !== "video" || video);
}

export type Device = {
  root: string; // the drive's mount point
  configured: boolean; // has a nightly-sync.txt
  name: string;
  type: "rockbox" | "generic";
  musicDir: string;
  playlistDir: string;
  audiobooksDir: string;
  podcastsDir: string;
  videosDir: string;
  // What goes on it; anything else is left off this player (e.g. a screenless player: music and podcasts)
  content: Content[];
  video: boolean; // content includes video (converted for Rockbox's video player)
  videoSize: string; // "320x240": the screen, videos are scaled and letterboxed to it
  formats: string[];
  convert: boolean; // off: always copy the original file, whatever the player plays
  convertTo: Format;
  bitrate: number;
  lyrics: boolean;
  art: boolean; // cover.jpg in album folders
  pathStyle: "absolute" | "relative"; // how playlists point at songs
  prefix: string; // what the player calls the drive root in playlists, e.g. "/<HDD0>"; empty = detect
  eject: boolean;
  size?: number;
  free?: number;
};

const ROCKBOX_FORMATS = ["flac", "mp3", "m4a", "m4b", "aac", "alac", "ogg", "oga", "opus", "wav", "aiff", "aif", "wma", "ape", "wv", "mpc"];
const GENERIC_FORMATS = ["mp3", "m4a", "aac", "flac", "wav"];
const FORMATS: Format[] = ["mp3", "m4a", "ogg", "opus", "flac"];

// Files whose extension differs from what you'd write in "formats"
const ALIAS: Record<string, string> = { oga: "ogg", aif: "aiff", mp4: "m4a", alac: "m4a", m4b: "m4a" };
export const playable = (d: Device, suffix: string) => {
  if (!d.convert) return true;
  const s = suffix.toLowerCase();
  return d.formats.includes(s) || d.formats.includes(ALIAS[s] ?? s);
};

// ---- nightly-sync.txt ----

const yes = (v: string | undefined, fallback: boolean) =>
  v === undefined ? fallback : /^(y|yes|true|on|1)$/i.test(v) ? true : /^(n|no|false|off|0)$/i.test(v) ? false : fallback;

export function readConfig(root: string): Record<string, string> | null {
  const file = join(root, CONFIG_NAME);
  if (!existsSync(file)) return null;
  const out: Record<string, string> = {};
  try {
    for (const raw of readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/)) {
      const line = raw.replace(/(^|\s)#.*$/, "").trim();
      const m = line.match(/^([\w\s-]+?)\s*[=:]\s*(.*)$/);
      if (m) out[m[1].toLowerCase().replace(/[\s-]+/g, "_")] = m[2].trim();
    }
  } catch {}
  return out;
}

function build(root: string, c: Record<string, string>, configured: boolean, legacy?: Partial<Device>): Device {
  const type = c.type === "generic" || c.type === "rockbox" ? c.type : existsSync(join(root, ".rockbox")) ? "rockbox" : "generic";
  const formats = c.formats ? c.formats.toLowerCase().split(/[\s,;]+/).filter(Boolean) : type === "rockbox" ? ROCKBOX_FORMATS : GENERIC_FORMATS;
  const convertTo = FORMATS.includes(c.convert_to as Format) ? (c.convert_to as Format) : c.convert_to === "aac" ? "m4a" : "mp3";
  const folder = (v: string | undefined, fallback: string) => (v ? join(root, v.replace(/^\/+/, "")) : fallback);
  const d: Device = {
    root, configured, type, formats, convertTo,
    convert: yes(c.convert, true),
    name: c.name || legacy?.name || volumeName(root, type),
    musicDir: folder(c.music, legacy?.musicDir || join(root, "Music")),
    playlistDir: folder(c.playlists, legacy?.playlistDir || join(root, "Playlists")),
    audiobooksDir: folder(c.audiobooks, join(root, "Audiobooks")),
    podcastsDir: folder(c.podcasts, join(root, "Podcasts")),
    videosDir: folder(c.videos, join(root, "Videos")),
    content: contentOf(c, type),
    video: contentOf(c, type).includes("video"),
    videoSize: /^\d{2,4}x\d{2,4}$/.test(c.video_size ?? "") ? c.video_size : "320x240",
    bitrate: Math.max(32, Math.min(1411, Number(c.bitrate) || 320)),
    lyrics: yes(c.lyrics, true),
    art: yes(c.art, true),
    pathStyle: c.playlist_paths === "relative" ? "relative" : c.playlist_paths === "absolute" ? "absolute" : legacy?.pathStyle ?? "absolute",
    prefix: c.prefix ?? legacy?.prefix ?? "",
    eject: yes(c.eject, false),
  };
  try {
    const fs = statfsSync(root);
    d.size = fs.blocks * fs.bsize;
    d.free = fs.bavail * fs.bsize;
  } catch {}
  return d;
}

const volumeName = (root: string, type: string) => {
  const label = root.split("/").filter(Boolean).pop() ?? "Player";
  return type === "rockbox" && /^ipod$/i.test(label) ? "iPod" : label;
};

// The file written when you set up a player, with every option explained
export function writeConfig(d: Device) {
  const rel = (p: string) => p.slice(d.root.length).replace(/^\/+/, "");
  // [setting, comment]: comments line up in one column
  const rows: ([string, string?] | string)[] = [
    `# ${APP}: this file tells the app what this player is and how to fill it.`,
    `# Edit it here or in the app (Player settings). Lines starting with # are ignored.`,
    ``,
    [`name = ${d.name}`],
    [`type = ${d.type}`, "rockbox or generic"],
    ``,
    `# Folders on this drive`,
    [`music = ${rel(d.musicDir)}`],
    [`playlists = ${rel(d.playlistDir)}`],
    [`audiobooks = ${rel(d.audiobooksDir)}`],
    [`podcasts = ${rel(d.podcastsDir)}`],
    [`videos = ${rel(d.videosDir)}`],
    ``,
    `# What goes on this player: music, audiobooks, podcasts, video (leave one out to keep it off).`,
    `# Movies and shows are converted with ffmpeg to MPEG-2, which Rockbox's video player plays.`,
    [`sync = ${d.content.join(", ")}`],
    [`video_size = ${d.videoSize}`, "its screen; iPod Video/Classic: 320x240"],
    ``,
    `# What this player can play. With convert on, anything else is converted to convert_to at bitrate (kbps);`,
    `# with it off, original files are always copied as they are.`,
    [`convert = ${d.convert ? "yes" : "no"}`, "yes or no"],
    [`formats = ${d.formats.join(", ")}`],
    [`convert_to = ${d.convertTo}`, "mp3, m4a, ogg, opus or flac"],
    [`bitrate = ${d.bitrate}`],
    ``,
    [`lyrics = ${d.lyrics ? "yes" : "no"}`, ".lrc / .txt next to each song"],
    [`art = ${d.art ? "yes" : "no"}`, "cover.jpg in each album folder"],
    [`playlist_paths = ${d.pathStyle}`, "absolute or relative"],
    [`prefix = ${d.prefix}`, "e.g. /<HDD0> for Rockbox; empty = detect"],
    [`eject = ${d.eject ? "yes" : "no"}`, "safely eject when a sync is done, so you can just unplug"],
    ``,
  ];
  const lines = rows.map((r) => (typeof r === "string" ? r : r[1] ? `${r[0].padEnd(30)} # ${r[1]}` : r[0]));
  writeFileSync(join(d.root, CONFIG_NAME), lines.join("\n"));
}

// The audiobook and podcast folders are there from the start, ready for files you copy yourself too
export function ensureFolders(d: Device) {
  const dirs = [d.content.includes("audiobooks") && d.audiobooksDir, d.content.includes("podcasts") && d.podcastsDir];
  for (const dir of dirs.filter((x): x is string => !!x)) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {} // a read-only or full drive: the sync reports that properly
  }
}

// Apply a change from the UI and save it to the player
export function updateConfig(d: Device, body: any): Device {
  const next = { ...d };
  if (typeof body.name === "string" && body.name.trim()) next.name = body.name.trim().slice(0, 60);
  if (body.type === "rockbox" || body.type === "generic") next.type = body.type;
  const inside = (v: unknown) => typeof v === "string" && v.trim() ? join(d.root, v.trim().replace(/^\/+/, "").replace(/\.\.(\/|$)/g, "")) : null;
  next.musicDir = inside(body.music) ?? next.musicDir;
  next.playlistDir = inside(body.playlists) ?? next.playlistDir;
  next.audiobooksDir = inside(body.audiobooks) ?? next.audiobooksDir;
  next.podcastsDir = inside(body.podcasts) ?? next.podcastsDir;
  next.videosDir = inside(body.videos) ?? next.videosDir;
  if (typeof body.videoSize === "string" && /^\d{2,4}x\d{2,4}$/.test(body.videoSize.trim())) next.videoSize = body.videoSize.trim();
  if (Array.isArray(body.formats)) next.formats = body.formats.map(String).map((s: string) => s.toLowerCase().trim()).filter((s: string) => /^[a-z0-9]{2,5}$/.test(s));
  if (FORMATS.includes(body.convertTo)) next.convertTo = body.convertTo;
  if (Number.isFinite(body.bitrate)) next.bitrate = Math.max(32, Math.min(1411, Math.round(body.bitrate)));
  for (const k of ["convert", "lyrics", "art", "eject"] as const) if (typeof body[k] === "boolean") next[k] = body[k];
  if (Array.isArray(body.content)) next.content = CONTENT.filter((x) => body.content.includes(x));
  // the older single switch
  if (typeof body.video === "boolean" && !Array.isArray(body.content)) {
    next.content = CONTENT.filter((x) => (x === "video" ? body.video : next.content.includes(x)));
  }
  next.video = next.content.includes("video");
  if (body.pathStyle === "absolute" || body.pathStyle === "relative") next.pathStyle = body.pathStyle;
  if (typeof body.prefix === "string") next.prefix = body.prefix.trim();
  writeConfig(next);
  ensureFolders(next);
  return { ...next, configured: true };
}

// ---- Finding players ----

// Where desktops and fstab usually mount drives
export function volumes() {
  const user = process.env.USER ?? "";
  const roots = env.onlyPlayerPaths ? [] : ["/Volumes", `/media/${user}`, `/run/media/${user}`, "/media", "/mnt"];
  const out = new Set<string>(env.playerPaths.filter((p) => existsSync(p)));
  for (const r of roots) {
    try {
      for (const v of readdirSync(r)) {
        const p = join(r, v);
        if (v !== user && !/^(Macintosh HD|Recovery|Preboot|VM|Data)$/.test(v) && statSync(p).isDirectory()) out.add(p);
      }
    } catch {}
  }
  return [...out];
}

// Older versions had you pick the iPod's music folder by hand; it still counts as a player
function legacyPlayer(): Device | null {
  if (!settings.musicDir || !existsSync(settings.musicDir)) return null;
  let root = settings.mountRoot || dirname(settings.musicDir);
  if (!settings.mountRoot) {
    try {
      const dev = statSync(settings.musicDir).dev;
      root = settings.musicDir;
      while (dirname(root) !== root && statSync(dirname(root)).dev === dev) root = dirname(root);
    } catch {}
  }
  return build(root, readConfig(root) ?? {}, existsSync(join(root, CONFIG_NAME)), {
    musicDir: settings.musicDir, playlistDir: settings.playlistDir || undefined, pathStyle: settings.pathStyle, prefix: settings.devicePrefix,
  });
}

export function findPlayers(): Device[] {
  const found = new Map<string, Device>();
  const legacy = legacyPlayer();
  if (legacy) found.set(legacy.root, legacy);
  for (const root of volumes()) {
    if (found.has(root)) continue;
    const c = readConfig(root);
    if (c) found.set(root, build(root, c, true));
    else if (existsSync(join(root, ".rockbox"))) found.set(root, build(root, {}, false));
  }
  return [...found.values()];
}

// Drives that aren't players yet, for "Set up a player"
export const otherDrives = () => {
  const players = new Set(findPlayers().map((d) => d.root));
  return volumes().filter((v) => !players.has(v));
};

// Turn any drive into a player by writing its nightly-sync.txt
export function setUpPlayer(root: string, body: any = {}) {
  if (!volumes().includes(root) && !findPlayers().some((d) => d.root === root)) throw new Error("That drive isn't connected");
  return updateConfig(build(root, readConfig(root) ?? {}, false), body);
}

// ---- The player being synced or shown ----

let current: Device | null = null;
export const active = () => current;
export const useDevice = (d: Device | null) => (current = d);
// A mount point folder can outlive the drive (fstab mounts), so look for something on the drive itself
export const isConnected = (d: Device | null = current) =>
  !!d && (existsSync(join(d.root, CONFIG_NAME)) || existsSync(join(d.root, ".rockbox")) || existsSync(d.musicDir));
