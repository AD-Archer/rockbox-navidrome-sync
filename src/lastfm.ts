import type { LastfmLists } from "./db";
import { env } from "./env";

// Playlists built from your Last.fm history. Tracks are matched to your library later (see plan.ts).

export type LfTrack = { artist: string; title: string; duration?: number; plays?: number };
export type LfPlaylist = { name: string; tracks: LfTrack[]; rareOnly?: boolean };

export const lastfmReady = () => !!(env.lastfmKey && env.lastfmUser);

async function call(method: string, params: Record<string, string | number>): Promise<any> {
  const q = new URLSearchParams({ method, api_key: env.lastfmKey, format: "json", ...params } as any);
  const res = await fetch(`https://ws.audioscrobbler.com/2.0/?${q}`);
  const j: any = await res.json();
  if (j.error) throw new Error(`Last.fm: ${j.message}`);
  return j;
}

const list = (x: any) => (Array.isArray(x) ? x : x ? [x] : []);
// Length in seconds, when Last.fm knows it (top and similar tracks); helps matching differently-tagged files
const track = (t: any): LfTrack => ({
  artist: t.artist?.name ?? t.artist?.["#text"] ?? "",
  title: t.name,
  duration: Number(t.duration) || undefined,
  plays: Number(t.playcount) || undefined,
});
const user = () => ({ user: env.lastfmUser });

const topTracks = async (period: string, limit = 50) =>
  list((await call("user.getTopTracks", { ...user(), period, limit })).toptracks?.track).map(track);

async function lovedTracks() {
  const out: LfTrack[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = (await call("user.getLovedTracks", { ...user(), limit: 200, page })).lovedtracks;
    out.push(...list(r?.track).map(track));
    if (page >= Number(r?.["@attr"]?.totalPages ?? 1)) break;
  }
  return out;
}

// What you've played at least twice in the last 2 weeks, most recently played first
async function heavyRotation() {
  const from = Math.floor(Date.now() / 1000) - 14 * 24 * 3600;
  const plays = new Map<string, { t: LfTrack; n: number; last: number }>();
  for (let page = 1; page <= 5; page++) {
    const r = (await call("user.getRecentTracks", { ...user(), from, limit: 200, page })).recenttracks;
    for (const t of list(r?.track)) {
      if (!t.date) continue; // "now playing"
      const key = `${t.artist?.["#text"]}|${t.name}`.toLowerCase();
      const p = plays.get(key) ?? { t: track(t), n: 0, last: 0 };
      p.n++;
      p.last = Math.max(p.last, Number(t.date.uts));
      plays.set(key, p);
    }
    if (page >= Number(r?.["@attr"]?.totalPages ?? 1)) break;
  }
  return [...plays.values()].filter((p) => p.n >= 2).sort((a, b) => b.last - a.last).slice(0, 50).map((p) => ({ ...p.t, plays: p.n }));
}

// Tracks similar to this month's favourites, scored by how many favourites point at them
async function discovery() {
  const seeds = await topTracks("1month", 15);
  const seen = new Set(seeds.map((t) => `${t.artist}|${t.title}`.toLowerCase()));
  const scores = new Map<string, { t: LfTrack; score: number }>();
  for (const seed of seeds) {
    const r = await call("track.getSimilar", { artist: seed.artist, track: seed.title, limit: 30, autocorrect: 1 }).catch(() => null);
    for (const t of list(r?.similartracks?.track)) {
      const key = `${t.artist?.name}|${t.name}`.toLowerCase();
      if (seen.has(key)) continue;
      const s = scores.get(key) ?? { t: track(t), score: 0 };
      s.score += Number(t.match) || 0;
      scores.set(key, s);
    }
  }
  return [...scores.values()].sort((a, b) => b.score - a.score).slice(0, 150).map((s) => s.t);
}

export async function lastfmPlaylists(lists: LastfmLists): Promise<LfPlaylist[]> {
  if (!lastfmReady()) return [];
  const jobs: [boolean, string, () => Promise<LfTrack[]>, boolean?][] = [
    [lists.top7, "Last.fm Top - 7 days", () => topTracks("7day")],
    [lists.top30, "Last.fm Top - month", () => topTracks("1month")],
    [lists.top365, "Last.fm Top - year", () => topTracks("12month")],
    [lists.heavy, "Last.fm Heavy rotation", heavyRotation],
    [lists.discovery, "Last.fm Discovery", discovery, true],
    [lists.loved, "Last.fm Loved", lovedTracks],
  ];
  const out: LfPlaylist[] = [];
  for (const [on, name, load, rareOnly] of jobs) {
    if (on) out.push({ name, tracks: await load(), rareOnly });
  }
  return out;
}
