import * as fs from "node:fs";
import * as path from "node:path";
import type { ConfirmationState } from "./errors.js";

export const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024;

export type AuditDecision = "allowed" | "denied";

export interface AuditEntryInput {
  action: string;
  params?: unknown;
  decision: AuditDecision;
  confirmation?: ConfirmationState;
  result: string;
  duration_ms?: number;
}

export interface AuditEntry extends AuditEntryInput {
  timestamp: string;
  params: unknown;
  confirmation: ConfirmationState;
}

const SENSITIVE_KEY_RE = /(token|password|passwd|secret|authorization|cookie|api[_-]?key|credential)/i;

function redactString(value: string, secrets: string[]): string {
  let out = value;
  for (const secret of secrets) {
    if (secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(password|passwd|token|secret|api[_-]?key)\b(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
      "$1$2[REDACTED]",
    );
  if (out.length > 500) {
    out = `${out.slice(0, 500)}...[truncated ${out.length - 500} chars]`;
  }
  return out;
}

export function redactValue(
  value: unknown,
  key?: string,
  depth = 0,
  secrets: string[] = [],
): unknown {
  if (key !== undefined) {
    if (key === "content" || key === "file_content") {
      return typeof value === "string"
        ? `[content omitted: ${Buffer.byteLength(value, "utf8")} bytes]`
        : "[REDACTED]";
    }
    if (SENSITIVE_KEY_RE.test(key)) {
      return "[REDACTED]";
    }
  }
  if (depth > 5) {
    return "[depth limit]";
  }
  if (typeof value === "string") {
    return redactString(value, secrets);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 200).map((item) => redactValue(item, undefined, depth + 1, secrets));
    if (value.length > 200) {
      items.push(`...[truncated ${value.length - 200} items]`);
    }
    return items;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
      out[entryKey] = redactValue(entryValue, entryKey, depth + 1, secrets);
    }
    return out;
  }
  return String(value);
}

export interface AuditLogOptions {
  maxBytes?: number;
  secrets?: string[];
}

export class AuditLog {
  readonly filePath: string;
  private readonly maxBytes: number;
  private readonly secrets: string[];
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string, options: AuditLogOptions = {}) {
    this.filePath = filePath;
    this.maxBytes = options.maxBytes ?? AUDIT_ROTATE_BYTES;
    this.secrets = options.secrets ?? [];
  }

  write(input: AuditEntryInput): Promise<void> {
    const entry: AuditEntry = {
      timestamp: new Date().toISOString(),
      action: input.action,
      params: redactValue(input.params ?? {}, undefined, 0, this.secrets),
      decision: input.decision,
      confirmation: input.confirmation ?? "not_required",
      result: redactString(input.result, this.secrets),
      ...(input.duration_ms !== undefined ? { duration_ms: input.duration_ms } : {}),
    };
    const line = `${JSON.stringify(entry)}\n`;
    this.queue = this.queue
      .then(() => this.append(line))
      .catch((error: unknown) => {
        console.error(`[muse-daemon] audit log write failed: ${String(error)}`);
      });
    return this.queue;
  }

  flush(): Promise<void> {
    return this.queue;
  }

  private async append(line: string): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await fs.promises.chmod(dir, 0o700);
    } catch {
      // Best effort: the directory may live on a filesystem without chmod.
    }
    let size = 0;
    try {
      size = (await fs.promises.stat(this.filePath)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (size > 0 && size + lineBytes > this.maxBytes) {
      const rotated = `${this.filePath}.1`;
      await fs.promises.rm(rotated, { force: true });
      await fs.promises.rename(this.filePath, rotated);
      try {
        await fs.promises.chmod(rotated, 0o600);
      } catch {
        // Best effort.
      }
      size = 0;
    }
    await fs.promises.appendFile(this.filePath, line, { encoding: "utf8", mode: 0o600 });
    try {
      await fs.promises.chmod(this.filePath, 0o600);
    } catch {
      // Best effort.
    }
    void size;
  }
}
