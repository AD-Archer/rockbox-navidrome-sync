import { existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { settings } from "./db";
import { active, playable } from "./device";
import { env } from "./env";
import { sourceOfSong } from "./library";
import { uploadPath } from "./sources/local";
import { failForGood, type Convert, type Song } from "./sources/types";

// Getting a song onto the player in a format it can play:
//   - plays it as is: the original file is copied
//   - otherwise it's converted, by the music server (Jellyfin and Navidrome both transcode) or by ffmpeg on
//     this computer ("Convert with" in Settings; uploads always use ffmpeg). Servers often drop tags when
//     converting, so converted MP3s get their tags written back from the library.

export const hasFfmpeg = !!Bun.which("ffmpeg");

const tmpDir = join(env.dataDir, "tmp");

export async function transfer(s: Song, file: string) {
  const d = active();
  if (!d) throw new Error("No player connected");
  const src = sourceOfSong(s);
  const part = file + ".part";
  try {
    if (playable(d, s.suffix)) {
      await Bun.write(part, await src.audio(s));
    } else {
      const want: Convert = { format: d.convertTo, bitrate: d.bitrate };
      const useServer = src.canConvert && (settings.convertWith === "server" || !hasFfmpeg);
      if (useServer) {
        const res = await src.audio(s, want);
        if (want.format === "mp3") await writeTaggedMp3(res, part, s, await coverJpeg(s));
        else await Bun.write(part, res);
      } else {
        if (!hasFfmpeg) throw failForGood(`${d.name} can't play .${s.suffix} files; install ffmpeg to convert them`);
        await convertHere(s, part, want);
      }
    }
    renameSync(part, file);
  } catch (e) {
    if (existsSync(part)) unlinkSync(part);
    throw e;
  }
}

// ---- ffmpeg on this computer ----

const CODEC: Record<Convert["format"], { args: (kbps: number) => string[]; muxer: string; cover: boolean }> = {
  mp3: { args: (k) => ["-c:a", "libmp3lame", "-b:a", `${k}k`, "-id3v2_version", "3"], muxer: "mp3", cover: true },
  m4a: { args: (k) => ["-c:a", "aac", "-b:a", `${Math.min(k, 320)}k`, "-movflags", "+faststart"], muxer: "ipod", cover: true },
  ogg: { args: (k) => ["-c:a", "libvorbis", "-b:a", `${Math.min(k, 500)}k`], muxer: "ogg", cover: false },
  opus: { args: (k) => ["-c:a", "libopus", "-b:a", `${Math.min(k, 256)}k`], muxer: "opus", cover: false },
  flac: { args: () => ["-c:a", "flac"], muxer: "flac", cover: true },
};

type Input = { url: string; headers?: Record<string, string> };

// Runs ffmpeg niced, so a conversion doesn't make the rest of the machine sluggish. The input's headers can
// hold a login token, so neither they nor the command line are ever logged.
async function run(input: Input, args: string[]) {
  const headers = input.headers ? ["-headers", Object.entries(input.headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")] : [];
  const p = Bun.spawn(["nice", "-n", "10", "ffmpeg", "-nostdin", "-v", "error", "-y", ...headers, "-i", input.url, ...args], { stdout: "ignore", stderr: "pipe" });
  const err = await new Response(p.stderr).text();
  if ((await p.exited) !== 0) throw new Error(`ffmpeg: ${reason(err)}`);
}

// ffmpeg's last line is usually the generic "Error opening output files"; the cause is a line or two above
function reason(stderr: string) {
  const lines = stderr.trim().split("\n").map((l) => l.replace(/^\[[^\]]+\]\s*/, "").trim()).filter(Boolean);
  const telling = lines.filter((l) => !/^Error opening output files|^Conversion failed/i.test(l));
  return (telling.at(-1) ?? lines.at(-1) ?? "conversion failed").replace(/api_key=[^&\s]+/g, "api_key=…");
}

export async function ffmpegAudio(input: Input, output: string, want: Convert, withCover = true) {
  const c = CODEC[want.format];
  const maps = withCover && c.cover ? ["-map", "0:a:0", "-map", "0:v:0?", "-c:v", "copy", "-disposition:v:0", "attached_pic"] : ["-map", "0:a:0"];
  try {
    await run(input, [...maps, "-map_metadata", "0", ...c.args(want.bitrate), "-f", c.muxer, output]);
  } catch (e) {
    if (!withCover || !c.cover) throw e;
    await run(input, ["-map", "0:a:0", "-map_metadata", "0", ...c.args(want.bitrate), "-f", c.muxer, output]); // some covers won't copy
  }
}

// What Rockbox's video player (mpegplayer) plays: MPEG-2 video with MP2 audio in an MPEG program stream,
// scaled to fit the screen and letterboxed
export async function ffmpegVideo(input: Input, output: string, size = "320x240") {
  const [w, h] = size.split("x");
  await run(input, [
    // 0:V (capital) skips cover pictures embedded in MKVs, which count as video streams
    "-map", "0:V:0", "-map", "0:a:0?",
    "-vf", `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24000/1001`,
    "-c:v", "mpeg2video", "-b:v", "600k", "-maxrate", "1000k", "-bufsize", "1835k", "-g", "15",
    "-c:a", "mp2", "-b:a", "160k", "-ar", "44100", "-ac", "2",
    "-f", "mpeg", output,
  ]);
}

async function convertHere(s: Song, out: string, want: Convert) {
  // Uploads are already on this machine; library songs are fetched to a temporary file first
  let input = uploadPath(s.id);
  let tmp = "";
  if (!input) {
    mkdirSync(tmpDir, { recursive: true });
    tmp = input = join(tmpDir, `${Bun.hash(s.id).toString(36)}.${s.suffix || "bin"}`);
    await Bun.write(tmp, await sourceOfSong(s).audio(s));
  }
  try {
    await ffmpegAudio({ url: input }, out, want);
  } finally {
    if (tmp && existsSync(tmp)) unlinkSync(tmp);
  }
}

// ---- Tags for server-converted MP3s (ID3v2.3) ----

let lastCover: { album: string; data: Uint8Array | null } = { album: "", data: null };
async function coverJpeg(s: Song) {
  if (lastCover.album === s.albumId) return lastCover.data; // songs of one album arrive together
  let data: Uint8Array | null = null;
  try {
    const res = await sourceOfSong(s).art(sourceOfSong(s).albumArt(s), 500);
    if (res.ok && res.headers.get("content-type")?.startsWith("image/jpeg")) data = new Uint8Array(await res.arrayBuffer());
  } catch {}
  lastCover = { album: s.albumId, data };
  return data;
}

function id3(s: Song, cover: Uint8Array | null) {
  const enc = new TextEncoder();
  const frames: Uint8Array[] = [];
  const frame = (id: string, body: Uint8Array) => {
    const h = new Uint8Array(10);
    h.set(enc.encode(id));
    new DataView(h.buffer).setUint32(4, body.length);
    frames.push(h, body);
  };
  // UTF-16 with BOM: the one Unicode encoding ID3v2.3 allows
  const text = (id: string, v: string | number | undefined) => {
    if (v === undefined || v === "" || v === 0) return;
    const str = String(v);
    const body = new Uint8Array(3 + str.length * 2);
    body.set([1, 0xff, 0xfe]);
    for (let i = 0; i < str.length; i++) new DataView(body.buffer).setUint16(3 + i * 2, str.charCodeAt(i), true);
    frame(id, body);
  };
  text("TIT2", s.title);
  text("TPE1", s.artist);
  text("TPE2", s.albumArtist);
  text("TALB", s.album);
  text("TRCK", s.trackNumber);
  text("TPOS", s.discNumber);
  text("TYER", s.year);
  if (cover) frame("APIC", new Uint8Array([0, ...enc.encode("image/jpeg"), 0, 3, 0, ...cover]));
  const size = frames.reduce((n, f) => n + f.length, 0);
  const head = new Uint8Array(10);
  head.set([0x49, 0x44, 0x33, 3, 0, 0]);
  [21, 14, 7, 0].forEach((shift, i) => (head[6 + i] = (size >> shift) & 0x7f)); // synchsafe
  return [head, ...frames];
}

// Stream the server's MP3 to disk with our tag in front, dropping any tag the server wrote
async function writeTaggedMp3(res: Response, file: string, s: Song, cover: Uint8Array | null) {
  const out = Bun.file(file).writer();
  for (const part of id3(s, cover)) out.write(part);
  const reader = res.body!.getReader();
  let head = new Uint8Array(0);
  let skip = -1; // bytes of the server's own tag still to drop; -1 = not known yet
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let chunk = value;
    if (skip < 0) {
      head = new Uint8Array([...head, ...chunk]);
      if (head.length < 10) continue;
      const tagged = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
      skip = tagged ? 10 + ((head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]) + (head[5] & 0x10 ? 10 : 0) : 0;
      chunk = head;
    }
    if (skip > 0) {
      const n = Math.min(skip, chunk.length);
      skip -= n;
      chunk = chunk.subarray(n);
    }
    if (chunk.length) out.write(chunk);
  }
  if (skip < 0 && head.length) out.write(head); // tiny file, shorter than a tag header
  await out.end();
}
