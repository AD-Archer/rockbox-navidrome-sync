import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { applyRules, cleanOptions, db, getMeta, setMeta, sharedRules, type Pick } from "./db";
import type { Device } from "./device";
import { env, KEY_NAMES } from "./env";

// Your list travels with your players, so any computer you plug one into knows what belongs on it.
// Each player carries .nightly-sync/list.json; every sync merges it with this computer's list, change by
// change (newest wins, removals included), and writes the result back. Two computers can take turns
// syncing the same iPod without undoing each other.
//
// With KEYS_ON_PLAYER=yes in .env, the music server logins are also saved to .nightly-sync/keys.env, so a
// computer without its own .env can sync the player (see env.ts). Anyone holding the player can read them.

export const STATE_DIR = ".nightly-sync";
const DAY = 24 * 3600 * 1000;

type Shared = {
  version: 1;
  savedAt: number;
  savedBy: string;
  picks: (Pick & { addedAt: number; updatedAt: number })[];
  removed: { kind: string; id: string; at: number }[];
  rules: ReturnType<typeof sharedRules>;
  rulesAt: number;
};

type Row = {
  kind: Pick["kind"]; id: string; name: string; sub: string; art: string; song: string | null; with_albums: number; options: string | null;
  added_at: number; updated_at: number;
};

const listFile = (d: Device) => join(d.root, STATE_DIR, "list.json");

function readShared(d: Device): Shared | null {
  try {
    const s = JSON.parse(readFileSync(listFile(d), "utf8"));
    return s?.version === 1 && Array.isArray(s.picks) ? s : null;
  } catch {
    return null;
  }
}

const KINDS = new Set(["song", "album", "artist", "playlist", "book", "podcast", "video", "series", "season"]);

// Merge the player's list into this computer's. Returns what changed here.
export function pullFromPlayer(d: Device) {
  const theirs = readShared(d);
  const out = { added: 0, removed: 0, rules: false, from: theirs?.savedBy ?? null, at: theirs?.savedAt ?? null };
  if (!theirs) return out;
  const mine = new Map(db.query<Row, []>("SELECT * FROM picks").all().map((r) => [`${r.kind}:${r.id}`, r]));
  const gone = new Map(db.query<{ kind: string; id: string; at: number }, []>("SELECT * FROM removed").all().map((r) => [`${r.kind}:${r.id}`, r.at]));
  db.transaction(() => {
    for (const p of theirs.picks) {
      if (!KINDS.has(p.kind) || typeof p.id !== "string") continue;
      const key = `${p.kind}:${p.id}`;
      const here = mine.get(key);
      if (here ? here.updated_at >= p.updatedAt : (gone.get(key) ?? 0) >= p.updatedAt) continue;
      savePickAt(p);
      if (!here) out.added++;
    }
    for (const r of theirs.removed ?? []) {
      const here = mine.get(`${r.kind}:${r.id}`);
      if (here && here.updated_at < r.at) {
        db.run("DELETE FROM picks WHERE kind = ? AND id = ?", [r.kind, r.id]);
        out.removed++;
      }
      if ((gone.get(`${r.kind}:${r.id}`) ?? 0) < r.at) {
        db.run("INSERT INTO removed (kind, id, at) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET at = max(at, excluded.at)", [r.kind, r.id, r.at]);
      }
    }
  })();
  if (theirs.rulesAt > Number(getMeta("rulesAt") ?? 0)) {
    applyRules(theirs.rules);
    setMeta("rulesAt", theirs.rulesAt);
    out.rules = true;
  }
  return out;
}

const savePickAt = (p: Shared["picks"][number]) =>
  db.run(
    `INSERT INTO picks (kind, id, name, sub, art, song, with_albums, options, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(kind, id) DO UPDATE SET name = excluded.name, sub = excluded.sub, art = excluded.art, song = coalesce(excluded.song, picks.song),
       with_albums = excluded.with_albums, options = excluded.options, updated_at = excluded.updated_at`,
    [
      p.kind, p.id, String(p.name ?? ""), String(p.sub ?? ""), String(p.art ?? ""), p.song ? JSON.stringify(p.song) : null, p.withAlbums ? 1 : 0,
      cleanOptions(p.options) ? JSON.stringify(cleanOptions(p.options)) : null, p.addedAt || p.updatedAt, p.updatedAt,
    ],
  );

// Write this computer's (merged) list to the player, and the keys if you asked for that
export function pushToPlayer(d: Device) {
  const dir = join(d.root, STATE_DIR);
  mkdirSync(dir, { recursive: true });
  // Removals older than six months have reached every computer that matters
  db.run("DELETE FROM removed WHERE at < ?", [Date.now() - 180 * DAY]);
  const shared: Shared = {
    version: 1,
    savedAt: Date.now(),
    savedBy: hostname(),
    picks: db.query<Row, []>("SELECT * FROM picks ORDER BY added_at, rowid").all().map((r) => ({
      kind: r.kind, id: r.id, name: r.name, sub: r.sub, art: r.art,
      ...(r.song && { song: JSON.parse(r.song) }),
      ...(r.kind === "playlist" && { withAlbums: !!r.with_albums }),
      ...(r.options && { options: JSON.parse(r.options) }),
      addedAt: r.added_at, updatedAt: r.updated_at,
    })),
    removed: db.query<{ kind: string; id: string; at: number }, []>("SELECT * FROM removed").all(),
    rules: sharedRules(),
    rulesAt: Number(getMeta("rulesAt") ?? 0),
  };
  atomicWrite(listFile(d), JSON.stringify(shared, null, 1));
  if (env.keysOnPlayer) {
    const lines = KEY_NAMES.filter((k) => process.env[k]).map((k) => `${k}=${process.env[k]}`);
    atomicWrite(join(dir, "keys.env"), `# Saved by ${hostname()} because KEYS_ON_PLAYER is on. Delete this file to forget them.\n${lines.join("\n")}\n`);
  }
}

const atomicWrite = (file: string, body: string) => {
  if (existsSync(file) && readFileSync(file, "utf8") === body) return;
  writeFileSync(file + ".tmp", body);
  renameSync(file + ".tmp", file);
};

// When the player last had its list saved, and by which computer (for the UI)
export const playerListInfo = (d: Device) => {
  const s = readShared(d);
  return s ? { savedAt: s.savedAt, savedBy: s.savedBy, picks: s.picks.length } : null;
};
export const playerHasKeys = (d: Device) => existsSync(join(d.root, STATE_DIR, "keys.env"));
