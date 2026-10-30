import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { settings } from "./db";
import { isSingle, type Song } from "./navidrome";

// On the iPod:
//   <music>/<Artist>/<Album>/<disc-track> <Title>.<ext>
//   <music>/<Artist>/Singles/<Title>.<ext>
//   <playlists>/<Name>.m3u8

// FAT32-safe names (most iPods are FAT32 formatted)
export const clean = (s: string) =>
  (s || "Unknown")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/[. ]+$/, "")
    .slice(0, 120) || "Unknown";

export function songPath(s: Song) {
  const single = isSingle(s.albumId);
  // A single filed under "Various Artists" belongs with the person who made it
  const artist = single && /^various artists$/i.test(s.albumArtist) ? s.artist : s.albumArtist || s.artist;
  if (single) {
    const dir = join(settings.musicDir, clean(artist), "Singles");
    return { dir, single, file: join(dir, `${clean(s.title)}.${s.suffix}`) };
  }
  const track = s.trackNumber ? String(s.trackNumber).padStart(2, "0") + " " : "";
  const disc = s.discNumber > 1 ? `${s.discNumber}-` : "";
  const dir = join(settings.musicDir, clean(artist), clean(s.album));
  return { dir, single, file: join(dir, `${disc}${track}${clean(s.title)}.${s.suffix}`) };
}

export const connected = () => !!settings.musicDir && existsSync(settings.musicDir);

// The drive's mount point (/Volumes/IPOD, /media/ipod): walk up until the filesystem changes
export function mountRoot() {
  if (settings.mountRoot) return settings.mountRoot;
  let dir = settings.musicDir;
  try {
    const dev = statSync(dir).dev;
    while (dirname(dir) !== dir && statSync(dirname(dir)).dev === dev) dir = dirname(dir);
  } catch {
    dir = dirname(settings.musicDir);
  }
  return dir;
}

export const playlistDir = () => settings.playlistDir || join(mountRoot(), "Playlists");

// Rockbox writes playlist entries like "/<HDD0>/Music/…": borrow that prefix from playlists already on the iPod
export function detectDevicePrefix(): string | null {
  try {
    for (const name of readdirSync(playlistDir())) {
      if (!/\.m3u8?$/i.test(name) || name.startsWith("._")) continue;
      for (const line of readFileSync(join(playlistDir(), name), "utf8").replace(/^﻿/, "").split(/\r?\n/)) {
        const m = line.match(/^(\/<[^>]+>)\//);
        if (m) return m[1];
      }
    }
  } catch {}
  return null;
}

export const devicePrefix = () => (settings.devicePrefix || detectDevicePrefix() || "").replace(/\/+$/, "");

const slashes = (p: string) => p.split(sep).join("/");

// How a file on the iPod is written inside a playlist
export function playlistEntry(file: string) {
  if (settings.pathStyle === "relative") return slashes(relative(playlistDir(), file));
  return `${devicePrefix()}/${slashes(relative(mountRoot(), file))}`;
}

// The reverse, for checking playlists: where an entry points on this machine
export function resolveEntry(entry: string) {
  if (!entry.startsWith("/")) return isAbsolute(entry) ? entry : join(playlistDir(), entry);
  const prefix = devicePrefix();
  const rest = prefix && entry.startsWith(prefix + "/") ? entry.slice(prefix.length) : entry.replace(/^\/<[^>]+>/, "");
  return join(mountRoot(), rest);
}
