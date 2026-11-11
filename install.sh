#!/usr/bin/env bash
# Installs Nightly Player Sync as a background service that starts when you log in (Linux: systemd user
# service; macOS: launchd agent). It runs the web UI, syncs whenever a player is plugged in, and nightly.
#
#   ./install.sh              install and start (web UI on this machine only)
#   ./install.sh --lan        also reach the web UI from other devices on your network
#   ./install.sh --linger     keep running when you're logged out (a Raspberry Pi or server)
#   ./install.sh --status     is it running? recent log lines
#   ./install.sh --uninstall  stop and remove the service (your settings and .env stay)
set -euo pipefail

NAME=nightly-player-sync
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAN=0 LINGER=0 ACTION=install
for arg in "$@"; do
  case "$arg" in
    --lan) LAN=1 ;;
    --linger) LINGER=1 ;;
    --status) ACTION=status ;;
    --uninstall) ACTION=uninstall ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (see --help)"; exit 2 ;;
  esac
done

say() { printf '\033[1m%s\033[0m\n' "$*"; }
OS="$(uname -s)"
UNIT="$HOME/.config/systemd/user/$NAME.service"
PLIST="$HOME/Library/LaunchAgents/com.nightly-player-sync.plist"

if [ "$ACTION" = status ]; then
  if [ "$OS" = Darwin ]; then launchctl list | grep -i nightly-player-sync || echo "Not running"; tail -n 20 "$DIR/nightly-player-sync.log" 2>/dev/null || true
  else systemctl --user status "$NAME" --no-pager || true; fi
  exit 0
fi

if [ "$ACTION" = uninstall ]; then
  if [ "$OS" = Darwin ]; then
    launchctl unload "$PLIST" 2>/dev/null || true; rm -f "$PLIST"
  else
    systemctl --user disable --now "$NAME" 2>/dev/null || true; rm -f "$UNIT"; systemctl --user daemon-reload
  fi
  say "Removed the service. Your .env, settings and uploads are still in $DIR."
  exit 0
fi

# ---- Bun ----
BUN="$(command -v bun || true)"
[ -z "$BUN" ] && [ -x "$HOME/.bun/bin/bun" ] && BUN="$HOME/.bun/bin/bun"
if [ -z "$BUN" ]; then
  read -r -p "Bun isn't installed. Install it now from bun.sh? [Y/n] " yn
  case "${yn:-y}" in [Yy]*) curl -fsSL https://bun.sh/install | bash; BUN="$HOME/.bun/bin/bun" ;; *) echo "Bun is needed: https://bun.sh"; exit 1 ;; esac
fi
say "Using $BUN ($("$BUN" --version))"
(cd "$DIR" && "$BUN" install --production --frozen-lockfile 2>/dev/null || "$BUN" install --production)

command -v ffmpeg >/dev/null || echo "Note: ffmpeg isn't installed. Songs can still be converted by Jellyfin/Navidrome, but files you upload can't be."

# ---- .env ----
if [ ! -f "$DIR/.env" ]; then
  cp "$DIR/.env.example" "$DIR/.env"
  say "Created .env: add your Navidrome and/or Jellyfin details, then run ./install.sh again."
  echo "  ${EDITOR:-nano} $DIR/.env"
  exit 0
fi

HOST=127.0.0.1; [ "$LAN" = 1 ] && HOST=0.0.0.0
PORT="$(grep -E '^\s*PORT\s*=' "$DIR/.env" | tail -n1 | cut -d= -f2 | tr -d ' "' || true)"; PORT="${PORT:-4747}"

# ---- Service ----
if [ "$OS" = Darwin ]; then
  mkdir -p "$(dirname "$PLIST")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.nightly-player-sync</string>
  <key>ProgramArguments</key><array><string>$BUN</string><string>src/server.ts</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>EnvironmentVariables</key><dict><key>HOST</key><string>$HOST</string><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$DIR/nightly-player-sync.log</string>
  <key>StandardErrorPath</key><string>$DIR/nightly-player-sync.log</string>
</dict></plist>
EOF
  launchctl unload "$PLIST" 2>/dev/null || true
  launchctl load "$PLIST"
else
  command -v systemctl >/dev/null || { echo "systemd not found: run '$BUN src/server.ts' from your init system instead."; exit 1; }
  mkdir -p "$(dirname "$UNIT")"
  sed -e "s|@DIR@|$DIR|g" -e "s|@BUN@|$BUN|g" -e "s|@HOST@|$HOST|g" "$DIR/deploy/$NAME.service" > "$UNIT"
  systemctl --user daemon-reload
  systemctl --user enable --now "$NAME"
  systemctl --user restart "$NAME"
  if [ "$LINGER" = 1 ]; then
    loginctl enable-linger "$USER" 2>/dev/null || sudo loginctl enable-linger "$USER"
  fi
fi

say "Nightly Player Sync is running in the background."
echo "  Web UI:   http://localhost:$PORT$([ "$LAN" = 1 ] && echo "  (and http://$(hostname):$PORT on your network)")"
echo "  Plug in your player and it syncs; it also syncs nightly (set the time in Settings)."
echo "  Status:   ./install.sh --status      Remove: ./install.sh --uninstall"
