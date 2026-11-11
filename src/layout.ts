import { readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isSingle } from "./albums";
import { active, isConnected, playable, type Device } from "./device";
import type { Song } from "./sources/types";

// On the player:
//   <music>/<Artist>/<Album>/<disc-track> <Title>.<ext>
//   <music>/<Artist>/Singles/<Title>.<ext>
//   <playlists>/<Name>.m3u8

// FAT32-safe names (most players are FAT32 or exFAT formatted)
export const clean = (s: string) =>
  (s || "Unknown")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/[. ]+$/, "")
    .slice(0, 120) || "Unknown";

const dev = (): Device => {
  const d = active();
  if (!d) throw new Error("No player connected");
  return d;
};

// The extension a song gets on this player: its own, or the format it's converted to
export const targetSuffix = (s: Song, d = dev()) => (playable(d, s.suffix) ? s.suffix : d.convertTo);

export function songPath(s: Song, d = dev()) {
  const single = isSingle(s.albumId);
  const ext = targetSuffix(s, d);
  // A single filed under "Various Artists" belongs with the person who made it
  const artist = single && /^various artists$/i.test(s.albumArtist) ? s.artist : s.albumArtist || s.artist;
  if (single) {
    const dir = join(d.musicDir, clean(artist), "Singles");
    return { dir, single, file: join(dir, `${clean(s.title)}.${ext}`) };
  }
  const track = s.trackNumber ? String(s.trackNumber).padStart(2, "0") + " " : "";
  const disc = s.discNumber > 1 ? `${s.discNumber}-` : "";
  const dir = join(d.musicDir, clean(artist), clean(s.album));
  return { dir, single, file: join(dir, `${disc}${track}${clean(s.title)}.${ext}`) };
}

export const connected = () => isConnected(active());
export const musicDir = () => active()?.musicDir ?? "";
export const mountRoot = () => dev().root;
export const playlistDir = () => dev().playlistDir;

// Rockbox writes playlist entries like "/<HDD0>/Music/…": borrow that prefix from playlists already there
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

export const devicePrefix = () => (dev().prefix || (dev().type === "rockbox" ? detectDevicePrefix() : null) || "").replace(/\/+$/, "");

const slashes = (p: string) => p.split(sep).join("/");

// How a file on the player is written inside a playlist
export function playlistEntry(file: string) {
  if (dev().pathStyle === "relative") return slashes(relative(playlistDir(), file));
  return `${devicePrefix()}/${slashes(relative(mountRoot(), file))}`;
}

// The reverse, for checking playlists: where an entry points on this machine
export function resolveEntry(entry: string) {
  if (!entry.startsWith("/")) return isAbsolute(entry) ? entry : join(playlistDir(), entry);
  const prefix = devicePrefix();
  const rest = prefix && entry.startsWith(prefix + "/") ? entry.slice(prefix.length) : entry.replace(/^\/<[^>]+>/, "");
  return join(mountRoot(), rest);
}
