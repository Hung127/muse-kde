import * as fs from "node:fs";
import * as path from "node:path";
import type {
  FileEntry,
  FilesListResult,
  FilesReadResult,
  FilesWriteResult,
  Policy,
} from "../shared/types.js";
import { requestConfirmation, type ConfirmFn } from "./confirm.js";
import { DaemonError, type ConfirmationTracker } from "./errors.js";
import {
  isSensitivePath,
  resolveExistingAllowedPath,
  resolveWritableAllowedPath,
  type PathContext,
} from "./policy.js";

export interface FilesWriteDeps extends PathContext {
  confirm: ConfirmFn;
  tracker?: ConfirmationTracker;
}

function parseRequest(
  request: unknown,
  allowedFields: readonly string[],
  action: string,
): Record<string, unknown> {
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    throw new DaemonError("invalid_request", `${action}: request body must be a JSON object`);
  }
  const obj = request as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!allowedFields.includes(key)) {
      throw new DaemonError("invalid_request", `${action}: unknown field "${key}"`);
    }
  }
  return obj;
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "unknown error";
}

function isStrictUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

export async function readFileOp(
  policy: Policy,
  request: unknown,
  ctx: PathContext,
): Promise<FilesReadResult> {
  const fields = parseRequest(request, ["path"], "files.read");
  if (!policy.files.enabled) {
    throw new DaemonError("policy_denied", "file access is disabled in policy");
  }
  const resolved = await resolveExistingAllowedPath(
    fields.path,
    policy.files.allowed_dirs,
    ctx,
    "file",
  );
  if (resolved.stat.size > policy.files.max_file_bytes) {
    throw new DaemonError(
      "file_too_large",
      `file is ${resolved.stat.size} bytes; limit is ${policy.files.max_file_bytes}`,
      { denied: true, httpStatus: 413 },
    );
  }
  let buf: Buffer;
  try {
    buf = await fs.promises.readFile(resolved.real);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") throw new DaemonError("not_found", `file disappeared: ${resolved.lexical}`);
    throw new DaemonError("io_error", `cannot read file ${resolved.lexical}: ${code}`, {
      denied: false,
      httpStatus: 500,
    });
  }
  if (buf.length > policy.files.max_file_bytes) {
    throw new DaemonError(
      "file_too_large",
      `file is ${buf.length} bytes; limit is ${policy.files.max_file_bytes}`,
      { denied: true, httpStatus: 413 },
    );
  }
  const binary = buf.includes(0) || !isStrictUtf8(buf);
  return {
    path: resolved.real,
    content: binary ? buf.toString("base64") : buf.toString("utf8"),
    encoding: binary ? "base64" : "utf8",
    binary,
    bytes: buf.length,
  };
}

export async function writeFileOp(
  policy: Policy,
  request: unknown,
  deps: FilesWriteDeps,
): Promise<FilesWriteResult> {
  const fields = parseRequest(request, ["path", "content", "overwrite"], "files.write");
  if (!policy.files.enabled) {
    throw new DaemonError("policy_denied", "file access is disabled in policy");
  }
  if (policy.files.read_only) {
    throw new DaemonError("policy_denied", "file writes are disabled (files.read_only is true)");
  }
  if (typeof fields.content !== "string") {
    throw new DaemonError("invalid_request", 'files.write: "content" must be a string');
  }
  if (fields.overwrite !== undefined && typeof fields.overwrite !== "boolean") {
    throw new DaemonError("invalid_request", 'files.write: "overwrite" must be a boolean');
  }
  const contentBuf = Buffer.from(fields.content, "utf8");
  if (contentBuf.length > policy.files.max_file_bytes) {
    throw new DaemonError(
      "file_too_large",
      `content is ${contentBuf.length} bytes; limit is ${policy.files.max_file_bytes}`,
      { denied: true, httpStatus: 413 },
    );
  }
  const ctx: PathContext = { home: deps.home, configDir: deps.configDir, stateDir: deps.stateDir };
  const target = await resolveWritableAllowedPath(fields.path, policy.files.allowed_dirs, ctx);
  const overwrite = fields.overwrite === true;
  if (target.exists && !overwrite) {
    throw new DaemonError(
      "file_exists",
      `file already exists: ${target.lexical} (pass overwrite: true to replace it)`,
      { httpStatus: 409 },
    );
  }
  if (target.exists && policy.files.confirm_overwrite !== false) {
    let existingSize = "unknown";
    try {
      existingSize = String((await fs.promises.lstat(target.real)).size);
    } catch {
      // Only used for the dialog text.
    }
    const message = [
      "Muse wants to overwrite an existing file:",
      "",
      target.real,
      "",
      `Existing size: ${existingSize} bytes`,
      `New size: ${contentBuf.length} bytes`,
      "",
      "Allow?",
    ].join("\n");
    const outcome = await requestConfirmation(
      deps.confirm,
      message,
      "Muse daemon: confirm overwrite",
    );
    if (outcome !== "approved") {
      if (deps.tracker !== undefined) deps.tracker.state = outcome;
      if (outcome === "declined") {
        throw new DaemonError("confirmation_denied", "overwrite was declined", {
          denied: true,
          confirmation: "declined",
        });
      }
      throw new DaemonError(
        "confirmation_unavailable",
        "confirmation dialog is unavailable; overwrite was not performed",
        { denied: true, confirmation: "unavailable" },
      );
    }
    if (deps.tracker !== undefined) deps.tracker.state = "approved";
  }

  const constants = fs.constants;
  const flags = target.exists
    ? constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW
    : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(target.real, flags, 0o600);
    const fstat = await handle.stat();
    if (!fstat.isFile()) {
      throw new DaemonError("not_a_file", `target is not a regular file: ${target.lexical}`);
    }
    await handle.writeFile(contentBuf);
    await handle.close();
    handle = undefined;
    return { path: target.real, bytes_written: contentBuf.length, overwritten: target.exists };
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore close failure after a write error.
      }
    }
    if (error instanceof DaemonError) throw error;
    const code = errorCode(error);
    if (code === "EEXIST") {
      throw new DaemonError("file_exists", `file already exists: ${target.lexical}`, {
        httpStatus: 409,
      });
    }
    if (code === "ELOOP") {
      throw new DaemonError("invalid_path", `refusing to write through a symbolic link: ${target.lexical}`);
    }
    if (code === "EISDIR") {
      throw new DaemonError("not_a_file", `target is a directory: ${target.lexical}`);
    }
    if (code === "ENOENT") {
      throw new DaemonError("not_found", `parent directory disappeared: ${target.lexical}`);
    }
    throw new DaemonError("io_error", `cannot write file ${target.lexical}: ${code}`, {
      denied: false,
      httpStatus: 500,
    });
  }
}

export async function listDirOp(
  policy: Policy,
  request: unknown,
  ctx: PathContext,
): Promise<FilesListResult> {
  const fields = parseRequest(request, ["path"], "files.list");
  if (!policy.files.enabled) {
    throw new DaemonError("policy_denied", "file access is disabled in policy");
  }
  const resolved = await resolveExistingAllowedPath(
    fields.path,
    policy.files.allowed_dirs,
    ctx,
    "dir",
  );
  let names: string[];
  try {
    names = await fs.promises.readdir(resolved.real);
  } catch (error) {
    throw new DaemonError("io_error", `cannot list directory ${resolved.lexical}: ${errorCode(error)}`, {
      denied: false,
      httpStatus: 500,
    });
  }
  const entries: FileEntry[] = [];
  for (const name of names) {
    const full = path.join(resolved.real, name);
    if (isSensitivePath(full, ctx)) continue;
    let lst: fs.Stats;
    try {
      lst = await fs.promises.lstat(full);
    } catch {
      continue;
    }
    // Never follow or reveal symlinks while listing directory contents.
    if (lst.isSymbolicLink()) continue;
    entries.push({
      name,
      size: lst.size,
      modified: lst.mtime.toISOString(),
      is_dir: lst.isDirectory(),
    });
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { path: resolved.real, entries };
}
