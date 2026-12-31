import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InputRateLimiter,
  clickOp,
  createYdotoolBackend,
  keyOp,
  keysymForChar,
  scrollOp,
  typeOp,
  type InputBackend,
  type InputDeps,
} from "../src/daemon/input.js";
import { validatePolicy, type PathContext } from "../src/daemon/policy.js";
import type { Policy, WindowInfo } from "../src/shared/types.js";

function makePolicy(home: string): Policy {
  return validatePolicy(
    {
      version: 1,
      daemon: { host: "127.0.0.1", port: 8765 },
      shell: {
        enabled: true,
        allow_shell: false,
        allowed_dirs: ["~/workspace"],
        confirm_patterns: [],
        timeout_seconds: 60,
        max_output_bytes: 200000,
      },
      files: {
        enabled: true,
        read_only: false,
        allowed_dirs: ["~/workspace"],
        max_file_bytes: 1024,
      },
      screenshot: { enabled: true },
      notifications: { enabled: true },
      window_control: { enabled: true, allowed_apps: ["*"], confirm_close: true },
      input_control: {
        enabled: true,
        confirm_type: true,
        confirm_click: false,
        allow_ydotool_fallback: false,
      },
    },
    home,
  );
}

function fakeBackend(via: InputBackend["via"] = "portal") {
  const calls: string[] = [];
  const backend: InputBackend = {
    via,
    async click(x, y, button, double) {
      calls.push(`click ${x},${y} ${button}${double ? " double" : ""}`);
    },
    async type(text) {
      calls.push(`type ${text}`);
      return "keysym";
    },
    async key(keys) {
      calls.push(`key ${keys.join("+")}`);
    },
    async scroll(x, y, dx, dy) {
      calls.push(`scroll ${x},${y} ${dx},${dy}`);
    },
  };
  return { backend, calls };
}

function fakeWindow(partial: Partial<WindowInfo>): WindowInfo {
  return {
    id: "{w1}",
    title: "Text — Kate",
    app_class: "org.kde.kate",
    resource_name: "kate",
    pid: 1,
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    minimized: false,
    active: true,
    on_all_desktops: false,
    ...partial,
  };
}

describe("input ops (fake backend)", () => {
  let home: string;
  let ctx: PathContext;
  let policy: Policy;
  const approved: InputDeps["confirm"] = async () => "approved";
  const declined: InputDeps["confirm"] = async () => "declined";

  function deps(backend: InputBackend, extra: Partial<InputDeps> = {}): InputDeps {
    return {
      ...ctx,
      confirm: approved,
      backend,
      limiter: new InputRateLimiter(),
      getActiveWindow: async () => fakeWindow({}),
      ...extra,
    };
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "muse-input-"));
    ctx = {
      home,
      configDir: path.join(home, ".config", "muse-fedora"),
      stateDir: path.join(home, ".local", "state", "muse-fedora"),
    };
    policy = makePolicy(home);
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("clicks, types, sends keys, and scrolls through the backend", async () => {
    const { backend, calls } = fakeBackend();
    const d = deps(backend);
    expect(await clickOp(policy, { x: 10, y: 20 }, d)).toMatchObject({ action: "click", via: "portal" });
    expect(await typeOp(policy, { text: "Xin chào" }, d)).toMatchObject({ action: "type", via: "portal" });
    expect(await keyOp(policy, { keys: ["ctrl", "s"] }, d)).toMatchObject({ action: "key", via: "portal" });
    expect(await scrollOp(policy, { x: 1, y: 2, dx: 0, dy: -3 }, d)).toMatchObject({ action: "scroll" });
    expect(calls).toEqual([
      "click 10,20 left",
      "type Xin chào",
      "key ctrl+s",
      "scroll 1,2 0,-3",
    ]);
  });

  it("requires confirmation before typing when confirm_type is on", async () => {
    const { backend, calls } = fakeBackend();
    await expect(
      typeOp(policy, { text: "secret draft" }, deps(backend, { confirm: declined })),
    ).rejects.toMatchObject({ code: "confirmation_denied" });
    expect(calls).toEqual([]);
  });

  it("refuses input when the active window is protected (Rule 8)", async () => {
    const { backend, calls } = fakeBackend();
    const d = deps(backend, {
      getActiveWindow: async () => fakeWindow({ app_class: "keepassxc", title: "KeePassXC" }),
    });
    await expect(typeOp(policy, { text: "x" }, d)).rejects.toMatchObject({ code: "forbidden_window" });
    await expect(keyOp(policy, { keys: ["ctrl", "s"] }, d)).rejects.toMatchObject({ code: "forbidden_window" });
    expect(calls).toEqual([]);
  });

  it("enforces the enabled switch and request shapes", async () => {
    const { backend } = fakeBackend();
    const off = makePolicy(home);
    off.input_control.enabled = false;
    await expect(clickOp(off, { x: 1, y: 1 }, deps(backend))).rejects.toMatchObject({ code: "policy_denied" });
    await expect(keyOp(policy, { keys: ["ctrl", "no-such-key-xyz"] }, deps(backend))).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(clickOp(policy, { x: "10", y: 1 }, deps(backend))).rejects.toMatchObject({
      code: "invalid_request",
    });
  });

  it("rate-limits to 20 actions per second", async () => {
    const limiter = new InputRateLimiter();
    for (let i = 0; i < 20; i += 1) expect(limiter.take(1000)).toBe(true);
    expect(limiter.take(1000)).toBe(false);
    expect(limiter.take(2001)).toBe(true);
    expect(limiter).toBeInstanceOf(InputRateLimiter);
  });

  it("falls back to ydotool only when policy allows it", async () => {
    const ydotoolCalls: string[][] = [];
    const runYdotool = async (args: string[]): Promise<void> => {
      ydotoolCalls.push(args);
    };
    const failingPortal = async (): Promise<never> => {
      throw new Error("portal boom");
    };
    await expect(
      clickOp(policy, { x: 5, y: 5 }, deps(fakeBackend().backend, {
        backend: undefined,
        createPortalBackend: failingPortal,
        runYdotool,
      })),
    ).rejects.toMatchObject({ code: "input_unavailable" });
    expect(ydotoolCalls).toEqual([]);

    const allow = makePolicy(home);
    allow.input_control.allow_ydotool_fallback = true;
    const res = await clickOp(allow, { x: 5, y: 5 }, deps(fakeBackend().backend, {
      backend: undefined,
      createPortalBackend: failingPortal,
      runYdotool,
    }));
    expect(res.via).toBe("ydotool");
    expect(ydotoolCalls[0]).toEqual(["mousemove", "--absolute", "-x", "5", "-y", "5"]);
  });
});

describe("keysym mapping", () => {
  it("maps ASCII and Latin-1 (Vietnamese à) directly, others to paste", () => {
    expect(keysymForChar("a")).toBe(0x61);
    expect(keysymForChar("A")).toBe(0x41);
    expect(keysymForChar("à")).toBe(0xe0);
    expect(keysymForChar("ế")).toBeNull(); // U+1EBF -> clipboard paste path
    expect(keysymForChar("\n")).toBe(0xff0d);
  });
});

describe("ydotool backend", () => {
  it("emits evdev press/release sequences", async () => {
    const seen: string[][] = [];
    const backend = createYdotoolBackend(async (args) => {
      seen.push(args);
    });
    await backend.key(["ctrl", "s"]);
    expect(seen[0]).toEqual(["key", "29:1", "31:1", "31:0", "29:0"]);
    await backend.click(3, 4, "right", true);
    expect(seen[1]).toEqual(["mousemove", "--absolute", "-x", "3", "-y", "4"]);
    expect(seen[2]).toEqual(["click", "--repeat=2", "0xC1"]);
  });
});
