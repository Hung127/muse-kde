import { createHash, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  DAEMON_VERSION,
  type Capabilities,
  type ErrorCode,
  type HealthResult,
  type Policy,
} from "../shared/types.js";
import { AuditLog, type AuditDecision, type AuditEntryInput } from "./audit.js";
import { kdialogConfirm, type ConfirmFn } from "./confirm.js";
import { DaemonError, type ConfirmationTracker } from "./errors.js";
import { listDirOp, readFileOp, writeFileOp } from "./files.js";
import { sendNotification } from "./notify.js";
import {
  ensureToken,
  getDaemonPaths,
  loadPolicy,
  type PathContext,
} from "./policy.js";
import { takeScreenshot } from "./screenshot.js";
import { killAllShellChildren, runShell } from "./shell.js";
import {
  activateWindowOp,
  closeWindowOp,
  listWindowsOp,
  moveWindowOp,
  resizeWindowOp,
  type KwinScriptRunner,
} from "./windows.js";
import {
  clickOp,
  keyOp,
  scrollOp,
  stopInputSession,
  typeOp,
  type InputBackend,
  type InputDeps,
  type PortalBackendFactory,
  type YdotoolRunner,
} from "./input.js";

const ROUTES = new Map<string, string>([
  ["/health", "health"],
  ["/shell/run", "shell.run"],
  ["/files/read", "files.read"],
  ["/files/write", "files.write"],
  ["/files/list", "files.list"],
  ["/screenshot", "screenshot"],
  ["/notify", "notify"],
  ["/windows/list", "windows.list"],
  ["/windows/activate", "windows.activate"],
  ["/windows/move", "windows.move"],
  ["/windows/resize", "windows.resize"],
  ["/windows/close", "windows.close"],
  ["/input/click", "input.click"],
  ["/input/type", "input.type"],
  ["/input/key", "input.key"],
  ["/input/scroll", "input.scroll"],
]);

type RouteName =
  | "health"
  | "shell.run"
  | "files.read"
  | "files.write"
  | "files.list"
  | "screenshot"
  | "notify"
  | "windows.list"
  | "windows.activate"
  | "windows.move"
  | "windows.resize"
  | "windows.close"
  | "input.click"
  | "input.type"
  | "input.key"
  | "input.scroll";

export interface DaemonOptions {
  configDir?: string;
  stateDir?: string;
  policyPath?: string;
  tokenPath?: string;
  auditPath?: string;
  port?: number;
  home?: string;
  confirm?: ConfirmFn;
  auditMaxBytes?: number;
  runKwinScript?: KwinScriptRunner;
  inputBackend?: InputBackend;
  createPortalBackend?: PortalBackendFactory;
  runYdotool?: YdotoolRunner;
}

export interface RunningDaemon {
  server: http.Server;
  host: string;
  port: number;
  policy: Policy;
  capabilities: Capabilities;
  token: string;
  audit: AuditLog;
  paths: {
    home: string;
    configDir: string;
    stateDir: string;
    policyPath: string;
    tokenPath: string;
    auditPath: string;
  };
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Connection: "close",
  });
  res.end(payload);
}

/** Constant-time bearer-token check (compares SHA-256 digests, never raw strings). */
function isAuthorized(header: string | undefined, expectedToken: string): boolean {
  if (typeof header !== "string") return false;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (match === null) return false;
  const provided = createHash("sha256").update(match[1] as string, "utf8").digest();
  const expected = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(provided, expected);
}

function readJsonBody(req: http.IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const declared = req.headers["content-length"];
    if (declared !== undefined) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > limit) {
        req.resume();
        reject(
          new DaemonError("payload_too_large", `request body exceeds ${limit} bytes`, {
            denied: true,
            httpStatus: 413,
          }),
        );
        return;
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > limit) {
        done = true;
        chunks.length = 0;
        reject(
          new DaemonError("payload_too_large", `request body exceeds ${limit} bytes`, {
            denied: true,
            httpStatus: 413,
          }),
        );
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.trim() === "") {
        resolve({});
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        reject(new DaemonError("invalid_json", "request body is not valid JSON"));
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        reject(new DaemonError("invalid_request", "request body must be a JSON object"));
        return;
      }
      resolve(parsed as Record<string, unknown>);
    });
    req.on("error", (error: Error) => {
      if (done) return;
      done = true;
      reject(new DaemonError("invalid_request", `request stream error: ${error.message}`));
    });
  });
}

function rejectUnknownFields(
  body: Record<string, unknown>,
  allowed: readonly string[],
  action: string,
): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new DaemonError("invalid_request", `${action}: unknown field "${key}"`);
    }
  }
}

function shellAuditParams(body: Record<string, unknown>): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const key of ["argv", "command", "cwd", "timeout_seconds"]) {
    if (key in body) params[key] = body[key];
  }
  return params;
}

function pathAuditParams(body: Record<string, unknown>): Record<string, unknown> {
  return { path: body.path };
}

function writeAuditParams(body: Record<string, unknown>): Record<string, unknown> {
  return {
    path: body.path,
    bytes: typeof body.content === "string" ? Buffer.byteLength(body.content, "utf8") : undefined,
    overwrite: body.overwrite,
  };
}

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const home = options.home ?? os.homedir();
  const defaults = getDaemonPaths(process.env, home);
  const configDir = options.configDir ?? defaults.configDir;
  const stateDir = options.stateDir ?? defaults.stateDir;
  const policyPath = options.policyPath ?? path.join(configDir, "policy.json");
  const tokenPath = options.tokenPath ?? path.join(configDir, "token");
  const auditPath = options.auditPath ?? path.join(stateDir, "audit.log");

  // Refuse to start with an invalid policy: loadPolicy throws a readable PolicyError.
  const policy = loadPolicy(policyPath, home);
  const token = ensureToken(tokenPath, configDir);
  const audit = new AuditLog(auditPath, {
    secrets: [token],
    ...(options.auditMaxBytes !== undefined ? { maxBytes: options.auditMaxBytes } : {}),
  });
  const ctx: PathContext = { home, configDir, stateDir };
  const confirm: ConfirmFn = options.confirm ?? kdialogConfirm;
  // Built per-request so the confirmation tracker is fresh.
  const inputDeps = (tracker: ConfirmationTracker): InputDeps => ({
    ...ctx,
    confirm,
    tracker,
    ...(options.runKwinScript !== undefined ? { runKwinScript: options.runKwinScript } : {}),
    ...(options.inputBackend !== undefined ? { backend: options.inputBackend } : {}),
    ...(options.createPortalBackend !== undefined
      ? { createPortalBackend: options.createPortalBackend }
      : {}),
    ...(options.runYdotool !== undefined ? { runYdotool: options.runYdotool } : {}),
  });
  const host = policy.daemon.host;
  const listenPort = options.port ?? policy.daemon.port;
  const startedAt = Date.now();
  // Base64 + JSON escaping can expand content several times its raw size.
  const bodyLimit = Math.min(
    MAX_BODY_BYTES,
    Math.max(1024 * 1024, policy.files.max_file_bytes * 8 + 64 * 1024),
  );

  // Capabilities reflect what this daemon build can actually do (window
  // control Phase 2B, synthetic input Phase 3).
  const capabilities: Capabilities = {
    shell: policy.shell.enabled,
    files: policy.files.enabled,
    screenshot: policy.screenshot.enabled,
    notifications: policy.notifications.enabled,
    window_control: policy.window_control.enabled,
    input_control: policy.input_control.enabled,
  };

  const healthResult = (): HealthResult => ({
    version: DAEMON_VERSION,
    uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
    capabilities,
  });

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const requestStart = Date.now();
    const method = req.method ?? "GET";
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      pathname = "/";
    }
    const routeName = ROUTES.get(pathname) as RouteName | undefined;
    const action: string = routeName ?? "unknown";
    const tracker: ConfirmationTracker = { state: "not_required" };
    let auditParams: unknown = { path: pathname, method };
    let decision: AuditDecision = "allowed";
    let resultText = "ok";
    let failure: { status: number; body: { ok: false; error: string; code: ErrorCode } } | null =
      null;
    let successResult: unknown;

    try {
      if (!isAuthorized(req.headers.authorization, token)) {
        throw new DaemonError("unauthorized", "missing or invalid bearer token", {
          denied: true,
          httpStatus: 401,
        });
      }
      if (method !== "POST") {
        throw new DaemonError("method_not_allowed", `method ${method} is not allowed; use POST`, {
          denied: true,
          httpStatus: 405,
        });
      }
      if (routeName === undefined) {
        throw new DaemonError("unknown_action", `unknown action: ${pathname}`, {
          denied: true,
          httpStatus: 404,
        });
      }
      const body = await readJsonBody(req, bodyLimit);
      switch (routeName) {
        case "health": {
          rejectUnknownFields(body, [], "health");
          auditParams = {};
          successResult = healthResult();
          break;
        }
        case "shell.run": {
          auditParams = shellAuditParams(body);
          successResult = await runShell(policy, body, { ...ctx, confirm, tracker });
          break;
        }
        case "files.read": {
          auditParams = pathAuditParams(body);
          successResult = await readFileOp(policy, body, ctx);
          break;
        }
        case "files.write": {
          auditParams = writeAuditParams(body);
          successResult = await writeFileOp(policy, body, { ...ctx, confirm, tracker });
          break;
        }
        case "files.list": {
          auditParams = pathAuditParams(body);
          successResult = await listDirOp(policy, body, ctx);
          break;
        }
        case "screenshot": {
          auditParams = { mode: body.mode };
          successResult = await takeScreenshot(policy, body, ctx);
          break;
        }
        case "notify": {
          auditParams = {
            title: body.title,
            body_chars: typeof body.body === "string" ? body.body.length : undefined,
            urgency: body.urgency,
          };
          successResult = await sendNotification(policy, body);
          break;
        }
        case "windows.list": {
          auditParams = {};
          successResult = await listWindowsOp(policy, body, {
            ...ctx,
            confirm,
            tracker,
            ...(options.runKwinScript !== undefined ? { runScript: options.runKwinScript } : {}),
          });
          break;
        }
        case "windows.activate": {
          auditParams = { window_id: body.window_id };
          successResult = await activateWindowOp(policy, body, {
            ...ctx,
            confirm,
            tracker,
            ...(options.runKwinScript !== undefined ? { runScript: options.runKwinScript } : {}),
          });
          break;
        }
        case "windows.move": {
          auditParams = { window_id: body.window_id, x: body.x, y: body.y };
          successResult = await moveWindowOp(policy, body, {
            ...ctx,
            confirm,
            tracker,
            ...(options.runKwinScript !== undefined ? { runScript: options.runKwinScript } : {}),
          });
          break;
        }
        case "windows.resize": {
          auditParams = { window_id: body.window_id, width: body.width, height: body.height };
          successResult = await resizeWindowOp(policy, body, {
            ...ctx,
            confirm,
            tracker,
            ...(options.runKwinScript !== undefined ? { runScript: options.runKwinScript } : {}),
          });
          break;
        }
        case "windows.close": {
          auditParams = { window_id: body.window_id };
          successResult = await closeWindowOp(policy, body, {
            ...ctx,
            confirm,
            tracker,
            ...(options.runKwinScript !== undefined ? { runScript: options.runKwinScript } : {}),
          });
          break;
        }
        case "input.click": {
          auditParams = { x: body.x, y: body.y, button: body.button, double: body.double };
          successResult = await clickOp(policy, body, inputDeps(tracker));
          break;
        }
        case "input.type": {
          // Never audit the typed text itself — only its length.
          auditParams = { chars: typeof body.text === "string" ? body.text.length : undefined };
          successResult = await typeOp(policy, body, inputDeps(tracker));
          break;
        }
        case "input.key": {
          auditParams = { keys: body.keys };
          successResult = await keyOp(policy, body, inputDeps(tracker));
          break;
        }
        case "input.scroll": {
          auditParams = { x: body.x, y: body.y, dx: body.dx, dy: body.dy };
          successResult = await scrollOp(policy, body, inputDeps(tracker));
          break;
        }
      }
    } catch (error) {
      if (error instanceof DaemonError) {
        decision = error.denied ? "denied" : "allowed";
        resultText = `${error.code}: ${error.message}`;
        if (error.confirmation !== undefined) tracker.state = error.confirmation;
        failure = {
          status: error.httpStatus,
          body: { ok: false, error: error.message, code: error.code },
        };
      } else {
        decision = "allowed";
        resultText = "internal_error";
        failure = {
          status: 500,
          body: { ok: false, error: "internal error", code: "internal_error" },
        };
        console.error(
          `[muse-daemon] internal error handling ${action}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const entry: AuditEntryInput = {
      action,
      params: auditParams,
      decision,
      confirmation: tracker.state,
      result: resultText,
      duration_ms: Date.now() - requestStart,
    };
    await audit.write(entry);

    if (failure !== null) {
      sendJson(res, failure.status, failure.body);
      return;
    }
    sendJson(res, 200, { ok: true, result: successResult });
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      console.error(
        `[muse-daemon] unhandled request error: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: "internal error", code: "internal_error" });
      } else {
        res.destroy();
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener("listening", onListening);
        reject(new Error(`failed to listen on ${host}:${listenPort}: ${error.message}`));
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(listenPort, host);
    });
  } catch (error) {
    await audit.flush();
    throw error;
  }

  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : listenPort;

  let closed = false;
  const close = (): Promise<void> => {
    if (closed) return Promise.resolve();
    closed = true;
    killAllShellChildren();
    void stopInputSession().catch(() => undefined);
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }).then(async () => {
      await audit.flush();
    });
  };

  return {
    server,
    host,
    port: actualPort,
    policy,
    capabilities,
    token,
    audit,
    paths: { home, configDir, stateDir, policyPath, tokenPath, auditPath },
    close,
  };
}

async function main(): Promise<void> {
  const daemon = await startDaemon();
  const enabled = Object.entries(daemon.capabilities)
    .filter(([, value]) => value)
    .map(([key]) => key);
  console.log(`[muse-daemon] v${DAEMON_VERSION} listening on http://${daemon.host}:${daemon.port}`);
  console.log(`[muse-daemon] config: ${daemon.paths.configDir}`);
  console.log(`[muse-daemon] state: ${daemon.paths.stateDir}`);
  console.log(`[muse-daemon] capabilities: ${enabled.length > 0 ? enabled.join(", ") : "none"}`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[muse-daemon] received ${signal}, shutting down`);
    void daemon.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(
          `[muse-daemon] shutdown error: ${error instanceof Error ? error.message : String(error)}`,
        );
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(
      `[muse-daemon] failed to start: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
