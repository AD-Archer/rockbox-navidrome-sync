import { db } from "./db";

// Whether an album is a single (one-track releases and releases tagged as singles go in <Artist>/Singles),
// remembered across runs. Shared by every source; ids are namespaced so they never collide.

const known = new Map<string, boolean>(
  db.query<{ id: string; single: number }, []>("SELECT id, single FROM albums").all().map((r) => [r.id, !!r.single]),
);
const save = db.prepare("INSERT OR REPLACE INTO albums (id, single) VALUES ($id, $single)");

export function rememberAlbum(id: string, single: boolean) {
  if (known.get(id) === single) return;
  known.set(id, single);
  save.run({ id, single: single ? 1 : 0 });
}

export const isSingle = (albumId: string) => known.get(albumId) ?? false;
export const albumKnown = (albumId: string) => known.has(albumId);
