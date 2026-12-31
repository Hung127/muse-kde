import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  POLICY_VERSION,
  type DaemonSettings,
  type FilesPolicy,
  type InputControlPolicy,
  type NotificationsPolicy,
  type Policy,
  type ScreenshotPolicy,
  type ShellPolicy,
  type WindowControlPolicy,
} from "../shared/types.js";
import { DaemonError } from "./errors.js";

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyError";
  }
}

export interface DaemonPaths {
  home: string;
  configDir: string;
  stateDir: string;
}

/** Resolve the daemon's config/state directories from XDG variables. */
export function getDaemonPaths(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): DaemonPaths {
  const xdgConfig = env.XDG_CONFIG_HOME;
  const xdgState = env.XDG_STATE_HOME;
  const configBase =
    xdgConfig !== undefined && xdgConfig !== "" && path.isAbsolute(xdgConfig)
      ? xdgConfig
      : path.join(home, ".config");
  const stateBase =
    xdgState !== undefined && xdgState !== "" && path.isAbsolute(xdgState)
      ? xdgState
      : path.join(home, ".local", "state");
  return {
    home,
    configDir: path.join(configBase, "muse-fedora"),
    stateDir: path.join(stateBase, "muse-fedora"),
  };
}

/** Expand a leading "~" or "~/" against the supplied home directory. */
export function expandHomePath(input: string, home: string): string {
  if (input === "~") return home;
  if (input.startsWith("~/")) return path.join(home, input.slice(2));
  return input;
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectObject(value: unknown, at: string): JsonObject {
  if (!isPlainObject(value)) {
    throw new PolicyError(`${at}: expected an object`);
  }
  return value;
}

function expectKeys(obj: JsonObject, at: string, required: string[], optional: string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new PolicyError(`${at}: unknown key "${key}"`);
    }
  }
  for (const key of required) {
    if (!(key in obj)) {
      throw new PolicyError(`${at}: missing required key "${key}"`);
    }
  }
}

function expectBoolean(value: unknown, at: string): boolean {
  if (typeof value !== "boolean") throw new PolicyError(`${at}: expected a boolean`);
  return value;
}

function expectInteger(value: unknown, at: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new PolicyError(`${at}: expected an integer`);
  }
  if (value < min || value > max) {
    throw new PolicyError(`${at}: must be between ${min} and ${max}`);
  }
  return value;
}

function expectStringArray(
  value: unknown,
  at: string,
  options: { maxItems: number; allowEmpty?: boolean },
): string[] {
  if (!Array.isArray(value)) throw new PolicyError(`${at}: expected an array of strings`);
  if (value.length > options.maxItems) {
    throw new PolicyError(`${at}: too many entries (max ${options.maxItems})`);
  }
  return value.map((item, index) => {
    if (typeof item !== "string") throw new PolicyError(`${at}[${index}]: expected a string`);
    if (item.includes("\0")) throw new PolicyError(`${at}[${index}]: must not contain NUL bytes`);
    if (options.allowEmpty !== true && item === "") {
      throw new PolicyError(`${at}[${index}]: must not be empty`);
    }
    return item;
  });
}

function expectAllowedDirs(value: unknown, at: string, home: string): string[] {
  const dirs = expectStringArray(value, at, { maxItems: 64 });
  const seen = new Set<string>();
  const out: string[] = [];
  dirs.forEach((dir, index) => {
    if (dir.trim() === "") throw new PolicyError(`${at}[${index}]: must not be blank`);
    const expanded = expandHomePath(dir, home);
    if (!path.isAbsolute(expanded)) {
      throw new PolicyError(`${at}[${index}]: must be an absolute path or start with "~/"`);
    }
    const resolved = path.resolve(expanded);
    if (resolved === path.parse(resolved).root) {
      throw new PolicyError(`${at}[${index}]: refusing to allow the filesystem root`);
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  });
  return out;
}

/** Validate a parsed policy object and return the normalized policy. */
export function validatePolicy(raw: unknown, home: string = os.homedir()): Policy {
  const root = expectObject(raw, "policy");
  expectKeys(
    root,
    "policy",
    ["version", "daemon", "shell", "files", "screenshot", "notifications", "window_control", "input_control"],
    ["$comment"],
  );
  if ("$comment" in root && typeof root.$comment !== "string") {
    throw new PolicyError("policy.$comment: expected a string");
  }
  if (root.version !== POLICY_VERSION) {
    throw new PolicyError(`policy.version: expected ${POLICY_VERSION}`);
  }

  const daemonRaw = expectObject(root.daemon, "policy.daemon");
  expectKeys(daemonRaw, "policy.daemon", ["host", "port"]);
  if (daemonRaw.host !== "127.0.0.1") {
    throw new PolicyError('policy.daemon.host: only "127.0.0.1" is allowed (loopback only)');
  }
  const daemon: DaemonSettings = {
    host: "127.0.0.1",
    port: expectInteger(daemonRaw.port, "policy.daemon.port", 1, 65535),
  };

  const shellRaw = expectObject(root.shell, "policy.shell");
  expectKeys(shellRaw, "policy.shell", [
    "enabled",
    "allow_shell",
    "allowed_dirs",
    "confirm_patterns",
    "timeout_seconds",
    "max_output_bytes",
  ]);
  const shell: ShellPolicy = {
    enabled: expectBoolean(shellRaw.enabled, "policy.shell.enabled"),
    allow_shell: expectBoolean(shellRaw.allow_shell, "policy.shell.allow_shell"),
    allowed_dirs: expectAllowedDirs(shellRaw.allowed_dirs, "policy.shell.allowed_dirs", home),
    confirm_patterns: expectStringArray(shellRaw.confirm_patterns, "policy.shell.confirm_patterns", {
      maxItems: 100,
    }),
    timeout_seconds: expectInteger(shellRaw.timeout_seconds, "policy.shell.timeout_seconds", 1, 3600),
    max_output_bytes: expectInteger(
      shellRaw.max_output_bytes,
      "policy.shell.max_output_bytes",
      1,
      10_000_000,
    ),
  };

  const filesRaw = expectObject(root.files, "policy.files");
  expectKeys(filesRaw, "policy.files", ["enabled", "read_only", "allowed_dirs", "max_file_bytes"], [
    "confirm_overwrite",
  ]);
  const files: FilesPolicy = {
    enabled: expectBoolean(filesRaw.enabled, "policy.files.enabled"),
    read_only: expectBoolean(filesRaw.read_only, "policy.files.read_only"),
    allowed_dirs: expectAllowedDirs(filesRaw.allowed_dirs, "policy.files.allowed_dirs", home),
    max_file_bytes: expectInteger(filesRaw.max_file_bytes, "policy.files.max_file_bytes", 1, 50_000_000),
    ...(filesRaw.confirm_overwrite !== undefined
      ? { confirm_overwrite: expectBoolean(filesRaw.confirm_overwrite, "policy.files.confirm_overwrite") }
      : {}),
  };

  const screenshotRaw = expectObject(root.screenshot, "policy.screenshot");
  expectKeys(screenshotRaw, "policy.screenshot", ["enabled"]);
  const screenshot: ScreenshotPolicy = {
    enabled: expectBoolean(screenshotRaw.enabled, "policy.screenshot.enabled"),
  };

  const notificationsRaw = expectObject(root.notifications, "policy.notifications");
  expectKeys(notificationsRaw, "policy.notifications", ["enabled"]);
  const notifications: NotificationsPolicy = {
    enabled: expectBoolean(notificationsRaw.enabled, "policy.notifications.enabled"),
  };

  const windowRaw = expectObject(root.window_control, "policy.window_control");
  expectKeys(windowRaw, "policy.window_control", ["enabled", "allowed_apps", "confirm_close"]);
  const window_control: WindowControlPolicy = {
    enabled: expectBoolean(windowRaw.enabled, "policy.window_control.enabled"),
    allowed_apps: expectStringArray(windowRaw.allowed_apps, "policy.window_control.allowed_apps", {
      maxItems: 256,
    }),
    confirm_close: expectBoolean(windowRaw.confirm_close, "policy.window_control.confirm_close"),
  };

  const inputRaw = expectObject(root.input_control, "policy.input_control");
  expectKeys(inputRaw, "policy.input_control", [
    "enabled",
    "confirm_type",
    "confirm_click",
    "allow_ydotool_fallback",
  ]);
  const input_control: InputControlPolicy = {
    enabled: expectBoolean(inputRaw.enabled, "policy.input_control.enabled"),
    confirm_type: expectBoolean(inputRaw.confirm_type, "policy.input_control.confirm_type"),
    confirm_click: expectBoolean(inputRaw.confirm_click, "policy.input_control.confirm_click"),
    allow_ydotool_fallback: expectBoolean(
      inputRaw.allow_ydotool_fallback,
      "policy.input_control.allow_ydotool_fallback",
    ),
  };

  return {
    version: POLICY_VERSION,
    ...(typeof root.$comment === "string" ? { $comment: root.$comment } : {}),
    daemon,
    shell,
    files,
    screenshot,
    notifications,
    window_control,
    input_control,
  };
}

/** Read, parse and validate policy.json. Throws PolicyError with a readable reason. */
export function loadPolicy(policyPath: string, home: string = os.homedir()): Policy {
  let text: string;
  try {
    text = fs.readFileSync(policyPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    throw new PolicyError(`cannot read policy file ${policyPath}: ${code}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    throw new PolicyError(`policy file ${policyPath} is not valid JSON: ${(error as Error).message}`);
  }
  try {
    return validatePolicy(raw, home);
  } catch (error) {
    if (error instanceof PolicyError) {
      throw new PolicyError(`invalid policy file ${policyPath}: ${error.message}`);
    }
    throw error;
  }
}

/** Generate the token file on first run, or read an existing one. */
export function ensureToken(tokenPath: string, configDir: string = path.dirname(tokenPath)): string {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(configDir, 0o700);
  } catch {
    // Best effort on filesystems without POSIX permissions.
  }
  const readExisting = (): string | null => {
    try {
      const existing = fs.readFileSync(tokenPath, "utf8").trim();
      if (existing.length < 32) {
        throw new PolicyError(`token file ${tokenPath} is too short (need at least 32 characters)`);
      }
      return existing;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const existing = readExisting();
  if (existing !== null) return existing;

  const token = randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.chmodSync(tokenPath, 0o600);
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const raced = readExisting();
      if (raced !== null) return raced;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Path guard
// ---------------------------------------------------------------------------

export interface PathContext {
  home: string;
  configDir: string;
  stateDir: string;
}

const SENSITIVE_SEGMENTS = new Set([".ssh", ".gnupg", ".aws"]);
const SENSITIVE_SUBSTRINGS = ["secret", "credential", ".env"];
const SENSITIVE_BASENAMES = new Set([
  ".netrc",
  ".npmrc",
  ".pgpass",
  ".git-credentials",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

function sensitivePrefixes(ctx: PathContext): string[] {
  const h = path.resolve(ctx.home);
  const configBase = path.join(h, ".config");
  const shareBase = path.join(h, ".local", "share");
  const flatpakBase = path.join(h, ".var", "app");
  return [
    path.join(h, ".ssh"),
    path.join(h, ".gnupg"),
    path.join(h, ".aws"),
    path.join(h, ".mozilla"),
    path.join(h, ".zen"),
    path.join(configBase, "google-chrome"),
    path.join(configBase, "chromium"),
    path.join(configBase, "BraveSoftware"),
    path.join(configBase, "microsoft-edge"),
    path.join(configBase, "vivaldi"),
    path.join(configBase, "opera"),
    path.join(configBase, "zen"),
    path.join(shareBase, "muse-fedora"),
    path.join(flatpakBase, "org.mozilla.firefox"),
    path.join(flatpakBase, "com.brave.Browser"),
    path.join(flatpakBase, "org.chromium.Chromium"),
    path.join(flatpakBase, "com.google.Chrome"),
    path.join(flatpakBase, "com.microsoft.Edge"),
    path.resolve(ctx.configDir),
    path.resolve(ctx.stateDir),
  ].map((prefix) => prefix.toLowerCase());
}

/** True when the absolute path touches credentials, browser profiles, or daemon internals. */
export function isSensitivePath(absPath: string, ctx: PathContext): boolean {
  const resolved = path.resolve(absPath);
  const lower = resolved.toLowerCase();
  const segments = lower.split(path.sep).filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (SENSITIVE_SEGMENTS.has(segment)) return true;
  }
  const base = path.basename(lower);
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.startsWith("id_rsa") || base.startsWith("id_ed25519")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  for (const part of SENSITIVE_SUBSTRINGS) {
    if (lower.includes(part)) return true;
  }
  for (const prefix of sensitivePrefixes(ctx)) {
    if (lower === prefix || lower.startsWith(prefix + path.sep)) return true;
  }
  return false;
}

/** Lexically true when target is root itself or lives beneath it. */
export function isWithin(root: string, target: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}

function lexicalRoots(dirs: readonly string[]): string[] {
  return Array.from(new Set(dirs.map((dir) => path.resolve(dir))));
}

/** Resolve allowed roots through fs.realpath when they exist (symlinked allowed dirs work). */
export function canonicalAllowedRoots(dirs: readonly string[]): string[] {
  const out = new Set<string>();
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    try {
      out.add(fs.realpathSync(resolved));
    } catch {
      out.add(resolved);
    }
  }
  return [...out];
}

/** Validate a request path, expand "~/", and require an absolute path. */
export function resolveRequestPath(input: unknown, home: string): string {
  if (typeof input !== "string" || input.length === 0) {
    throw new DaemonError("invalid_path", "path must be a non-empty string");
  }
  if (input.length > 4096) throw new DaemonError("invalid_path", "path is too long");
  if (input.includes("\0")) throw new DaemonError("invalid_path", "path must not contain NUL bytes");
  let expanded = input;
  if (input === "~" || input.startsWith("~/")) {
    expanded = expandHomePath(input, home);
  } else if (input.startsWith("~")) {
    throw new DaemonError("invalid_path", 'only "~" and "~/..." home-relative paths are supported');
  }
  if (!path.isAbsolute(expanded)) {
    throw new DaemonError("invalid_path", 'path must be absolute or start with "~/"');
  }
  return path.resolve(expanded);
}

function realpathError(error: unknown, lexical: string, denied: boolean): DaemonError {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new DaemonError("not_found", `path does not exist: ${lexical}`, { denied });
  }
  if (code === "ELOOP") {
    return new DaemonError("invalid_path", `too many symbolic links: ${lexical}`, { denied });
  }
  if (code === "EACCES" || code === "EPERM") {
    return new DaemonError("policy_denied", `permission denied by the OS: ${lexical}`, { denied });
  }
  return new DaemonError("io_error", `cannot resolve path ${lexical}: ${code ?? "unknown error"}`, {
    denied: false,
    httpStatus: 500,
  });
}

export interface ResolvedExistingPath {
  lexical: string;
  real: string;
  stat: fs.Stats;
}

/**
 * Resolve an existing path for read/list access: lexical + realpath must both be
 * inside allowed roots, and neither may touch a sensitive location.
 */
export async function resolveExistingAllowedPath(
  input: unknown,
  allowedDirs: readonly string[],
  ctx: PathContext,
  kind: "file" | "dir",
): Promise<ResolvedExistingPath> {
  const lexical = resolveRequestPath(input, ctx.home);
  if (isSensitivePath(lexical, ctx)) {
    throw new DaemonError("sensitive_path", `access to sensitive path is denied: ${lexical}`);
  }
  let real: string;
  try {
    real = await fs.promises.realpath(lexical);
  } catch (error) {
    throw realpathError(error, lexical, true);
  }
  if (isSensitivePath(real, ctx)) {
    throw new DaemonError("sensitive_path", `access to sensitive path is denied: ${lexical}`);
  }
  if (!lexicalRoots(allowedDirs).some((root) => isWithin(root, lexical))) {
    throw new DaemonError(
      "path_outside_allowed_dirs",
      `path is outside allowed directories: ${lexical}`,
    );
  }
  if (!canonicalAllowedRoots(allowedDirs).some((root) => isWithin(root, real))) {
    throw new DaemonError(
      "path_outside_allowed_dirs",
      `path resolves outside allowed directories: ${lexical}`,
    );
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(real);
  } catch (error) {
    throw realpathError(error, lexical, true);
  }
  if (kind === "file" && !stat.isFile()) {
    throw new DaemonError("not_a_file", `not a regular file: ${lexical}`);
  }
  if (kind === "dir" && !stat.isDirectory()) {
    throw new DaemonError("not_a_directory", `not a directory: ${lexical}`);
  }
  return { lexical, real, stat };
}

export interface ResolvedWritablePath {
  lexical: string;
  real: string;
  exists: boolean;
}

/**
 * Resolve a path for writing: the parent directory must exist inside allowed roots
 * (after realpath), and the target itself must not be a symlink or special file.
 */
export async function resolveWritableAllowedPath(
  input: unknown,
  allowedDirs: readonly string[],
  ctx: PathContext,
): Promise<ResolvedWritablePath> {
  const lexical = resolveRequestPath(input, ctx.home);
  if (typeof input === "string" && (input.endsWith("/") || input.endsWith(path.sep))) {
    throw new DaemonError("invalid_path", "write path must name a file, not a directory");
  }
  if (isSensitivePath(lexical, ctx)) {
    throw new DaemonError("sensitive_path", `access to sensitive path is denied: ${lexical}`);
  }
  const base = path.basename(lexical);
  if (base === "" || base === "." || base === "..") {
    throw new DaemonError("invalid_path", "write path must name a file");
  }
  if (!lexicalRoots(allowedDirs).some((root) => isWithin(root, lexical))) {
    throw new DaemonError(
      "path_outside_allowed_dirs",
      `path is outside allowed directories: ${lexical}`,
    );
  }
  const parentLexical = path.dirname(lexical);
  if (isSensitivePath(parentLexical, ctx)) {
    throw new DaemonError("sensitive_path", `access to sensitive path is denied: ${lexical}`);
  }
  let parentReal: string;
  try {
    parentReal = await fs.promises.realpath(parentLexical);
  } catch (error) {
    throw realpathError(error, parentLexical, true);
  }
  if (isSensitivePath(parentReal, ctx)) {
    throw new DaemonError("sensitive_path", `access to sensitive path is denied: ${lexical}`);
  }
  let parentStat: fs.Stats;
  try {
    parentStat = await fs.promises.stat(parentReal);
  } catch (error) {
    throw realpathError(error, parentLexical, true);
  }
  if (!parentStat.isDirectory()) {
    throw new DaemonError("not_a_directory", `parent is not a directory: ${parentLexical}`);
  }
  if (!canonicalAllowedRoots(allowedDirs).some((root) => isWithin(root, parentReal))) {
    throw new DaemonError(
      "path_outside_allowed_dirs",
      `parent directory resolves outside allowed directories: ${lexical}`,
    );
  }
  const real = path.join(parentReal, base);
  if (isSensitivePath(real, ctx)) {
    throw new DaemonError("sensitive_path", `access to sensitive path is denied: ${lexical}`);
  }
  let exists = false;
  try {
    const lst = await fs.promises.lstat(real);
    if (lst.isSymbolicLink()) {
      throw new DaemonError("invalid_path", `refusing to write through a symbolic link: ${lexical}`);
    }
    if (lst.isDirectory()) {
      throw new DaemonError("not_a_file", `target is a directory: ${lexical}`);
    }
    if (!lst.isFile()) {
      throw new DaemonError("invalid_path", `target is not a regular file: ${lexical}`);
    }
    exists = true;
  } catch (error) {
    if (error instanceof DaemonError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new DaemonError("io_error", `cannot inspect target ${lexical}: ${code ?? "unknown error"}`, {
        denied: false,
        httpStatus: 500,
      });
    }
  }
  return { lexical, real, exists };
}

// ---------------------------------------------------------------------------
// Shell policy helpers
// ---------------------------------------------------------------------------

/** Characters that only make sense to a shell; never valid in argv elements. */
const SHELL_META_RE = /[;`\r\n\0]|\$\(|&&|\|\||(^|\s)\|(\s|$)/;

export function hasShellInjection(value: string): boolean {
  return SHELL_META_RE.test(value);
}

const ESCALATION_BINARIES = new Set(["sudo", "su", "doas", "pkexec"]);
const POWER_BINARIES = new Set(["shutdown", "reboot", "poweroff", "halt", "telinit", "init"]);
const SHELL_BINARIES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "ash", "mksh"]);
const WRAPPERS = new Set([
  "env",
  "command",
  "exec",
  "nohup",
  "setsid",
  "nice",
  "ionice",
  "stdbuf",
  "timeout",
  "xargs",
]);
const WRAPPER_OPTS_WITH_VALUE: Record<string, Set<string>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set([
    "-c",
    "--class",
    "-n",
    "--classdata",
    "-p",
    "--pid",
    "-P",
    "--pgid",
    "-u",
    "--uid",
  ]),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  xargs: new Set([
    "-I",
    "-L",
    "-n",
    "-P",
    "-s",
    "-d",
    "-E",
    "-a",
    "--replace",
    "--max-lines",
    "--max-args",
    "--max-procs",
    "--max-chars",
    "--delimiter",
    "--eof",
    "--arg-file",
  ]),
};

const PROTECTED_RM_TARGETS = new Set([
  "/",
  "/*",
  "/home",
  "/home/",
  "/home/*",
  "/root",
  "/root/",
  "/root/*",
  "~",
  "~/",
  "~/*",
  "$HOME",
  "$HOME/",
  "$HOME/*",
  "${HOME}",
  "${HOME}/",
  "${HOME}/*",
  ".",
  "..",
]);

function normalizeRmTarget(raw: string, home: string | undefined): string | null {
  let target = raw;
  if (target.length > 1 && target.endsWith("/*")) {
    target = `${target.slice(0, -2)}/*`;
  }
  if (PROTECTED_RM_TARGETS.has(target)) return target;
  if (home !== undefined) {
    const homeNoSlash = home.replace(/\/+$/, "");
    const stripped = raw.replace(/\/+$/, "");
    const strippedStar = raw.endsWith("/*") ? raw.slice(0, -2).replace(/\/+$/, "") : null;
    if (stripped === homeNoSlash || strippedStar === homeNoSlash) return "~";
    if (raw === `${homeNoSlash}/*`) return "~/";
    if (raw === `${homeNoSlash}/`) return "~/";
  }
  return null;
}

function checkSingleCommand(
  exe: string,
  args: readonly string[],
  options: { allowShell: boolean; home?: string },
): string | null {
  if (ESCALATION_BINARIES.has(exe)) {
    return `command "${exe}" is denied (privilege escalation)`;
  }
  if (POWER_BINARIES.has(exe)) {
    return `command "${exe}" is denied (power control)`;
  }
  if (exe === "mkfs" || exe.startsWith("mkfs.") || exe === "mke2fs") {
    return `command "${exe}" is denied (filesystem creation)`;
  }
  if (exe === "dd" && args.some((arg) => /^of=\/dev\//i.test(arg))) {
    return "writing directly to a block device with dd is denied";
  }
  if (exe === "rm") {
    const recursive = args.some(
      (arg) => arg === "--recursive" || (/^-[^-]/.test(arg) && /[rR]/.test(arg)),
    );
    if (recursive) {
      for (const arg of args) {
        if (arg.startsWith("-")) continue;
        const normalized = normalizeRmTarget(arg, options.home);
        if (normalized !== null) {
          return `recursive rm on a protected path ("${arg}") is denied`;
        }
      }
    }
  }
  if (SHELL_BINARIES.has(exe) && !options.allowShell) {
    return `shell interpreter "${exe}" requires shell.allow_shell: true`;
  }
  if (exe === "busybox" && !options.allowShell) {
    const sub = args[0] !== undefined ? path.basename(args[0]) : "";
    if (SHELL_BINARIES.has(sub) || sub === "rm" || sub === "dd" || sub.startsWith("mkfs")) {
      return "busybox subcommands that execute shell commands require shell.allow_shell: true";
    }
  }
  return null;
}

function skipWrappersToNext(tokens: string[]): string[] {
  const exe = path.basename(tokens[0] ?? "");
  const args = tokens.slice(1);
  const withValue = WRAPPER_OPTS_WITH_VALUE[exe] ?? new Set<string>();
  let i = 0;
  while (i < args.length) {
    const token = args[i] as string;
    if (token === "--") {
      i += 1;
      break;
    }
    if (token.startsWith("-") && token.length > 1) {
      if (withValue.has(token)) {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    break;
  }
  if (exe === "env") {
    while (i < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[i] as string)) i += 1;
  }
  if (exe === "timeout") i += 1;
  return args.slice(i);
}

/**
 * Check an argv-style token list against the command denylist, including simple
 * wrapper commands (env, nice, timeout, xargs, ...) that could hide a denied binary.
 */
export function checkCommandDenied(
  argv: readonly string[],
  options: { allowShell: boolean; home?: string },
): string | null {
  let current: readonly string[] = argv;
  for (let depth = 0; depth < 6 && current.length > 0; depth += 1) {
    const head = current[0] as string;
    const exe = path.basename(head);
    const args = current.slice(1);
    const denial = checkSingleCommand(exe, args, options);
    if (denial !== null) return denial;
    if (!WRAPPERS.has(exe)) break;
    if (
      exe === "env" &&
      args.some(
        (arg) => arg === "-S" || arg === "--split-string" || arg.startsWith("--split-string="),
      )
    ) {
      return 'env -S ("split string") is denied';
    }
    current = skipWrappersToNext([head, ...args]);
  }
  return null;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] as string;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

/** Split a shell command line into simple-command token lists (best effort, no full grammar). */
export function splitCommandSegments(command: string): string[][] {
  const normalized = command.replace(/[;&|()`\r\n<>]/g, "\n");
  const segments: string[][] = [];
  for (const raw of normalized.split("\n")) {
    const tokens = tokenizeSegment(raw);
    if (tokens.length > 0) segments.push(tokens);
  }
  return segments;
}

const SENSITIVE_COMMAND_PATTERNS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".config/muse-fedora",
  ".local/state/muse-fedora",
  ".local/share/muse-fedora",
  "/etc/shadow",
  "id_rsa",
  "id_ed25519",
  ".git-credentials",
  ".netrc",
  ".pgpass",
  ".env",
  ".mozilla",
  ".config/google-chrome",
  ".config/chromium",
  ".config/bravesoftware",
  ".config/microsoft-edge",
  ".config/vivaldi",
  ".config/opera",
  ".config/zen",
];

function expandShellToken(token: string, home: string): string {
  if (token === "~" || token.startsWith("~/")) return expandHomePath(token, home);
  if (token === "$HOME" || token.startsWith("$HOME/")) {
    return token === "$HOME" ? home : path.join(home, token.slice("$HOME/".length));
  }
  if (token === "${HOME}" || token.startsWith("${HOME}/")) {
    return token === "${HOME}" ? home : path.join(home, token.slice("${HOME}/".length));
  }
  return token;
}

const HARMLESS_DEVICE_TOKENS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

async function realpathNearest(absPath: string): Promise<string> {
  let current = absPath;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = await fs.promises.realpath(current);
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) return absPath;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

export interface ShellPathCheckOptions {
  cwd: string;
  allowedDirs: readonly string[];
  ctx: PathContext;
}

async function checkOneShellPath(
  rawToken: string,
  opts: ShellPathCheckOptions,
  realRoots: readonly string[],
): Promise<void> {
  if (rawToken === "" || HARMLESS_DEVICE_TOKENS.has(rawToken)) return;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawToken)) return; // URL
  const token = expandShellToken(rawToken, opts.ctx.home);
  const lexical = path.isAbsolute(token) ? path.resolve(token) : path.resolve(opts.cwd, token);
  const rejectSensitive = (): never => {
    throw new DaemonError("command_denied", `argument path touches a sensitive location: ${rawToken}`);
  };
  if (isSensitivePath(lexical, opts.ctx)) rejectSensitive();
  let real: string;
  try {
    real = await realpathNearest(lexical);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    throw new DaemonError(
      "command_denied",
      `argument path cannot be resolved (${code}): ${rawToken}`,
    );
  }
  if (isSensitivePath(real, opts.ctx)) rejectSensitive();
  if (!realRoots.some((root) => isWithin(root, real))) {
    throw new DaemonError(
      "command_denied",
      `argument path is outside allowed directories: ${rawToken}`,
    );
  }
}

function isPathLikeToken(token: string): boolean {
  if (token === "" || token.startsWith("-")) return false;
  if (token.includes("/") || token.startsWith("~") || token.startsWith(".")) return true;
  if (token === "$HOME" || token.startsWith("$HOME/") || token.startsWith("${HOME}")) return true;
  return /^[A-Za-z0-9._@+-]+\.[A-Za-z0-9_-]+$/.test(token);
}

/**
 * Verify that path-like arguments (and --option=value flag values) stay inside
 * the allowed roots and never point at sensitive locations, following symlinks
 * through the nearest existing ancestor.
 */
export async function checkShellArgPaths(
  args: readonly string[],
  opts: ShellPathCheckOptions,
): Promise<void> {
  const realRoots = canonicalAllowedRoots(opts.allowedDirs);
  for (const arg of args) {
    if (arg === "" || arg === "--") continue;
    let candidate: string | null = null;
    if (arg.startsWith("-")) {
      if (arg.includes("=")) {
        candidate = arg.slice(arg.indexOf("=") + 1);
      } else if (arg.includes("/") && !arg.includes("://")) {
        candidate = arg.slice(arg.indexOf("/"));
      }
      if (candidate === null) continue;
      if (!isPathLikeToken(candidate)) continue;
    } else {
      if (!isPathLikeToken(arg)) continue;
      candidate = arg;
    }
    await checkOneShellPath(candidate, opts, realRoots);
  }
}

const SENSITIVE_SHELL_FLAG_RE = /^(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)$/;

async function checkCommandSegments(
  segments: readonly string[][],
  options: { allowShell: boolean; home?: string },
  pathOpts: ShellPathCheckOptions,
): Promise<void> {
  for (const segment of segments) {
    let start = 0;
    while (start < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[start] as string)) {
      const value = (segment[start] as string).slice((segment[start] as string).indexOf("=") + 1);
      if (isPathLikeToken(value)) await checkOneShellPath(value, pathOpts, canonicalAllowedRoots(pathOpts.allowedDirs));
      start += 1;
    }
    const commandTokens = segment.slice(start);
    if (commandTokens.length === 0) continue;
    const denial = checkCommandDenied(commandTokens, options);
    if (denial !== null) throw new DaemonError("command_denied", denial);
    const exe = path.basename(commandTokens[0] as string);
    const rest = commandTokens.slice(1);
    if (exe === "rm") {
      const recursive = rest.some((arg) => SENSITIVE_SHELL_FLAG_RE.test(arg));
      if (recursive) {
        const realRoots = canonicalAllowedRoots(pathOpts.allowedDirs);
        for (const arg of rest) {
          if (arg.startsWith("-")) continue;
          const denialRm = checkCommandDenied(["rm", "-r", arg], {
            allowShell: options.allowShell,
            ...(options.home !== undefined ? { home: options.home } : {}),
          });
          if (denialRm !== null) throw new DaemonError("command_denied", denialRm);
          // A recursive rm target that resolves outside the allowed roots is denied too.
          const token = expandShellToken(arg, pathOpts.ctx.home);
          const lexical = path.isAbsolute(token) ? path.resolve(token) : path.resolve(pathOpts.cwd, token);
          if (isSensitivePath(lexical, pathOpts.ctx)) {
            throw new DaemonError("command_denied", `rm target touches a sensitive location: ${arg}`);
          }
          let real: string;
          try {
            real = await realpathNearest(lexical);
          } catch {
            throw new DaemonError("command_denied", `rm target cannot be resolved: ${arg}`);
          }
          if (!realRoots.some((root) => isWithin(root, real))) {
            throw new DaemonError(
              "command_denied",
              `recursive rm target is outside allowed directories: ${arg}`,
            );
          }
        }
      }
    }
    await checkShellArgPaths(rest, pathOpts);
  }
}

/** Denylist/sensitive scan for a command string run with /bin/sh -c (allow_shell). */
export async function checkCommandStringDenied(
  command: string,
  options: { allowShell: boolean; home?: string },
  pathOpts: ShellPathCheckOptions,
): Promise<void> {
  const lower = command.toLowerCase();
  for (const pattern of SENSITIVE_COMMAND_PATTERNS) {
    if (lower.includes(pattern)) {
      throw new DaemonError("command_denied", `command references a sensitive location (${pattern})`);
    }
  }
  const segments = splitCommandSegments(command);
  await checkCommandSegments(segments, options, pathOpts);
}
