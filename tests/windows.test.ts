import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validatePolicy, type PathContext } from "../src/daemon/policy.js";
import {
  activateWindowOp,
  closeWindowOp,
  isForbiddenWindow,
  listWindowsOp,
  moveWindowOp,
  resizeWindowOp,
  type KwinOp,
  type WindowsDeps,
} from "../src/daemon/windows.js";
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
        enabled: false,
        confirm_type: true,
        confirm_click: false,
        allow_ydotool_fallback: false,
      },
    },
    home,
  );
}

function win(partial: Partial<WindowInfo>): WindowInfo {
  return {
    id: "{test-1}",
    title: "Editor — Kate",
    app_class: "org.kde.kate",
    resource_name: "kate",
    pid: 4242,
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    minimized: false,
    active: false,
    on_all_desktops: false,
    ...partial,
  };
}

/** In-memory fake KWin: interprets the same ops the real script implements. */
function fakeKwin(initial: WindowInfo[]) {
  const store = new Map(initial.map((w) => [w.id, { ...w }]));
  const runner = async (op: KwinOp): Promise<unknown> => {
    if (op.op === "list") return { windows: [...store.values()] };
    const w = store.get(op.window_id);
    if (!w) return { error: "not_found", id: op.window_id };
    if (op.op === "describe") return { window: { ...w } };
    if (op.op === "activate") {
      for (const other of store.values()) other.active = false;
      w.active = true;
      w.minimized = false;
      return { ok: true, window: { ...w } };
    }
    if (op.op === "move") {
      w.x = op.x;
      w.y = op.y;
      return { ok: true, window: { ...w } };
    }
    if (op.op === "resize") {
      w.width = op.width;
      w.height = op.height;
      return { ok: true, window: { ...w } };
    }
    store.delete(op.window_id);
    return { ok: true, id: op.window_id };
  };
  return { store, runner };
}

describe("windows ops (fake KWin)", () => {
  let home: string;
  let ctx: PathContext;
  let policy: Policy;
  const approved: WindowsDeps["confirm"] = async () => "approved";
  const declined: WindowsDeps["confirm"] = async () => "declined";

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "muse-win-"));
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

  it("lists windows with geometry and class", async () => {
    const { runner } = fakeKwin([win({}), win({ id: "{test-2}", app_class: "zen", title: "Zen" })]);
    const listed = await listWindowsOp(policy, {}, { ...ctx, confirm: approved, runScript: runner });
    expect(listed.windows).toHaveLength(2);
    expect(listed.windows[0]?.app_class).toBe("org.kde.kate");
  });

  it("activates, moves, and resizes by stable id", async () => {
    const { store, runner } = fakeKwin([win({})]);
    const deps = { ...ctx, confirm: approved, runScript: runner };
    await activateWindowOp(policy, { window_id: "{test-1}" }, deps);
    expect(store.get("{test-1}")?.active).toBe(true);

    const moved = await moveWindowOp(policy, { window_id: "{test-1}", x: 120, y: 90 }, deps);
    expect(moved).toMatchObject({ action: "moved", x: 120, y: 90 });
    const resized = await resizeWindowOp(policy, { window_id: "{test-1}", width: 640, height: 480 }, deps);
    expect(resized).toMatchObject({ action: "resized", width: 640, height: 480 });
    expect(store.get("{test-1}")).toMatchObject({ x: 120, y: 90, width: 640, height: 480 });
  });

  it("reports stale ids as window_not_found", async () => {
    const { runner } = fakeKwin([win({})]);
    await expect(
      activateWindowOp(policy, { window_id: "{gone}" }, { ...ctx, confirm: approved, runScript: runner }),
    ).rejects.toMatchObject({ code: "window_not_found" });
  });

  it("requires confirmation to close and honours decline", async () => {
    const { store, runner } = fakeKwin([win({})]);
    await expect(
      closeWindowOp(policy, { window_id: "{test-1}" }, { ...ctx, confirm: declined, runScript: runner }),
    ).rejects.toMatchObject({ code: "confirmation_denied" });
    expect(store.has("{test-1}")).toBe(true);

    const res = await closeWindowOp(
      policy,
      { window_id: "{test-1}" },
      { ...ctx, confirm: approved, runScript: runner },
    );
    expect(res.action).toBe("closed");
    expect(store.has("{test-1}")).toBe(false);
  });

  it("refuses protected windows (lock screen, password manager, shell)", async () => {
    expect(isForbiddenWindow(win({ app_class: "kscreenlocker" }))).toBe(true);
    expect(isForbiddenWindow(win({ app_class: "keepassxc" }))).toBe(true);
    expect(isForbiddenWindow(win({ app_class: "plasmashell" }))).toBe(true);
    expect(isForbiddenWindow(win({ title: "Enter your password" }))).toBe(true);
    expect(isForbiddenWindow(win({}))).toBe(false);

    const { runner } = fakeKwin([win({ app_class: "kscreenlocker", title: "Lock Screen" })]);
    await expect(
      activateWindowOp(policy, { window_id: "{test-1}" }, { ...ctx, confirm: approved, runScript: runner }),
    ).rejects.toMatchObject({ code: "forbidden_window" });
    await expect(
      closeWindowOp(policy, { window_id: "{test-1}" }, { ...ctx, confirm: approved, runScript: runner }),
    ).rejects.toMatchObject({ code: "forbidden_window" });
  });

  it("enforces allowed_apps and the enabled switch", async () => {
    const { runner } = fakeKwin([win({})]);
    const restricted = makePolicy(home);
    restricted.window_control.allowed_apps = ["org.kde.dolphin"];
    await expect(
      activateWindowOp(restricted, { window_id: "{test-1}" }, { ...ctx, confirm: approved, runScript: runner }),
    ).rejects.toMatchObject({ code: "policy_denied" });

    const off = makePolicy(home);
    off.window_control.enabled = false;
    await expect(listWindowsOp(off, {}, { ...ctx, confirm: approved, runScript: runner })).rejects.toMatchObject({
      code: "policy_denied",
    });
  });

  it("validates request shapes", async () => {
    const { runner } = fakeKwin([win({})]);
    const deps = { ...ctx, confirm: approved, runScript: runner };
    await expect(moveWindowOp(policy, { window_id: "{test-1}", x: 1.5, y: 0 }, deps)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(resizeWindowOp(policy, { window_id: "{test-1}", width: 0, height: 10 }, deps)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(activateWindowOp(policy, { window_id: "{test-1}", bogus: 1 }, deps)).rejects.toMatchObject({
      code: "invalid_request",
    });
  });
});
