# rockbox-navidrome-sync

Syncs music from Navidrome to a Rockbox iPod as original files (FLAC with embedded art), with playlists,
Last.fm mixes, lyrics, and iPod plays sent back to Navidrome. Runs as a web UI or headless (e.g. nightly on a
Raspberry Pi).

    bun install
    bun start                 # web UI at http://localhost:4747
    bun dev                   # same, restarts on code changes and reloads the page
    bun run sync              # one sync, no UI (for cron / systemd)
    bun run sync --dry-run    # show what would happen without touching the iPod
    bun run sync --no-retry   # don't try again when songs fail

## .env

Copy `.env.example` to `.env` and fill it in:

    server_url=https://navidrome.example.com
    user=…
    password=…
    # optional
    lastfm_api_key=…          # free key: https://www.last.fm/api/account/create
    lastfm_user=…
    HOST=0.0.0.0              # reach the UI from other machines (default: this machine only)
    UI_PASSWORD=…             # ask for a password in the browser (any username)
    PORT=4747
    DB_FILE=/path/to/ipod.db

Settings, your list and caches live in `ipod.db` (SQLite).

## On the iPod

    /Music/
      Drake/
        Views/            12 One Dance.mp3, cover.jpg, 12 One Dance.txt (lyrics)
        Singles/          QUEBEC.flac
    /Playlists/           Gym.m3u8, Last.fm Top - 7 days.m3u8 …

- One-track releases and releases tagged as singles go in `<Artist>/Singles`.
- Playlist entries are written the way Rockbox writes them (e.g. `/<HDD0>/Music/…`). The prefix is detected
  from playlists already on the iPod; change it, the playlist folder or the path style in Settings › Playlists.
- **Nothing is ever deleted from the iPod**, except junk (macOS `._` files, `.DS_Store`, unfinished
  downloads) if that's switched on. Playlist files you made yourself are never overwritten.
- After a sync, refresh Rockbox's database (Settings › General Settings › Database › Update Now, or turn on
  Auto Update) to see new songs under Database; the Files browser shows them straight away.

## What gets synced

- **Your list**: songs, albums, artists (all their own albums) and Navidrome playlists you tick and add.
  Playlists can bring just their songs or the songs' full albums.
- **Automatic rules** (Settings): every Navidrome playlist, your top N albums, and Last.fm playlists
  (top tracks for 7 days / month / year, heavy rotation, discovery, loved), rebuilt every sync.
- **Duplicates**: the iPod is scanned (tags are cached), so a song that's already there in any folder,
  including music you copied yourself, isn't copied again; playlists point at that copy. Albums the library
  has twice are synced once, and FLAC wins over MP3.
- **Playlist checks**: every sync reports songs that couldn't be copied, Last.fm tracks that aren't in your
  library, and entries in your own playlists that point at missing files.
- **iPod plays**: with Rockbox's play log on, each sync reads `.rockbox/playback.log` (or `.scrobbler.log`
  on older builds) and sends new plays to Navidrome, and on to Last.fm if Navidrome is linked. A play counts
  after half the song or 4 minutes. The log itself is left alone. Set the iPod's clock (Settings › General
  Settings › System › Time & Date); until then play times are estimated from the time of the sync.
- **Generated playlists**: a picked playlist that Navidrome recreates under a new id (ListenBrainz's
  Daily-Jams, Weekly-Exploration) is followed by name.
- **Retries**: each song gets three tries (5 and 30 seconds apart). Copying stops early if the iPod is
  unplugged or full, or 5 songs in a row fail (Navidrome is probably down). An unfinished sync carries on
  when the iPod is plugged back in, or tries again 3 times, 15 minutes apart. `bun run sync` does the same
  unless you pass `--no-retry`.

## Raspberry Pi (or any always-on Linux box)

Bun needs a 64-bit OS (Raspberry Pi OS 64-bit on a Pi 3/4/5).

    curl -fsSL https://bun.sh/install | bash
    git clone git@github.com:AD-Archer/rockbox-navidrome-sync.git ~/rockbox-navidrome-sync && cd ~/rockbox-navidrome-sync && bun install   # plus your .env

Mount the iPod in the same place every time, e.g. in `/etc/fstab` (put the iPod in Rockbox's USB mode):

    LABEL=IPOD  /media/ipod  vfat  nofail,noauto,x-systemd.automount,x-systemd.device-timeout=5,uid=1000,gid=1000,umask=022,utf8  0 0

Then point the app at `/media/ipod/Music` and pick one:

- **Web UI + scheduling** (`deploy/ipod-sync.service`): the UI on your network, sync on plug-in, and the
  nightly sync set in Settings.
- **Headless only** (`deploy/ipod-sync-nightly.timer`): runs `bun src/cli.ts` every night at 03:00. Set the
  music folder in the UI once, or add `--music /media/ipod/Music` to the unit's `ExecStart`.

Install instructions are at the top of each unit file. An iPod Classic with a hard drive may need a powered
USB hub on a Pi.
