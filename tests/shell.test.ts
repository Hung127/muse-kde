import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validatePolicy, type PathContext } from "../src/daemon/policy.js";
import { runShell, type ShellDeps } from "../src/daemon/shell.js";
import type { Policy } from "../src/shared/types.js";

function makePolicy(home: string): Policy {
  return validatePolicy(
    {
      version: 1,
      daemon: { host: "127.0.0.1", port: 8765 },
      shell: {
        enabled: true,
        allow_shell: false,
        allowed_dirs: ["~/workspace"],
        confirm_patterns: ["rm "],
        timeout_seconds: 10,
        max_output_bytes: 4096,
      },
      files: {
        enabled: true,
        read_only: false,
        allowed_dirs: ["~/workspace"],
        max_file_bytes: 1024,
      },
      screenshot: { enabled: true },
      notifications: { enabled: true },
      window_control: { enabled: false, allowed_apps: [], confirm_close: true },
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

describe("shell ops", () => {
  let home: string;
  let workspace: string;
  let ctx: PathContext;
  let policy: Policy;
  const approved: ShellDeps["confirm"] = async () => "approved";
  const declined: ShellDeps["confirm"] = async () => "declined";

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "muse-shell-"));
    workspace = path.join(home, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "hello.txt"), "hi");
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

  it("runs argv commands inside allowed dirs", async () => {
    const res = await runShell(policy, { argv: ["cat", "hello.txt"] }, { ...ctx, confirm: approved });
    expect(res.exit_code).toBe(0);
    expect(res.stdout).toBe("hi");
    expect(res.timed_out).toBe(false);
  });

  it("denies sudo, shell strings without allow_shell, and injection in argv", async () => {
    await expect(runShell(policy, { argv: ["sudo", "true"] }, { ...ctx, confirm: approved })).rejects.toMatchObject({
      code: "command_denied",
    });
    await expect(runShell(policy, { command: "ls" }, { ...ctx, confirm: approved })).rejects.toMatchObject({
      code: "command_denied",
    });
    await expect(
      runShell(policy, { argv: ["echo", "x; rm -rf /"] }, { ...ctx, confirm: approved }),
    ).rejects.toMatchObject({ code: "command_denied" });
  });

  it("denies cwd outside allowed dirs and path-like args outside allowed dirs", async () => {
    await expect(
      runShell(policy, { argv: ["ls"], cwd: home }, { ...ctx, confirm: approved }),
    ).rejects.toMatchObject({ code: "path_outside_allowed_dirs" });
    await expect(
      runShell(policy, { argv: ["cat", path.join(home, "outside.txt")] }, { ...ctx, confirm: approved }),
    ).rejects.toMatchObject({ code: "command_denied" });
  });

  it("asks for confirmation on confirm_patterns and honours decline", async () => {
    const victim = path.join(workspace, "victim.txt");
    fs.writeFileSync(victim, "gone soon");
    await expect(
      runShell(policy, { argv: ["rm", "victim.txt"] }, { ...ctx, confirm: declined }),
    ).rejects.toMatchObject({ code: "confirmation_denied" });
    expect(fs.existsSync(victim)).toBe(true);

    const res = await runShell(policy, { argv: ["rm", "victim.txt"] }, { ...ctx, confirm: approved });
    expect(res.exit_code).toBe(0);
    expect(fs.existsSync(victim)).toBe(false);
  });

  it("times out long-running commands", async () => {
    const res = await runShell(
      policy,
      { argv: [process.execPath, "-e", "setTimeout(()=>{}, 5000)"], timeout_seconds: 1 },
      { ...ctx, confirm: approved },
    );
    expect(res.timed_out).toBe(true);
  }, 15000);
});
