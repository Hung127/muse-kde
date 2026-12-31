import { createHash, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import * as path from "node:path";
import { ensureToken } from "../daemon/policy.js";
import { callDaemon, museConfigDir } from "../shared/daemon-client.js";
import { DAEMON_VERSION } from "../shared/types.js";
import { listMcpTools, mapToolCall } from "./tools.js";

export interface McpServerOptions {
  host?: string;
  port?: number;
  mcpToken: string;
  readOnly?: boolean;
  call?: <T>(endpoint: string, body: unknown, timeoutMs?: number) => Promise<T>;
}

export interface McpServerHandle {
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8766;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const PROTOCOL_VERSION = "2024-11-05";
const DESTRUCTIVE_TOOLS = new Set(["run", "writeFile", "closeWindow", "click", "type", "key"]);

type CallFn = NonNullable<McpServerOptions["call"]>;

/** Same constant-time pattern as the daemon: compare SHA-256 digests. */
function isAuthorized(header: string | undefined, expectedToken: string): boolean {
  if (typeof header !== "string") return false;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (match === null) return false;
  const provided = createHash("sha256").update(match[1] as string, "utf8").digest();
  const expected = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(provided, expected);
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function rpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function toolErrorResult(message: string): Record<string, unknown> {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new BodyTooLargeError());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function startMcpServer(opts: McpServerOptions): Promise<McpServerHandle> {
  const host = opts.host ?? DEFAULT_HOST;
  const readOnly = opts.readOnly === true;
  const call: CallFn = opts.call ?? callDaemon;

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, rpcError(null, -32603, "internal error"));
      else res.end();
    });
  });

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

    if (pathname === "/healthz") {
      if (req.method !== "GET") {
        sendJson(res, 405, rpcError(null, -32600, "method not allowed"));
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname !== "/mcp") {
      sendJson(res, 404, rpcError(null, -32600, "not found"));
      return;
    }

    if (!isAuthorized(req.headers.authorization, opts.mcpToken)) {
      sendJson(res, 401, rpcError(null, -32001, "unauthorized"));
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, rpcError(null, -32600, "method not allowed: stateless server offers no SSE stream"));
      return;
    }

    let raw: string;
    try {
      raw = await readBody(req);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        sendJson(res, 413, rpcError(null, -32600, "request body too large"));
        return;
      }
      throw error;
    }

    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(raw) as JsonRpcRequest;
    } catch {
      sendJson(res, 200, rpcError(null, -32700, "parse error"));
      return;
    }

    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : null;

    // Notifications (no id) are acknowledged with 202 and no body.
    if (id === undefined || id === null) {
      res.writeHead(202, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (method === null) {
      sendJson(res, 200, rpcError(id, -32600, "invalid request: method must be a string"));
      return;
    }

    switch (method) {
      case "initialize": {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION;
        sendJson(
          res,
          200,
          rpcResult(id, {
            protocolVersion: requested === PROTOCOL_VERSION ? requested : PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "muse-fedora-mcp", version: DAEMON_VERSION },
          }),
        );
        return;
      }
      case "ping":
        sendJson(res, 200, rpcResult(id, {}));
        return;
      case "tools/list": {
        const tools = listMcpTools({ readOnly }).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: {
            readOnlyHint: t.readOnly,
            destructiveHint: DESTRUCTIVE_TOOLS.has(t.name),
            openWorldHint: false,
          },
        }));
        sendJson(res, 200, rpcResult(id, { tools }));
        return;
      }
      case "tools/call": {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const name = params.name;
        if (typeof name !== "string") {
          sendJson(res, 200, rpcResult(id, toolErrorResult('tools/call: "name" must be a string')));
          return;
        }
        try {
          const mapped = mapToolCall(name, params.arguments);
          const def = listMcpTools().find((t) => t.name === name);
          if (readOnly && def && !def.readOnly) {
            sendJson(res, 200, rpcResult(id, toolErrorResult(`tool "${name}" is disabled in read-only mode`)));
            return;
          }
          const result = await call<unknown>(mapped.endpoint, mapped.body, mapped.timeoutMs);
          // Keep base64 thumbnails in exactly one place (the image block) so
          // large screenshots are not tripled through the tunnel.
          let structured: unknown = result;
          let thumb: unknown;
          if (result !== null && typeof result === "object") {
            const rec = { ...(result as Record<string, unknown>) };
            thumb = rec.thumbnail_base64;
            delete rec.thumbnail_base64;
            structured = rec;
          }
          const content: Record<string, unknown>[] = [{ type: "text", text: JSON.stringify(structured) }];
          if (typeof thumb === "string" && thumb.length <= 1_000_000) {
            content.push({ type: "image", data: thumb, mimeType: "image/png" });
          }
          sendJson(res, 200, rpcResult(id, { content, structuredContent: structured, isError: false }));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendJson(res, 200, rpcResult(id, toolErrorResult(message)));
        }
        return;
      }
      default:
        sendJson(res, 200, rpcError(id, -32601, `method not found: ${method}`));
        return;
    }
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? DEFAULT_PORT, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : (opts.port ?? DEFAULT_PORT);
      resolve({
        host,
        port,
        url: `http://${host}:${port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

async function main(): Promise<void> {
  const configDir = museConfigDir();
  const mcpToken = ensureToken(path.join(configDir, "mcp-token"), configDir);
  const port = Number(process.env.MUSE_MCP_PORT ?? DEFAULT_PORT);
  const handle = await startMcpServer({
    port: Number.isFinite(port) ? port : DEFAULT_PORT,
    mcpToken,
    // Secure default: read-only unless explicitly opted out with MUSE_MCP_READ_ONLY=0.
    readOnly: process.env.MUSE_MCP_READ_ONLY !== "0",
  });
  console.log(`[muse-mcp] listening on ${handle.url} (loopback only)`);
  const shutdown = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// CJS output (same main-guard pattern as src/daemon/index.ts).
if (require.main === module) {
  main().catch((error) => {
    console.error("[muse-mcp] failed to start:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
