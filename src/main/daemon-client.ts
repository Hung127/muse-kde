import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { ApiResponse } from "../shared/types.js";

const DAEMON_HOST = "127.0.0.1";
const DAEMON_PORT = 8765;

export const DAEMON_BASE_URL = `http://${DAEMON_HOST}:${DAEMON_PORT}`;

function configDir(): string {
  const base = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return path.join(base, "muse-fedora");
}

function readToken(): string | null {
  try {
    const token = fs.readFileSync(path.join(configDir(), "token"), "utf8").trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

export interface DaemonHealth {
  online: boolean;
  version?: string;
}

/** Ask the local daemon for its health. Any failure means "offline". */
export function checkDaemonHealth(timeoutMs = 1000): Promise<DaemonHealth> {
  return new Promise((resolve) => {
    const token = readToken();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token !== null) {
      headers.Authorization = `Bearer ${token}`;
    }

    const req = http.request(
      {
        host: DAEMON_HOST,
        port: DAEMON_PORT,
        path: "/health",
        method: "POST",
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 64 * 1024) {
            req.destroy();
          }
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            resolve({ online: false });
            return;
          }
          try {
            const parsed = JSON.parse(body) as {
              ok?: unknown;
              result?: { version?: unknown };
            };
            if (parsed.ok === true && typeof parsed.result?.version === "string") {
              resolve({ online: true, version: parsed.result.version });
            } else {
              resolve({ online: false });
            }
          } catch {
            resolve({ online: false });
          }
        });
      },
    );

    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ online: false }));
    req.end();
  });
}

/**
 * Call a daemon endpoint with the bearer token (held only in the main
 * process). Resolves with the endpoint's `result`; rejects with the
 * daemon's error message, or a clear "daemon unreachable" message.
 */
export function callDaemon<T>(
  endpoint: string,
  body: unknown,
  timeoutMs = 30_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const token = readToken();
    if (token === null) {
      reject(new Error("daemon token not found (is the daemon installed?)"));
      return;
    }
    const payload = JSON.stringify(body ?? {});
    const req = http.request(
      {
        host: DAEMON_HOST,
        port: DAEMON_PORT,
        path: endpoint,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "Content-Length": Buffer.byteLength(payload, "utf8"),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > 64 * 1024 * 1024) {
            req.destroy(new Error("daemon response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: ApiResponse<T>;
          try {
            parsed = JSON.parse(text) as ApiResponse<T>;
          } catch {
            reject(new Error(`daemon returned a malformed response (HTTP ${res.statusCode ?? "?"})`));
            return;
          }
          if (parsed.ok === true) {
            resolve(parsed.result);
          } else {
            reject(new Error(`${parsed.code}: ${parsed.error}`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("daemon request timed out")));
    req.on("error", (error) => {
      const message = error.message ?? "";
      if (/timed out|timeout/i.test(message)) {
        reject(new Error("daemon request timed out"));
      } else if (
        (error as NodeJS.ErrnoException).code === "ECONNREFUSED" ||
        /ECONNREFUSED|connect/.test(message)
      ) {
        reject(
          new Error(
            "machine-control daemon is unreachable (is muse-daemon running? systemctl --user start muse-daemon)",
          ),
        );
      } else {
        reject(error);
      }
    });
    req.end(payload);
  });
}

/** Kill switch: stop the per-user systemd unit. */
export function stopDaemon(): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(
      "systemctl",
      ["--user", "stop", "muse-daemon"],
      { timeout: 5000 },
      (error, _stdout, stderr) => {
        if (error) {
          resolve({ ok: false, error: stderr.trim() || error.message });
          return;
        }
        resolve({ ok: true });
      },
    );
  });
}
