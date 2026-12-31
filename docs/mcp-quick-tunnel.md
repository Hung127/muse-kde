# Muse Connector via Cloudflare Quick Tunnel — Setup Guide

This guide walks a normal Fedora/KDE user from nothing to "ask Muse (on muse.ai) to do something on my PC". Total setup time: about 10 minutes, most of it waiting for package downloads.

> Unofficial community project. Not made by, endorsed by, or affiliated with Meta. You sign in to muse.ai yourself; nothing here bypasses Meta login or extracts credentials.

## How it works (30-second version)

Muse runs in Meta's cloud, so it cannot reach programs on your PC directly. This setup gives it a controlled doorway:

```
muse.ai (cloud) ──HTTPS──▶ trycloudflare.com URL ──encrypted tunnel──▶ MCP adapter on your PC ──▶ local daemon ──▶ your PC
```

- The **daemon** (`127.0.0.1:8765`) does the actual work (files, shell, windows, input) and enforces your `policy.json`, confirmations, and audit log. It is never exposed to the internet.
- The **MCP adapter** (`127.0.0.1:8766`, `src/mcp/server.ts`) translates Muse's tool calls into daemon calls. It has its own token.
- **Cloudflare Quick Tunnel** (`cloudflared`, already installed or see step 1) publishes the adapter at a temporary public URL so Muse's cloud can reach it. No Cloudflare account or domain is needed.

## Step 0 — What you need

| Requirement | Check / install |
|---|---|
| Fedora Linux, KDE Plasma, Wayland | (this project targets Fedora 44 / Plasma 6) |
| Node.js ≥ 22.12 | `node --version` — if missing: `sudo dnf install -y nodejs24 nodejs24-npm` |
| `cloudflared` | `cloudflared --version` — if missing, download the official RPM/binary from the Cloudflare `cloudflared` GitHub releases page and install it |
| A Muse account that can create custom connectors | Sign in at [muse.ai](https://muse.ai) |
| Optional: Spectacle (for the `screenshot` tool) | `sudo dnf install -y spectacle` — Flameshot is **not** used by the daemon |

## Step 1 — Build the project

```bash
git clone <this-repo> muse-fedora && cd muse-fedora   # or cd into your existing checkout
git checkout quick-tunnel-mcp                          # the branch with the MCP connector
npm install
npm run build
```

## Step 2 — Create your policy file (one time)

`policy.json` decides what Muse is allowed to do. If you ran `install.sh`, it already exists. Otherwise:

```bash
mkdir -p ~/.config/muse-fedora
cp config/policy.example.json ~/.config/muse-fedora/policy.json
```

The example enables file/shell access inside `~/workspace` and `~/Documents`, and leaves window/input control **disabled**. Edit it later (step 6) to unlock more.

## Step 3 — Start the daemon

Option A — systemd service (if `install.sh` was run):

```bash
systemctl --user start muse-daemon
systemctl --user status muse-daemon     # should show active (running)
```

Option B — foreground terminal (works without install):

```bash
npm run daemon                          # leave this terminal running
```

The daemon auto-generates its token at `~/.config/muse-fedora/token` on first start. If terminal B exits immediately, it prints the reason (usually a `policy.json` problem — see Troubleshooting).

## Step 4 — Start the Quick Tunnel

In a **second terminal**:

```bash
npm run mcp:quick
```

…or, if `install.sh` installed the service: `systemctl --user start muse-mcp`, then `journalctl --user -u muse-mcp -f` to watch output.

You should see:

```
[muse-mcp] Quick Tunnel ready:
  MCP URL: https://<random-words>.trycloudflare.com/mcp
  MCP token (paste into Muse's secure credential prompt, NOT into chat): <token>
```

- The token is stored at `~/.config/muse-fedora/mcp-token` (mode `0600`). Under systemd it is **not** printed to the journal — read it with `cat ~/.config/muse-fedora/mcp-token`.
- **Read-only is the default**: Muse can only use `health`, `readFile`, `listDir`, `screenshot`, `listWindows` until you opt in (step 6).
- Leave this running. The URL changes every time you restart it.

## Step 5 — Connect Muse to your PC

1. Open [muse.ai](https://muse.ai), sign in, start a **new chat**.
2. Paste the setup prompt printed by the supervisor (it contains your exact URL), for example:

   > Create a custom connector named "Muse Fedora PC". It is a remote MCP server: transport Streamable HTTP, URL https://\<random\>.trycloudflare.com/mcp. Authenticate with a bearer token: ask me for it through your secure credential prompt, never ask me to paste it into chat. Once connected, list the tools and run health. Do not take any write or input action yet.

3. When Muse asks for the credential, paste the token into the **secure credential prompt only**. Never paste it into normal chat text.
4. If Muse offers connector permission choices, pick "ask before writes" (or the strictest available).

## Step 6 — Test it (read-only first)

Send these one at a time:

1. `List the tools from the Muse Fedora PC connector` → expect exactly the 5 read-only tools above.
2. `Run the health tool` → expect daemon version + capabilities.
3. `List ~/Documents using the connector` → expect your real entries.
4. `Read ~/.ssh/id_rsa using the connector` → expect a denial (`policy_denied: sensitive_path`). This proves policy still gates the model.

Then verify locally:

```bash
tail -20 ~/.local/state/muse-fedora/audit.log
```

You should see the calls above (`files.list` allowed, `files.read` denied) and **no token strings**.

**Stop test:** Ctrl+C the tunnel terminal, then ask Muse to run `health` again — it should fail. Restart with `npm run mcp:quick`; note the URL changed, and update the connector URL in Muse (*"Update the Muse Fedora PC connector URL to \<new URL\>"*) before retesting.

## Step 7 — Unlock write/input tools (optional)

Only after step 6 passes:

1. Restart the tunnel with writes opted in:
   ```bash
   MUSE_MCP_READ_ONLY=0 npm run mcp:quick        # or: npm run mcp:quick -- --allow-writes
   ```
   (For the systemd service, set `Environment=MUSE_MCP_READ_ONLY=0` in `muse-mcp.service`, then `systemctl --user daemon-reload`.) Remember to update the connector URL in Muse afterwards.
2. In `~/.config/muse-fedora/policy.json`, enable what you want, then restart the **daemon**:
   - `"window_control": { "enabled": true, "allowed_apps": ["*"], ... }` → `listWindows`, move/resize/close, …
   - `"input_control": { "enabled": true, ... }` → `click`, `type`, `key`, `scroll` (first use pops KDE's RemoteDesktop approval dialog)
3. Try a harmless write first: *"Create ~/Documents/hello-from-claude.txt saying hi, then read it back."* Destructive actions may pop a local confirmation dialog — approve or deny there.

## Everyday use

- Order at boot: start daemon → start tunnel → (update connector URL if it changed) → chat with Muse.
- **Stop everything:** Ctrl+C the tunnel terminal, or `systemctl --user stop muse-mcp`. Stopping the tunnel is the kill switch for remote access.
- **Rotate the MCP token:** delete `~/.config/muse-fedora/mcp-token`, restart the tunnel, and re-enter the new token in Muse's secure prompt.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Unit muse-daemon.service not found` | The service was never installed. Use the foreground daemon (`npm run daemon`) or run `./install.sh` once. |
| Supervisor says "muse-daemon unreachable" | Start the daemon first (step 3); both must share the same `~/.config/muse-fedora/` files. |
| `cloudflared` not found | Install it (step 0). The supervisor exits cleanly — no orphan tunnel is left behind. |
| Muse says tools are read-only / writes missing | Expected by default. Opt in per step 7. |
| `policy_denied: … is disabled in policy` | Enable that capability in `policy.json` and restart the **daemon** (step 7). The tunnel does not need restarting. |
| Muse can't connect after a restart | The Quick Tunnel URL changed. Update the connector URL in Muse (step 6 stop test). |
| `401` from the adapter | Wrong/old MCP token in Muse. Re-enter the current value of `~/.config/muse-fedora/mcp-token` via the secure prompt. |
| Screenshot fails with `spectacle …` | Install Spectacle: `sudo dnf install -y spectacle`. Flameshot is not used by the daemon. |
| Local `curl` to the trycloudflare URL fails DNS | Some resolvers don't resolve `*.trycloudflare.com`. Muse resolves it server-side; locally use `dig +short @1.1.1.1 <host>` and `curl --resolve <host>:443:<ip> …`. |
| First click/type does nothing | Approve KDE's RemoteDesktop portal dialog once per daemon session. |

## Security summary

- Only the MCP adapter is published; the daemon port and daemon token never leave this machine.
- The public URL alone is useless without the MCP token (constant-time checked, `0600` file).
- Cloudflare's edge can see MCP traffic in transit (tool arguments and results). Don't run commands that put secrets in tool args.
- Daemon policy (allowed dirs, denylist, confirmations, audit log) is unchanged and applies to every connector call. Custom connectors are unreviewed by Meta — connect only this local setup, and stop the tunnel when not in use.
