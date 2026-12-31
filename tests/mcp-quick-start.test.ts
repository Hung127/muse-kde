import { describe, expect, it } from "vitest";
import {
  formatTokenInstruction,
  parseQuickTunnelUrl,
  resolveReadOnly,
} from "../src/mcp/quick-start.js";

describe("parseQuickTunnelUrl", () => {
  it("extracts a trycloudflare URL from cloudflared log text", () => {
    const log = [
      "2026-12-31T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...",
      "2026-12-31T00:00:01Z INF |  https://brave-fox-123.trycloudflare.com  |",
    ].join("\n");
    expect(parseQuickTunnelUrl(log)).toBe("https://brave-fox-123.trycloudflare.com");
  });

  it("returns null for unrelated log lines", () => {
    expect(parseQuickTunnelUrl("INF Starting tunnel tunnelID=abc")).toBeNull();
    expect(parseQuickTunnelUrl("")).toBeNull();
  });

  it("does not match plain http URLs", () => {
    expect(parseQuickTunnelUrl("http://brave-fox-123.trycloudflare.com")).toBeNull();
  });
});

describe("resolveReadOnly", () => {
  it("defaults to read-only", () => {
    expect(resolveReadOnly([], {})).toBe(true);
    expect(resolveReadOnly([], { MUSE_MCP_READ_ONLY: "1" })).toBe(true);
  });

  it("requires explicit opt-in to allow writes", () => {
    expect(resolveReadOnly(["--allow-writes"], {})).toBe(false);
    expect(resolveReadOnly([], { MUSE_MCP_READ_ONLY: "0" })).toBe(false);
  });
});

describe("formatTokenInstruction", () => {
  it("prints the token only for a TTY", () => {
    expect(formatTokenInstruction("tok123", "/cfg/mcp-token", true)).toContain("tok123");
    const nonTty = formatTokenInstruction("tok123", "/cfg/mcp-token", false);
    expect(nonTty).not.toContain("tok123");
    expect(nonTty).toContain("/cfg/mcp-token");
  });
});
