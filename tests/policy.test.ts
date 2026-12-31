import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PolicyError,
  checkCommandDenied,
  ensureToken,
  isSensitivePath,
  loadPolicy,
  resolveExistingAllowedPath,
  validatePolicy,
  type PathContext,
} from "../src/daemon/policy.js";
import { redactValue } from "../src/daemon/audit.js";
import { DaemonError } from "../src/daemon/errors.js";

function validRaw(): Record<string, unknown> {
  return {
    version: 1,
    daemon: { host: "127.0.0.1", port: 8765 },
    shell: {
      enabled: true,
      allow_shell: false,
      allowed_dirs: ["~/workspace", "~/Documents"],
      confirm_patterns: ["rm ", "mv ", "chmod"],
      timeout_seconds: 60,
      max_output_bytes: 200000,
    },
    files: {
      enabled: true,
      read_only: false,
      allowed_dirs: ["~/workspace", "~/Documents"],
      max_file_bytes: 5000000,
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
  };
}

describe("validatePolicy", () => {
  it("accepts a valid policy and expands ~/ allowed dirs", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "muse-home-"));
    const p = validatePolicy(validRaw(), home);
    expect(p.shell.allowed_dirs).toContain(path.join(home, "workspace"));
    expect(p.daemon.host).toBe("127.0.0.1");
  });

  it("rejects a non-loopback daemon host", () => {
    const raw = validRaw();
    (raw.daemon as Record<string, unknown>).host = "0.0.0.0";
    expect(() => validatePolicy(raw, os.homedir())).toThrow(PolicyError);
    expect(() => validatePolicy(raw, os.homedir())).toThrow(/loopback only/);
  });

  it("rejects unknown keys and bad types", () => {
    const raw = validRaw();
    raw.bogus = true;
    expect(() => validatePolicy(raw, os.homedir())).toThrow(/unknown key/);

    const raw2 = validRaw();
    (raw2.shell as Record<string, unknown>).enabled = "yes";
    expect(() => validatePolicy(raw2, os.homedir())).toThrow(/expected a boolean/);
  });

  it("refuses the filesystem root as an allowed dir", () => {
    const raw = validRaw();
    const shell = raw.shell as Record<string, unknown>;
    shell.allowed_dirs = ["/"];
    expect(() => validatePolicy(raw, os.homedir())).toThrow(/filesystem root/);
  });

  it("loadPolicy throws a readable error for missing/invalid files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-pol-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "muse-home-"));
    expect(() => loadPolicy(path.join(dir, "nope.json"), home)).toThrow(/cannot read policy file/);
    const bad = path.join(dir, "policy.json");
    fs.writeFileSync(bad, "{not json");
    expect(() => loadPolicy(bad, home)).toThrow(/not valid JSON/);
    fs.writeFileSync(bad, JSON.stringify({ version: 99 }));
    expect(() => loadPolicy(bad, home)).toThrow(/invalid policy file/);
  });
});

describe("ensureToken", () => {
  it("creates a 0600 token once and reuses it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-tok-"));
    const tokenPath = path.join(dir, "token");
    const t1 = ensureToken(tokenPath, dir);
    expect(t1.length).toBeGreaterThanOrEqual(32);
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(ensureToken(tokenPath, dir)).toBe(t1);
  });

  it("rejects a too-short existing token", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-tok-"));
    const tokenPath = path.join(dir, "token");
    fs.writeFileSync(tokenPath, "short\n", { mode: 0o600 });
    expect(() => ensureToken(tokenPath, dir)).toThrow(/too short/);
  });
});

describe("audit redaction", () => {
  it("redacts secrets, bearer tokens, and file contents", () => {
    const token = "deadbeef".repeat(8);
    const out = JSON.stringify(
      redactValue(
        { token, note: `Bearer ${token}`, content: "hello world", password: "hunter2" },
        undefined,
        0,
        [token],
      ),
    );
    expect(out).not.toContain(token);
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("hello world");
    expect(out).toContain("[REDACTED]");
  });
});

describe("path guard", () => {
  let home: string;
  let workspace: string;
  let ctx: PathContext;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "muse-home-"));
    workspace = path.join(home, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "ok.txt"), "ok");
    ctx = {
      home,
      configDir: path.join(home, ".config", "muse-fedora"),
      stateDir: path.join(home, ".local", "state", "muse-fedora"),
    };
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("flags sensitive paths (.ssh, .env, browser profiles, daemon dirs)", () => {
    expect(isSensitivePath(path.join(home, ".ssh", "id_rsa"), ctx)).toBe(true);
    expect(isSensitivePath(path.join(workspace, ".env"), ctx)).toBe(true);
    expect(isSensitivePath(path.join(workspace, "my-secret-notes.txt"), ctx)).toBe(true);
    expect(isSensitivePath(path.join(home, ".mozilla", "firefox", "x"), ctx)).toBe(true);
    expect(isSensitivePath(path.join(ctx.configDir, "token"), ctx)).toBe(true);
    expect(isSensitivePath(path.join(workspace, "ok.txt"), ctx)).toBe(false);
  });

  it("allows a normal file inside an allowed dir", async () => {
    const resolved = await resolveExistingAllowedPath(
      path.join(workspace, "ok.txt"),
      [workspace],
      ctx,
      "file",
    );
    expect(resolved.stat.isFile()).toBe(true);
  });

  it("denies ../ traversal outside allowed dirs", async () => {
    const outside = path.join(home, "outside.txt");
    fs.writeFileSync(outside, "nope");
    await expect(
      resolveExistingAllowedPath(path.join(workspace, "..", "outside.txt"), [workspace], ctx, "file"),
    ).rejects.toThrowError(DaemonError);
    await expect(
      resolveExistingAllowedPath(path.join(workspace, "..", "outside.txt"), [workspace], ctx, "file"),
    ).rejects.toMatchObject({ code: "path_outside_allowed_dirs" });
  });

  it("denies symlink escape out of an allowed dir", async () => {
    const outside = path.join(home, "outside.txt");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(workspace, "link.txt"));
    await expect(
      resolveExistingAllowedPath(path.join(workspace, "link.txt"), [workspace], ctx, "file"),
    ).rejects.toMatchObject({ code: "path_outside_allowed_dirs" });
  });

  it("denies ~/.ssh and .env even when named directly", async () => {
    fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(home, ".ssh", "id_rsa"), "key");
    fs.writeFileSync(path.join(workspace, ".env"), "TOKEN=1");
    await expect(
      resolveExistingAllowedPath(path.join(home, ".ssh", "id_rsa"), [home], ctx, "file"),
    ).rejects.toMatchObject({ code: "sensitive_path" });
    await expect(
      resolveExistingAllowedPath(path.join(workspace, ".env"), [workspace], ctx, "file"),
    ).rejects.toMatchObject({ code: "sensitive_path" });
  });

  it("rejects relative paths", async () => {
    await expect(resolveExistingAllowedPath("relative.txt", [workspace], ctx, "file")).rejects.toMatchObject(
      { code: "invalid_path" },
    );
  });
});

describe("checkCommandDenied", () => {
  const opts = { allowShell: false, home: "/home/test" };

  it("denies privilege escalation and power commands, even wrapped", () => {
    expect(checkCommandDenied(["sudo", "ls"], opts)).toMatch(/privilege escalation/);
    expect(checkCommandDenied(["/usr/bin/sudo", "ls"], opts)).toMatch(/privilege escalation/);
    expect(checkCommandDenied(["su", "-c", "ls"], opts)).toMatch(/privilege escalation/);
    expect(checkCommandDenied(["env", "sudo", "ls"], opts)).toMatch(/privilege escalation/);
    expect(checkCommandDenied(["timeout", "5", "sudo", "ls"], opts)).toMatch(/privilege escalation/);
    expect(checkCommandDenied(["shutdown", "-h", "now"], opts)).toMatch(/power control/);
    expect(checkCommandDenied(["reboot"], opts)).toMatch(/power control/);
  });

  it("denies recursive rm on protected paths and dd to block devices", () => {
    expect(checkCommandDenied(["rm", "-rf", "/"], opts)).toMatch(/protected path/);
    expect(checkCommandDenied(["rm", "-rf", "~"], opts)).toMatch(/protected path/);
    expect(checkCommandDenied(["rm", "-rf", "/home/test"], opts)).toMatch(/protected path/);
    expect(checkCommandDenied(["rm", "-rf", "build"], opts)).toBeNull();
    expect(checkCommandDenied(["dd", "if=a", "of=/dev/sda"], opts)).toMatch(/block device/);
    expect(checkCommandDenied(["mkfs.ext4", "/dev/sda1"], opts)).toMatch(/filesystem creation/);
  });

  it("denies shell interpreters unless allow_shell is on", () => {
    expect(checkCommandDenied(["bash", "-c", "ls"], opts)).toMatch(/allow_shell/);
    expect(checkCommandDenied(["sh", "-c", "ls"], { allowShell: true })).toBeNull();
    expect(checkCommandDenied(["ls", "-la"], opts)).toBeNull();
  });
});
