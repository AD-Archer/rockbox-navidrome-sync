// Headless sync, for cron or a systemd timer:
//   bun run sync                      sync every connected player
//   bun run sync --dry-run            show what would happen without touching anything
//   bun run sync --player /media/ipod sync only the player mounted there (it needn't have a nightly-sync.txt)
//   bun run sync --missing            list songs you play on Last.fm that aren't in your library
//   bun run sync --no-retry           don't try again when songs fail (normally 3 more tries, 15 minutes apart)
//   bun run sync --eject              safely eject each player when it's done

import { listMissing } from "./db";
import { eject } from "./dock";
import { findPlayers, isConnected, type Device } from "./device";
import { env } from "./env";
import { runSync, type Report } from "./sync";

const args = process.argv.slice(2);

if (args.includes("--missing")) {
  const missing = listMissing();
  for (const m of missing) console.log(`${m.artist} - ${m.title}${m.plays ? `  (${m.plays} plays)` : ""}`);
  console.log(missing.length ? `\n${missing.length} songs not in your library.` : "Nothing missing.");
  process.exit(0);
}

const dryRun = args.includes("--dry-run");
const only = args.includes("--player") ? args[args.indexOf("--player") + 1]?.replace(/\/+$/, "") : undefined;
if (only) env.playerPaths.push(only);

const players = findPlayers().filter((d) => !only || d.root === only);
if (!players.length) {
  // Not an error for a nightly job: nothing's plugged in
  console.log(only ? `No player at ${only}.` : "No player connected; nothing to do.");
  process.exit(0);
}

let failed = false;
for (const device of players) {
  console.log(`\n== ${device.name} (${device.root})`);
  const sync = () => runSync({ device, dryRun, log: (s) => console.log(s) });
  let r = await sync();
  let copied = r.copied;
  const RETRIES = args.includes("--no-retry") || dryRun ? 0 : 3;
  for (let attempt = 1; attempt <= RETRIES && (r.error || r.failed.length || r.remaining) && isConnected(device); attempt++) {
    console.log(`\nThe sync didn't finish (${r.error ?? `${r.failed.length} failed`}). Trying again in 15 minutes (${attempt} of ${RETRIES}).`);
    await Bun.sleep(15 * 60_000);
    r = await sync();
    copied += r.copied;
  }
  summary(r, copied, device);
  failed ||= !!(r.error || r.failed.length);
  if (!dryRun && !r.error && (device.eject || args.includes("--eject"))) {
    const err = await eject(device);
    console.log(err ? `  Couldn't eject: ${err}` : "  Ejected: safe to unplug.");
  }
}
process.exit(failed ? 1 : 0);

function summary(r: Report, copied: number, d: Device) {
  const line = (label: string, n: number | undefined) => n && console.log(`  ${label}: ${n}`);
  console.log(r.dryRun ? "\nPreview (nothing was changed):" : "\nDone:");
  if (r.error) console.log(`  Error: ${r.error}`);
  line(`Files on ${d.name}`, r.filesOnIpod);
  line(dryRun ? "Would copy" : "Copied", dryRun ? r.wouldCopy?.length : copied);
  line("Converted", r.converted);
  line("Still to copy", r.remaining);
  line(`Already on ${d.name}`, r.present);
  line("Duplicates skipped", r.duplicates);
  line("Lyrics written", r.lyricsWritten);
  line("Junk files removed", r.junkRemoved);
  line("Plays sent to your library", r.scrobbles?.submitted);
  line(dryRun ? "Plays waiting to be sent" : "Plays not found in library", dryRun ? r.scrobbles?.pending : r.scrobbles?.unmatched);
  if (dryRun) r.wouldCopy?.slice(0, 50).forEach((s) => console.log(`    ${s}`));
  for (const p of r.playlists) {
    const extra = [p.missing && `${p.missing} missing`, p.unmatched.length && `${p.unmatched.length} not in library`].filter(Boolean).join(", ");
    console.log(`  Playlist ${p.name}: ${p.tracks} tracks${extra ? ` (${extra})` : ""}`);
  }
  for (const p of r.otherPlaylists.filter((p) => p.broken)) console.log(`  Your playlist ${p.name}: ${p.broken} of ${p.entries} entries point at missing files`);
  line("Songs you play that aren't in your library (bun run sync --missing)", listMissing().length);
  if (r.scrobbles?.clockUnset) console.log("  Note: the player's clock isn't set, so play times are estimates (Rockbox: Settings › General Settings › System › Time & Date)");
  r.warnings.forEach((w) => console.log(`  Note: ${w}`));
  r.failed.forEach((f) => console.log(`  Failed: ${f}`));
}
