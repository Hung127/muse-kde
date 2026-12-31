#!/usr/bin/env bash
# Muse for Fedora — personal install.
# - installs Fedora system packages (skip with SKIP_DNF=1)
# - builds the app (AppImage + rpm via electron-builder)
# - installs the daemon copy under ~/.local/share/muse-fedora/daemon/
# - creates ~/.config/muse-fedora/policy.json (owner defaults) only if missing
# - installs desktop launcher + icon, the systemd --user service, and starts it
set -euo pipefail

cd "$(dirname "$0")"
REPO="$PWD"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/muse-fedora"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/muse-fedora"
SHARE_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/muse-fedora"
DAEMON_DIR="$SHARE_DIR/daemon"

echo "==> System packages"
if [[ "${SKIP_DNF:-0}" != "1" ]]; then
  # Fedora 44 ships Node as nodejs24/nodejs24-npm (verified on the target machine).
  # libxcrypt-compat provides libcrypt.so.1, needed by electron-builder's
  # bundled fpm/ruby when producing the rpm on Fedora 44.
  sudo dnf install -y nodejs24 nodejs24-npm xdg-desktop-portal-kde spectacle libnotify ydotool wl-clipboard libxcrypt-compat
fi

echo "==> npm dependencies + build"
npm install --no-audit --no-fund
npm run build

echo "==> Daemon copy: $DAEMON_DIR"
mkdir -p "$DAEMON_DIR"
rm -rf "$DAEMON_DIR/daemon" "$DAEMON_DIR/mcp" "$DAEMON_DIR/shared" "$DAEMON_DIR/node_modules"
cp -r dist/daemon "$DAEMON_DIR/daemon"
cp -r dist/mcp "$DAEMON_DIR/mcp"
cp -r dist/shared "$DAEMON_DIR/shared"
mkdir -p "$DAEMON_DIR/node_modules"
cp -r node_modules/dbus-next "$DAEMON_DIR/node_modules/dbus-next"
# Drop source maps / tests from the installed copy.
find "$DAEMON_DIR" -name '*.js.map' -delete
rm -rf "$DAEMON_DIR/node_modules/dbus-next/test" 2>/dev/null || true

echo "==> Policy: $CONFIG_DIR/policy.json"
mkdir -p "$CONFIG_DIR" "$STATE_DIR"
if [[ ! -f "$CONFIG_DIR/policy.json" ]]; then
  cat > "$CONFIG_DIR/policy.json" <<'JSON'
{
  "version": 1,
  "daemon": { "host": "127.0.0.1", "port": 8765 },
  "shell": {
    "enabled": true,
    "allow_shell": false,
    "allowed_dirs": ["~/workspace", "~/Documents"],
    "confirm_patterns": ["rm ", "mv ", "chmod", "dnf install"],
    "timeout_seconds": 60,
    "max_output_bytes": 200000
  },
  "files": {
    "enabled": true,
    "read_only": false,
    "allowed_dirs": ["~/workspace", "~/Documents"],
    "max_file_bytes": 5000000
  },
  "screenshot": { "enabled": true },
  "notifications": { "enabled": true },
  "window_control": {
    "enabled": true,
    "allowed_apps": ["*"],
    "confirm_close": true
  },
  "input_control": {
    "enabled": true,
    "confirm_type": true,
    "confirm_click": false,
    "allow_ydotool_fallback": false
  }
}
JSON
  echo "    created from the owner's defaults (window/input control enabled per owner authorization; edit anytime, then restart the daemon)"
else
  echo "    kept existing policy"
fi
mkdir -p "$HOME/workspace"

echo "==> Token (generated on first daemon start if missing)"
node -e "const {ensureToken}=require('./dist/daemon/policy.js'); ensureToken(process.argv[1], require('path').dirname(process.argv[1])); console.log('    token ready')" "$CONFIG_DIR/token"
node -e "const {ensureToken}=require('./dist/daemon/policy.js'); ensureToken(process.argv[1], require('path').dirname(process.argv[1])); console.log('    mcp token ready')" "$CONFIG_DIR/mcp-token"

echo "==> Cloudflare Quick Tunnel (optional Muse connector)"
if command -v cloudflared >/dev/null 2>&1; then
  echo "    cloudflared found: $(cloudflared --version 2>/dev/null | head -n1)"
else
  echo "    WARNING: cloudflared not found; install it to use the Quick Tunnel MCP connector (npm run mcp:quick)"
fi

echo "==> Packaging (AppImage + rpm)"
npm run dist

echo "==> AppImage launcher"
install -Dm755 release/*.AppImage "$HOME/.local/bin/muse-fedora.AppImage"
install -Dm644 assets/icon.png "$HOME/.local/share/icons/hicolor/512x512/apps/muse-fedora.png"
sed "s|Exec=muse-fedora|Exec=$HOME/.local/bin/muse-fedora.AppImage|g" assets/muse-fedora.desktop \
  > "$HOME/.local/share/applications/muse-fedora.desktop"
chmod 644 "$HOME/.local/share/applications/muse-fedora.desktop"
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true

echo "==> systemd --user service"
install -Dm644 config/muse-daemon.service "$HOME/.config/systemd/user/muse-daemon.service"
install -Dm644 config/muse-mcp.service "$HOME/.config/systemd/user/muse-mcp.service"
systemctl --user daemon-reload
systemctl --user enable --now muse-daemon.service
# muse-mcp (Quick Tunnel) is intentionally NOT enabled/started by the installer;
# start it explicitly with: systemctl --user start muse-mcp
sleep 1
systemctl --user --no-pager status muse-daemon.service | head -n 8 || true

cat <<EOF

Installed.
- Launch: "Muse" in your app menu, or ~/.local/bin/muse-fedora.AppImage
- Sign in to muse.ai inside the app window (login persists across restarts).
- Daemon:  systemctl --user status muse-daemon   (logs: $STATE_DIR/audit.log)
- Kill switch: tray "Stop daemon", or systemctl --user stop muse-daemon
- Muse connector (optional, Quick Tunnel): systemctl --user start muse-mcp
  then follow the printed setup prompt in a muse.ai chat. The public
  trycloudflare URL changes on every restart — update the connector URL in
  Muse when it does. Stop with: systemctl --user stop muse-mcp
- rpm is in release/: sudo dnf install -y ./release/*.rpm  (optional, native install)
- Show/hide shortcut: the .desktop entry has a "toggle" action; bind Meta+M to
  "$HOME/.local/bin/muse-fedora.AppImage --toggle" in KDE System Settings ->
  Keyboard -> Shortcuts -> Add Command/Script (Electron globalShortcut is
  unreliable on Wayland).
- First synthetic-input use pops the system RemoteDesktop approval dialog;
  approve it once per daemon session (KDE does not return a restore token,
  so approval may be asked again after each daemon restart).
EOF
