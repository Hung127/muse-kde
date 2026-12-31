import { spawn, execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  InputResult,
  Policy,
  WindowInfo,
} from "../shared/types.js";
import { requestConfirmation, type ConfirmFn } from "./confirm.js";
import { DaemonError, type ConfirmationTracker } from "./errors.js";
import type { PathContext } from "./policy.js";
import {
  getActiveWindowInfo,
  isForbiddenWindow,
  type KwinScriptRunner,
} from "./windows.js";

/**
 * Synthetic input on Wayland. Primary path: org.freedesktop.portal.RemoteDesktop
 * (xdg-desktop-portal-kde) — the sanctioned interface; the user approves once
 * in a system dialog and the restore token is kept in portal-token (0600).
 * The portal session is stateful D-Bus with async Request responses, which
 * busctl one-shot calls cannot sequence, so this module uses the pure-JS
 * dbus-next client (plan Phase 3: justified here, no native code).
 * Fallback: ydotool, only when policy sets allow_ydotool_fallback: true and
 * ydotoold is already running as the user (never started/rooted by us).
 */

export type InputVia = "portal" | "ydotool";

export interface InputBackend {
  via: InputVia;
  click(x: number, y: number, button: "left" | "right" | "middle", double: boolean): Promise<void>;
  /** Returns how the text was delivered. */
  type(text: string): Promise<"keysym" | "clipboard-paste">;
  key(keys: string[]): Promise<void>;
  scroll(x: number, y: number, dx: number, dy: number): Promise<void>;
}

export type PortalBackendFactory = (ctx: PathContext) => Promise<InputBackend>;
export type YdotoolRunner = (args: string[]) => Promise<void>;

export interface InputDeps extends PathContext {
  confirm: ConfirmFn;
  tracker?: ConfirmationTracker;
  backend?: InputBackend;
  createPortalBackend?: PortalBackendFactory;
  runYdotool?: YdotoolRunner;
  runKwinScript?: KwinScriptRunner;
  getActiveWindow?: () => Promise<WindowInfo | null>;
  limiter?: InputRateLimiter;
}

const MAX_TEXT_CHARS = 10_000;
const MAX_COORD = 10000;
const RATE_LIMIT_PER_SECOND = 20;

export class InputRateLimiter {
  private stamps: number[] = [];

  /** True when an action may proceed now; records it when true. */
  take(nowMs: number = Date.now(), limit = RATE_LIMIT_PER_SECOND): boolean {
    this.stamps = this.stamps.filter((t) => nowMs - t < 1000);
    if (this.stamps.length >= limit) return false;
    this.stamps.push(nowMs);
    return true;
  }
}

const sharedLimiter = new InputRateLimiter();
export { sharedLimiter as defaultInputLimiter };

// ---------------------------------------------------------------------------
// Portal backend
// ---------------------------------------------------------------------------

type DbNextModule = typeof import("dbus-next");

interface PortalSession {
  bus: InstanceType<DbNextModule["MessageBus"]>;
  sessionPath: string;
  streamId: number;
  senderToken: string;
  // Cached RemoteDesktop proxy interface: re-introspecting it per key press
  // made typing crawl (one D-Bus round trip per keysym event).
  iface: Record<string, (...args: unknown[]) => unknown>;
}

let cachedPortal: PortalSession | null = null;
let cachedPortalCtx: PathContext | null = null;

function unwrapVariant(value: unknown): unknown {
  if (
    typeof value === "object" &&
    value !== null &&
    "signature" in value &&
    "value" in value
  ) {
    return (value as { value: unknown }).value;
  }
  return value;
}

function tokenRun(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

interface BusMessageLike {
  path?: unknown;
  member?: unknown;
  interface?: unknown;
  body?: unknown;
}

/**
 * Watch for a portal Request Response signal. The listener is attached to the
 * raw bus BEFORE the method call that creates the request object, because
 * CreateSession/SelectDevices/Start emit their Response immediately after
 * replying and a proxy-object lookup would race it (verified live against
 * xdg-desktop-portal-kde: CreateSession replies with a *request* handle and
 * the session path arrives in the Response results as `session_handle`).
 */
function watchResponse(
  bus: InstanceType<DbNextModule["MessageBus"]>,
  requestPath: string,
  timeoutMs: number,
): Promise<{ code: number; results: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const handler = (msg: BusMessageLike): void => {
      if (
        msg.path === requestPath &&
        msg.member === "Response" &&
        msg.interface === "org.freedesktop.portal.Request"
      ) {
        clearTimeout(timer);
        bus.off("message", handler as never);
        const body = Array.isArray(msg.body) ? msg.body : [];
        resolve({
          code: typeof body[0] === "number" ? body[0] : -1,
          results: (body[1] as Record<string, unknown> | undefined) ?? {},
        });
      }
    };
    const timer = setTimeout(() => {
      bus.off("message", handler as never);
      reject(new Error(`portal request timed out: ${requestPath}`));
    }, timeoutMs);
    bus.on("message", handler as never);
  });
}

async function portalCall(
  iface: Record<string, (...args: unknown[]) => unknown>,
  method: string,
  ...args: unknown[]
): Promise<unknown[]> {
  const fn = iface[method];
  if (typeof fn !== "function") throw new Error(`portal method ${method} missing`);
  const out = (await fn(...args)) as unknown;
  return Array.isArray(out) ? out : [out];
}

async function connectPortal(ctx: PathContext): Promise<PortalSession> {
  if (cachedPortal !== null && cachedPortalCtx === ctx) return cachedPortal;
  await closePortalSession();

  const dbus = (await import("dbus-next")) as DbNextModule;
  const { Variant } = dbus;
  const bus = dbus.sessionBus();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out connecting to session bus")), 10_000);
    bus.on("connect", () => {
      clearTimeout(timer);
      resolve();
    });
    bus.on("error", (err: unknown) => {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
  // Portal request paths embed the sender unique name with ':' dropped and
  // '.' turned into '_', e.g. ":1.961" -> "1_961" (verified live).
  const senderToken = String((bus as unknown as { name?: unknown }).name ?? ":1.0")
    .replace(/^:/, "")
    .replace(/[^A-Za-z0-9_]/g, "_");
  const requestBase = `/org/freedesktop/portal/desktop/request/${senderToken}`;
  const portalObj = await bus.getProxyObject(
    "org.freedesktop.portal.Desktop",
    "/org/freedesktop/portal/desktop",
  );
  const rd = portalObj.getInterface("org.freedesktop.portal.RemoteDesktop") as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;

  const createToken = `muse${tokenRun()}`.slice(0, 32);
  const sessionToken = `muses${tokenRun()}`.slice(0, 32);
  const createRespP = watchResponse(bus, `${requestBase}/${createToken}`, 15_000);
  await portalCall(rd, "CreateSession", {
    handle_token: new Variant("s", createToken),
    session_handle_token: new Variant("s", sessionToken),
  });
  const createResp = await createRespP;
  if (createResp.code !== 0) throw new Error(`CreateSession failed (response ${createResp.code})`);
  const sessionPath = unwrapVariant(createResp.results.session_handle);
  if (typeof sessionPath !== "string") throw new Error("CreateSession returned no session_handle");

  const selectToken = `muse${tokenRun()}`.slice(0, 32);
  const selectRespP = watchResponse(bus, `${requestBase}/${selectToken}`, 30_000);
  await portalCall(rd, "SelectDevices", sessionPath, {
    types: new Variant("u", 3), // keyboard (1) + pointer (2)
    handle_token: new Variant("s", selectToken),
  });
  const selectResp = await selectRespP;
  if (selectResp.code !== 0) throw new Error(`SelectDevices was not approved (response ${selectResp.code})`);

  const tokenPath = path.join(ctx.configDir, "portal-token");
  let restoreToken: string | null = null;
  try {
    const stored = fs.readFileSync(tokenPath, "utf8").trim();
    if (stored) restoreToken = stored;
  } catch {
    restoreToken = null;
  }

  const startToken = `muse${tokenRun()}`.slice(0, 32);
  const startOptions: Record<string, unknown> = { handle_token: new Variant("s", startToken) };
  if (restoreToken !== null) startOptions.restore_token = new Variant("s", restoreToken);
  const startRespP = watchResponse(bus, `${requestBase}/${startToken}`, 125_000);
  await portalCall(rd, "Start", sessionPath, "", startOptions);
  const startResp = await startRespP;
  if (startResp.code === 1) throw new Error("RemoteDesktop approval was cancelled by the user");
  if (startResp.code !== 0) throw new Error(`RemoteDesktop Start failed (response ${startResp.code})`);

  const newRestore = unwrapVariant(startResp.results.restore_token);
  if (typeof newRestore === "string" && newRestore.length > 0) {
    try {
      fs.mkdirSync(ctx.configDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tokenPath, `${newRestore}\n`, { mode: 0o600 });
      fs.chmodSync(tokenPath, 0o600);
    } catch {
      // Restore token is an optimisation; the portal will just ask again.
    }
  }

  let streamId = 0;
  const streams = unwrapVariant(startResp.results.streams);
  if (Array.isArray(streams) && streams.length > 0) {
    const first: unknown = streams[0];
    if (Array.isArray(first) && typeof first[0] === "number") streamId = first[0];
  }

  const session: PortalSession = { bus, sessionPath, streamId, senderToken, iface: rd };
  cachedPortal = session;
  cachedPortalCtx = ctx;
  return session;
}

async function closePortalSession(): Promise<void> {
  const session = cachedPortal;
  cachedPortal = null;
  cachedPortalCtx = null;
  if (session === null) return;
  try {
    const obj = await session.bus.getProxyObject(
      "org.freedesktop.portal.Desktop",
      session.sessionPath,
    );
    const sess = obj.getInterface("org.freedesktop.portal.Session") as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    if (typeof sess.Close === "function") await sess.Close();
  } catch {
    // Best effort; disconnecting below ends the session anyway.
  }
  try {
    session.bus.disconnect();
  } catch {
    // Already gone.
  }
}

/** Emergency stop hook: drop the portal session immediately. */
export async function stopInputSession(): Promise<void> {
  await closePortalSession();
}

const BUTTON_CODES = { left: 0x110, right: 0x111, middle: 0x112 } as const; // BTN_LEFT etc.

const KEYSYMS: Record<string, number> = {
  escape: 0xff1b,
  esc: 0xff1b,
  tab: 0xff09,
  backspace: 0xff08,
  return: 0xff0d,
  enter: 0xff0d,
  space: 0x20,
  delete: 0xffff,
  del: 0xffff,
  insert: 0xff63,
  home: 0xff50,
  end: 0xff57,
  pageup: 0xff55,
  pagedown: 0xff56,
  up: 0xff52,
  down: 0xff54,
  left: 0xff51,
  right: 0xff53,
  ctrl: 0xffe3, // Control_L
  control: 0xffe3,
  shift: 0xffe1, // Shift_L
  alt: 0xffe9, // Alt_L
  super: 0xffeb, // Super_L
  meta: 0xffeb,
  capslock: 0xffe5,
};
for (let i = 1; i <= 12; i += 1) KEYSYMS[`f${i}`] = 0xffbe + (i - 1);

export function keysymForName(name: string): number {
  const lower = name.toLowerCase();
  if (lower in KEYSYMS) return KEYSYMS[lower] as number;
  if (name.length === 1) {
    const ks = keysymForChar(name);
    if (ks !== null) return ks;
  }
  throw new DaemonError("invalid_request", `unknown key name "${name}"`);
}

/**
 * X11 keysym for a character, or null when keysym typing is not expected to
 * work and the text should go through the clipboard instead. ASCII and
 * Latin-1 supplement letters (e.g. "à" in "Xin chào") have direct keysyms;
 * other Unicode (e.g. Vietnamese ế) is sent via paste — see plan Phase 3.
 */
export function keysymForChar(ch: string): number | null {
  if (ch === "\n") return 0xff0d;
  if (ch === "\t") return 0xff09;
  const cp = ch.codePointAt(0);
  if (cp === undefined) return null;
  if (cp >= 0x20 && cp <= 0x7e) return cp;
  if (cp >= 0xa0 && cp <= 0xff && cp !== 0xd7 && cp !== 0xf7) return cp;
  return null;
}

function execFileText(file: string, args: string[], timeoutMs: number, input?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(`${file} failed: ${(stderr ?? "").trim() || error.message}`));
          return;
        }
        resolve();
      },
    );
    if (input !== undefined) {
      child.stdin?.end(input);
    }
  });
}

// Portal RemoteDesktop v2 signatures (verified by introspection on this
// machine): most Notify* methods are (session, options, ...) with NO stream
// id — only NotifyPointerMotionAbsolute / touch keep a stream argument
// (oa{sv}udd). Passing a stream id to the others fails with "Expected 4
// body elements ... (got 5)".
async function portalCallDirect(session: PortalSession, method: string, args: unknown[]): Promise<void> {
  const fn = session.iface[method];
  if (typeof fn !== "function") throw new Error(`portal method ${method} missing`);
  await fn(...args);
}

async function portalNotify(
  session: PortalSession,
  method: string,
  ...args: unknown[]
): Promise<void> {
  await portalCallDirect(session, method, [session.sessionPath, {}, ...args]);
}

async function portalKey(session: PortalSession, keysym: number, pressed: boolean): Promise<void> {
  await portalNotify(session, "NotifyKeyboardKeysym", keysym, pressed ? 1 : 0);
}

async function portalPaste(session: PortalSession, text: string): Promise<void> {
  // wl-copy stays alive serving the selection after stdin EOF (verified
  // live: waiting for it to exit hung typing for 30s+), so detach and only
  // wait until our text has been written, then give it a moment to claim
  // the selection before Ctrl+V.
  await new Promise<void>((resolve, reject) => {
    const child = spawn("wl-copy", [], { stdio: ["pipe", "ignore", "ignore"], detached: true });
    child.on("error", reject);
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(text, () => {
      child.unref();
      resolve();
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Ctrl+V
  await portalKey(session, KEYSYMS.ctrl as number, true);
  await portalKey(session, 0x76, true); // v
  await portalKey(session, 0x76, false);
  await portalKey(session, KEYSYMS.ctrl as number, false);
}

export async function createPortalBackend(ctx: PathContext): Promise<InputBackend> {
  const session = await connectPortal(ctx);
  const ensureLive = (): PortalSession => {
    if (cachedPortal !== session) throw new Error("portal session ended; retry the action");
    return session;
  };
  return {
    via: "portal",
    async click(x, y, button, double) {
      const s = ensureLive();
      // KDE's portal backend rejects absolute motion with "Invalid position"
      // for input-only sessions (no screencast stream to map coordinates
      // into — verified live). Try it once; dispatch() retries via ydotool
      // when policy allows the fallback, otherwise surfaces this error.
      await portalCallDirect(s, "NotifyPointerMotionAbsolute", [s.sessionPath, {}, s.streamId, x, y]);
      const code = BUTTON_CODES[button];
      await portalNotify(s, "NotifyPointerButton", code, 1);
      await portalNotify(s, "NotifyPointerButton", code, 0);
      if (double) {
        await portalNotify(s, "NotifyPointerButton", code, 1);
        await portalNotify(s, "NotifyPointerButton", code, 0);
      }
    },
    async type(text) {
      const s = ensureLive();
      let usedPaste = false;
      let run = "";
      const flushRun = async (): Promise<void> => {
        for (const ch of run) {
          const ks = keysymForChar(ch);
          if (ks === null) continue;
          await portalKey(s, ks, true);
          await portalKey(s, ks, false);
        }
        run = "";
      };
      for (const ch of text) {
        if (keysymForChar(ch) === null) {
          await flushRun();
          await portalPaste(s, ch);
          usedPaste = true;
        } else {
          run += ch;
        }
      }
      await flushRun();
      return usedPaste ? "clipboard-paste" : "keysym";
    },
    async key(keys) {
      const s = ensureLive();
      const syms = keys.map(keysymForName);
      for (const ks of syms) await portalKey(s, ks, true);
      for (const ks of [...syms].reverse()) await portalKey(s, ks, false);
    },
    async scroll(x, y, dx, dy) {
      const s = ensureLive();
      void x;
      void y; // absolute positioning is limited on this backend; scroll at the current pointer position
      await portalNotify(s, "NotifyPointerAxis", dx, dy);
    },
  };
}

// ---------------------------------------------------------------------------
// ydotool fallback backend (only when policy allows it)
// ---------------------------------------------------------------------------

const EVDEV_KEYS: Record<string, number> = {
  escape: 1,
  esc: 1,
  backspace: 14,
  tab: 15,
  enter: 28,
  return: 28,
  ctrl: 29,
  control: 29,
  shift: 42,
  alt: 56,
  super: 125,
  meta: 125,
  space: 57,
  capslock: 58,
  f1: 59,
  f2: 60,
  f3: 61,
  f4: 62,
  f5: 63,
  f6: 64,
  f7: 65,
  f8: 66,
  f9: 67,
  f10: 68,
  f11: 87,
  f12: 88,
  home: 102,
  up: 103,
  pageup: 104,
  left: 105,
  right: 106,
  end: 107,
  down: 108,
  pagedown: 109,
  delete: 111,
  del: 111,
  insert: 110,
};
// evdev letter/digit codes (KEY_A..KEY_Z, KEY_1..KEY_0)
const EVDEV_LETTERS: Record<string, number> = {
  a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38,
  q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25,
  z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50,
};
for (let d = 1; d <= 9; d += 1) EVDEV_LETTERS[String(d)] = 1 + d;
EVDEV_LETTERS["0"] = 11;

function evdevForName(name: string): number {
  const lower = name.toLowerCase();
  if (lower in EVDEV_KEYS) return EVDEV_KEYS[lower] as number;
  if (lower.length === 1 && lower in EVDEV_LETTERS) return EVDEV_LETTERS[lower] as number;
  throw new DaemonError("invalid_request", `unknown key name "${name}"`);
}

const YDOTOOL_BUTTONS = { left: "0xC0", right: "0xC1", middle: "0xC2" } as const;

export function createYdotoolBackend(run: YdotoolRunner): InputBackend {
  return {
    via: "ydotool",
    async click(x, y, button, double) {
      await run(["mousemove", "--absolute", "-x", String(x), "-y", String(y)]);
      const code = YDOTOOL_BUTTONS[button];
      await run(double ? ["click", "--repeat=2", code] : ["click", code]);
    },
    async type(text) {
      // ydotool type handles Unicode itself through ydotoold's keymap.
      await run(["type", "--", text]);
      return "keysym";
    },
    async key(keys) {
      const codes = keys.map(evdevForName);
      const args = ["key"];
      for (const c of codes) args.push(`${c}:1`);
      for (const c of [...codes].reverse()) args.push(`${c}:0`);
      await run(args);
    },
    async scroll(x, y, dx, dy) {
      if (x !== 0 || y !== 0) await run(["mousemove", "--absolute", "-x", String(x), "-y", String(y)]);
      await run(["mousemove", "--wheel", "--", String(dx), String(dy)]);
    },
  };
}

function defaultYdotoolRunner(args: string[]): Promise<void> {
  return execFileText("ydotool", args, 15_000).catch((error: unknown) => {
    const msg = error instanceof Error ? error.message : String(error);
    if (/connect socket|No such file/.test(msg)) {
      throw new Error("ydotoold is not running (start it as your user; see README)");
    }
    throw error;
  });
}

// ---------------------------------------------------------------------------
// Request ops (policy + confirm + Rule 8 + rate limit in front of a backend)
// ---------------------------------------------------------------------------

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

function parseCoord(body: Record<string, unknown>, field: string, action: string): number {
  const v = body[field];
  if (typeof v !== "number" || !Number.isFinite(v) || v < -MAX_COORD || v > MAX_COORD) {
    throw new DaemonError("invalid_request", `${action}: "${field}" must be a number between -${MAX_COORD} and ${MAX_COORD}`);
  }
  return v;
}

function requireInputEnabled(policy: Policy): void {
  if (!policy.input_control.enabled) {
    throw new DaemonError("policy_denied", "input control is disabled in policy");
  }
}

async function resolveBackend(policy: Policy, deps: InputDeps): Promise<InputBackend> {
  if (deps.backend !== undefined) return deps.backend;
  const factory = deps.createPortalBackend ?? createPortalBackend;
  try {
    return await factory(deps);
  } catch (portalError) {
    const detail = portalError instanceof Error ? portalError.message : String(portalError);
    if (portalError instanceof DaemonError && portalError.code === "invalid_request") throw portalError;
    if (!policy.input_control.allow_ydotool_fallback) {
      throw new DaemonError(
        "input_unavailable",
        `RemoteDesktop portal unavailable (${detail}); ydotool fallback is disabled in policy`,
        { denied: false, httpStatus: 500 },
      );
    }
    try {
      return createYdotoolBackend(deps.runYdotool ?? defaultYdotoolRunner);
    } catch (ydError) {
      throw new DaemonError(
        "input_unavailable",
        `RemoteDesktop portal unavailable (${detail}); ydotool backend failed: ${ydError instanceof Error ? ydError.message : String(ydError)}`,
        { denied: false, httpStatus: 500 },
      );
    }
  }
}

async function checkActiveWindow(deps: InputDeps): Promise<WindowInfo | null> {
  // Default: ask real KWin (via the default script runner when none was
  // injected). Unit tests inject getActiveWindow. If KWin cannot be
  // queried we refuse to inject blindly (Rule 8 needs the active window).
  const getActive =
    deps.getActiveWindow ??
    ((): Promise<WindowInfo | null> =>
      getActiveWindowInfo({
        ...deps,
        ...(deps.runKwinScript !== undefined ? { runScript: deps.runKwinScript } : {}),
      }));
  let active: WindowInfo | null;
  try {
    active = await getActive();
  } catch {
    throw new DaemonError("input_unavailable", "cannot determine the active window; refusing input", {
      denied: false,
      httpStatus: 500,
    });
  }
  if (active !== null && isForbiddenWindow(active)) {
    throw new DaemonError(
      "forbidden_window",
      `refusing input: the active window is protected (class "${active.app_class}", title "${active.title}")`,
    );
  }
  return active;
}

function checkRateLimit(deps: InputDeps): void {
  const limiter = deps.limiter ?? sharedLimiter;
  if (!limiter.take()) {
    throw new DaemonError("policy_denied", `input rate limit exceeded (max ${RATE_LIMIT_PER_SECOND} actions/second)`);
  }
}

async function confirmAction(
  deps: InputDeps,
  message: string,
  title: string,
): Promise<void> {
  const outcome = await requestConfirmation(deps.confirm, message, title);
  if (outcome !== "approved") {
    if (deps.tracker !== undefined) deps.tracker.state = outcome;
    if (outcome === "declined") {
      throw new DaemonError("confirmation_denied", "input was declined at the confirmation dialog", {
        denied: true,
        confirmation: "declined",
      });
    }
    throw new DaemonError("confirmation_unavailable", "confirmation dialog is unavailable; input was not sent", {
      denied: true,
      confirmation: "unavailable",
    });
  }
  if (deps.tracker !== undefined) deps.tracker.state = "approved";
}

async function dispatch<T>(
  policy: Policy,
  deps: InputDeps,
  action: string,
  run: (backend: InputBackend) => Promise<T>,
): Promise<{ value: T; backend: InputBackend }> {
  requireInputEnabled(policy);
  const backend = await resolveBackend(policy, deps);
  try {
    const value = await run(backend);
    return { value, backend };
  } catch (error) {
    if (error instanceof DaemonError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    // Absolute pointer motion is rejected by KDE's portal backend for
    // input-only sessions ("Invalid position"). When the owner enabled the
    // ydotool fallback, retry this one action through ydotool.
    if (
      backend.via === "portal" &&
      /Invalid position/.test(detail) &&
      policy.input_control.allow_ydotool_fallback
    ) {
      const ydotool = createYdotoolBackend(deps.runYdotool ?? defaultYdotoolRunner);
      try {
        const value = await run(ydotool);
        return { value, backend: ydotool };
      } catch (ydError) {
        if (ydError instanceof DaemonError) throw ydError;
        throw new DaemonError(
          "input_unavailable",
          `${action} failed via portal (${detail}) and via ydotool fallback: ${
            ydError instanceof Error ? ydError.message : String(ydError)
          }`,
          { denied: false, httpStatus: 500 },
        );
      }
    }
    if (backend.via === "portal" && !/Invalid position/.test(detail)) {
      await closePortalSession().catch(() => undefined);
    }
    throw new DaemonError("input_unavailable", `${action} failed via ${backend.via}: ${detail}`, {
      denied: false,
      httpStatus: 500,
    });
  }
}

export async function clickOp(
  policy: Policy,
  request: unknown,
  deps: InputDeps,
): Promise<InputResult> {
  const body = parseBody(request, ["x", "y", "button", "double"], "input.click");
  const x = parseCoord(body, "x", "input.click");
  const y = parseCoord(body, "y", "input.click");
  let button: "left" | "right" | "middle" = "left";
  if (body.button !== undefined) {
    if (body.button !== "left" && body.button !== "right" && body.button !== "middle") {
      throw new DaemonError("invalid_request", 'input.click: "button" must be "left", "right", or "middle"');
    }
    button = body.button;
  }
  let double = false;
  if (body.double !== undefined) {
    if (typeof body.double !== "boolean") {
      throw new DaemonError("invalid_request", 'input.click: "double" must be a boolean');
    }
    double = body.double;
  }
  requireInputEnabled(policy);
  await checkActiveWindow(deps);
  if (policy.input_control.confirm_click) {
    await confirmAction(
      deps,
      `Muse wants to click ${button} at (${Math.round(x)}, ${Math.round(y)})${double ? " (double)" : ""}.\n\nAllow?`,
      "Muse daemon: confirm click",
    );
  }
  checkRateLimit(deps);
  const { backend } = await dispatch(policy, deps, "input.click", (b) => b.click(x, y, button, double));
  return { action: "click", delivered: true, via: backend.via };
}

export async function typeOp(
  policy: Policy,
  request: unknown,
  deps: InputDeps,
): Promise<InputResult> {
  const body = parseBody(request, ["text"], "input.type");
  if (typeof body.text !== "string" || body.text.length === 0 || body.text.length > MAX_TEXT_CHARS) {
    throw new DaemonError("invalid_request", `input.type: "text" must be a string of 1..${MAX_TEXT_CHARS} characters`);
  }
  const text = body.text;
  requireInputEnabled(policy);
  const active = await checkActiveWindow(deps);
  if (policy.input_control.confirm_type) {
    const preview = text.length > 300 ? `${text.slice(0, 300)}...[truncated]` : text;
    await confirmAction(
      deps,
      [
        "Muse wants to type this text:",
        "",
        preview,
        "",
        ...(active !== null ? [`Active window: ${active.title || "(no title)"} (${active.app_class})`, ""] : []),
        "Allow?",
      ].join("\n"),
      "Muse daemon: confirm typing",
    );
  }
  checkRateLimit(deps);
  const backend = await resolveBackend(policy, deps);
  let via: InputResult["via"];
  try {
    const how = await backend.type(text);
    via = backend.via === "portal" && how === "clipboard-paste" ? "clipboard-paste" : backend.via;
  } catch (error) {
    if (error instanceof DaemonError) throw error;
    throw new DaemonError(
      "input_unavailable",
      `input.type failed via ${backend.via}: ${error instanceof Error ? error.message : String(error)}`,
      { denied: false, httpStatus: 500 },
    );
  }
  return { action: "type", delivered: true, via };
}

export async function keyOp(
  policy: Policy,
  request: unknown,
  deps: InputDeps,
): Promise<InputResult> {
  const body = parseBody(request, ["keys"], "input.key");
  if (!Array.isArray(body.keys) || body.keys.length === 0 || body.keys.length > 8) {
    throw new DaemonError("invalid_request", 'input.key: "keys" must be an array of 1..8 key names, e.g. ["ctrl", "s"]');
  }
  const keys = body.keys.map((k) => {
    if (typeof k !== "string" || k.length === 0) {
      throw new DaemonError("invalid_request", 'input.key: every entry in "keys" must be a non-empty string');
    }
    return k;
  });
  // Validate names up front (portal keysym table accepts both backend maps'
  // vocabulary; ydotool validates again when it dispatches).
  for (const k of keys) keysymForName(k);
  requireInputEnabled(policy);
  await checkActiveWindow(deps);
  checkRateLimit(deps);
  const { backend } = await dispatch(policy, deps, "input.key", (b) => b.key(keys));
  return { action: "key", delivered: true, via: backend.via };
}

export async function scrollOp(
  policy: Policy,
  request: unknown,
  deps: InputDeps,
): Promise<InputResult> {
  const body = parseBody(request, ["x", "y", "dx", "dy"], "input.scroll");
  const x = parseCoord(body, "x", "input.scroll");
  const y = parseCoord(body, "y", "input.scroll");
  const dx = parseCoord(body, "dx", "input.scroll");
  const dy = parseCoord(body, "dy", "input.scroll");
  requireInputEnabled(policy);
  await checkActiveWindow(deps);
  checkRateLimit(deps);
  const { backend } = await dispatch(policy, deps, "input.scroll", (b) => b.scroll(x, y, dx, dy));
  return { action: "scroll", delivered: true, via: backend.via };
}
