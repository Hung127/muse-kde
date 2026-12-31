import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Policy, ShellRunResult } from "../shared/types.js";
import { requestConfirmation, type ConfirmFn } from "./confirm.js";
import { DaemonError, type ConfirmationTracker } from "./errors.js";
import {
  canonicalAllowedRoots,
  checkCommandDenied,
  checkCommandStringDenied,
  checkShellArgPaths,
  hasShellInjection,
  isSensitivePath,
  isWithin,
  resolveRequestPath,
  type PathContext,
  type ShellPathCheckOptions,
} from "./policy.js";

const MAX_COMMAND_CHARS = 32_768;
const MAX_ARGV_ITEMS = 512;
const MAX_ARG_BYTES = 16_384;
const MAX_TOTAL_ARG_BYTES = 65_536;
const KILL_GRACE_MS = 2_000;
const EXIT_DRAIN_MS = 1_500;

interface ActiveChild {
  kill(signal: NodeJS.Signals): void;
}

const activeChildren = new Set<ActiveChild>();

/** Kill switch: terminate every shell child process group immediately. */
export function killAllShellChildren(): void {
  for (const entry of activeChildren) {
    try {
      entry.kill("SIGKILL");
    } catch {
      // Process may already be gone.
    }
  }
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited.
    }
  }
}

export interface ShellDeps extends PathContext {
  confirm: ConfirmFn;
  tracker?: ConfirmationTracker;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the text to run matches one of shell.confirm_patterns. */
export function shellNeedsConfirmation(policy: Policy, text: string): boolean {
  return policy.shell.confirm_patterns.some(
    (pattern) => pattern.length > 0 && text.includes(pattern),
  );
}

export function shellDisplayText(argv: readonly string[] | undefined, command: string | undefined): string {
  return argv !== undefined ? argv.join(" ") : (command ?? "");
}

async function resolveCwd(
  policy: Policy,
  rawCwd: unknown,
  ctx: PathContext,
): Promise<string> {
  const allowedDirs = policy.shell.allowed_dirs;
  const realRoots = canonicalAllowedRoots(allowedDirs);
  if (rawCwd !== undefined) {
    if (typeof rawCwd !== "string") {
      throw new DaemonError("invalid_request", '"cwd" must be a string');
    }
    const lexical = resolveRequestPath(rawCwd, ctx.home);
    if (isSensitivePath(lexical, ctx)) {
      throw new DaemonError("sensitive_path", `cwd is a sensitive path: ${lexical}`);
    }
    if (!allowedDirs.some((dir) => isWithin(path.resolve(dir), lexical))) {
      throw new DaemonError("path_outside_allowed_dirs", `cwd is outside allowed directories: ${lexical}`);
    }
    let real: string;
    try {
      real = await fs.promises.realpath(lexical);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new DaemonError("not_found", `cwd does not exist: ${lexical}`);
      }
      if (code === "ELOOP") {
        throw new DaemonError("invalid_path", `too many symbolic links in cwd: ${lexical}`);
      }
      throw new DaemonError("io_error", `cannot resolve cwd ${lexical}: ${code ?? "unknown error"}`, {
        denied: false,
        httpStatus: 500,
      });
    }
    if (isSensitivePath(real, ctx)) {
      throw new DaemonError("sensitive_path", `cwd is a sensitive path: ${lexical}`);
    }
    if (!realRoots.some((root) => isWithin(root, real))) {
      throw new DaemonError(
        "path_outside_allowed_dirs",
        `cwd resolves outside allowed directories: ${lexical}`,
      );
    }
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(real);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new DaemonError("io_error", `cannot stat cwd ${lexical}: ${code ?? "unknown error"}`, {
        denied: false,
        httpStatus: 500,
      });
    }
    if (!stat.isDirectory()) {
      throw new DaemonError("not_a_directory", `cwd is not a directory: ${lexical}`);
    }
    return real;
  }
  for (const dir of allowedDirs) {
    try {
      const lexical = path.resolve(dir);
      if (isSensitivePath(lexical, ctx)) continue;
      const real = await fs.promises.realpath(lexical);
      if (isSensitivePath(real, ctx)) continue;
      if (!realRoots.some((root) => isWithin(root, real))) continue;
      const stat = await fs.promises.stat(real);
      if (stat.isDirectory()) return real;
    } catch {
      // Try the next allowed directory.
    }
  }
  throw new DaemonError(
    "policy_denied",
    "no existing directory from shell.allowed_dirs is available as a working directory",
  );
}

export async function runShell(policy: Policy, request: unknown, deps: ShellDeps): Promise<ShellRunResult> {
  if (!isRecord(request)) {
    throw new DaemonError("invalid_request", "shell.run: request body must be a JSON object");
  }
  const allowedFields = new Set(["argv", "command", "cwd", "timeout_seconds"]);
  for (const key of Object.keys(request)) {
    if (!allowedFields.has(key)) {
      throw new DaemonError("invalid_request", `shell.run: unknown field "${key}"`);
    }
  }
  if (!policy.shell.enabled) {
    throw new DaemonError("policy_denied", "shell access is disabled in policy");
  }

  const hasArgv = "argv" in request && request.argv !== undefined;
  const hasCommand = "command" in request && request.command !== undefined;
  if (hasArgv === hasCommand) {
    throw new DaemonError("invalid_request", 'shell.run: provide exactly one of "argv" or "command"');
  }

  let argv: string[] | undefined;
  let command: string | undefined;
  if (hasArgv) {
    const rawArgv = request.argv;
    if (!Array.isArray(rawArgv)) {
      throw new DaemonError("invalid_request", 'shell.run: "argv" must be an array of strings');
    }
    if (rawArgv.length === 0) {
      throw new DaemonError("invalid_request", 'shell.run: "argv" must not be empty');
    }
    if (rawArgv.length > MAX_ARGV_ITEMS) {
      throw new DaemonError("invalid_request", `shell.run: too many arguments (max ${MAX_ARGV_ITEMS})`);
    }
    let totalBytes = 0;
    argv = rawArgv.map((item, index) => {
      if (typeof item !== "string") {
        throw new DaemonError("invalid_request", `shell.run: argv[${index}] must be a string`);
      }
      if (item.includes("\0")) {
        throw new DaemonError("invalid_request", `shell.run: argv[${index}] must not contain NUL bytes`);
      }
      const bytes = Buffer.byteLength(item, "utf8");
      if (bytes > MAX_ARG_BYTES) {
        throw new DaemonError("invalid_request", `shell.run: argv[${index}] is too large`);
      }
      totalBytes += bytes;
      return item;
    });
    if (totalBytes > MAX_TOTAL_ARG_BYTES) {
      throw new DaemonError("invalid_request", "shell.run: arguments are too large in total");
    }
    if ((argv[0] as string).trim() === "") {
      throw new DaemonError("invalid_request", "shell.run: argv[0] must not be empty");
    }
  } else {
    const rawCommand = request.command;
    if (typeof rawCommand !== "string") {
      throw new DaemonError("invalid_request", 'shell.run: "command" must be a string');
    }
    if (rawCommand.trim() === "") {
      throw new DaemonError("invalid_request", 'shell.run: "command" must not be empty');
    }
    if (rawCommand.length > MAX_COMMAND_CHARS) {
      throw new DaemonError("invalid_request", "shell.run: command is too long");
    }
    if (rawCommand.includes("\0")) {
      throw new DaemonError("invalid_request", "shell.run: command must not contain NUL bytes");
    }
    if (!policy.shell.allow_shell) {
      throw new DaemonError(
        "command_denied",
        'command strings require shell.allow_shell: true; use "argv" instead',
      );
    }
    command = rawCommand;
  }

  let requestedTimeout: number | undefined;
  if (request.timeout_seconds !== undefined) {
    if (typeof request.timeout_seconds !== "number" || !Number.isFinite(request.timeout_seconds)) {
      throw new DaemonError("invalid_request", 'shell.run: "timeout_seconds" must be a number');
    }
    if (request.timeout_seconds <= 0) {
      throw new DaemonError("invalid_request", 'shell.run: "timeout_seconds" must be positive');
    }
    requestedTimeout = request.timeout_seconds;
  }
  const effectiveTimeoutSeconds = Math.min(
    requestedTimeout ?? policy.shell.timeout_seconds,
    policy.shell.timeout_seconds,
  );

  const ctx: PathContext = {
    home: deps.home,
    configDir: deps.configDir,
    stateDir: deps.stateDir,
  };
  const cwd = await resolveCwd(policy, request.cwd, ctx);
  const pathOpts: ShellPathCheckOptions = {
    cwd,
    allowedDirs: policy.shell.allowed_dirs,
    ctx,
  };
  const checkOptions = {
    allowShell: policy.shell.allow_shell,
    home: ctx.home,
  };

  if (argv !== undefined) {
    argv.forEach((arg, index) => {
      if (hasShellInjection(arg)) {
        throw new DaemonError(
          "command_denied",
          `argv[${index}] contains shell metacharacters; use argv form without shell syntax`,
        );
      }
    });
    const denial = checkCommandDenied(argv, checkOptions);
    if (denial !== null) throw new DaemonError("command_denied", denial);
    await checkShellArgPaths(argv.slice(1), pathOpts);
  } else if (command !== undefined) {
    await checkCommandStringDenied(command, checkOptions, pathOpts);
  }

  const displayText = shellDisplayText(argv, command);
  if (shellNeedsConfirmation(policy, displayText)) {
    const message = [
      "Muse wants to run this command:",
      "",
      displayText.length > 800 ? `${displayText.slice(0, 800)}...[truncated]` : displayText,
      "",
      `Working directory: ${cwd}`,
      "",
      "Allow?",
    ].join("\n");
    const outcome = await requestConfirmation(deps.confirm, message, "Muse daemon: confirm command");
    if (outcome !== "approved") {
      if (deps.tracker !== undefined) deps.tracker.state = outcome;
      if (outcome === "declined") {
        throw new DaemonError("confirmation_denied", "command confirmation was declined", {
          denied: true,
          confirmation: "declined",
        });
      }
      throw new DaemonError(
        "confirmation_unavailable",
        "confirmation dialog is unavailable; command was not run",
        { denied: true, confirmation: "unavailable" },
      );
    }
    if (deps.tracker !== undefined) deps.tracker.state = "approved";
  }

  const file = command !== undefined ? "/bin/sh" : (argv as string[])[0] as string;
  const args = command !== undefined ? ["-c", command] : (argv as string[]).slice(1);
  const timeoutMs = Math.max(1, Math.round(effectiveTimeoutSeconds * 1000));
  const maxOutputBytes = policy.shell.max_output_bytes;

  return new Promise<ShellRunResult>((resolve, reject) => {
    const startedAt = Date.now();
    let settled = false;
    let stdoutChunks: Buffer[] = [];
    let stderrChunks: Buffer[] = [];
    let combinedBytes = 0;
    let truncated = false;
    let timedOut = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd,
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      });
    } catch (error) {
      reject(
        new DaemonError(
          "exec_failed",
          `failed to start command: ${error instanceof Error ? error.message : String(error)}`,
          { denied: false, httpStatus: 500 },
        ),
      );
      return;
    }

    const pid = child.pid;
    const entry: ActiveChild = {
      kill(signal: NodeJS.Signals) {
        if (pid !== undefined) killProcessGroup(pid, signal);
      },
    };
    activeChildren.add(entry);

    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      timeoutTimer = undefined;
      killTimer = undefined;
      drainTimer = undefined;
    };

    const terminate = (): void => {
      if (exited) return;
      entry.kill("SIGTERM");
      if (killTimer === undefined) {
        killTimer = setTimeout(() => {
          if (!exited) entry.kill("SIGKILL");
        }, KILL_GRACE_MS);
      }
    };

    const fail = (error: DaemonError): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      activeChildren.delete(entry);
      reject(error);
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      activeChildren.delete(entry);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exit_code: exitCode,
        signal: exitSignal,
        timed_out: timedOut,
        output_truncated: truncated,
        duration_ms: Date.now() - startedAt,
      });
    };

    const collect = (stream: "stdout" | "stderr", chunk: Buffer): void => {
      if (settled) return;
      const remaining = maxOutputBytes - combinedBytes;
      let slice = chunk;
      let exceeded = false;
      if (chunk.length > remaining) {
        exceeded = true;
        slice = remaining > 0 ? chunk.subarray(0, remaining) : Buffer.alloc(0);
      }
      if (slice.length > 0) {
        combinedBytes += slice.length;
        if (stream === "stdout") {
          stdoutChunks.push(slice);
        } else {
          stderrChunks.push(slice);
        }
      }
      if (exceeded) {
        truncated = true;
        terminate();
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => collect("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => collect("stderr", chunk));
    child.stdout?.on("error", () => undefined);
    child.stderr?.on("error", () => undefined);

    child.once("error", (error: NodeJS.ErrnoException) => {
      fail(
        new DaemonError(
          "exec_failed",
          `failed to start "${file}": ${error.code ?? error.message}`,
          { denied: false, httpStatus: 500 },
        ),
      );
    });

    child.once("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (drainTimer === undefined) {
        drainTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish();
        }, EXIT_DRAIN_MS);
      }
    });

    child.once("close", () => {
      finish();
    });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
  });
}
