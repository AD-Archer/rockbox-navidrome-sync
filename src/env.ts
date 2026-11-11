import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ROOT = join(import.meta.dir, "..");
export const APP = "Nightly Player Sync";
export const VERSION = "2.0.0";

// Bun only auto-loads .env from the working directory; cron and systemd may start us elsewhere
const envFile = join(ROOT, ".env");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith("#")) process.env[m[1]] ??= m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}

const read = (...names: string[]) => names.map((n) => process.env[n]).find(Boolean) ?? "";
const url = (s: string) => s.replace(/\/+$/, "");
const yes = (v: string) => /^(1|y|yes|true|on)$/i.test(v);

// Server logins that can be saved to a player with KEYS_ON_PLAYER (see state.ts)
export const KEY_NAMES = [
  "NAVIDROME_URL", "NAVIDROME_USER", "NAVIDROME_PASSWORD",
  "JELLYFIN_URL", "JELLYFIN_USER", "JELLYFIN_PASSWORD", "JELLYFIN_API_KEY",
  "AUDIOBOOKSHELF_URL", "AUDIOBOOKSHELF_TOKEN", "AUDIOBOOKSHELF_USER", "AUDIOBOOKSHELF_PASSWORD",
  "LASTFM_API_KEY", "LASTFM_USER",
];
const OLD_NAMES: Record<string, string> = { server_url: "NAVIDROME_URL", user: "NAVIDROME_USER", password: "NAVIDROME_PASSWORD", lastfm_api_key: "LASTFM_API_KEY", lastfm_user: "LASTFM_USER" };
// A blank line in .env (NAVIDROME_URL=) counts as not set
for (const [old, name] of Object.entries(OLD_NAMES)) if (process.env[old] && !process.env[name]) process.env[name] = process.env[old];

const serverSet = () =>
  !!(read("NAVIDROME_URL") && read("NAVIDROME_USER") && read("NAVIDROME_PASSWORD")) ||
  !!(read("JELLYFIN_URL") && read("JELLYFIN_USER") && (read("JELLYFIN_PASSWORD") || read("JELLYFIN_API_KEY"))) ||
  !!(read("AUDIOBOOKSHELF_URL") && (read("AUDIOBOOKSHELF_TOKEN") || (read("AUDIOBOOKSHELF_USER") && read("AUDIOBOOKSHELF_PASSWORD"))));

// No server in .env: borrow the logins a plugged-in player carries (.nightly-sync/keys.env)
function keysFromPlayer(): string | null {
  const user = process.env.USER ?? "";
  const roots = [...read("PLAYER_PATHS").split(":").filter(Boolean)];
  for (const base of read("ONLY_PLAYER_PATHS") ? [] : ["/Volumes", `/media/${user}`, `/run/media/${user}`, "/media", "/mnt"]) {
    try {
      roots.push(...readdirSync(base).map((v) => join(base, v)));
    } catch {}
  }
  for (const root of roots) {
    const file = join(root, ".nightly-sync", "keys.env");
    if (!existsSync(file)) continue;
    try {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
        if (m && KEY_NAMES.includes(m[1]) && !process.env[m[1]]) process.env[m[1]] = m[2];
      }
      if (serverSet()) return root;
    } catch {}
  }
  return null;
}

let keysFrom: string | null = null;
if (!serverSet()) {
  keysFrom = keysFromPlayer();
  // The web server can wait for a player to be plugged in; a one-off sync can't
  if (!keysFrom && process.argv[1]?.endsWith("server.ts")) {
    console.log("No music server in .env. Waiting for a player that carries saved logins (KEYS_ON_PLAYER)…");
    while (!(keysFrom = keysFromPlayer())) await Bun.sleep(5000);
  }
}

const dataDir = read("DATA_DIR") || ROOT;
mkdirSync(dataDir, { recursive: true });
// Older versions kept everything in ipod.db; keep using it if it's there
const legacyDb = join(dataDir, "ipod.db");

export const env = {
  // Navidrome (server_url/user/password, the old names, are still accepted above)
  navidromeUrl: url(read("NAVIDROME_URL")),
  navidromeUser: read("NAVIDROME_USER"),
  navidromePassword: read("NAVIDROME_PASSWORD"),
  // Jellyfin: a username and password, or an API key plus the user to act as
  jellyfinUrl: url(read("JELLYFIN_URL")),
  jellyfinUser: read("JELLYFIN_USER"),
  jellyfinPassword: read("JELLYFIN_PASSWORD"),
  jellyfinApiKey: read("JELLYFIN_API_KEY"),
  // Audiobookshelf: an API token (Settings › Users › your user › API token), or a username and password
  audiobookshelfUrl: url(read("AUDIOBOOKSHELF_URL")),
  audiobookshelfToken: read("AUDIOBOOKSHELF_TOKEN"),
  audiobookshelfUser: read("AUDIOBOOKSHELF_USER"),
  audiobookshelfPassword: read("AUDIOBOOKSHELF_PASSWORD"),
  lastfmKey: read("LASTFM_API_KEY"),
  lastfmUser: read("LASTFM_USER"),
  port: Number(read("PORT") || 4747),
  // Set HOST=0.0.0.0 to reach the web UI from other machines (e.g. on a Raspberry Pi)
  host: read("HOST") || "127.0.0.1",
  uiPassword: read("UI_PASSWORD"),
  dataDir,
  dbFile: read("DB_FILE") || (existsSync(legacyDb) ? legacyDb : join(dataDir, "player-sync.db")),
  uploadsDir: join(dataDir, "uploads"),
  // Extra places to look for players, besides the usual mount folders (colon-separated)
  playerPaths: read("PLAYER_PATHS").split(":").filter(Boolean),
  // Only look in PLAYER_PATHS (used for demos and tests)
  onlyPlayerPaths: !!read("ONLY_PLAYER_PATHS"),
  // Save the server logins to each player, so another computer can sync it without its own .env
  keysOnPlayer: yes(read("KEYS_ON_PLAYER")),
  keysFrom, // the player the logins were read from, when .env had none
  dev: !!read("DEV"),
};

export const hasNavidrome = !!(env.navidromeUrl && env.navidromeUser && env.navidromePassword);
export const hasJellyfin = !!(env.jellyfinUrl && ((env.jellyfinUser && env.jellyfinPassword) || (env.jellyfinApiKey && env.jellyfinUser)));

export const hasAudiobookshelf = !!(env.audiobookshelfUrl && (env.audiobookshelfToken || (env.audiobookshelfUser && env.audiobookshelfPassword)));

if (!hasNavidrome && !hasJellyfin && !hasAudiobookshelf) {
  console.error("No music server set up. Add NAVIDROME_URL/USER/PASSWORD or JELLYFIN_URL/USER/PASSWORD to .env (see .env.example),\nor plug in a player that carries saved logins (KEYS_ON_PLAYER).");
  process.exit(1);
}
