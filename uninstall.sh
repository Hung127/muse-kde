#!/usr/bin/env bash
# Muse for Fedora — uninstall.
# Stops/disables the daemon service and removes app files. Your config,
# login profile, screenshots, and audit log are only deleted after an
# explicit confirmation.
set -uo pipefail

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/muse-fedora"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/muse-fedora"
SHARE_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/muse-fedora"

ask() {
  local prompt="$1"
  read -r -p "$prompt [y/N] " ans
  [[ "$ans" == "y" || "$ans" == "Y" ]]
}

echo "==> Stopping daemon service"
systemctl --user disable --now muse-daemon.service 2>/dev/null || true
rm -f "$HOME/.config/systemd/user/muse-daemon.service"
systemctl --user disable --now muse-mcp.service 2>/dev/null || true
rm -f "$HOME/.config/systemd/user/muse-mcp.service"
systemctl --user daemon-reload 2>/dev/null || true

echo "==> Removing app files"
rm -f "$HOME/.local/bin/muse-fedora.AppImage"
rm -f "$HOME/.local/share/applications/muse-fedora.desktop"
rm -f "$HOME/.local/share/icons/hicolor/512x512/apps/muse-fedora.png"
rm -rf "$SHARE_DIR/daemon/mcp"
rm -rf "$SHARE_DIR/daemon"
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true

if ask "Delete your config + tokens (daemon + MCP) ($CONFIG_DIR)?"; then
  rm -rf "$CONFIG_DIR"
fi
if ask "Delete daemon state, screenshots, audit log, and Quick Tunnel state ($STATE_DIR)?"; then
  rm -rf "$STATE_DIR"
fi
if ask "Delete the Muse login profile ($SHARE_DIR/app)? You will have to sign in again if you reinstall."; then
  rm -rf "$SHARE_DIR/app"
fi

cat <<'EOF'

Uninstalled the per-user files. Notes:
- If you installed the rpm: sudo dnf remove muse-fedora
- System packages (spectacle, ydotool, ...) were left installed; remove with dnf if desired.
EOF
