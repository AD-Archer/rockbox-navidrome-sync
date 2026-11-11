import { readFileSync } from "node:fs";
import { settings } from "./db";
import type { Device } from "./device";
import { APP } from "./env";

// The "dock" part: tell you when a sync starts and ends, and safely eject the player when it's done so
// you can unplug it on your way out.

const run = async (cmd: string[]) => {
  if (!Bun.which(cmd[0])) return { ok: false, out: `${cmd[0]} not found` };
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  return { ok: (await p.exited) === 0, out: out.trim() };
};

export function notify(title: string, body = "") {
  if (!settings.notify) return;
  const cmd =
    process.platform === "darwin"
      ? ["osascript", "-e", `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`]
      : ["notify-send", "--app-name", APP, "--icon", "media-removable", title, body];
  run(cmd).catch(() => {}); // no desktop (a Pi, a server): nothing to show it on
}

// The block device behind a mount point, from /proc/mounts (Linux)
function deviceOf(root: string) {
  try {
    const unescape = (s: string) => s.replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    for (const line of readFileSync("/proc/mounts", "utf8").split("\n")) {
      const [dev, at] = line.split(" ");
      if (at && unescape(at) === root && dev.startsWith("/dev/")) return dev;
    }
  } catch {}
  return null;
}

// Unmount and power the drive down. Returns an error message, or null when it's safe to unplug.
export async function eject(d: Device): Promise<string | null> {
  if (process.platform === "darwin") {
    const r = await run(["diskutil", "eject", d.root]);
    return r.ok ? null : r.out;
  }
  const dev = deviceOf(d.root);
  if (!dev) return "couldn't find the drive behind " + d.root;
  Bun.spawnSync(["sync"]);
  const un = await run(["udisksctl", "unmount", "--no-user-interaction", "-b", dev]);
  if (!un.ok) {
    const um = await run(["umount", d.root]); // fstab mounts with the "user" option
    if (!um.ok) return un.out || um.out;
  }
  // /dev/sdb2 -> /dev/sdb; powering off lets an iPod show "OK to disconnect"
  const disk = dev.replace(/p?\d+$/, "");
  await run(["udisksctl", "power-off", "--no-user-interaction", "-b", disk]);
  return null;
}
