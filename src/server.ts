import { existsSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { hasFfmpeg } from "./convert";
import {
  cleanOptions, countDismissed, countPicks, deletePick, getMeta, dismissMissing, listMissing, listPicks, restoreDismissed, savePick, settings,
  updateSettings, type Pick,
} from "./db";
import { active, findPlayers, isConnected, otherDrives, setUpPlayer, updateConfig, useDevice, type Device } from "./device";
import { eject, notify } from "./dock";
import { APP, env, ROOT, VERSION } from "./env";
import { allFiles, hasCopy, loadIndex } from "./files";
import { lastfmReady } from "./lastfm";
import { devicePrefix, playlistEntry, songPath } from "./layout";
import { art, ensureAlbums, libraries, listPlaylists, search, sourceLabels, topAlbums, topArtists, topSongs } from "./library";
import { buildPlan, type Plan } from "./plan";
import { addUpload, listUploads, removeUpload, type Category } from "./sources/local";
import { keepSong, type Song } from "./sources/types";
import { playerHasKeys, playerListInfo, pullFromPlayer } from "./state";
import { checkPlaylists, lastReport, progress, runSync, type Report } from "./sync";
import { importFromPlayer } from "./importer";
import { browse, mediaArt, mediaOnPlayer, onPlayer, ownsMedia, shelves, showDetail } from "./media";
import type { MediaKind, Shelf } from "./sources/media";

const INDEX_HTML = join(ROOT, "index.html");

// ---- Which player the UI shows: the one syncing, the one you chose, or the first plugged in ----

let players: Device[] = findPlayers();
let chosen = "";

function showPlayer() {
  if (progress.running) return active();
  const d = players.find((p) => p.root === chosen) ?? players[0] ?? null;
  const moved = d?.root !== active()?.root;
  useDevice(d); // a fresh copy, so edits to nightly-sync.txt show up
  if (moved) {
    loadIndex();
    invalidate();
  }
  return d;
}

// ---- What's wanted, for the UI (Last.fm is left to real syncs: it's slow) ----

let planP: Promise<Plan> | null = null;
let planAt = 0;
function uiPlan(fresh = false) {
  if (!active()) return Promise.reject(new Error("No player connected"));
  if (fresh || !planP || Date.now() - planAt > 120_000) {
    planAt = Date.now();
    const p = buildPlan({ withLastfm: false });
    p.catch(() => planP === p && (planP = null));
    planP = p;
  }
  return planP;
}
const invalidate = () => (planP = null);

// ---- Syncing: on demand, when a player is plugged in, and nightly. One player at a time. ----

type Job = { root: string; why: string; dryRun: boolean; isRetry?: boolean; importOnly?: boolean };
const queue: Job[] = [];
// A sync that didn't finish tries again: as soon as the player is back, or a few times 15 minutes apart
const RETRIES = 3;
const retries = new Map<string, { attempt: number; at: number; onPlugIn: boolean; timer?: Timer }>();
const retryOf = (root: string) => retries.get(root) ?? retries.set(root, { attempt: 0, at: 0, onPlugIn: false }).get(root)!;
let ejected: { name: string; at: number } | null = null;

function startSync(root: string, why: string, dryRun = false, isRetry = false) {
  if (!queue.some((j) => j.root === root && j.dryRun === dryRun)) queue.push({ root, why, dryRun, isRetry });
  if (!progress.running) next();
}

async function next() {
  const job = queue.shift();
  if (!job) return;
  const device = findPlayers().find((d) => d.root === job.root);
  if (!device) return next();
  if (job.importOnly) {
    console.log(`Building your list from ${device.name}`);
    try {
      await importFromPlayer(device, progress, (s) => env.dev && console.log(s));
    } catch (e) {
      console.log(`Import: ${(e as Error).message}`);
    }
    invalidate();
    useDevice(null);
    showPlayer();
    return next();
  }
  const r = retryOf(job.root);
  if (!job.dryRun) {
    clearTimeout(r.timer);
    r.at = 0;
    if (!job.isRetry) r.attempt = 0;
    notify(`Syncing ${device.name}`, "Leave it plugged in; you'll get a note when it's done.");
  }
  console.log(`Sync ${device.name} (${job.why}${job.dryRun ? ", preview" : ""})`);
  const report = await runSync({ device, dryRun: job.dryRun, log: (s) => env.dev && console.log(s) });
  if (report.error) console.log(`Sync: ${report.error}`);
  invalidate();
  if (!job.dryRun) await finished(device, report, r);
  useDevice(null); // let the UI pick again
  players = findPlayers();
  showPlayer();
  next();
}

async function finished(device: Device, report: Report, r: ReturnType<typeof retryOf>) {
  const unfinished = !!(report.error || report.failed.length || report.remaining);
  const queued = queue.some((j) => j.root === device.root && !j.dryRun);
  if (!unfinished) r.attempt = 0;
  else if (!isConnected(device)) r.onPlugIn = true;
  else if (r.attempt < RETRIES && !queued) {
    r.attempt++;
    r.at = Date.now() + 15 * 60_000;
    r.timer = setTimeout(() => startSync(device.root, `retry ${r.attempt} of ${RETRIES}`, false, true), r.at - Date.now());
  }
  const copied = report.copied ? `${report.copied} new ${report.copied === 1 ? "song" : "songs"}` : "nothing new";
  let ejectNote = "";
  if (!report.error && device.eject && !queued && isConnected(device)) {
    const err = await eject(device);
    ejectNote = err ? ` Couldn't eject: ${err}` : " Safe to unplug.";
    if (!err) ejected = { name: device.name, at: Date.now() };
  }
  if (report.error) notify(`${device.name}: sync stopped`, report.error);
  else notify(`${device.name} is up to date`, `${copied}${report.failed.length ? `, ${report.failed.length} failed` : ""}.${ejectNote}`);
}

// Watch for players coming and going
let lastNightly = "";
setInterval(() => {
  const before = new Set(players.map((d) => d.root));
  players = findPlayers();
  for (const d of players) {
    if (before.has(d.root)) continue;
    const r = retryOf(d.root);
    ejected = null;
    // Show what the player's list adds straight away, even before (or without) a sync
    try {
      const m = pullFromPlayer(d);
      if (m.added || m.removed || m.rules) invalidate();
    } catch {}
    // Give the drive a moment to settle after mounting
    if (r.onPlugIn) setTimeout(() => startSync(d.root, "back, finishing the last sync"), 3000);
    else if (settings.auto) setTimeout(() => startSync(d.root, "plugged in"), 3000);
    r.onPlugIn = false;
  }
  if (!progress.running) showPlayer();
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  if (settings.nightlyAt === hhmm && lastNightly !== now.toDateString()) {
    lastNightly = now.toDateString();
    players.forEach((d) => startSync(d.root, "nightly"));
  }
}, 5_000);

// ---- Helpers ----

const pickKey = (p: { kind: string; id: string }) => `${p.kind}:${p.id}`;
const picked = () => new Set(listPicks().map(pickKey));

async function annotate(list: Song[]) {
  await ensureAlbums(list.map((s) => s.albumId)).catch(() => {});
  const want = await uiPlan().then((p) => p.songIds, () => new Set<string>());
  const mine = picked();
  const on = isConnected(active());
  return list.map((s) => ({
    ...s,
    onDevice: on && (existsSync(songPath(s).file) || hasCopy(s)),
    wanted: want.has(s.id),
    picked: mine.has(`song:${s.id}`),
  }));
}

// Albums on the player, including music you put there yourself
function playerAlbums() {
  const groups = new Map<string, { artist: string; album: string; tracks: number; yours: boolean; art: string | null }>();
  for (const f of allFiles()) {
    const g = groups.get(f.album_key) ?? { artist: f.album_artist, album: f.album || "(no album)", tracks: 0, yours: false, art: null };
    g.tracks++;
    if (!f.by_app) g.yours = true;
    // Navidrome serves art by song id ("mf-…"); other libraries by their own namespaced id
    if (f.song_id && !g.art) g.art = f.song_id.includes(":") ? f.song_id : `mf-${f.song_id}`;
    groups.set(f.album_key, g);
  }
  return [...groups.values()].sort((a, b) => a.artist.localeCompare(b.artist) || a.album.localeCompare(b.album));
}

const playerJson = (d: Device) => ({
  root: d.root, name: d.name, type: d.type, configured: d.configured, connected: isConnected(d),
  music: relative(d.root, d.musicDir), playlists: relative(d.root, d.playlistDir),
  audiobooks: relative(d.root, d.audiobooksDir), podcasts: relative(d.root, d.podcastsDir), videos: relative(d.root, d.videosDir),
  video: d.video, videoSize: d.videoSize, content: d.content,
  formats: d.formats, convertTo: d.convertTo, bitrate: d.bitrate, lyrics: d.lyrics, art: d.art, eject: d.eject,
  pathStyle: d.pathStyle, prefix: d.prefix, size: d.size ?? null, free: d.free ?? null,
  lastSync: lastReport(d.root)?.finishedAt ?? null,
  shared: playerListInfo(d), // the list it carries: { savedAt, savedBy, picks }
  hasKeys: playerHasKeys(d),
  convert: d.convert,
  imported: (() => {
    try {
      return JSON.parse(getMeta(`import:${d.root}`) ?? "null");
    } catch {
      return null;
    }
  })(),
});

const authorized = (req: Request) => {
  if (!env.uiPassword) return true;
  const [, b64] = (req.headers.get("authorization") ?? "").split(" ");
  return !!b64 && atob(b64).split(":").slice(1).join(":") === env.uiPassword;
};

const BOOT = Date.now();
const devVersion = () => `${BOOT}-${statSync(INDEX_HTML).mtimeMs}`;
const findRoot = (root: unknown) => players.find((d) => d.root === root);

// ---- HTTP ----

Bun.serve({
  port: env.port,
  hostname: env.host,
  idleTimeout: 120,
  maxRequestBodySize: 2 * 1024 ** 3, // uploads: a long FLAC or WAV can be big
  async fetch(req) {
    if (!authorized(req)) return new Response("Password required", { status: 401, headers: { "www-authenticate": `Basic realm="${APP}"` } });
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path === "/") return new Response(Bun.file(INDEX_HTML));
      const device = showPlayer();

      if (path === "/api/state") {
        let synced = 0, total = 0;
        if (device && isConnected(device)) {
          try {
            const plan = await uiPlan();
            total = plan.songIds.size;
            synced = total - plan.downloads.filter((d) => !existsSync(d.path)).length;
          } catch {}
        }
        const r = device ? retryOf(device.root) : null;
        return Response.json({
          app: { name: APP, version: VERSION }, sources: sourceLabels(), libraries: libraries(), shelves: shelves(), settings, ffmpeg: hasFfmpeg,
          players: players.map(playerJson), player: device ? playerJson(device) : null, drives: otherDrives(),
          keys: { onPlayer: env.keysOnPlayer, from: env.keysFrom },
          synced, total, picks: countPicks(), uploads: listUploads().length, missing: listMissing().length,
          progress, queue: queue.map((j) => ({ root: j.root, why: j.why })),
          report: device ? lastReport(device.root) : lastReport(), lastfm: lastfmReady(), ejected,
          retry: r && { at: r.at || null, attempt: r.attempt, of: RETRIES, onPlugIn: r.onPlugIn },
          example: device ? { prefix: devicePrefix(), entry: playlistEntry(join(device.musicDir, "Artist", "Album", "01 Song.flac")) } : null,
          dev: env.dev ? devVersion() : null,
        });
      }

      if (path === "/api/settings" && req.method === "POST") {
        updateSettings(await req.json());
        invalidate();
        return Response.json({ ok: true });
      }

      // Show a different player (when more than one is plugged in)
      if (path === "/api/player/show" && req.method === "POST") {
        chosen = (await req.json()).root ?? "";
        showPlayer();
        return Response.json({ ok: true });
      }

      // Change a player's nightly-sync.txt, or write one to turn any drive into a player
      if (path === "/api/player" && req.method === "POST") {
        const body = await req.json();
        const d = findRoot(body.root);
        const saved = d ? updateConfig(d, body) : setUpPlayer(body.root, body);
        players = findPlayers();
        chosen = saved.root;
        useDevice(null);
        showPlayer();
        return Response.json({ ok: true, player: playerJson(saved) });
      }

      if (path === "/api/player/eject" && req.method === "POST") {
        const d = findRoot((await req.json()).root);
        if (!d) return Response.json({ error: "That player isn't connected" }, { status: 404 });
        if (progress.running && active()?.root === d.root) return Response.json({ error: "Wait for the sync to finish" }, { status: 409 });
        const err = await eject(d);
        if (err) return Response.json({ error: err }, { status: 500 });
        ejected = { name: d.name, at: Date.now() };
        return Response.json({ ok: true });
      }

      // Build your list from what's on the player (queued like a sync)
      if (path === "/api/player/import" && req.method === "POST") {
        const d = findRoot((await req.json()).root) ?? device;
        if (!d) return Response.json({ error: "No player connected" }, { status: 409 });
        queue.push({ root: d.root, why: "build list", dryRun: false, importOnly: true });
        if (!progress.running) next();
        return Response.json({ ok: true });
      }

      if (path === "/api/player/contents") {
        return Response.json({
          connected: isConnected(device), albums: device ? playerAlbums() : [], playlists: device ? checkPlaylists() : [],
          media: device ? mediaOnPlayer(device) : [],
        });
      }

      // One show's seasons, episodes and extras
      if (path === "/api/media/show") {
        return Response.json(await showDetail(url.searchParams.get("id") ?? "", device && isConnected(device) ? device : null));
      }

      // Audiobooks, podcasts, movies and shows to pick from
      if (path === "/api/media") {
        const shelf = url.searchParams.get("shelf") as Shelf;
        if (!["book", "podcast", "movie", "series"].includes(shelf)) return Response.json({ error: "Unknown shelf" }, { status: 400 });
        const mine = picked();
        const cards = await browse(shelf, url.searchParams.get("q")?.trim() || undefined);
        return Response.json(cards.map((c) => ({ ...c, picked: mine.has(pickKey(c)) })));
      }

      if (path === "/api/top") {
        const kind = url.searchParams.get("kind");
        if (kind === "albums" || kind === "artists") {
          const mine = picked();
          const list = kind === "albums" ? (await topAlbums()).slice(0, 100) : await topArtists();
          return Response.json(list.map((p) => ({ ...p, picked: mine.has(pickKey(p)) })));
        }
        return Response.json(await annotate(await topSongs()));
      }

      if (path === "/api/search") {
        const q = url.searchParams.get("q")?.trim();
        if (!q) return Response.json({ artists: [], albums: [], songs: [], media: {} });
        // Music, and every shelf (movies, shows, audiobooks, podcasts) at once; one library being down
        // doesn't hide the others' results
        const [music, ...found] = await Promise.allSettled([search(q), ...shelves().map((s) => browse(s, q))]);
        const r = music.status === "fulfilled" ? music.value : { artists: [], albums: [], songs: [] };
        if (music.status === "rejected" && found.every((f) => f.status === "rejected")) throw music.reason;
        const mine = picked();
        const flag = (p: any) => ({ ...p, picked: mine.has(pickKey(p)) });
        const media = Object.fromEntries(
          shelves().map((s, i) => [s, found[i].status === "fulfilled" ? (found[i] as PromiseFulfilledResult<any[]>).value.slice(0, 20).map(flag) : []]),
        );
        return Response.json({ artists: r.artists.map(flag), albums: r.albums.map(flag), songs: await annotate(r.songs), media });
      }

      if (path === "/api/playlists") {
        const mine = new Map(listPicks().map((p) => [pickKey(p), p]));
        return Response.json(
          (await listPlaylists()).map((l) => {
            const p = mine.get(`playlist:${l.id}`);
            return {
              kind: "playlist", id: l.id, name: l.name, art: l.art,
              sub: `${l.songCount} ${l.songCount === 1 ? "song" : "songs"}`,
              picked: !!p, withAlbums: !!p?.withAlbums,
            };
          }),
        );
      }

      // Files you drop into the app: PUT one file per request, body = the file
      if (path === "/api/files" && req.method === "PUT") {
        const name = url.searchParams.get("name")?.split(/[\\/]/).pop();
        if (!name || !req.body) return Response.json({ error: "No file" }, { status: 400 });
        const cat = url.searchParams.get("category");
        const category = ["music", "audiobook", "podcast", "video"].includes(cat ?? "") ? (cat as Category) : undefined;
        const song = await addUpload(name, req.body, category);
        invalidate();
        return Response.json({ ok: true, song });
      }
      if (path === "/api/files" && req.method === "GET") {
        // Music uploads are checked like songs; audiobooks, podcasts and videos have their own folders
        const ups = listUploads();
        const music = await annotate(ups.filter((u) => u.category === "music"));
        const kinds: Record<string, MediaKind> = { audiobook: "book", podcast: "podcast", video: "video" };
        const on = device && isConnected(device) ? device : null;
        const media = await Promise.all(ups.filter((u) => u.category !== "music").map(async (u) => ({
          ...u, wanted: true, picked: true, onDevice: on ? await onPlayer(on, { kind: kinds[u.category], id: u.id }) : false,
        })));
        const byId = new Map([...music, ...media].map((u) => [u.id, u]));
        return Response.json(ups.map((u) => byId.get(u.id)));
      }
      if (path === "/api/files" && req.method === "POST") {
        // "Sync now" after a batch of uploads
        if (device && isConnected(device)) startSync(device.root, "files added");
        return Response.json({ ok: true });
      }
      if (path.startsWith("/api/files/") && req.method === "DELETE") {
        removeUpload(decodeURIComponent(path.slice("/api/files/".length)));
        invalidate();
        return Response.json({ ok: true });
      }

      if (path === "/api/missing") return Response.json({ songs: listMissing(), dismissed: countDismissed(), lastfm: lastfmReady() });

      if (path === "/api/missing.csv") {
        const cell = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
        const rows = listMissing().map((m) =>
          [m.artist, m.title, m.plays, m.lists.join("; "), new Date(m.first_seen).toISOString().slice(0, 10)].map(cell).join(","));
        return new Response(["Artist,Title,Plays,Seen in,First seen", ...rows].join("\n") + "\n", {
          headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="missing-songs.csv"' },
        });
      }

      if (path === "/api/missing/dismiss" && req.method === "POST") {
        dismissMissing((await req.json()).key);
        return Response.json({ ok: true });
      }

      if (path === "/api/missing/restore" && req.method === "POST") {
        restoreDismissed();
        return Response.json({ ok: true });
      }

      if (path === "/api/picks" && req.method === "GET") return Response.json(listPicks());

      // Add a batch of picks. Re-adding a playlist updates its "with albums" choice.
      if (path === "/api/picks" && req.method === "POST") {
        const { items }: { items: Pick[] } = await req.json();
        for (const item of items) {
          savePick({
            kind: item.kind, id: item.id, name: item.name, sub: item.sub, art: item.art,
            song: item.kind === "song" && item.song ? keepSong(item.song) : undefined,
            withAlbums: item.kind === "playlist" && !!item.withAlbums,
            options: cleanOptions(item.options),
          });
        }
        invalidate();
        if (device && isConnected(device)) startSync(device.root, "list changed");
        return Response.json({ ok: true });
      }

      if (path.startsWith("/api/picks/") && req.method === "DELETE") {
        const [kind, ...id] = path.slice("/api/picks/".length).split("/");
        deletePick(kind, decodeURIComponent(id.join("/")));
        invalidate();
        return Response.json({ ok: true });
      }

      if (path === "/api/sync" && req.method === "POST") {
        const { dryRun, root, all } = await req.json().catch(() => ({}));
        const targets = all ? players : [findRoot(root) ?? device].filter((d): d is Device => !!d);
        if (!targets.length) return Response.json({ error: "No player connected" }, { status: 409 });
        targets.forEach((d) => startSync(d.root, "requested", !!dryRun));
        return Response.json({ ok: true });
      }

      if (path.startsWith("/art/")) {
        const id = decodeURIComponent(path.slice("/art/".length));
        const size = Number(url.searchParams.get("size")) || 300;
        const pic = ownsMedia(id) ? await mediaArt(id, size) : await art(id, size);
        const type = pic.headers.get("content-type") ?? "";
        if (!pic.ok || !type.startsWith("image/")) return new Response(null, { status: 404 });
        return new Response(pic.body, { headers: { "content-type": type, "cache-control": "max-age=86400" } });
      }

      return new Response("Not found", { status: 404 });
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 500 });
    }
  },
});

console.log(`${APP} running at http://${env.host === "0.0.0.0" ? "localhost" : env.host}:${env.port}`);
for (const d of players) {
  console.log(`  Found ${d.name} at ${d.root}${d.configured ? "" : " (no nightly-sync.txt yet; using defaults)"}`);
  try {
    pullFromPlayer(d); // already plugged in: take in its list now, not at the next sync
  } catch {}
}
