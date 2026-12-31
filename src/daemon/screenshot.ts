import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Policy, ScreenshotResult } from "../shared/types.js";
import { DaemonError } from "./errors.js";
import type { PathContext } from "./policy.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MODES = new Set(["full", "window", "region"]);

type ScreenshotMode = "full" | "window" | "region";

function parseMode(request: unknown): ScreenshotMode {
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    throw new DaemonError("invalid_request", "screenshot: request body must be a JSON object");
  }
  const obj = request as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "mode") {
      throw new DaemonError("invalid_request", `screenshot: unknown field "${key}"`);
    }
  }
  if (typeof obj.mode !== "string" || !MODES.has(obj.mode)) {
    throw new DaemonError("invalid_request", 'screenshot: "mode" must be "full", "window", or "region"');
  }
  return obj.mode as ScreenshotMode;
}

function executableError(error: unknown): { code: string; message: string } {
  const nodeError = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
  const code = nodeError.code ?? nodeError.signal ?? "unknown";
  if (nodeError.code === "ENOENT") {
    return { code, message: "spectacle is not installed" };
  }
  if (nodeError.killed === true || nodeError.signal !== undefined) {
    return { code, message: "screenshot was cancelled or timed out" };
  }
  return { code, message: (nodeError.message || "spectacle failed").slice(0, 300) };
}

function runBuffer(file: string, args: string[], timeoutMs: number, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: "buffer", timeout: timeoutMs, maxBuffer: maxBytes },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

async function unlinkQuietly(filePath: string): Promise<void> {
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // Nothing to clean up.
  }
}

async function makeThumbnail(filePath: string): Promise<string> {
  try {
    const buf = await runBuffer(
      "magick",
      [filePath, "-thumbnail", "512x512", "png:-"],
      15_000,
      8 * 1024 * 1024,
    );
    if (buf.length > 0) return buf.toString("base64");
  } catch {
    // ImageMagick is optional; fall back to the full PNG below.
  }
  const full = await fs.promises.readFile(filePath);
  return full.toString("base64");
}

export async function takeScreenshot(
  policy: Policy,
  request: unknown,
  ctx: PathContext,
): Promise<ScreenshotResult> {
  if (!policy.screenshot.enabled) {
    throw new DaemonError("policy_denied", "screenshots are disabled in policy");
  }
  const mode = parseMode(request);
  const dir = path.resolve(ctx.stateDir, "screenshots");
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(dir, 0o700);
  } catch (error) {
    throw new DaemonError(
      "io_error",
      `cannot prepare screenshot directory: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`,
      { denied: false, httpStatus: 500 },
    );
  }
  const fileName = `screenshot-${Date.now()}-${randomBytes(4).toString("hex")}.png`;
  const outPath = path.join(dir, fileName);
  const modeFlag = mode === "full" ? "-f" : mode === "window" ? "-a" : "-r";
  const timeoutMs = mode === "full" ? 30_000 : 120_000;

  try {
    await runBuffer(
      "spectacle",
      ["-b", "-n", modeFlag, "-o", outPath],
      timeoutMs,
      1024 * 1024,
    );
  } catch (error) {
    await unlinkQuietly(outPath);
    const detail = executableError(error);
    throw new DaemonError("exec_failed", `spectacle failed: ${detail.message}`, {
      denied: false,
      httpStatus: 500,
    });
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(outPath);
  } catch {
    throw new DaemonError(
      "exec_failed",
      "spectacle did not produce a screenshot file (portal fallback is not implemented yet)",
      { denied: false, httpStatus: 500 },
    );
  }
  if (!stat.isFile() || stat.size < PNG_SIGNATURE.length) {
    await unlinkQuietly(outPath);
    throw new DaemonError("exec_failed", "spectacle produced an empty screenshot", {
      denied: false,
      httpStatus: 500,
    });
  }
  const header = Buffer.alloc(PNG_SIGNATURE.length);
  try {
    const handle = await fs.promises.open(outPath, "r");
    try {
      await handle.read(header, 0, header.length, 0);
    } finally {
      await handle.close();
    }
    await fs.promises.chmod(outPath, 0o600);
  } catch (error) {
    await unlinkQuietly(outPath);
    throw new DaemonError(
      "io_error",
      `cannot verify screenshot file: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`,
      { denied: false, httpStatus: 500 },
    );
  }
  if (!header.equals(PNG_SIGNATURE)) {
    await unlinkQuietly(outPath);
    throw new DaemonError("exec_failed", "spectacle output is not a PNG image", {
      denied: false,
      httpStatus: 500,
    });
  }
  const thumbnailBase64 = await makeThumbnail(outPath);
  return {
    path: outPath,
    mode,
    mime: "image/png",
    bytes: stat.size,
    thumbnail_base64: thumbnailBase64,
  };
}
