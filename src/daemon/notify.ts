import { execFile } from "node:child_process";
import type { NotifyResult, Policy } from "../shared/types.js";
import { DaemonError } from "./errors.js";

const URGENCIES = new Set(["low", "normal", "critical"]);

function parseNotifyRequest(request: unknown): {
  title: string;
  body: string;
  urgency: "low" | "normal" | "critical";
} {
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    throw new DaemonError("invalid_request", "notify: request body must be a JSON object");
  }
  const obj = request as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "title" && key !== "body" && key !== "urgency") {
      throw new DaemonError("invalid_request", `notify: unknown field "${key}"`);
    }
  }
  const { title, body, urgency } = obj;
  if (typeof title !== "string" || title.trim() === "") {
    throw new DaemonError("invalid_request", 'notify: "title" must be a non-empty string');
  }
  if (title.length > 200) {
    throw new DaemonError("invalid_request", 'notify: "title" must be at most 200 characters');
  }
  if (/[\u0000-\u001f\u007f]/.test(title)) {
    throw new DaemonError("invalid_request", 'notify: "title" must not contain control characters');
  }
  if (typeof body !== "string" || body.trim() === "") {
    throw new DaemonError("invalid_request", 'notify: "body" must be a non-empty string');
  }
  if (body.length > 4000) {
    throw new DaemonError("invalid_request", 'notify: "body" must be at most 4000 characters');
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) {
    throw new DaemonError("invalid_request", 'notify: "body" must not contain control characters');
  }
  let normalizedUrgency: "low" | "normal" | "critical" = "normal";
  if (urgency !== undefined) {
    if (typeof urgency !== "string" || !URGENCIES.has(urgency)) {
      throw new DaemonError("invalid_request", 'notify: "urgency" must be "low", "normal", or "critical"');
    }
    normalizedUrgency = urgency as "low" | "normal" | "critical";
  }
  return { title, body, urgency: normalizedUrgency };
}

export function sendNotification(policy: Policy, request: unknown): Promise<NotifyResult> {
  if (!policy.notifications.enabled) {
    return Promise.reject(new DaemonError("policy_denied", "notifications are disabled in policy"));
  }
  let parsed: { title: string; body: string; urgency: "low" | "normal" | "critical" };
  try {
    parsed = parseNotifyRequest(request);
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  return new Promise<NotifyResult>((resolve, reject) => {
    execFile(
      "notify-send",
      ["--app-name", "Muse", "--urgency", parsed.urgency, "--", parsed.title, parsed.body],
      { timeout: 10_000, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          const detail =
            code === "ENOENT"
              ? "notify-send is not installed"
              : (stderr ?? "").trim().slice(0, 200) || error.message;
          reject(
            new DaemonError("exec_failed", `notify-send failed: ${detail}`, {
              denied: false,
              httpStatus: 500,
            }),
          );
          return;
        }
        resolve({ delivered: true });
      },
    );
  });
}
