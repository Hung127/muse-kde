import { describe, expect, it } from "vitest";
import { MCP_TOOLS, listMcpTools, mapToolCall } from "../src/mcp/tools.js";

describe("MCP_TOOLS", () => {
  it("lists all local tools in museLocal order", () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([
      "health", "run", "readFile", "writeFile", "listDir", "screenshot",
      "notify", "listWindows", "activateWindow", "moveWindow",
      "resizeWindow", "closeWindow", "click", "type", "key", "scroll",
    ]);
  });

  it("filters to read-only tools when requested", () => {
    expect(listMcpTools({ readOnly: true }).map((t) => t.name)).toEqual([
      "health", "readFile", "listDir", "screenshot", "listWindows",
    ]);
    expect(listMcpTools().map((t) => t.name)).toEqual(MCP_TOOLS.map((t) => t.name));
  });

  it("maps listDir to the daemon files endpoint", () => {
    expect(mapToolCall("listDir", { path: "~/Documents" })).toEqual({
      endpoint: "/files/list",
      body: { path: "~/Documents" },
      timeoutMs: 30000,
    });
  });

  it("rejects non-string argv entries", () => {
    expect(() => mapToolCall("run", { argv: ["ls", 3] })).toThrow(/array of strings/);
  });

  it("rejects non-finite click coordinates", () => {
    expect(() => mapToolCall("click", { x: Number.POSITIVE_INFINITY, y: 1 })).toThrow(/finite/);
  });

  it("rejects unknown tools", () => {
    expect(() => mapToolCall("unknownTool", {})).toThrow(/unknown tool/);
  });
});
