// MCP tool definitions + pure mapping from tool calls to daemon HTTP bodies.
// These names mirror the window.museLocal bridge (src/preload/index.ts) so the
// same operations are available in-page and through the Muse connector.
// The daemon (policy/audit/confirmations) remains the authority; this layer
// only validates argument shapes, like src/main/ipc.ts does for in-page calls.

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  endpoint: string;
  timeoutMs: number;
}

const POLICY_NOTE =
  " Subject to the local daemon policy (allowed directories, command denylist, confirmations, audit log).";

const str = { type: "string" } as const;
const strArr = { type: "array", items: { type: "string" } } as const;
const num = { type: "number" } as const;
const bool = { type: "boolean" } as const;

function obj(
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false };
}

const EMPTY_SCHEMA = obj({});

function def(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  readOnly: boolean,
  endpoint: string,
  timeoutMs = 30_000,
): McpToolDef {
  return { name, description: description + POLICY_NOTE, inputSchema, readOnly, endpoint, timeoutMs };
}

export const MCP_TOOLS: McpToolDef[] = [
  def("health", "Check the local machine-control daemon: version, uptime, and which capabilities policy enables.", EMPTY_SCHEMA, true, "/health", 5_000),
  def(
    "run",
    "Run a command on this PC. Prefer argv (argument array, no shell); command is a shell string only when policy allows it.",
    obj(
      { argv: strArr, command: str, cwd: str, timeout_seconds: num },
      [],
    ),
    false,
    "/shell/run",
  ),
  def("readFile", "Read a UTF-8 text file (or base64 for binary) inside an allowed directory.", obj({ path: str }, ["path"]), true, "/files/read"),
  def(
    "writeFile",
    "Write a text file inside an allowed directory. Overwriting may require confirmation.",
    obj({ path: str, content: str, overwrite: bool }, ["path", "content"]),
    false,
    "/files/write",
  ),
  def("listDir", "List directory entries (name, size, modified time, is_dir) inside an allowed directory.", obj({ path: str }, ["path"]), true, "/files/list"),
  def(
    "screenshot",
    "Take a screenshot (full, window, or region) of this PC. Returns a thumbnail the model can see plus the local PNG path.",
    obj({ mode: { type: "string", enum: ["full", "window", "region"] } }),
    true,
    "/screenshot",
    180_000,
  ),
  def(
    "notify",
    "Send a desktop notification on this PC.",
    obj(
      { title: str, body: str, urgency: { type: "string", enum: ["low", "normal", "critical"] } },
      ["title", "body"],
    ),
    false,
    "/notify",
  ),
  def("listWindows", "List other applications' windows on this PC (id, title, app class, geometry, state).", EMPTY_SCHEMA, true, "/windows/list"),
  def("activateWindow", "Bring another app's window to the front by id (from listWindows).", obj({ window_id: str }, ["window_id"]), false, "/windows/activate"),
  def("moveWindow", "Move another app's window to x,y by id.", obj({ window_id: str, x: num, y: num }, ["window_id", "x", "y"]), false, "/windows/move"),
  def("resizeWindow", "Resize another app's window by id.", obj({ window_id: str, width: num, height: num }, ["window_id", "width", "height"]), false, "/windows/resize"),
  def("closeWindow", "Close another app's window by id. Confirmation applies per policy.", obj({ window_id: str }, ["window_id"]), false, "/windows/close"),
  def(
    "click",
    "Synthetic mouse click at absolute x,y on this PC.",
    obj(
      { x: num, y: num, button: { type: "string", enum: ["left", "right", "middle"] }, double: bool },
      ["x", "y"],
    ),
    false,
    "/input/click",
  ),
  def("type", "Type text into the focused app on this PC. Confirmation applies per policy.", obj({ text: str }, ["text"]), false, "/input/type", 180_000),
  def("key", "Send a key combination (e.g. [\"ctrl\", \"s\"]) to the focused app.", obj({ keys: strArr }, ["keys"]), false, "/input/key"),
  def("scroll", "Scroll at absolute x,y by dx,dy.", obj({ x: num, y: num, dx: num, dy: num }, ["x", "y", "dx", "dy"]), false, "/input/scroll"),
];

export function listMcpTools(opts?: { readOnly?: boolean }): McpToolDef[] {
  if (opts?.readOnly) return MCP_TOOLS.filter((t) => t.readOnly);
  return [...MCP_TOOLS];
}

function expectRecord(value: unknown, tool: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${tool}: arguments must be an object`);
  }
  return value as Record<string, unknown>;
}

function expectString(args: Record<string, unknown>, tool: string, field: string): string {
  const v = args[field];
  if (typeof v !== "string") throw new Error(`${tool}: "${field}" must be a string`);
  return v;
}

function optionalString(args: Record<string, unknown>, tool: string, field: string): string | undefined {
  const v = args[field];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new Error(`${tool}: "${field}" must be a string`);
  return v;
}

function expectFiniteNumber(args: Record<string, unknown>, tool: string, field: string): number {
  const v = args[field];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`${tool}: "${field}" must be a finite number`);
  }
  return v;
}

function optionalFiniteNumber(args: Record<string, unknown>, tool: string, field: string): number | undefined {
  const v = args[field];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`${tool}: "${field}" must be a finite number`);
  }
  return v;
}

function expectStringArray(args: Record<string, unknown>, tool: string, field: string, nonempty = false): string[] {
  const v = args[field];
  if (!Array.isArray(v) || v.some((a) => typeof a !== "string") || (nonempty && v.length === 0)) {
    throw new Error(`${tool}: "${field}" must be an array of strings`);
  }
  return v as string[];
}

function optionalEnum(
  args: Record<string, unknown>,
  tool: string,
  field: string,
  values: readonly string[],
  fallback?: string,
): string | undefined {
  const v = args[field];
  if (v === undefined) return fallback;
  if (typeof v !== "string" || !values.includes(v)) {
    throw new Error(`${tool}: "${field}" must be one of ${values.join(", ")}`);
  }
  return v;
}

function optionalBoolean(args: Record<string, unknown>, tool: string, field: string): boolean | undefined {
  const v = args[field];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new Error(`${tool}: "${field}" must be a boolean`);
  return v;
}

export function mapToolCall(
  name: string,
  args: unknown,
): { endpoint: string; body: Record<string, unknown>; timeoutMs: number } {
  const tool = MCP_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`unknown tool: ${name}`);
  const a = expectRecord(args, name);
  const done = (body: Record<string, unknown>) => ({ endpoint: tool.endpoint, body, timeoutMs: tool.timeoutMs });

  switch (name) {
    case "health":
    case "listWindows":
      return done({});
    case "run": {
      const body: Record<string, unknown> = {};
      if (a.argv !== undefined) body.argv = expectStringArray(a, name, "argv");
      const command = optionalString(a, name, "command");
      if (command !== undefined) body.command = command;
      const cwd = optionalString(a, name, "cwd");
      if (cwd !== undefined) body.cwd = cwd;
      const timeout = optionalFiniteNumber(a, name, "timeout_seconds");
      if (timeout !== undefined) body.timeout_seconds = timeout;
      return done(body);
    }
    case "readFile":
    case "listDir":
      return done({ path: expectString(a, name, "path") });
    case "writeFile": {
      const body: Record<string, unknown> = {
        path: expectString(a, name, "path"),
        content: expectString(a, name, "content"),
      };
      const overwrite = optionalBoolean(a, name, "overwrite");
      if (overwrite !== undefined) body.overwrite = overwrite;
      return done(body);
    }
    case "screenshot":
      return done({ mode: optionalEnum(a, name, "mode", ["full", "window", "region"], "full") });
    case "notify": {
      const body: Record<string, unknown> = {
        title: expectString(a, name, "title"),
        body: expectString(a, name, "body"),
      };
      const urgency = optionalEnum(a, name, "urgency", ["low", "normal", "critical"]);
      if (urgency !== undefined) body.urgency = urgency;
      return done(body);
    }
    case "activateWindow":
    case "closeWindow":
      return done({ window_id: expectString(a, name, "window_id") });
    case "moveWindow":
      return done({
        window_id: expectString(a, name, "window_id"),
        x: expectFiniteNumber(a, name, "x"),
        y: expectFiniteNumber(a, name, "y"),
      });
    case "resizeWindow":
      return done({
        window_id: expectString(a, name, "window_id"),
        width: expectFiniteNumber(a, name, "width"),
        height: expectFiniteNumber(a, name, "height"),
      });
    case "click": {
      const body: Record<string, unknown> = {
        x: expectFiniteNumber(a, name, "x"),
        y: expectFiniteNumber(a, name, "y"),
      };
      const button = optionalEnum(a, name, "button", ["left", "right", "middle"]);
      if (button !== undefined) body.button = button;
      const dbl = optionalBoolean(a, name, "double");
      if (dbl !== undefined) body.double = dbl;
      return done(body);
    }
    case "type":
      return done({ text: expectString(a, name, "text") });
    case "key":
      return done({ keys: expectStringArray(a, name, "keys", true) });
    case "scroll":
      return done({
        x: expectFiniteNumber(a, name, "x"),
        y: expectFiniteNumber(a, name, "y"),
        dx: expectFiniteNumber(a, name, "dx"),
        dy: expectFiniteNumber(a, name, "dy"),
      });
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}
