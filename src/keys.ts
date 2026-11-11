// Matching keys for spotting the same recording or album across Navidrome, Last.fm and files on the iPod.

export const norm = (s = "") =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

// "Drake, Future & Young Thug" and "Drake feat. Rihanna" both start with Drake
export const primaryArtist = (artist = "") =>
  artist.split(/\s*(?:[,;&/×]|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\bx\b)\s*/i)[0] || artist;

// "Song (feat. X)", "Song [ft. X]", "Song - 2011 Remaster" -> "Song"
export const baseTitle = (title = "") =>
  title
    .replace(/\s*[([]\s*(?:feat|ft|featuring|with|prod)\b[^)\]]*[)\]]/gi, "")
    .replace(/\s+(?:feat|ft)\.?\s.*$/i, "")
    .replace(/\s+-\s+(?:\d{4}\s+)?remaster(?:ed)?.*$/i, "");

// Artists like "¥$" normalise to nothing, so fall back to the raw name
const artistKey = (artist: string) => norm(primaryArtist(artist)) || artist.trim().toLowerCase();

// Every credited artist: "Kanye West; Ye" -> kanye west, ye
export const artistKeys = (artist = "") => new Set([artistKey(artist), ...artist.split(/\s*[;,&/]\s*/).filter(Boolean).map(artistKey)]);

export const titleKey = (title: string) => norm(baseTitle(title));
export const recKey = (artist: string, title: string) => `${artistKey(artist)}|${titleKey(title)}`;

// Same title, allowing for censored ones like "Ni**as In Paris"
export function sameTitle(a: string, b: string) {
  if (titleKey(a) === titleKey(b)) return true;
  const censored = (x: string, y: string) => {
    if (!x.includes("*")) return false;
    const pattern = baseTitle(x).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "*" ? "\\S" : `\\${c}`));
    return new RegExp(`^${pattern}$`).test(baseTitle(y).toLowerCase());
  };
  return censored(a, b) || censored(b, a);
}
// The library album that is this one: same name, an album artist in common ("Various Artists" counts as any)
export const sameAlbum = (wantArtist: string, wantAlbum: string, artist: string, album: string) =>
  norm(album) === norm(wantAlbum) &&
  (/^various artists$/i.test(wantArtist) || [...artistKeys(artist)].some((k) => artistKeys(wantArtist).has(k)));

export const albumKey = (albumArtist: string, album: string) => `${artistKey(albumArtist)}|${norm(album)}`;

// Same key, and lengths within a few seconds when both are known ("Intro" on two albums isn't a dupe)
export const sameLength = (a?: number | null, b?: number | null) => !a || !b || Math.abs(a - b) <= 5;
