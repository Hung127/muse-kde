# Muse for Fedora (unofficial)

An unofficial community desktop wrapper for [muse.ai](https://muse.ai) for Fedora KDE 44 (Plasma 6, Wayland), with a separate local machine-control daemon.

> Not made by, endorsed by, or affiliated with Meta. The owner signs in manually inside the app; this project does not bypass Meta login, extract cookies/credentials, or automate account creation.

**Status:** Phase 0 complete. Phase 1 (Muse window app) implemented and mostly verified; Checkpoint 1 is waiting for the owner to sign in inside the app, then restart to confirm the login persists. See [PLAN.md](PLAN.md) for the full plan.

## Toolchain versions (verified on this machine)

| Tool | Version |
| --- | --- |
| Fedora Linux | 44 (KDE Plasma Desktop Edition) |
| KDE Plasma | 6.7.4 |
| Session | Wayland (`XDG_SESSION_TYPE=wayland`) |
| Node.js (system dnf `nodejs24`) | 24.22.3 |
| Node.js (nvm, default in shell) | 24.21.0 (LTS) |
| npm | 11.19.0 (nvm) / 11.19.1 (`nodejs24-npm`) |
| Electron (exact pin) | 45.8.3 (Chromium 156.0.8078.159, bundled Node 24.24.0) |
| TypeScript | 7.1.2 |
| Vitest | 5.1.2 |
| electron-builder | 26.18.0 |
| @types/node | 24.19.5 |

Fedora 44 no longer ships plain `nodejs` / `npm` packages; `nodejs24` + `nodejs24-npm` were installed instead. The shell resolves `node` to the pre-existing nvm install (24.21.0); `/usr/bin/node` is the dnf 24.22.3. Both are Node 24 LTS. `ydotool` 1.0.4 was installed for future input work.

## Development

```bash
npm install
npm run dev      # builds with tsc and opens the Electron window
npm run build    # tsc -p tsconfig.json
npm start        # runs the built output (electron .)
npm test         # vitest (tests arrive in Phase 2)
npm run mcp        # loopback MCP adapter only (127.0.0.1:8766)
npm run mcp:quick  # MCP adapter + Cloudflare Quick Tunnel (ephemeral URL)
npm run dist     # electron-builder AppImage + rpm (Phase 5)
```

TypeScript uses `strict: true` and `module`/`moduleResolution` set to `Node16` (TypeScript 7 removed the old `node10` resolution).

## Phase 1: Muse window app

- `BrowserWindow` loads `https://muse.ai` using the persistent session partition `persist:muse-fedora`. Electron `userData` is `~/.local/share/muse-fedora/app`, separate from the daemon config directory `~/.config/muse-fedora`.
- Window state (size, position, maximized) is saved to `window-state.json` in `userData`; default 1200x800, minimum 800x600. Title is fixed to "Muse".
- Hardening from the first commit: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, `webviewTag: false`, `allowRunningInsecureContent: false`; no preload yet (Phase 4).
- Navigation: only `https://muse.ai` and `*.muse.ai` may load in the main frame; other `https`/`http`/`mailto` links are handed to the default browser. Subframes are left to page content, webviews are denied, and main-frame load failures show an offline retry page.
- Tray: `Show Muse` / `Hide Muse`, `Daemon: <status>`, `Stop daemon`, `Quit`. Left-click toggles the window. Closing the window hides it to the tray and shows a one-time "Muse is still running" notification; `Quit` really exits. The tray menu is rebuilt only when the daemon label changes, so its D-Bus menu stays stable between polls.
- Notifications use Electron `Notification` for daemon online/offline transitions, stop-daemon results, and the first close-to-tray hint.
- Verified with the KDE tray StatusNotifierItem (`Muse_status_icon_1`) and dbusmenu: the menu layout is correct, clicking Hide Muse / Show Muse hides and restores the window, and clicking Quit exits all Electron processes cleanly. The close-to-tray notification was captured on D-Bus (`Notify`, title "Muse", body "Muse is still running...") and seen in a screenshot. The D-Bus daemon poll no longer rebuilds the tray menu when the label is unchanged.
- Not yet exercised: external links opening in the default browser from a real click, the offline retry page with the network actually down, and daemon online/offline notifications (daemon arrives in Phase 2).

### Meta auth redirect exception (needs owner approval)

muse.ai sign-in requires a Meta anti-bot redirect chain that our strict main-frame guard originally blocked:

`muse.ai (307) -> auth.muse.ai/aymh -> www.facebook.com/aymh/redirect-cycle/ -> www.instagram.com/aymh/redirect-cycle/ -> auth.meta.com/aymh/redirect-cycle/ -> auth.muse.ai/aymh -> muse.ai/?aymh_complete=1`

To let the page load, `isMetaAuthBootstrapUrl()` in `src/main/index.ts` allows these three hosts as a main-frame navigation **only** for `https` URLs whose pathname starts with `/aymh/redirect-cycle/` and only in that narrow auth bootstrap context: `www.facebook.com`, `www.instagram.com`, `auth.meta.com`. `auth.muse.ai` is already covered by `*.muse.ai`. Every other non-muse.ai top-level navigation still opens in the default browser. This is the only Phase 1 deviation from "muse.ai only" and should be reviewed and explicitly approved (or narrowed further) by the owner. The preload/IPC URL validation in Phase 4 must stay muse.ai-only.

### Shortcut: Electron globalShortcut vs KDE custom shortcut

- Attempted: `globalShortcut.register("Super+M")`. It returns `true` and logs that, but on this Plasma Wayland session `org.kde.kglobalaccel` has no Muse component and `getGlobalShortcutsByKey` reports no binding for Super+M, so **the Electron shortcut is not confirmed to work** (an actual key press has not been verified). The log message now says the fallback should be used.
- Working path: tray click, tray `Show Muse` / `Hide Muse`, and the single-instance `--toggle` flag (`npx electron . --toggle` from the repo forwards to the running app and toggles hide/show; verified). `app.requestSingleInstanceLock()` ensures the second process exits and only sends the toggle.
- Until Phase 5 packaging installs a `.desktop` file, bind it in KDE System Settings -> Keyboard -> Shortcuts -> Add -> Command or Script:
  `/home/maixuandan/muse-fedora/node_modules/.bin/electron /home/maixuandan/muse-fedora --toggle`
  (run `npm run build` first), and assign Meta+M. The packaged build will ship a `.desktop` action for the same command.

### RAM measurement (Muse open, not signed in)

With the landing page loaded, hardware acceleration on the Intel Iris Plus (Wayland GPU process on `/dev/dri/renderD128`), one window, and no extra windows or background renderers:

- 9 Electron processes: RSS sum ~1031 MB, PSS sum ~440 MB (an earlier sample of the same page gave 1083.5 MB RSS sum / 456.7 MB PSS).
- The ~800 MB target is exceeded by the RSS sum because shared Chromium pages are counted in every process; the proportional set size (actual memory pressure) is ~440 MB, under the target. Both numbers are reported here rather than picking the flattering one. Remeasure after the owner signs in; `app.disableHardwareAcceleration()` has not been needed or applied.

### Checkpoint 1 status

- Tray, hide/show/quit, close-to-tray, and notifications: verified as described above.
- Sign-in persistence across restart: **pending**. The Electron app is currently on the logged-out muse.ai landing page; signing in must be done in the Muse window (not in a separate browser). After the owner signs in, quit via tray `Quit`, relaunch (`npm run dev` or `npm start`), and confirm the app is still signed in; then record the signed-in RAM figures.

## Muse connector via Cloudflare Quick Tunnel (optional)

The daemon (`src/daemon`, loopback `127.0.0.1:8765`) can be reached by the Muse model on muse.ai through a local MCP adapter (`src/mcp`, loopback `127.0.0.1:8766`) exposed temporarily by a Cloudflare Quick Tunnel. The tunnel forwards only the adapter — the daemon port and its token are never exposed. The adapter uses a separate token (`~/.config/muse-fedora/mcp-token`, mode `0600`); daemon policy, confirmations, and the audit log still gate every action.

Prerequisites: daemon running (`systemctl --user start muse-daemon`), `cloudflared` installed, and a Muse account that can create custom connectors. Start it with `systemctl --user start muse-mcp` or `npm run mcp:quick`. Both are **read-only by default** (only `health`/`readFile`/`listDir`/`screenshot`/`listWindows`); enable mutating tools only after verifying the connector by setting `MUSE_MCP_READ_ONLY=0` (or passing `--allow-writes` to `quick-start`), and check `journalctl --user -u muse-mcp` for the URL/state under systemd (the token value is printed only on a TTY, never to the journal). It prints a `https://<random>.trycloudflare.com/mcp` URL and a setup prompt; paste that prompt into a muse.ai chat to create the **Muse Fedora PC** custom connector. Enter the MCP token only in Muse's secure credential prompt — never paste it into chat text. First test read-only: ask Muse to list tools and run `health`. The public URL is reachable by anyone who knows it, so the adapter token is required; the URL also **changes on every restart**, after which the connector URL in Muse must be updated. Kill switch: `systemctl --user stop muse-mcp` (stops adapter and tunnel together).

## KDE/Wayland notes for later phases

- KWin scripting is available through D-Bus `org.kde.KWin` `org.kde.kwin.Scripting` (`loadScript`, `run` on `/Scripting/ScriptN`, `unloadScript`, `start`). `print()` is not visible in the journal, but `console.info()` appears in `journalctl --user` (do not rely on `-u plasma-kwin_wayland.service`; filter recent user journal lines). Unload scripts after one-shot use, since `start()` runs all loaded scripts.
- The KWin window object is `KWin::XdgToplevelWindow`: `w.activate()` does not exist; use `workspace.activeWindow = w` (with `workspace.raiseWindow(w)` if needed). `w.closeWindow()` works. Useful window fields: `caption`, `resourceClass`, `resourceName`, `pid`, `frameGeometry`/`x`/`y`/`width`/`height`, `minimized`, `active`, `hidden`. Move/resize/close APIs still need verification in Phase 2B.

## Notes

- Electron downloads its binary lazily on first run (`node_modules/electron/dist`).
- The daemon is implemented (`src/daemon`, systemd user service `muse-daemon`); the tray shows its status and `Stop daemon` attempts `systemctl --user stop muse-daemon`. The optional Quick Tunnel MCP service is `muse-mcp` (see above) and is not enabled by the installer.
- `npm audit` reports dev-only transitive advisories in electron-builder's dependency tree; revisit in Phase 5 (do not use `npm audit fix --force`, which downgrades electron-builder).
