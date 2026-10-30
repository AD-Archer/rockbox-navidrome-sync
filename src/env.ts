import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ROOT = join(import.meta.dir, "..");

// Bun only auto-loads .env from the working directory; cron and systemd may start us elsewhere
const envFile = join(ROOT, ".env");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith("#")) process.env[m[1]] ??= m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}

const read = (...names: string[]) => names.map((n) => process.env[n]).find(Boolean) ?? "";

export const env = {
  navidromeUrl: read("server_url").replace(/\/+$/, ""),
  user: read("user"),
  password: read("password"),
  lastfmKey: read("lastfm_api_key", "LASTFM_API_KEY"),
  lastfmUser: read("lastfm_user", "LASTFM_USER"),
  port: Number(read("PORT") || 4747),
  // Set HOST=0.0.0.0 to reach the web UI from other machines (e.g. on a Raspberry Pi)
  host: read("HOST") || "127.0.0.1",
  uiPassword: read("UI_PASSWORD"),
  dbFile: read("DB_FILE") || join(ROOT, "ipod.db"),
  dev: !!read("DEV"),
};

if (!env.navidromeUrl || !env.user || !env.password) {
  console.error("Missing server_url, user or password in .env");
  process.exit(1);
}
