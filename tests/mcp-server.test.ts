import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startMcpServer, type McpServerHandle } from "../src/mcp/server.js";

const TOKEN = "test-mcp-token-0123456789abcdef";

interface RecordedCall {
  endpoint: string;
  body: unknown;
  timeoutMs?: number;
}

let handle: McpServerHandle;
let calls: RecordedCall[];

async function fakeCall<T>(endpoint: string, body: unknown, timeoutMs?: number): Promise<T> {
  calls.push({ endpoint, body, timeoutMs });
  const b = (body ?? {}) as Record<string, unknown>;
  if (endpoint === "/health") {
    return { version: "0.1.0", uptime_seconds: 1, capabilities: {} } as T;
  }
  if (endpoint === "/files/list") {
    return { path: b.path, entries: [] } as T;
  }
  if (endpoint === "/files/read") {
    throw new Error("policy_denied: denied");
  }
  if (endpoint === "/screenshot") {
    return { path: "/tmp/shot.png", mode: "full", mime: "image/png", bytes: 3, thumbnail_base64: "AA==" } as T;
  }
  return {} as T;
}

async function post(body: unknown, token: string | null = TOKEN): Promise<{ status: number; json: any }> {
  const res = await fetch(`${handle.url}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

function rpc(id: number, method: string, params?: unknown) {
  return { jsonrpc: "2.0", id, method, params };
}

beforeEach(async () => {
  calls = [];
  handle = await startMcpServer({ port: 0, mcpToken: TOKEN, readOnly: true, call: fakeCall });
});

afterEach(async () => {
  await handle.close();
});

describe("MCP adapter auth", () => {
  it("rejects requests without a bearer token", async () => {
    const { status } = await post(rpc(1, "tools/list"), null);
    expect(status).toBe(401);
  });

  it("rejects requests with a wrong token", async () => {
    const { status } = await post(rpc(1, "tools/list"), "wrong-token");
    expect(status).toBe(401);
  });
});

describe("MCP adapter protocol", () => {
  it("answers initialize with muse-fedora-mcp serverInfo", async () => {
    const { status, json } = await post(
      rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } }),
    );
    expect(status).toBe(200);
    expect(json.result.serverInfo.name).toBe("muse-fedora-mcp");
    expect(json.result.protocolVersion).toBe("2024-11-05");
  });

  it("answers notifications with 202", async () => {
    const { status } = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(status).toBe(202);
  });

  it("lists only read-only tools in read-only mode", async () => {
    const { json } = await post(rpc(2, "tools/list"));
    expect(json.result.tools.map((t: any) => t.name)).toEqual([
      "health", "readFile", "listDir", "screenshot", "listWindows",
    ]);
  });

  it("maps tools/call to the daemon and returns structuredContent", async () => {
    const { json } = await post(rpc(3, "tools/call", { name: "listDir", arguments: { path: "~/Documents" } }));
    expect(calls).toEqual([{ endpoint: "/files/list", body: { path: "~/Documents" }, timeoutMs: 30000 }]);
    expect(json.result.isError).toBe(false);
    expect(json.result.structuredContent).toEqual({ path: "~/Documents", entries: [] });
  });

  it("returns daemon errors as isError tool results", async () => {
    const { json } = await post(rpc(4, "tools/call", { name: "readFile", arguments: { path: "~/denied" } }));
    expect(json.result.isError).toBe(true);
    expect(json.result.content[0].text).toContain("policy_denied");
  });

  it("appends an image block for screenshot thumbnails", async () => {
    const { json } = await post(rpc(5, "tools/call", { name: "screenshot", arguments: {} }));
    const image = json.result.content.find((c: any) => c.type === "image");
    expect(image).toEqual({ type: "image", data: "AA==", mimeType: "image/png" });
    // thumbnail base64 must not be duplicated into text/structured copies
    expect(json.result.structuredContent.thumbnail_base64).toBeUndefined();
    expect(json.result.content[0].text).not.toContain("AA==");
  });

  it("blocks mutating tools/call in read-only mode without calling the daemon", async () => {
    const { json } = await post(rpc(7, "tools/call", { name: "run", arguments: { argv: ["ls"] } }));
    expect(json.result.isError).toBe(true);
    expect(json.result.content[0].text).toContain("read-only");
    expect(calls).toHaveLength(0);
  });

  it("rejects malformed JSON with -32700", async () => {
    const { json } = await post("{not json");
    expect(json.error.code).toBe(-32700);
  });

  it("rejects unknown methods with -32601", async () => {
    const { json } = await post(rpc(6, "nope/method"));
    expect(json.error.code).toBe(-32601);
  });

  it("rejects GET /mcp with 405", async () => {
    const res = await fetch(`${handle.url}/mcp`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(405);
  });

  it("serves /healthz without auth", async () => {
    const res = await fetch(`${handle.url}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
