# Nightly Player Sync

A dock for your music player. Plug in a Rockbox iPod (or any other player) and it fills up from
**Navidrome** or **Jellyfin**, plus **Audiobookshelf** and files you drop in: music, playlists, audiobooks,
podcasts, movies and shows, converted to whatever the player can play.

![Dock: Cover Flow, the connected iPod and its sync status](docs/screenshots/dock.png)

- Syncs when you plug in, every night, and whenever your list changes; ejects when done if you like
- Any player: a Rockbox iPod works as is, others get a small `nightly-sync.txt`
- Converts what the player can't play (optional), keeping tags and covers
- Movies and shows are converted for Rockbox's video player; shows keep their newest episodes
- Your list travels on the player, so any computer can sync it
- Plays from the player go back to your library; lyrics, Last.fm mixes and playlists come along

## Install

Needs [Bun](https://bun.sh) (the installer offers it) and `ffmpeg` for converting.

    git clone https://github.com/AD-Archer/rockbox-navidrome-sync.git nightly-player-sync
    cd nightly-player-sync
    ./install.sh          # first run creates .env: fill it in, then run it again

It now runs in the background (systemd user service, or launchd on macOS) at <http://localhost:4747>.
`./install.sh --lan` opens it to your network, `--linger` keeps it running when logged out (a Pi),
`--status` and `--uninstall` do what they say. By hand: `bun start`, or `bun run sync` for one sync
(`--dry-run`, `--player /media/ipod`, `--eject`).

## .env

    NAVIDROME_URL=https://navidrome.example.com    # Navidrome and/or Jellyfin
    NAVIDROME_USER=…
    NAVIDROME_PASSWORD=…
    JELLYFIN_URL=https://jellyfin.example.com      # also brings movies and shows
    JELLYFIN_USER=…
    JELLYFIN_PASSWORD=…                            # or JELLYFIN_API_KEY
    AUDIOBOOKSHELF_URL=https://abs.example.com     # optional: audiobooks and podcasts
    AUDIOBOOKSHELF_TOKEN=…
    LASTFM_API_KEY=…                               # optional: Last.fm playlists
    LASTFM_USER=…
    KEYS_ON_PLAYER=yes                             # optional: see "Several computers"

Also `HOST=0.0.0.0`, `UI_PASSWORD`, `PORT`, `DATA_DIR`, `PLAYER_PATHS`. With both Navidrome and Jellyfin,
pick which one to browse above the search box (showing both would list everything twice).

## Players

Players are found wherever drives get mounted. A Rockbox iPod (it has `.rockbox/`) needs no setup; for
any other player choose **Set up as a player**, which writes `nightly-sync.txt` to the drive:

```ini
name = Work FiiO
type = generic            # rockbox or generic
formats = mp3, m4a, flac  # what it plays
convert = yes             # convert the rest to convert_to; no = always copy originals
convert_to = mp3
bitrate = 320
sync = music, podcasts    # what goes on it: music, audiobooks, podcasts, video
eject = yes               # safely eject when a sync is done
```

Leave something out of `sync` and it stays off that player (a player without a screen gets no video; video is
only on by default for Rockbox). Everything in the file is also in **Player settings**, which saves back to it. On the player:

    Music/<Artist>/<Album>/01 Song.flac        Playlists/<Name>.m3u8
    Audiobooks/<Author>/<Book>/…               Podcasts/<Show>/2026-11-02 Episode.mp3
    Videos/Movies/<Title (Year)>.mpg           Videos/TV Shows/<Show>/Season 01/S01E02 Title.mpg

## What gets synced

Tick songs, albums, artists, playlists, books, podcasts, movies, shows or seasons and add them to your
list. Settings adds rules on top: every playlist, your top albums, Last.fm mixes.

![Your files: drop music, audiobooks, podcasts or videos onto the page](docs/screenshots/files.png)

- **Music already on the player** that's in your library joins your list, so music copied by another
  computer or by hand is kept and synced too.
- **Duplicates**: a song already on the player in any folder isn't copied again; playlists point at it.
- **Converting** happens on your music server or with ffmpeg here (Settings). Video is converted by
  Jellyfin to a small MPEG-2 stream first, so this computer's ffmpeg never has to decode HEVC or H.264.
- **Plays** from Rockbox's play log go back to the library each song came from.
- **Retries**: unplugging or a server outage just carries on next time.

## Shows and podcasts

![A show's seasons, episodes and extras](docs/screenshots/shows.png)

Press **Seasons** on a show to pick the whole show, seasons, Specials, single episodes or extras. A whole
show keeps its newest (or next unwatched) episodes, and podcasts their newest; as new ones arrive, older
ones are removed. Only files this app copied for that show or podcast are ever removed, never anything
you put there, never what another pick still wants, and never while the library can't be reached.
Everything else follows one rule: **nothing is deleted from a player**.

## Several computers

The player carries your list (`.nightly-sync/list.json`), and every sync merges it with this computer's,
removals included, so home and work can take turns. With `KEYS_ON_PLAYER=yes`, the server logins go on
the player too (plain text: anyone with the player can read them), so a computer without a `.env` can
sync it.

![Player settings](docs/screenshots/player-settings.png)

## Raspberry Pi

Use a 64-bit OS, then `./install.sh --lan --linger`. Without a desktop, mount the player in the same place
every time, e.g. in `/etc/fstab`:

    LABEL=IPOD  /media/ipod  vfat  nofail,noauto,x-systemd.automount,uid=1000,gid=1000,umask=022,utf8  0 0

A hard-drive iPod may need a powered USB hub. On Rockbox, turn on Database › Auto Update to see new songs.
