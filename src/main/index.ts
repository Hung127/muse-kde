import {
  app,
  BrowserWindow,
  globalShortcut,
  nativeImage,
  Notification,
  screen,
  session,
  shell,
} from "electron";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkDaemonHealth, stopDaemon, type DaemonHealth } from "./daemon-client.js";
import { registerIpcHandlers } from "./ipc.js";
import { createTray, type TrayController } from "./tray.js";
import {
  isAllowedExternalUrl,
  isAllowedMainFrameUrl,
  isMuseUrl,
} from "./url-guard.js";

const APP_NAME = "Muse";
const APP_ID = "muse-fedora";
const START_URL = "https://muse.ai";
const SESSION_PARTITION = "persist:muse-fedora";
const SHORTCUT = "Super+M";
const MIN_WIDTH = 800;
const MIN_HEIGHT = 600;
const DEFAULT_WIDTH = 1200;
const DEFAULT_HEIGHT = 800;
const DAEMON_POLL_MS = 5000;
const WINDOW_STATE_FILE = "window-state.json";

const DATA_ROOT = process.env.XDG_DATA_HOME
  ? path.join(process.env.XDG_DATA_HOME, "muse-fedora")
  : path.join(os.homedir(), ".local", "share", "muse-fedora");
const USER_DATA_DIR = path.join(DATA_ROOT, "app");

// Keep Electron's Chromium profile separate from ~/.config/muse-fedora (policy + token).
fs.mkdirSync(USER_DATA_DIR, { recursive: true });
app.setPath("userData", USER_DATA_DIR);
app.setName(APP_NAME);

if (process.platform === "linux") {
  app.commandLine.appendSwitch("class", APP_ID);
  if (process.env.XDG_SESSION_TYPE === "wayland") {
    app.commandLine.appendSwitch("ozone-platform", "wayland");
  }
}

let mainWindow: BrowserWindow | null = null;
let tray: TrayController | null = null;
let isQuitting = false;
let trayHintShown = false;
let daemonOnline: boolean | null = null;
let daemonVersion: string | undefined;
let daemonPollTimer: NodeJS.Timeout | null = null;
let saveStateTimer: NodeJS.Timeout | null = null;

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized: boolean;
}

const DEFAULT_STATE: WindowState = {
  width: DEFAULT_WIDTH,
  height: DEFAULT_HEIGHT,
  isMaximized: false,
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function stateFilePath(): string {
  return path.join(app.getPath("userData"), WINDOW_STATE_FILE);
}

function loadWindowState(): WindowState {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFilePath(), "utf8")) as Record<string, unknown>;
    const width = isFiniteNumber(raw.width)
      ? Math.max(MIN_WIDTH, Math.round(raw.width))
      : DEFAULT_WIDTH;
    const height = isFiniteNumber(raw.height)
      ? Math.max(MIN_HEIGHT, Math.round(raw.height))
      : DEFAULT_HEIGHT;
    const state: WindowState = {
      width,
      height,
      isMaximized: raw.isMaximized === true,
    };
    if (isFiniteNumber(raw.x) && isFiniteNumber(raw.y)) {
      state.x = Math.round(raw.x);
      state.y = Math.round(raw.y);
    }
    return state;
  } catch {
    return { ...DEFAULT_STATE };
  }
}

function saveWindowState(): void {
  if (mainWindow === null || mainWindow.isDestroyed()) {
    return;
  }
  const normal = mainWindow.getNormalBounds();
  const state: WindowState = {
    x: normal.x,
    y: normal.y,
    width: normal.width,
    height: normal.height,
    isMaximized: mainWindow.isMaximized(),
  };
  try {
    fs.writeFileSync(stateFilePath(), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    console.warn(`[muse] could not save window state: ${String(error)}`);
  }
}

function scheduleSaveWindowState(): void {
  if (saveStateTimer !== null) {
    clearTimeout(saveStateTimer);
  }
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    saveWindowState();
  }, 300);
}

/** Reject saved coordinates that would put the window off every display. */
function boundsVisibleOnSomeDisplay(state: WindowState): boolean {
  if (state.x === undefined || state.y === undefined) {
    return false;
  }
  const left = state.x;
  const top = state.y;
  const right = left + state.width;
  const bottom = top + state.height;
  return screen.getAllDisplays().some((display) => {
    const area = display.workArea;
    const overlapWidth = Math.max(0, Math.min(right, area.x + area.width) - Math.max(left, area.x));
    const overlapHeight = Math.max(
      0,
      Math.min(bottom, area.y + area.height) - Math.max(top, area.y),
    );
    return overlapWidth >= 100 && overlapHeight >= 100;
  });
}

// URL guards live in url-guard.ts (shared with ipc.ts, unit-tested):
// top-level navigation allows muse.ai plus the narrow Meta auth bootstrap
// redirect hosts, while the IPC/preload bridge is muse.ai-only.

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function offlinePageUrl(reason: string): string {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Muse — offline</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0b0f; color: #f5f5f7; font-family: system-ui, sans-serif; }
  main { max-width: 34rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.6rem; margin: 0 0 0.75rem; }
  p { color: #b9b9c6; line-height: 1.5; margin: 0.5rem 0; }
  .reason { font-size: 0.9rem; color: #8a8a99; }
  .retry { display: inline-block; margin-top: 1.25rem; padding: 0.7rem 1.6rem; border-radius: 0.6rem; background: #6d5efc; color: #fff; text-decoration: none; font-weight: 600; }
  .retry:hover { background: #7f72ff; }
</style>
</head>
<body>
<main>
  <h1>Can't reach Muse</h1>
  <p>Muse could not be loaded. Check your internet connection and try again.</p>
  <p class="reason">${escapeHtml(reason)}</p>
  <a class="retry" href="${START_URL}">Retry</a>
</main>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function showNotification(title: string, body: string): void {
  if (!Notification.isSupported()) {
    console.warn(`[muse] notifications unsupported: ${title}: ${body}`);
    return;
  }
  const icon = nativeImage.createFromPath(path.join(app.getAppPath(), "assets", "icon.png"));
  new Notification({
    title,
    body,
    icon: icon.isEmpty() ? undefined : icon,
  }).show();
}

function daemonStatusLabel(): string {
  if (daemonOnline === null) {
    return "checking…";
  }
  if (!daemonOnline) {
    return "offline";
  }
  return daemonVersion !== undefined ? `online (v${daemonVersion})` : "online";
}

function updateTrayMenu(): void {
  tray?.update({
    windowVisible: mainWindow?.isVisible() ?? false,
    daemonStatusLabel: daemonStatusLabel(),
  });
}

function showWindow(): void {
  if (mainWindow === null || mainWindow.isDestroyed()) {
    createWindow();
    updateTrayMenu();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  updateTrayMenu();
}

function toggleWindow(): void {
  if (mainWindow === null || mainWindow.isDestroyed()) {
    showWindow();
    return;
  }
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
    mainWindow.hide();
    updateTrayMenu();
  } else {
    showWindow();
  }
}

function loggableUrl(rawUrl: string): string {
  if (rawUrl.startsWith("data:")) {
    return "offline-page";
  }
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "(invalid-url)";
  }
}

function createWindow(): void {
  const saved = loadWindowState();
  const hasPosition = boundsVisibleOnSomeDisplay(saved);
  const museSession = session.fromPartition(SESSION_PARTITION);

  const window = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    ...(hasPosition ? { x: saved.x, y: saved.y } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: APP_NAME,
    icon: path.join(app.getAppPath(), "assets", "icon.png"),
    show: false,
    backgroundColor: "#0b0b0f",
    autoHideMenuBar: true,
    webPreferences: {
      session: museSession,
      // The preload exposes window.museLocal (contextBridge only, see
      // src/preload/index.ts). It is also loaded on the Meta auth bootstrap
      // hosts, but every IPC handler re-validates the sender URL as
      // muse.ai-only, so the bridge is inert there.
      preload: path.join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
    },
  });
  mainWindow = window;

  if (saved.isMaximized) {
    window.maximize();
  }

  // Keep the window titled "Muse" even though muse.ai sets its own page title.
  window.on("page-title-updated", (event) => {
    event.preventDefault();
  });

  window.once("ready-to-show", () => {
    if (window.isDestroyed()) {
      return;
    }
    window.show();
    updateTrayMenu();
    console.log(
      `[muse] window shown: session=${process.env.XDG_SESSION_TYPE ?? "unknown"} ` +
        `wayland=${process.env.WAYLAND_DISPLAY ?? "unset"} userData=${app.getPath("userData")}`,
    );
  });

  window.on("show", updateTrayMenu);
  window.on("hide", updateTrayMenu);
  window.on("move", scheduleSaveWindowState);
  window.on("resize", scheduleSaveWindowState);

  window.on("close", (event) => {
    if (isQuitting) {
      saveWindowState();
      return;
    }
    // Closing the window only hides it; Quit in the tray really exits.
    event.preventDefault();
    saveWindowState();
    window.hide();
    updateTrayMenu();
    if (!trayHintShown) {
      trayHintShown = true;
      showNotification(
        "Muse is still running",
        "Muse was minimized to the system tray. Use the tray menu to show it again or quit.",
      );
    }
  });

  window.on("closed", () => {
    mainWindow = null;
  });

  // Navigation guard: only https://muse.ai (and subdomains) may load as the
  // top-level document in this window. Subframes (e.g. Meta auth iframes) are
  // sandboxed page content and must be left alone, or the app never finishes
  // loading. Non-muse.ai top-level links open in the default browser instead.
  window.webContents.on("will-navigate", (details) => {
    if (!details.isMainFrame) {
      return;
    }
    if (isAllowedMainFrameUrl(details.url)) {
      if (!isMuseUrl(details.url)) {
        console.log(`[muse] Meta auth bootstrap navigation: ${loggableUrl(details.url)}`);
      }
      return;
    }
    details.preventDefault();
    console.log(`[muse] blocked in-app navigation: ${loggableUrl(details.url)}`);
    if (isAllowedExternalUrl(details.url)) {
      void shell.openExternal(details.url);
    }
  });

  window.webContents.on("will-redirect", (details) => {
    if (!details.isMainFrame) {
      return;
    }
    if (isAllowedMainFrameUrl(details.url)) {
      if (!isMuseUrl(details.url)) {
        console.log(`[muse] Meta auth bootstrap redirect: ${loggableUrl(details.url)}`);
      }
      return;
    }
    details.preventDefault();
    console.log(`[muse] blocked in-app redirect: ${loggableUrl(details.url)}`);
    if (isAllowedExternalUrl(details.url)) {
      void shell.openExternal(details.url);
    }
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isMuseUrl(url)) {
      void window.loadURL(url);
    } else {
      console.log(`[muse] opening external link in browser: ${loggableUrl(url)}`);
      if (isAllowedExternalUrl(url)) {
        void shell.openExternal(url);
      }
    }
    return { action: "deny" };
  });

  window.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  window.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || validatedURL.startsWith("data:")) {
        return;
      }
      console.warn(
        `[muse] failed to load ${loggableUrl(validatedURL)}: ${errorCode} ${errorDescription}`,
      );
      void window.loadURL(offlinePageUrl(`${errorDescription} (${errorCode})`));
    },
  );

  window.webContents.on("did-finish-load", () => {
    const url = window.webContents.getURL();
    console.log(`[muse] loaded: ${loggableUrl(url)}`);
  });

  window.webContents.on("render-process-gone", (_event, details) => {
    console.error(
      `[muse] renderer gone: reason=${details.reason} exitCode=${details.exitCode}`,
    );
  });

  void window.loadURL(START_URL);
}

function registerGlobalShortcut(): void {
  let registered = false;
  try {
    registered = globalShortcut.register(SHORTCUT, toggleWindow);
  } catch (error) {
    console.warn(`[muse] global shortcut threw: ${String(error)}`);
  }
  if (registered) {
    console.log(
      `[muse] globalShortcut.register(${SHORTCUT}) returned true; ` +
        "not confirmed via kglobalaccel on Wayland — use the tray or --toggle fallback",
    );
  } else {
    console.warn(
      `[muse] global shortcut ${SHORTCUT} unavailable (expected on Wayland). ` +
        "Use a KDE custom shortcut that runs the app with --toggle.",
    );
  }
}

async function pollDaemonStatus(): Promise<void> {
  const health: DaemonHealth = await checkDaemonHealth();
  const previous = daemonOnline;
  const previousLabel = daemonStatusLabel();
  daemonOnline = health.online;
  daemonVersion = health.version;

  if (previous !== null && previous !== health.online) {
    if (health.online) {
      showNotification(
        "Muse daemon connected",
        health.version !== undefined
          ? `Machine-control daemon v${health.version} is online.`
          : "Machine-control daemon is online.",
      );
    } else {
      showNotification(
        "Muse daemon offline",
        "Machine-control daemon is not running. The Muse window keeps working.",
      );
    }
  }
  // Rebuilding the tray menu replaces its D-Bus menu items, which would close
  // an open menu and invalidate item ids. Only rebuild when the label changes.
  if (daemonStatusLabel() !== previousLabel) {
    updateTrayMenu();
  }
}

function startDaemonPolling(): void {
  void pollDaemonStatus();
  daemonPollTimer = setInterval(() => {
    void pollDaemonStatus();
  }, DAEMON_POLL_MS);
}

async function openAuditLog(): Promise<void> {
  const stateBase = process.env.XDG_STATE_HOME
    ? path.join(process.env.XDG_STATE_HOME, "muse-fedora")
    : path.join(os.homedir(), ".local", "state", "muse-fedora");
  const auditPath = path.join(stateBase, "audit.log");
  try {
    fs.mkdirSync(stateBase, { recursive: true });
    if (!fs.existsSync(auditPath)) {
      fs.writeFileSync(auditPath, "", { mode: 0o600 });
    }
  } catch (error) {
    console.warn(`[muse] could not prepare audit log: ${String(error)}`);
  }
  const err = await shell.openPath(auditPath);
  if (err) {
    showNotification("Could not open audit log", err);
  }
}

async function handleStopDaemon(): Promise<void> {
  const wasOnline = daemonOnline;
  const result = await stopDaemon();
  if (!result.ok) {
    console.warn(`[muse] stop daemon failed: ${result.error ?? "unknown error"}`);
    if (wasOnline === true) {
      showNotification(
        "Could not stop daemon",
        result.error ?? "systemctl --user stop muse-daemon failed.",
      );
    }
  } else {
    showNotification(
      "Muse daemon stopped",
      "Machine control is off. The Muse window keeps working.",
    );
  }
  await pollDaemonStatus();
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, commandLine) => {
    if (commandLine.includes("--toggle")) {
      toggleWindow();
    } else {
      showWindow();
    }
  });

  void app.whenReady().then(() => {
    console.log(
      `[muse] ready: electron=${process.versions.electron} ` +
        `chromium=${process.versions.chrome} node=${process.versions.node} ` +
        `session=${process.env.XDG_SESSION_TYPE ?? "unknown"}`,
    );
    registerIpcHandlers();
    createWindow();
    tray = createTray(path.join(app.getAppPath(), "assets", "tray-icon.png"), {
      toggleWindow,
      stopDaemon: () => {
        void handleStopDaemon();
      },
      openAuditLog: () => {
        void openAuditLog();
      },
      quit: () => {
        app.quit();
      },
    });
    updateTrayMenu();
    registerGlobalShortcut();
    startDaemonPolling();
  });

  app.on("activate", () => {
    showWindow();
  });

  app.on("before-quit", () => {
    isQuitting = true;
    saveWindowState();
  });

  app.on("will-quit", () => {
    if (daemonPollTimer !== null) {
      clearInterval(daemonPollTimer);
      daemonPollTimer = null;
    }
    if (saveStateTimer !== null) {
      clearTimeout(saveStateTimer);
      saveStateTimer = null;
    }
    globalShortcut.unregisterAll();
    tray?.destroy();
    tray = null;
  });

  app.on("window-all-closed", () => {
    app.quit();
  });
}
