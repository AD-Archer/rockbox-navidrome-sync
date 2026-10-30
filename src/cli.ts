// Headless sync, for cron or a systemd timer:
//   bun run sync                      sync once using the saved settings
//   bun run sync --dry-run            show what would happen without touching the iPod
//   bun run sync --music /media/ipod/Music   use this music folder (not saved)
//   bun run sync --missing            list songs you play on Last.fm that aren't in your library
//   bun run sync --no-retry           don't try again when songs fail (normally 3 more tries, 15 minutes apart)

import { listMissing, settings } from "./db";
import { loadIndex } from "./ipod";
import { connected } from "./layout";
import { runSync } from "./sync";

const args = process.argv.slice(2);

if (args.includes("--missing")) {
  const missing = listMissing();
  for (const m of missing) console.log(`${m.artist} - ${m.title}${m.plays ? `  (${m.plays} plays)` : ""}`);
  console.log(missing.length ? `\n${missing.length} songs not in your library.` : "Nothing missing.");
  process.exit(0);
}

const dryRun = args.includes("--dry-run");
const music = args[args.indexOf("--music") + 1];
if (args.includes("--music") && music) {
  settings.musicDir = music;
  loadIndex();
}

if (!settings.musicDir) {
  console.error("No iPod music folder set. Set it in the web UI, or pass --music /path/to/iPod/Music");
  process.exit(2);
}
if (!connected()) {
  // Not an error for a nightly job: the iPod just isn't plugged in
  console.log(`iPod not connected (${settings.musicDir} not found); nothing to do.`);
  process.exit(0);
}

let r = await runSync({ dryRun, log: (s) => console.log(s) });
let copied = r.copied;
const RETRIES = args.includes("--no-retry") || dryRun ? 0 : 3;
for (let attempt = 1; attempt <= RETRIES && (r.error || r.failed.length || r.remaining) && connected(); attempt++) {
  console.log(`\nThe sync didn't finish (${r.error ?? `${r.failed.length} failed`}). Trying again in 15 minutes (${attempt} of ${RETRIES}).`);
  await Bun.sleep(15 * 60_000);
  r = await runSync({ dryRun, log: (s) => console.log(s) });
  copied += r.copied;
}

const line = (label: string, n: number | undefined) => n && console.log(`  ${label}: ${n}`);
console.log(r.dryRun ? "\nPreview (nothing was changed):" : "\nDone:");
if (r.error) console.log(`  Error: ${r.error}`);
line("Files on iPod", r.filesOnIpod);
line(dryRun ? "Would copy" : "Copied", dryRun ? r.wouldCopy?.length : copied);
line("Still to copy", r.remaining);
line("Already on iPod", r.present);
line("Duplicates skipped", r.duplicates);
line("Lyrics written", r.lyricsWritten);
line("Junk files removed", r.junkRemoved);
line("Plays sent to Navidrome", r.scrobbles?.submitted);
line(dryRun ? "Plays waiting to be sent" : "Plays not found in library", dryRun ? r.scrobbles?.pending : r.scrobbles?.unmatched);
if (dryRun) r.wouldCopy?.slice(0, 50).forEach((s) => console.log(`    ${s}`));
for (const p of r.playlists) {
  const extra = [p.missing && `${p.missing} missing`, p.unmatched.length && `${p.unmatched.length} not in library`].filter(Boolean).join(", ");
  console.log(`  Playlist ${p.name}: ${p.tracks} tracks${extra ? ` (${extra})` : ""}`);
}
for (const p of r.otherPlaylists.filter((p) => p.broken)) console.log(`  Your playlist ${p.name}: ${p.broken} of ${p.entries} entries point at missing files`);
line("Songs you play that aren't in your library (bun run sync --missing)", listMissing().length);
if (r.scrobbles?.clockUnset) console.log("  Note: the iPod's clock isn't set, so play times are estimates (Rockbox: Settings › General Settings › System › Time & Date)");
r.warnings.forEach((w) => console.log(`  Note: ${w}`));
r.failed.forEach((f) => console.log(`  Failed: ${f}`));
process.exit(r.error || r.failed.length ? 1 : 0);
