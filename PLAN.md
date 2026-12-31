# Muse for Fedora KDE 44 — App + Machine-Control Daemon

Detailed Build Plan for an AI Coding Agent
Version: 2.0 — TypeScript + Electron edition (supersedes the Python + PyQt6 v1.1 plan)
Target system: Fedora Linux 44, KDE Plasma 6, Wayland session
Target hardware: Intel Core i5-1035G1, 7.55 GiB RAM, Intel Iris Plus Graphics G1
Owner authorization: The machine owner explicitly authorizes controlling other applications' windows on his own machine, including listing, activating, moving, resizing, closing windows, and synthetic mouse/keyboard input, subject to the safeguards in this plan.
Important: This is an unofficial community wrapper around https://muse.ai. It is not made by, endorsed by, or affiliated with Meta. Do not bypass Meta login, do not extract cookies or credentials, and do not automate account creation. The user signs in manually inside the app.

## 1. Mission

Build a personal desktop application for Fedora KDE 44 that:

- Opens Muse in an Electron window and remembers the login session.
- Provides a system tray icon, desktop notifications, and a show/hide shortcut.
- Runs a local daemon that lets the agent, through a preload bridge exposed as `window.museLocal`, perform approved actions on the owner's machine:
  - Run shell commands in allowed directories.
  - Read and write files in allowed directories.
  - Take screenshots.
  - Send desktop notifications.
  - List, activate, move, resize, and close other applications' windows.
  - Click, type, scroll, and send key combinations in other applications.
- Enforces a local policy file, requires confirmation for destructive actions, and writes a full audit log.
- Packages as an AppImage and an .rpm for Fedora, with a .desktop launcher and a systemd --user service for the daemon. No root daemon.

## 2. Non-goals

- No official Muse API integration; the web UI is the interface.
- No credential harvesting, cookie export, or session sharing.
- No control of the lock screen, login screen, password fields, or other users' sessions.
- No silent background operation when the user has disabled the daemon.
- No support for GNOME or X11 in v1, except an optional X11 fallback noted in Phase 2B.

## 3. Architecture

```
┌──────────────────────────────────────────────────────────────┐
│ Muse Fedora App (TypeScript + Electron)                      │
│  - BrowserWindow loading https://muse.ai                    │
│  - Persistent session partition: persist:muse-fedora         │
│  - Tray icon, notifications, show/hide shortcut              │
│  - Preload + contextBridge: window.museLocal.*               │
│  - Main process validates sender, holds token, calls daemon  │
└──────────────────────────┬───────────────────────────────────┘
                           │ HTTP + Bearer token, 127.0.0.1 only
┌──────────────────────────▼───────────────────────────────────┐
│ muse-daemon (TypeScript + Node.js, systemd --user service)   │
│  - Policy engine: ~/.config/muse-fedora/policy.json          │
│  - Audit log:   ~/.local/state/muse-fedora/audit.log         │
│  - Shell / files / screenshot / notifications                │
│  - Window control via KWin scripting over D-Bus              │
│  - Input via xdg-desktop-portal RemoteDesktop                │
│    (fallback: ydotool, only if the owner enables it)         │
└──────────────────────────────────────────────────────────────┘
```

Why TypeScript + Electron (chosen to optimize build time)

- The owner already knows TypeScript. His portfolio is Next.js + TypeScript, so he can read, review, and modify this code himself. Python is still new to him; agent-written code he cannot review costs more time than it saves, especially in the security-sensitive daemon.
- Electron is purpose-built for this job: wrapping a web app as a desktop app. Tray, notifications, persistent login session, and packaging to AppImage/.rpm/.deb come from the framework and electron-builder, not hand-rolled code.
- One language everywhere. App main process, preload bridge, daemon, shared API types, and tests are all TypeScript in one repo. No context-switching between two languages.
- Chromium webview. muse.ai renders exactly as in a browser; no WebEngine quirks to debug.
- Honest trade-off: Electron uses more RAM than the PyQt6 design. On 7.55 GiB this is acceptable for one window, but Phase 1 must measure it (target: under ~800 MB with Muse open) and report the real number. Do not add extra windows or background renderers.

Why a separate daemon

The web page never gets direct system access. Every action passes through policy checks, confirmations, and audit logging in one place, and the daemon can be stopped instantly without closing the Muse window. The daemon is plain Node.js with no native dependencies if possible: prefer calling system tools (busctl/qdbus6, spectacle, notify-send, wl-copy) via execFile over adding D-Bus bindings. If a pure-JS D-Bus library (e.g. dbus-next) proves necessary for the RemoteDesktop portal session, justify it at the checkpoint before adding it.

KWin scripting: on Wayland, only the compositor can enumerate and manipulate other applications' windows. wmctrl/xdotool do not work on Wayland; do not build the design around them.

RemoteDesktop portal: the sanctioned Wayland path for synthetic input. The user approves access once in a system dialog; store the restore token so later sessions do not prompt every time.

## 4. Repository layout

```
muse-fedora/
├── README.md
├── package.json           # scripts: dev, build, test, dist
├── tsconfig.json          # strict mode on
├── electron-builder.yml   # AppImage + rpm (+ deb optional)
├── install.sh
├── uninstall.sh
├── src/
│   ├── main/
│   │   ├── index.ts       # app entry, window, lifecycle
│   │   ├── tray.ts        # tray icon + menu, daemon status
│   │   ├── ipc.ts         # ipcMain handlers, sender validation
│   │   └── daemon-client.ts  # holds token, HTTP calls to daemon
│   ├── preload/
│   │   └── index.ts       # contextBridge: window.museLocal.*
│   ├── daemon/
│   │   ├── index.ts       # HTTP server, routing, auth
│   │   ├── policy.ts      # policy loading and checks
│   │   ├── audit.ts       # audit log writer with redaction
│   │   ├── shell.ts       # command execution
│   │   ├── files.ts       # file read/write/list
│   │   ├── screenshot.ts  # Spectacle / portal screenshot
│   │   ├── windows.ts     # KWin scripting window control
│   │   └── input.ts       # RemoteDesktop portal / ydotool
│   └── shared/
│       └── types.ts       # API request/response types, policy schema
├── config/
│   ├── policy.example.json
│   └── muse-daemon.service
└── tests/
    ├── policy.test.ts
    ├── shell.test.ts
    ├── files.test.ts
    └── windows.test.ts
```

Toolchain rules: Node.js LTS, npm (no extra package manager to learn), TypeScript `strict: true`, Vitest for tests, plain tsc build — do not add Vite/webpack unless a concrete need appears; fewer moving parts means faster debugging. Pin Electron to a current stable major and record the exact version in the README.

## 5. Security model — 10 rules (do not weaken)

1. Loopback only. The daemon binds to 127.0.0.1 on a fixed port (default 8765). Never 0.0.0.0.
2. Token auth. Generate a random 32-byte token on first run (crypto.randomBytes), store it in ~/.config/muse-fedora/token with mode 0600, and require Authorization: Bearer <token> on every request. Compare with crypto.timingSafeEqual.
3. Policy first. Every action is checked against policy.json before execution. Unknown actions are denied.
4. Owner-authorized defaults. Because the owner explicitly asked for full control of his own machine, window_control and input_control ship enabled in his personal policy.json. The shipped policy.example.json keeps them disabled, with a comment explaining the owner's choice. Every switch must remain easy to turn off.
5. Confirm destructive actions. Closing a window, typing into another app, deleting/overwriting files, and commands matching the confirm list require a confirmation dialog (Electron dialog from the main process, or kdialog from the daemon), unless the owner sets confirm: false for that category himself.
6. Path allowlist. File and shell access is limited to directories in allowed_dirs. Resolve symlinks (fs.realpath) before checking. Always deny ~/.ssh, ~/.gnupg, ~/.aws, browser profile directories, and any path containing secret, credential, or .env, even inside an allowed directory.
7. Command denylist. Block sudo, su, rm -rf /, mkfs, dd to block devices, shutdown, reboot, and credential-exfiltration patterns. Run commands with execFile/spawn in argv form, shell: false, unless allow_shell: true.
8. No password surfaces. Refuse input injection when the target window title or class matches a lock screen, password manager, or authentication dialog.
9. Audit everything. Log timestamp, action, parameters (redacted), policy decision, and result to audit.log. Rotate at 5 MB.
10. Kill switch. Tray menu and systemctl --user stop muse-daemon must stop all machine control immediately. The app must keep working as a plain Muse window with the daemon off.

Electron hardening (in addition to the 10 rules)

- contextIsolation: true, nodeIntegration: false, sandbox: true on the Muse window. The preload script is the only bridge.
- The preload exposes window.museLocal only; it never exposes ipcRenderer, the token, or Node APIs to the page.
- Every ipcMain handler validates that the sender frame URL is https://muse.ai or a subdomain before acting.
- Navigation guard: will-navigate / setWindowOpenHandler send non-muse.ai links to the default browser via shell.openExternal. Never load arbitrary sites in the privileged window.

policy.json (owner's personal defaults)

```json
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
```

## 6. Daemon API

All endpoints: POST, JSON in/out, Bearer token required.

Success: `{"ok": true, "result": ...}` — Failure: `{"ok": false, "error": "...", "code": "..."}`.

Define every request/response shape once in `src/shared/types.ts` and import it in both the daemon and the app; no duplicated hand-written types.

| Endpoint | Parameters | Notes |
| --- | --- | --- |
| /health | — | Version, uptime, enabled capabilities |
| /shell/run | argv[] or command, cwd, timeout | Policy + denylist + confirm patterns |
| /files/read | path | UTF-8 text; binary returns base64 with flag |
| /files/write | path, content, overwrite | Confirm if overwriting |
| /files/list | path | Name, size, modified time, is_dir |
| /screenshot | mode: full \| window \| region | Returns PNG path + base64 thumbnail |
| /notify | title, body, urgency | Via notify-send or D-Bus |
| /windows/list | — | id, title, app class, geometry, desktop, active |
| /windows/activate | window_id | Bring to front, switch desktop if needed |
| /windows/move | window_id, x, y | KWin scripting |
| /windows/resize | window_id, width, height | KWin scripting |
| /windows/close | window_id | Confirmation dialog by default |
| /input/click | x, y, button, double | RemoteDesktop portal |
| /input/type | text | Confirmation dialog by default |
| /input/key | keys[], e.g. ["ctrl","s"] | RemoteDesktop portal |
| /input/scroll | x, y, dx, dy | RemoteDesktop portal |

Preload bridge surface

The preload script exposes, via contextBridge, only on muse.ai pages:

```js
window.museLocal = {
  health(), run(argv, opts), readFile(path), writeFile(path, content),
  listDir(path), screenshot(mode), notify(title, body),
  listWindows(), activateWindow(id), moveWindow(id, x, y),
  resizeWindow(id, w, h), closeWindow(id),
  click(x, y, opts), type(text), key(keys), scroll(x, y, dx, dy)
};
```

Every function returns a Promise and rejects with the daemon's error message. Flow: preload → ipcRenderer.invoke → main process (validates sender URL, holds the token) → daemon HTTP API. The token never enters the renderer or preload.

## 7. Build phases

Work phase by phase. Stop at each checkpoint and report to the owner before continuing. Do not skip ahead to input control before the policy engine and audit log pass their tests.

### Phase 0 — Environment check (30 minutes)

- Confirm Fedora 44, KDE Plasma 6, Wayland: `echo $XDG_SESSION_TYPE`, `plasmashell --version`.
- Install system packages: `sudo dnf install nodejs npm xdg-desktop-portal-kde spectacle libnotify ydotool wl-clipboard`. `node --version` (record it; use a current LTS). Verify exact package names with `dnf search` first; Fedora names change between releases. Report any substitution.
- Scaffold the repo layout from Section 4: npm init, install electron, typescript, vitest, electron-builder as dev dependencies, create tsconfig.json with strict: true.

Checkpoint 0: `npm run dev` opens an empty Electron window on Wayland. Report Node/Electron versions actually installed.

### Phase 1 — Muse window app (half a day)

- BrowserWindow loading https://muse.ai with `session.fromPartition('persist:muse-fedora')` so login survives restarts. Apply the Electron hardening settings from Section 5 from the very first commit.
- Window: remember size/position (persist to a small JSON in `app.getPath('userData')`), sane minimum size, title "Muse".
- Tray icon (Tray + Menu): Show/Hide, Daemon status, Stop daemon, Quit. Closing the window minimizes to tray; Quit really quits.
- Show/hide shortcut: try Electron globalShortcut first, but expect it to fail or be limited on Wayland. Fallback: a KDE custom shortcut bound to a .desktop action that runs the app with --toggle (single-instance lock via `app.requestSingleInstanceLock()` forwards the toggle to the running app). Document whichever path actually works; do not fake it with X11 tools.
- Desktop notifications (Notification) for daemon events; external links open in the default browser, not inside the app.
- Handle offline state with a clear retry page instead of a blank window.
- Measure RAM with Muse open and report it against the ~800 MB target. If GPU acceleration misbehaves on the Iris Plus, test `app.disableHardwareAcceleration()` and report the trade-off instead of silently shipping either way.

Checkpoint 1: Owner signs in once, restarts the app, and is still signed in. Tray and notifications work. RAM number reported.

### Phase 2 — Daemon core: policy, audit, shell, files (1 day)

- HTTP server on 127.0.0.1:8765 using Node's built-in `node:http` — no Express/Fastify; the routing table is small and fewer dependencies means faster installs and audits.
- Token generation (`crypto.randomBytes(32)`), 0600 storage, constant-time comparison (`crypto.timingSafeEqual`).
- Policy loader with schema validation against the types in `src/shared/types.ts`; invalid policy = daemon refuses to start and logs why.
- Audit log with redaction of tokens, passwords, and long file contents.
- `/shell/run`: execFile/spawn argv form, shell: false, cwd inside allowed_dirs, timeout, output cap, denylist, confirm patterns via kdialog.
- `/files/*`: symlink-safe path checks (`fs.realpath`), size caps, confirm on overwrite.
- `/screenshot` via `spectacle -b -n -o <path>` (verify flags on Plasma 6) with portal fallback; `/notify` via `notify-send`.
- Vitest unit tests for policy denials: path traversal (../), symlink escape, denied commands, missing token.

Checkpoint 2: All policy tests pass (`npm test`). Owner reviews audit.log after a scripted demo run. No window/input control yet.

### Phase 2B — Window control of other apps (1 day)

The owner has explicitly authorized this on his own machine. Implement it properly for Wayland:

- KWin scripting over D-Bus (`org.kde.KWin`, `/Scripting`): load a temporary JS script that enumerates `workspace.windowList()` (verify API name on Plasma 6; older Plasma used `clientList()`) and returns id, caption, resource class, geometry, desktop, active state as JSON via a D-Bus callback or a temp file. Call D-Bus from Node via `busctl`/`qdbus6` with execFile first; only add a D-Bus library if the CLI path proves unworkable, and say why.
- Implement activate, move, resize, close through the same scripting channel. Match windows by stable id; re-list before acting if the id is stale.
- Respect `window_control.allowed_apps` ("*" = all, per owner's choice) and `confirm_close`.
- Never target the lock screen, kscreenlocker, password managers, or auth dialogs (Rule 8).
- Optional X11 fallback: if `$XDG_SESSION_TYPE` is x11, wmctrl/xdotool may be used behind the same API. Wayland remains the primary path; do not require an X11 session.

Checkpoint 2B: Demo: list windows, activate a browser window, move/resize a text editor, close a disposable window after confirmation. Owner verifies the audit log entries.

### Phase 3 — Synthetic input: click, type, keys, scroll (1 day)

- Primary: `org.freedesktop.portal.RemoteDesktop` via xdg-desktop-portal-kde. Create session, request keyboard + pointer, persist the restore token in `~/.config/muse-fedora/portal-token` (0600) so the approval dialog appears once. The portal session is stateful D-Bus; this is the one place a pure-JS D-Bus library (`dbus-next`) may be justified — decide with evidence, not by default.
- Map `/input/*` endpoints to portal NotifyPointerMotionAbsolute, NotifyPointerButton, NotifyKeyboardKeysym, and axis events. Convert characters to keysyms correctly, including Vietnamese diacritics — test typing "Xin chào" into a text editor; if keysym typing fails for diacritics, fall back to clipboard paste (wl-copy + Ctrl+V) and document it.
- Fallback: ydotool only when `allow_ydotool_fallback: true`. Note in the README that ydotoold needs /dev/uinput access and explain the udev rule; never run it as root silently.
- Enforce `confirm_type`, Rule 8 (no password surfaces), and a rate limit (max 20 input actions/second) to prevent runaway loops.
- Emergency stop: tray "Stop daemon" halts input injection immediately.

Checkpoint 3: Demo: activate a text editor, click into it, type Vietnamese text, save with Ctrl+S. Owner approves the portal dialog flow.

### Phase 4 — Bridge integration (half a day)

- Preload script uses `contextBridge.exposeInMainWorld('museLocal', …)`; each method is a thin `ipcRenderer.invoke('muse-local:<action>', …)` wrapper. Main-process handlers in `src/main/ipc.ts` validate the sender frame URL (muse.ai only), validate argument types against `src/shared/types.ts`, call the daemon with the token, and return the result.
- Add a small status indicator in the app (tray menu / window title, not injected into the page): daemon on/off, last action, menu item to open the audit log.
- Test that external sites opened in the default browser, and any non-muse.ai navigation attempt, cannot access window.museLocal.

Checkpoint 4: From the Muse page console, `await museLocal.listWindows()` and `await museLocal.run(["ls","~/workspace"])` work; from any other site they do not exist.

### Phase 5 — Packaging and install (half a day)

- electron-builder config: Linux targets AppImage (portable, no install) and rpm (native Fedora install); deb optional. App id, icon, and .desktop entry come from the builder config. Verify the built AppImage runs on Fedora 44 Wayland — if it needs `--ozone-platform=wayland` or FUSE workarounds, bake the working flags into the launcher and document them.
- Daemon distribution: compile `src/daemon` with tsc to plain JS and ship it as extraResources in the package, plus a copy under `~/.local/share/muse-fedora/daemon/` for the personal install. The systemd unit runs it with the system Node (`/usr/bin/node …/daemon/index.js`) so the daemon stays independent of the Electron binary and its update cycle. (Alternative if system Node is unwanted: run the bundled Electron binary with `ELECTRON_RUN_AS_NODE=1` — decide at the checkpoint and document the choice.)
- `install.sh`: installs dnf packages, builds the app, creates `~/.config/muse-fedora/policy.json` from the owner's defaults (Section 5) only if none exists, generates the token, installs the .desktop file/icon (or the rpm), installs and enables the user service.
- `muse-daemon.service` (systemd --user): Restart=on-failure, NoNewPrivileges=true, PrivateTmp=true, starts after graphical-session.target. The daemon must not run as root.
- `uninstall.sh`: stops/disables the service, removes app files and launcher, and asks before deleting config, profile, and audit log.
- README: install, first-run login, portal approval, policy editing, kill switch, uninstall, known Wayland limitations, RAM usage, and the unofficial-wrapper disclaimer.

Checkpoint 5: Clean install on the owner's machine from scratch in under 10 minutes, following only the README. Both the AppImage and the rpm launch and keep the login session.

### Phase 6 — Hardening and acceptance (half a day)

Run every test in Section 8. Fix failures; do not waive security tests. Then hand over with a short report: what works, what is limited on Wayland, measured RAM, and how to turn each capability off.

## 8. Acceptance tests

App

- Login persists across app restart and machine reboot.
- Tray show/hide, quit, daemon stop all work; RAM use measured and reported (target < ~800 MB with Muse open).
- External links open in the default browser; window.museLocal is absent there.
- Renderer has no Node access: `require` / `process` are undefined in the Muse page console.
- AppImage and rpm both install/launch on Fedora 44 Wayland.

Daemon security

- Requests without/with wrong token → 401, logged.
- Daemon unreachable from another device on the LAN (loopback bind verified with `ss -tlnp`).
- `../` traversal, symlink escape, `~/.ssh` read, `.env` read → all denied and logged.
- `sudo`, `rm -rf /`, shell injection via arguments → denied.
- Invalid policy.json → daemon refuses to start with a clear error.

Machine control

- List/activate/move/resize/close other apps' windows on Wayland; close asks for confirmation.
- Click, type (including Vietnamese diacritics), Ctrl+S, scroll in another app via the portal.
- Input into a password dialog is refused.
- Turning off window_control or input_control in policy takes effect on daemon restart and is reflected in /health.
- Kill switch stops control within 1 second; Muse window keeps working.

Audit

- Every action above appears in audit.log with decision and result; no tokens or passwords in the log.

## 9. Known Wayland / Electron limitations (state them honestly)

- Window control depends on KWin's scripting API; verify method names against Plasma 6 on the target machine before writing code around them.
- Synthetic input needs the RemoteDesktop portal approval; there is no silent path, by design.
- Electron globalShortcut is unreliable on Wayland; the KDE-shortcut + `--toggle` fallback in Phase 1 is the expected path, not an afterthought.
- Electron is heavier than a native Qt app. One window only; measure RAM at Checkpoint 1 and again at acceptance.
- AppImage on Fedora may need FUSE or sandbox flags depending on system configuration; test on the real machine, not just in CI.
- If a capability cannot be made to work on Wayland, report it at the checkpoint with evidence. Do not quietly switch the owner to an X11 session or disable security features to make a demo pass.

## 10. Working rules for the agent

- Build in phase order; stop at every checkpoint and wait for the owner's go-ahead.
- Prefer Fedora system packages for system tools and npm for JS dependencies; keep the dependency list short and justify every addition, especially native modules (avoid them — they slow installs and break across Node/Electron versions).
- TypeScript `strict: true`, shared types in `src/shared/types.ts`, small modules, comments on security-critical paths. The owner reads TypeScript; write code he can review.
- Never commit the token, portal restore token, browser profile, or audit log to git. Ship a `.gitignore` covering them, plus `node_modules/` and `dist/`.
- No "YOLO mode". If the owner wants a confirmation removed, he edits policy.json himself or explicitly instructs that exact change.
- Report honestly: what was tested, what failed, what is unverified on real hardware.

## 11. Copy-paste prompt for the agent

```
You are building a personal desktop app for my Fedora 44 KDE Plasma 6
(Wayland) machine, following the attached plan exactly.

Summary: a TypeScript + Electron window that opens
https://muse.ai with a persistent login, tray icon, and
notifications, plus a local TypeScript/Node.js daemon (127.0.0.1
only, Bearer token, policy.json, audit log) that exposes shell,
file, screenshot, notification, window-control, and synthetic-input
actions through a preload bridge (window.museLocal) available only
on muse.ai. Package with electron-builder as AppImage + rpm.

I explicitly authorize controlling other applications' windows on my
own machine: list, activate, move, resize, close, click, type, keys,
and scroll. Use KWin scripting over D-Bus for windows and the
xdg-desktop-portal RemoteDesktop interface for input. Keep the
safeguards in Section 5 of the plan, including confirmation for
closing windows and typing, the path allowlist, the command denylist,
and refusal to type into password surfaces.

Rules:
- Work phase by phase (Phase 0 to Phase 6). Stop at each checkpoint,
  show me what works and what you tested, and wait for my go-ahead.
- Verify Fedora package names and Plasma 6 API names on the machine
  before relying on them; report any substitution.
- TypeScript strict mode, one codebase for app + daemon, npm,
  Vitest for tests. Keep dependencies minimal; no native modules
  without my approval. No root daemon; the daemon runs as a
  systemd --user service.
- Electron hardening is non-negotiable: contextIsolation on,
  nodeIntegration off, sandbox on, token only in the main process,
  IPC sender URL validated.
- Never commit tokens, the browser profile, or audit logs to git.
- If something cannot work on Wayland, tell me plainly with evidence
  instead of switching me to X11 or weakening security.

Start with Phase 0 and report back at Checkpoint 0.
```

End of plan v2.0 (TypeScript + Electron). This edition supersedes the Python + PyQt6 v1.1 plan; the Vietnamese edition should be re-synced to this stack before use.
