import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  Policy,
  WindowInfo,
  WindowsActionResult,
  WindowsListResult,
} from "../shared/types.js";
import { requestConfirmation, type ConfirmFn } from "./confirm.js";
import { DaemonError, type ConfirmationTracker } from "./errors.js";
import type { PathContext } from "./policy.js";

/**
 * Window control on Wayland goes through KWin scripting (org.kde.KWin
 * /Scripting) — wmctrl/xdotool do not work on Wayland. Verified live on
 * Plasma 6.7 / Fedora 44 against kwin_wayland:
 *  - workspace.windowList() exists (clientList() is the old Plasma 5 name).
 *  - A window's stable id is String(w.internalId), e.g. "{uuid}".
 *  - w.x/w.y/w.width/w.height and w.rect are read-only; geometry is set by
 *    assigning w.frameGeometry = {x,y,width,height}, but only after
 *    unmaximizing with w.setMaximize(false, false) when maximized.
 *  - Activation is workspace.activeWindow = w (w.activate does not exist).
 *  - w.closeWindow() works.
 *  - console.info("MARKER:"+JSON) from a script lands in the user journal;
 *    print() does not. The default runner below polls journalctl for a
 *    per-call random marker. Scripts are unloaded right after use because
 *    Scripting.start() runs every loaded script.
 */

export type KwinOp =
  | { op: "list" }
  | { op: "active" }
  | { op: "describe"; window_id: string }
  | { op: "activate"; window_id: string }
  | { op: "move"; window_id: string; x: number; y: number }
  | { op: "resize"; window_id: string; width: number; height: number }
  | { op: "close"; window_id: string };

/** Runs one KWin script built from `op` and returns the parsed JSON it printed. */
export type KwinScriptRunner = (op: KwinOp) => Promise<unknown>;

export interface WindowsDeps extends PathContext {
  confirm: ConfirmFn;
  tracker?: ConfirmationTracker;
  runScript?: KwinScriptRunner;
}

const MAX_COORD = 10000;
const MAX_DIMENSION = 10000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBody(request: unknown, allowed: readonly string[], action: string): Record<string, unknown> {
  if (!isRecord(request)) {
    throw new DaemonError("invalid_request", `${action}: request body must be a JSON object`);
  }
  for (const key of Object.keys(request)) {
    if (!allowed.includes(key)) {
      throw new DaemonError("invalid_request", `${action}: unknown field "${key}"`);
    }
  }
  return request;
}

function parseWindowId(body: Record<string, unknown>, action: string): string {
  const id = body.window_id;
  if (typeof id !== "string" || id.length === 0 || id.length > 512) {
    throw new DaemonError("invalid_request", `${action}: "window_id" must be a non-empty string`);
  }
  if (id.includes("\0") || id.includes("\n")) {
    throw new DaemonError("invalid_request", `${action}: "window_id" contains invalid characters`);
  }
  return id;
}

function parseInteger(
  body: Record<string, unknown>,
  field: string,
  action: string,
  min: number,
  max: number,
): number {
  const value = body[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new DaemonError(
      "invalid_request",
      `${action}: "${field}" must be an integer between ${min} and ${max}`,
    );
  }
  return value;
}

function requireWindowControlEnabled(policy: Policy): void {
  if (!policy.window_control.enabled) {
    throw new DaemonError("policy_denied", "window control is disabled in policy");
  }
}

/**
 * Rule 8: never act on the lock screen, password managers, authentication
 * dialogs, or the desktop shell itself (plasmashell panels are not app
 * windows the agent should move or close).
 */
const FORBIDDEN_CLASS_RES = [
  /kscreenlocker/i,
  /lockscreen/i,
  /plasmashell/i,
  /keepass/i,
  /bitwarden/i,
  /1password/i,
  /onepassword/i,
  /gnome-keyring/i,
  /kwallet/i,
  /polkit.*agent/i,
  /ssh-askpass/i,
  /pinentry/i,
  /credential.*manager/i,
];
const FORBIDDEN_TITLE_RES = [
  /lock screen/i,
  /enter (your )?password/i,
  /password required/i,
  /authentication required/i,
  /^unlock\b/i,
];

export function isForbiddenWindow(w: Pick<WindowInfo, "title" | "app_class" | "resource_name">): boolean {
  const klass = `${w.app_class} ${w.resource_name}`;
  if (FORBIDDEN_CLASS_RES.some((re) => re.test(klass))) return true;
  if (FORBIDDEN_TITLE_RES.some((re) => re.test(w.title))) return true;
  return false;
}

export function isAppAllowed(policy: Policy, w: WindowInfo): boolean {
  const allowed = policy.window_control.allowed_apps;
  if (allowed.includes("*")) return true;
  const candidates = [w.app_class, w.resource_name].map((s) => s.toLowerCase());
  return allowed.some((entry) => candidates.includes(entry.toLowerCase()));
}

function describeScript(op: KwinOp, marker: string): string {
  return [
    `var OP = ${JSON.stringify(op)};`,
    `var MARKER = ${JSON.stringify(marker)};`,
    "function emit(v) { console.info(MARKER + ':' + JSON.stringify(v)); }",
    "function info(w) { return { id: String(w.internalId), title: String(w.caption || ''), app_class: String(w.resourceClass || ''), resource_name: String(w.resourceName || ''), pid: (typeof w.pid === 'number' ? w.pid : null), x: w.x, y: w.y, width: w.width, height: w.height, minimized: !!w.minimized, active: !!w.active, on_all_desktops: !!w.onAllDesktops }; }",
    "function find(id) { var ws = workspace.windowList(); for (var i = 0; i < ws.length; i++) { if (String(ws[i].internalId) === id) return ws[i]; } return null; }",
    "try {",
    "  if (OP.op === 'active') { emit({ window: workspace.activeWindow ? info(workspace.activeWindow) : null }); }",
    "  else if (OP.op === 'list') {",
    "    var all = workspace.windowList(); var out = []; for (var i = 0; i < all.length; i++) out.push(info(all[i])); emit({ windows: out });",
    "  } else {",
    "    var w = find(OP.window_id);",
    "    if (!w) { emit({ error: 'not_found', id: OP.window_id }); }",
    "    else if (OP.op === 'describe') { emit({ window: info(w) }); }",
    "    else if (OP.op === 'activate') { try { w.minimized = false; } catch (e) {} workspace.activeWindow = w; emit({ ok: true, window: info(w) }); }",
    "    else if (OP.op === 'move' || OP.op === 'resize') {",
    "      try { if (w.maximizeMode > 0) w.setMaximize(false, false); } catch (e) {}",
    "      var g = (OP.op === 'move') ? { x: OP.x, y: OP.y, width: w.width, height: w.height } : { x: w.x, y: w.y, width: OP.width, height: OP.height };",
    "      w.frameGeometry = g; emit({ ok: true, window: info(w) });",
    "    }",
    "    else if (OP.op === 'close') { w.closeWindow(); emit({ ok: true, id: OP.window_id }); }",
    "    else { emit({ error: 'unknown_op' }); }",
    "  }",
    "} catch (e) { emit({ error: 'script_error', message: String(e) }); }",
    "",
  ].join("\n");
}

function execFileText(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`${file} ${args.join(" ")} failed: ${(stderr ?? "").trim() || error.message}`));
        return;
      }
      resolve(stdout);
    });
  });
}

async function defaultRunScript(op: KwinOp, ctx: PathContext): Promise<unknown> {
  const marker = `MUSEKWIN_${randomBytes(8).toString("hex")}`;
  const dir = path.join(ctx.stateDir, "kwin-scripts");
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const scriptPath = path.join(dir, `muse-${marker}.js`);
  await fs.promises.writeFile(scriptPath, describeScript(op, marker), { mode: 0o600 });
  const journalSince = new Date(Date.now() - 1000).toISOString();
  try {
    await execFileText(
      "busctl",
      ["--user", "call", "org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting", "loadScript", "s", scriptPath],
      10_000,
    );
    try {
      await execFileText(
        "busctl",
        ["--user", "call", "org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting", "start"],
        10_000,
      );
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        let journal = "";
        try {
          journal = await execFileText(
            "journalctl",
            ["--user", "--no-pager", "--output=cat", `--since=${journalSince}`],
            10_000,
          );
        } catch {
          journal = "";
        }
        for (const line of journal.split("\n")) {
          const idx = line.indexOf(marker);
          if (idx >= 0) {
            const payload = line.slice(idx + marker.length).replace(/^:/, "");
            try {
              return JSON.parse(payload) as unknown;
            } catch {
              // Partial journal line; keep polling.
            }
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new DaemonError("kwin_unavailable", "KWin script produced no result within 6 seconds", {
        denied: false,
        httpStatus: 500,
      });
    } finally {
      await execFileText(
        "busctl",
        ["--user", "call", "org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting", "unloadScript", "s", scriptPath],
        10_000,
      ).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof DaemonError) throw error;
    throw new DaemonError("kwin_unavailable", `KWin scripting is unavailable: ${error instanceof Error ? error.message : String(error)}`, {
      denied: false,
      httpStatus: 500,
    });
  } finally {
    await fs.promises.unlink(scriptPath).catch(() => undefined);
  }
}

// Serialize all KWin script runs: os calls journal-based and KWin's start()
// runs every loaded script, so overlapping operations would interfere.
let scriptQueue: Promise<unknown> = Promise.resolve();

function runScript(op: KwinOp, deps: WindowsDeps): Promise<unknown> {
  const run = (): Promise<unknown> =>
    deps.runScript !== undefined ? deps.runScript(op) : defaultRunScript(op, deps);
  const next = scriptQueue.then(run, run);
  scriptQueue = next.catch(() => undefined);
  return next;
}

function parseWindowInfo(value: unknown): WindowInfo | null {
  if (!isRecord(value)) return null;
  const strings = ["id", "title", "app_class", "resource_name"] as const;
  for (const key of strings) {
    if (typeof value[key] !== "string") return null;
  }
  for (const key of ["x", "y", "width", "height"] as const) {
    if (typeof value[key] !== "number" || !Number.isFinite(value[key])) return null;
  }
  return {
    id: value.id as string,
    title: value.title as string,
    app_class: value.app_class as string,
    resource_name: value.resource_name as string,
    pid: typeof value.pid === "number" ? value.pid : null,
    x: value.x as number,
    y: value.y as number,
    width: value.width as number,
    height: value.height as number,
    minimized: value.minimized === true,
    active: value.active === true,
    on_all_desktops: value.on_all_desktops === true,
  };
}

function handleScriptError(result: unknown, windowId?: string): void {
  if (isRecord(result) && typeof result.error === "string") {
    if (result.error === "not_found") {
      throw new DaemonError("window_not_found", `window not found: ${windowId ?? result.id ?? "unknown"}`);
    }
    throw new DaemonError(
      "kwin_unavailable",
      `KWin script failed: ${typeof result.message === "string" ? result.message : result.error}`,
      { denied: false, httpStatus: 500 },
    );
  }
}

async function describeWindow(opId: string, deps: WindowsDeps): Promise<WindowInfo> {
  const raw = await runScript({ op: "describe", window_id: opId }, deps);
  handleScriptError(raw, opId);
  const info = isRecord(raw) ? parseWindowInfo(raw.window) : null;
  if (info === null) {
    throw new DaemonError("kwin_unavailable", "KWin returned malformed window info", {
      denied: false,
      httpStatus: 500,
    });
  }
  return info;
}

/** Info about the currently focused window, or null if none/KWin says so. */
export async function getActiveWindowInfo(deps: WindowsDeps): Promise<WindowInfo | null> {
  const raw = await runScript({ op: "active" }, deps);
  handleScriptError(raw);
  if (isRecord(raw) && raw.window === null) return null;
  return isRecord(raw) ? parseWindowInfo(raw.window) : null;
}

function checkTargetAllowed(policy: Policy, info: WindowInfo): void {
  if (isForbiddenWindow(info)) {
    throw new DaemonError(
      "forbidden_window",
      `refusing to act on a protected window (class "${info.app_class}", title "${info.title}")`,
    );
  }
  if (!isAppAllowed(policy, info)) {
    throw new DaemonError(
      "policy_denied",
      `window app "${info.app_class}" is not in window_control.allowed_apps`,
    );
  }
}

export async function listWindowsOp(policy: Policy, request: unknown, deps: WindowsDeps): Promise<WindowsListResult> {
  parseBody(request, [], "windows.list");
  requireWindowControlEnabled(policy);
  const raw = await runScript({ op: "list" }, deps);
  handleScriptError(raw);
  const list = isRecord(raw) && Array.isArray(raw.windows) ? raw.windows : null;
  if (list === null) {
    throw new DaemonError("kwin_unavailable", "KWin returned a malformed window list", {
      denied: false,
      httpStatus: 500,
    });
  }
  const windows = list
    .map(parseWindowInfo)
    .filter((w): w is WindowInfo => w !== null);
  return { windows };
}

export async function activateWindowOp(
  policy: Policy,
  request: unknown,
  deps: WindowsDeps,
): Promise<WindowsActionResult> {
  const body = parseBody(request, ["window_id"], "windows.activate");
  requireWindowControlEnabled(policy);
  const id = parseWindowId(body, "windows.activate");
  const info = await describeWindow(id, deps);
  checkTargetAllowed(policy, info);
  const raw = await runScript({ op: "activate", window_id: id }, deps);
  handleScriptError(raw, id);
  return { window_id: id, action: "activated" };
}

export async function moveWindowOp(
  policy: Policy,
  request: unknown,
  deps: WindowsDeps,
): Promise<WindowsActionResult> {
  const body = parseBody(request, ["window_id", "x", "y"], "windows.move");
  requireWindowControlEnabled(policy);
  const id = parseWindowId(body, "windows.move");
  const x = parseInteger(body, "x", "windows.move", -MAX_COORD, MAX_COORD);
  const y = parseInteger(body, "y", "windows.move", -MAX_COORD, MAX_COORD);
  const info = await describeWindow(id, deps);
  checkTargetAllowed(policy, info);
  const raw = await runScript({ op: "move", window_id: id, x, y }, deps);
  handleScriptError(raw, id);
  const after = isRecord(raw) ? parseWindowInfo(raw.window) : null;
  return {
    window_id: id,
    action: "moved",
    ...(after !== null ? { x: after.x, y: after.y, width: after.width, height: after.height } : {}),
  };
}

export async function resizeWindowOp(
  policy: Policy,
  request: unknown,
  deps: WindowsDeps,
): Promise<WindowsActionResult> {
  const body = parseBody(request, ["window_id", "width", "height"], "windows.resize");
  requireWindowControlEnabled(policy);
  const id = parseWindowId(body, "windows.resize");
  const width = parseInteger(body, "width", "windows.resize", 1, MAX_DIMENSION);
  const height = parseInteger(body, "height", "windows.resize", 1, MAX_DIMENSION);
  const info = await describeWindow(id, deps);
  checkTargetAllowed(policy, info);
  const raw = await runScript({ op: "resize", window_id: id, width, height }, deps);
  handleScriptError(raw, id);
  const after = isRecord(raw) ? parseWindowInfo(raw.window) : null;
  return {
    window_id: id,
    action: "resized",
    ...(after !== null ? { x: after.x, y: after.y, width: after.width, height: after.height } : {}),
  };
}

export async function closeWindowOp(
  policy: Policy,
  request: unknown,
  deps: WindowsDeps,
): Promise<WindowsActionResult> {
  const body = parseBody(request, ["window_id"], "windows.close");
  requireWindowControlEnabled(policy);
  const id = parseWindowId(body, "windows.close");
  const info = await describeWindow(id, deps);
  checkTargetAllowed(policy, info);
  if (policy.window_control.confirm_close) {
    const message = [
      "Muse wants to close this window:",
      "",
      `Title: ${info.title || "(no title)"}`,
      `App: ${info.app_class}`,
      "",
      "Close it?",
    ].join("\n");
    const outcome = await requestConfirmation(deps.confirm, message, "Muse daemon: confirm close window");
    if (outcome !== "approved") {
      if (deps.tracker !== undefined) deps.tracker.state = outcome;
      if (outcome === "declined") {
        throw new DaemonError("confirmation_denied", "window close was declined", {
          denied: true,
          confirmation: "declined",
        });
      }
      throw new DaemonError("confirmation_unavailable", "confirmation dialog is unavailable; window was not closed", {
        denied: true,
        confirmation: "unavailable",
      });
    }
    if (deps.tracker !== undefined) deps.tracker.state = "approved";
  }
  const raw = await runScript({ op: "close", window_id: id }, deps);
  handleScriptError(raw, id);
  return { window_id: id, action: "closed" };
}
