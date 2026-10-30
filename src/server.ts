import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  countDismissed, countPicks, deletePick, dismissMissing, listMissing, listPicks, restoreDismissed, savePick, settings,
  updateSettings, type Pick,
} from "./db";
import { env, ROOT } from "./env";
import { allFiles, hasCopy, loadIndex } from "./ipod";
import { lastfmReady } from "./lastfm";
import { connected, devicePrefix, mountRoot, playlistDir, playlistEntry, songPath } from "./layout";
import { ensureAlbums, listPlaylists, rest, search, slim, topAlbums, topArtists, topSongs, type Song } from "./navidrome";
import { buildPlan, type Plan } from "./plan";
import { checkPlaylists, lastReport, progress, runSync } from "./sync";

const INDEX_HTML = join(ROOT, "index.html");

// ---- What's wanted, for the UI (Last.fm is left to real syncs: it's slow) ----

let planP: Promise<Plan> | null = null;
let planAt = 0;
function uiPlan(fresh = false) {
  if (fresh || !planP || Date.now() - planAt > 120_000) {
    planAt = Date.now();
    const p = buildPlan({ withLastfm: false });
    p.catch(() => planP === p && (planP = null));
    planP = p;
  }
  return planP;
}
const invalidate = () => (planP = null);

// ---- Running syncs: on demand, when the iPod is plugged in, and nightly ----

let again = false;
// A sync that didn't finish tries again: as soon as the iPod is back, or a few times 15 minutes apart
const RETRIES = 3;
const retry = { attempt: 0, at: 0, onPlugIn: false, timer: undefined as Timer | undefined };

function startSync(why: string, dryRun = false, isRetry = false) {
  if (progress.running) {
    if (!dryRun) again = true;
    return;
  }
  if (!dryRun) {
    clearTimeout(retry.timer);
    retry.at = 0;
    if (!isRetry) retry.attempt = 0;
  }
  console.log(`Sync (${why}${dryRun ? ", preview" : ""})`);
  runSync({ dryRun, log: (s) => env.dev && console.log(s) }).then((r) => {
    if (r.error) console.log(`Sync: ${r.error}`);
    loadIndex();
    invalidate();
    if (!dryRun) {
      const unfinished = !!(r.error || r.failed.length || r.remaining);
      if (!unfinished) retry.attempt = 0;
      else if (!connected()) retry.onPlugIn = true;
      else if (retry.attempt < RETRIES && !again) {
        retry.attempt++;
        retry.at = Date.now() + 15 * 60_000;
        retry.timer = setTimeout(() => startSync(`retry ${retry.attempt} of ${RETRIES}`, false, true), retry.at - Date.now());
      }
    }
    if (again) {
      again = false;
      startSync("changes during last sync");
    }
  });
}

let wasConnected = connected();
let lastNightly = "";
setInterval(() => {
  const now = connected();
  if (now && !wasConnected) {
    loadIndex();
    if (retry.onPlugIn) startSync("iPod back, finishing the last sync");
    else if (settings.auto) startSync("iPod plugged in");
    retry.onPlugIn = false;
  }
  wasConnected = now;
  const d = new Date();
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (settings.nightlyAt === hhmm && lastNightly !== d.toDateString() && now) {
    lastNightly = d.toDateString();
    startSync("nightly");
  }
}, 30_000);

// ---- Helpers ----

function volumes() {
  const roots = ["/Volumes", `/media/${process.env.USER}`, `/run/media/${process.env.USER}`, "/media", "/mnt"];
  const out = new Set<string>();
  for (const r of roots) {
    try {
      for (const v of readdirSync(r)) {
        const p = join(r, v);
        if (statSync(p).isDirectory() && v !== process.env.USER && !/^(Macintosh HD|Recovery)$/.test(v)) out.add(p);
      }
    } catch {}
  }
  return [...out];
}

const pickKey = (p: { kind: string; id: string }) => `${p.kind}:${p.id}`;
const picked = () => new Set(listPicks().map(pickKey));

async function annotate(list: Song[]) {
  await ensureAlbums(list.map((s) => s.albumId));
  const want = (await uiPlan()).songIds;
  const mine = picked();
  return list.map((s) => ({
    ...s,
    onDevice: connected() && (existsSync(songPath(s).file) || hasCopy(s)),
    wanted: want.has(s.id),
    picked: mine.has(`song:${s.id}`),
  }));
}

// Albums on the iPod, including music you put there yourself
function ipodAlbums() {
  const groups = new Map<string, { artist: string; album: string; tracks: number; yours: boolean; art: string | null }>();
  for (const f of allFiles()) {
    const g = groups.get(f.album_key) ?? { artist: f.album_artist, album: f.album || "(no album)", tracks: 0, yours: false, art: null };
    g.tracks++;
    if (!f.by_app) g.yours = true;
    if (f.song_id && !g.art) g.art = `mf-${f.song_id}`;
    groups.set(f.album_key, g);
  }
  return [...groups.values()].sort((a, b) => a.artist.localeCompare(b.artist) || a.album.localeCompare(b.album));
}

const authorized = (req: Request) => {
  if (!env.uiPassword) return true;
  const [, b64] = (req.headers.get("authorization") ?? "").split(" ");
  return !!b64 && atob(b64).split(":").slice(1).join(":") === env.uiPassword;
};

const BOOT = Date.now();
const devVersion = () => `${BOOT}-${statSync(INDEX_HTML).mtimeMs}`;

// ---- HTTP ----

Bun.serve({
  port: env.port,
  hostname: env.host,
  idleTimeout: 60,
  async fetch(req) {
    if (!authorized(req)) return new Response("Password required", { status: 401, headers: { "www-authenticate": 'Basic realm="iPod Sync"' } });
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path === "/") return new Response(Bun.file(INDEX_HTML));

      if (path === "/api/state") {
        const on = connected();
        let synced = 0, total = 0;
        try {
          const plan = await uiPlan();
          total = plan.songIds.size;
          synced = total - plan.downloads.filter((d) => !existsSync(d.path)).length;
        } catch {}
        const example = settings.musicDir ? playlistEntry(join(settings.musicDir, "Artist", "Album", "01 Song.flac")) : "";
        return Response.json({
          settings, connected: on, synced, total, picks: countPicks(), missing: listMissing().length, progress, report: lastReport(),
          volumes: volumes(), lastfm: lastfmReady(),
          retry: { at: retry.at || null, attempt: retry.attempt, of: RETRIES, onPlugIn: retry.onPlugIn },
          device: { mountRoot: mountRoot(), playlistDir: playlistDir(), devicePrefix: devicePrefix(), example },
          dev: env.dev ? devVersion() : null,
        });
      }

      if (path === "/api/settings" && req.method === "POST") {
        const before = settings.musicDir;
        updateSettings(await req.json());
        if (settings.musicDir !== before) loadIndex();
        wasConnected = connected();
        invalidate();
        return Response.json({ ok: true });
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
        if (!q) return Response.json({ artists: [], albums: [], songs: [] });
        const r = await search(q);
        const mine = picked();
        const flag = (p: any) => ({ ...p, picked: mine.has(pickKey(p)) });
        return Response.json({ artists: r.artists.map(flag), albums: r.albums.map(flag), songs: await annotate(r.songs) });
      }

      if (path === "/api/playlists") {
        const mine = new Map(listPicks().map((p) => [pickKey(p), p]));
        return Response.json(
          (await listPlaylists()).map((l) => {
            const p = mine.get(`playlist:${l.id}`);
            return {
              kind: "playlist", id: l.id, name: l.name, art: `pl-${l.id}`,
              sub: `${l.songCount} ${l.songCount === 1 ? "song" : "songs"}`,
              picked: !!p, withAlbums: !!p?.withAlbums,
            };
          }),
        );
      }

      if (path === "/api/ipod") {
        return Response.json({ connected: connected(), albums: ipodAlbums(), playlists: checkPlaylists() });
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
            song: item.kind === "song" && item.song ? slim(item.song) : undefined,
            withAlbums: item.kind === "playlist" && !!item.withAlbums,
          });
        }
        invalidate();
        if (connected()) startSync("list changed");
        return Response.json({ ok: true });
      }

      if (path.startsWith("/api/picks/") && req.method === "DELETE") {
        const [kind, id] = path.slice("/api/picks/".length).split("/");
        deletePick(kind, decodeURIComponent(id));
        invalidate();
        return Response.json({ ok: true });
      }

      if (path === "/api/sync" && req.method === "POST") {
        const { dryRun } = await req.json().catch(() => ({}));
        startSync("requested", !!dryRun);
        return Response.json({ ok: true });
      }

      if (path.startsWith("/art/")) {
        const id = encodeURIComponent(decodeURIComponent(path.slice("/art/".length)));
        const size = Number(url.searchParams.get("size")) || 300;
        const art = await rest("getCoverArt", `id=${id}&size=${size}`);
        const type = art.headers.get("content-type") ?? "";
        if (!art.ok || !type.startsWith("image/")) return new Response(null, { status: 404 });
        return new Response(art.body, { headers: { "content-type": type, "cache-control": "max-age=86400" } });
      }

      return new Response("Not found", { status: 404 });
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 500 });
    }
  },
});

console.log(`rockbox-navidrome-sync running at http://${env.host === "0.0.0.0" ? "localhost" : env.host}:${env.port}`);
