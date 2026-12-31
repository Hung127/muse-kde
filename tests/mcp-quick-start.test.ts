import { describe, expect, it } from "vitest";
import { parseQuickTunnelUrl } from "../src/mcp/quick-start.js";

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
