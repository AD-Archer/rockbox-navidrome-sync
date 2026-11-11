import { env } from "../env";
import { jfArt, jfAuth, jfItems, jfReq } from "./jellyfin";
import type { Episode, MediaCard, MediaFile, MediaSource, Shelf, ShowDetail } from "./media";

// Movies and shows from Jellyfin, for players that play video (Rockbox on a colour iPod). The files are read
// straight from Jellyfin by ffmpeg while it converts them, so nothing big is stored on this computer.

const jf = (id: string) => `jf:${id}`;
const raw = (id: string) => id.replace(/^jf:/, "");
const FIELDS = "Fields=MediaSources,Path,ChildCount,RecursiveItemCount,ProductionYear";
const TYPE: Partial<Record<Shelf, string>> = { movie: "Movie", series: "Series" };

const card = (i: any): MediaCard =>
  i.Type === "Series"
    ? { kind: "series", id: jf(i.Id), name: i.Name, art: jf(i.Id), sub: [i.ProductionYear, "Show"].filter(Boolean).join(" · "), count: i.RecursiveItemCount }
    : { kind: "video", id: jf(i.Id), name: i.Name, art: jf(i.Id), sub: [i.ProductionYear, i.SeriesName].filter(Boolean).join(" · ") };

const suffixOf = (i: any) =>
  String(i.MediaSources?.[0]?.Container ?? i.Container ?? i.Path?.split(".").pop() ?? "mkv").split(",")[0].toLowerCase();

const year = (i: any) => (i.ProductionYear ? ` (${i.ProductionYear})` : "");
const episodeName = (e: any) =>
  `S${String(e.ParentIndexNumber ?? 0).padStart(2, "0")}E${String(e.IndexNumber ?? 0).padStart(2, "0")} ${e.Name ?? ""}`.trim();

// Rockbox needs MPEG-2. Many ffmpeg builds can't decode what's in a library: Fedora's default ffmpeg-free has
// no HEVC decoder and only a stub for H.264. So Jellyfin, whose own ffmpeg reads anything, converts first, to
// MPEG-2 at about the player's size, which every ffmpeg decodes; ffmpeg here then fits it to the screen. It
// also means a small stream crosses the network instead of a multi-GB file.
const small = async (id: string) => {
  const { token } = await jfAuth();
  const q = new URLSearchParams({
    static: "false", videoCodec: "mpeg2video", audioCodec: "mp2", maxWidth: "640", maxHeight: "480", videoBitRate: "1500000",
    audioBitRate: "192000", audioChannels: "2", api_key: token,
  });
  return { url: `${env.jellyfinUrl}/Videos/${id}/stream.ts?${q}` };
};

// Movies and shows apart, shows by season, like Jellyfin itself:
//   Movies/<Title (Year)>
//   TV Shows/<Show>/Season 01/S01E02 <Title>   (season 0: Specials)
//   TV Shows/<Show>/Extras/<Title>
export const SHOWS = "TV Shows";
export const seasonFolder = (n: number) => (n ? `Season ${String(n).padStart(2, "0")}` : "Specials");

function file(i: any, folder?: string[]): MediaFile {
  const episode = i.Type === "Episode";
  // An extra's pick carries its show (["Show", "Extras"]); anything else that isn't an episode is a film
  const extra = !episode && i.Type !== "Movie" && folder?.length;
  return {
    id: jf(i.Id),
    folder: episode
      ? [SHOWS, i.SeriesName ?? "Unknown show", seasonFolder(i.ParentIndexNumber ?? 0)]
      : extra ? [SHOWS, folder![0], "Extras"] : ["Movies"],
    formerly: episode ? [i.SeriesName ?? "Shows"] : extra ? folder : undefined,
    name: episode ? episodeName(i) : `${i.Name}${i.Type === "Movie" ? year(i) : ""}`,
    suffix: suffixOf(i),
    type: "video",
    input: () => small(i.Id),
    // ffmpeg can't send Jellyfin's auth header form, but Jellyfin also takes the token as a query parameter
    original: async () => ({ url: `${env.jellyfinUrl}/Videos/${i.Id}/stream?static=true&api_key=${(await jfAuth()).token}` }),
  };
}

const byEpisode = (a: any, b: any) => (a.ParentIndexNumber ?? 0) - (b.ParentIndexNumber ?? 0) || (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0);

// Every real episode of a show (not "virtual" ones Jellyfin knows of but doesn't have), specials included
async function episodesOf(seriesId: string, seasonId?: string): Promise<any[]> {
  const res = await jfReq(`/Shows/${seriesId}/Episodes?userId={user}&enableUserData=true&${FIELDS}${seasonId ? `&seasonId=${seasonId}` : ""}`);
  if (!res.ok) throw new Error(res.status === 404 ? "Show not found in Jellyfin" : `Jellyfin returned ${res.status}`);
  return ((((await res.json()) as any).Items ?? []) as any[]).filter((e) => e.LocationType !== "Virtual").sort(byEpisode);
}

async function files(
  pick: { kind: string; id: string },
  { latest, order, folder }: { latest: number; order: "newest" | "unwatched"; folder?: string[] },
): Promise<MediaFile[]> {
  if (pick.kind === "video") {
    const [i] = await jfItems(`ids=${raw(pick.id)}&${FIELDS}`);
    return i ? [file(i, folder)] : [];
  }
  if (pick.kind === "season") {
    const [season] = await jfItems(`ids=${raw(pick.id)}`);
    if (!season) throw new Error("Season not found in Jellyfin");
    return (await episodesOf(season.SeriesId, season.Id)).map((e) => file(e));
  }
  // A whole show, kept up to date: its newest episodes, or your next unwatched ones. Specials (season 0)
  // aren't "newest", so they only come in when picked themselves.
  const all = (await episodesOf(raw(pick.id))).filter((e) => (e.ParentIndexNumber ?? 0) > 0);
  const chosen = order === "unwatched" ? all.filter((e) => !e.UserData?.Played).slice(0, latest) : all.slice(-latest);
  return chosen.map((e) => file(e));
}

// A show's seasons (Specials included), episodes and extras, for picking parts of it
async function show(id: string): Promise<ShowDetail> {
  const [series] = await jfItems(`ids=${raw(id)}`);
  if (!series) throw new Error("Show not found in Jellyfin");
  const [seasonsRes, episodes, extrasRes] = await Promise.all([
    jfReq(`/Shows/${raw(id)}/Seasons?userId={user}`),
    episodesOf(raw(id)),
    jfReq(`/Items/${raw(id)}/SpecialFeatures?userId={user}`),
  ]);
  const seasons: any[] = seasonsRes.ok ? (((await seasonsRes.json()) as any).Items ?? []) : [];
  const extrasJson: any = extrasRes.ok ? await extrasRes.json() : [];
  const extras: any[] = Array.isArray(extrasJson) ? extrasJson : extrasJson.Items ?? [];
  const ep = (e: any): Episode => ({
    id: jf(e.Id), name: e.Name ?? "", season: e.ParentIndexNumber ?? 0, number: e.IndexNumber ?? 0, played: !!e.UserData?.Played,
    premiered: e.PremiereDate?.slice(0, 10),
  });
  return {
    id: jf(series.Id), name: series.Name, art: jf(series.Id),
    seasons: seasons
      .map((s) => ({
        id: jf(s.Id), name: s.Name ?? (s.IndexNumber ? `Season ${s.IndexNumber}` : "Specials"), number: s.IndexNumber ?? 0,
        episodes: episodes.filter((e) => e.SeasonId === s.Id || (!e.SeasonId && (e.ParentIndexNumber ?? 0) === (s.IndexNumber ?? 0))).map(ep),
      }))
      .filter((s) => s.episodes.length),
    extras: extras.map((x) => ({ id: jf(x.Id), name: x.Name ?? "Extra", kind: x.ExtraType ?? x.Type ?? "Extra" })),
  };
}

const list = async (shelf: Shelf, extra: string) =>
  TYPE[shelf] ? (await jfItems(`IncludeItemTypes=${TYPE[shelf]}&Recursive=true&${FIELDS}&${extra}`)).map(card) : [];

export const jellyfinVideo: MediaSource = {
  key: "jellyfin",
  label: "Jellyfin",
  shelves: ["movie", "series"],
  owns: (id) => id.startsWith("jf:"),
  browse: (shelf) => list(shelf, "SortBy=DateCreated&SortOrder=Descending&Limit=200"),
  search: (shelf, q) => list(shelf, `searchTerm=${encodeURIComponent(q)}&Limit=40`),
  files,
  show,
  art: jfArt,
};
