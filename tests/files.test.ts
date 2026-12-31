import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listDirOp, readFileOp, writeFileOp } from "../src/daemon/files.js";
import { validatePolicy, type PathContext } from "../src/daemon/policy.js";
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

describe("files ops", () => {
  let home: string;
  let workspace: string;
  let ctx: PathContext;
  let policy: Policy;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "muse-files-"));
    workspace = path.join(home, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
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

  it("reads utf8 text and returns binary as base64", async () => {
    fs.writeFileSync(path.join(workspace, "a.txt"), "héllo");
    const text = await readFileOp(policy, { path: path.join(workspace, "a.txt") }, ctx);
    expect(text.encoding).toBe("utf8");
    expect(text.content).toBe("héllo");

    const bin = Buffer.from([0x00, 0x01, 0x02, 0xff]);
    fs.writeFileSync(path.join(workspace, "b.bin"), bin);
    const read = await readFileOp(policy, { path: path.join(workspace, "b.bin") }, ctx);
    expect(read.binary).toBe(true);
    expect(Buffer.from(read.content, "base64").equals(bin)).toBe(true);
  });

  it("rejects oversized files and missing files", async () => {
    fs.writeFileSync(path.join(workspace, "big.txt"), "x".repeat(2048));
    await expect(readFileOp(policy, { path: path.join(workspace, "big.txt") }, ctx)).rejects.toMatchObject(
      { code: "file_too_large" },
    );
    await expect(readFileOp(policy, { path: path.join(workspace, "nope.txt") }, ctx)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("writes new files, refuses overwrite without flag, confirms overwrite", async () => {
    const target = path.join(workspace, "new.txt");
    const approved = async () => "approved" as const;
    const result = await writeFileOp(
      policy,
      { path: target, content: "v1" },
      { ...ctx, confirm: approved },
    );
    expect(result.bytes_written).toBe(2);
    expect(fs.readFileSync(target, "utf8")).toBe("v1");

    await expect(
      writeFileOp(policy, { path: target, content: "v2" }, { ...ctx, confirm: approved }),
    ).rejects.toMatchObject({ code: "file_exists" });

    const declined = async () => "declined" as const;
    await expect(
      writeFileOp(policy, { path: target, content: "v2", overwrite: true }, { ...ctx, confirm: declined }),
    ).rejects.toMatchObject({ code: "confirmation_denied" });
    expect(fs.readFileSync(target, "utf8")).toBe("v1");

    await writeFileOp(
      policy,
      { path: target, content: "v2", overwrite: true },
      { ...ctx, confirm: approved },
    );
    expect(fs.readFileSync(target, "utf8")).toBe("v2");
  });

  it("denies writes outside allowed dirs and through symlinks", async () => {
    const approved = async () => "approved" as const;
    await expect(
      writeFileOp(policy, { path: path.join(home, "evil.txt"), content: "x" }, { ...ctx, confirm: approved }),
    ).rejects.toMatchObject({ code: "path_outside_allowed_dirs" });

    const outside = path.join(home, "outside.txt");
    fs.writeFileSync(outside, "keep");
    fs.symlinkSync(outside, path.join(workspace, "link.txt"));
    await expect(
      writeFileOp(policy, { path: path.join(workspace, "link.txt"), content: "pwn", overwrite: true }, { ...ctx, confirm: approved }),
    ).rejects.toMatchObject({ code: "invalid_path" });
    expect(fs.readFileSync(outside, "utf8")).toBe("keep");
  });

  it("respects read_only and disabled files policy", async () => {
    const ro = makePolicy(home);
    ro.files.read_only = true;
    const approved = async () => "approved" as const;
    await expect(
      writeFileOp(ro, { path: path.join(workspace, "x.txt"), content: "x" }, { ...ctx, confirm: approved }),
    ).rejects.toMatchObject({ code: "policy_denied" });

    const off = makePolicy(home);
    off.files.enabled = false;
    await expect(readFileOp(off, { path: workspace }, ctx)).rejects.toMatchObject({ code: "policy_denied" });
  });

  it("lists a directory, hiding symlinks and sensitive names", async () => {
    fs.writeFileSync(path.join(workspace, "visible.txt"), "hi");
    fs.writeFileSync(path.join(workspace, ".env"), "SECRET=1");
    fs.symlinkSync(path.join(workspace, "visible.txt"), path.join(workspace, "link.txt"));
    const listed = await listDirOp(policy, { path: workspace }, ctx);
    const names = listed.entries.map((e) => e.name);
    expect(names).toContain("visible.txt");
    expect(names).not.toContain(".env");
    expect(names).not.toContain("link.txt");
  });
});
