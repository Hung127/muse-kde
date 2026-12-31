import { execFile } from "node:child_process";

export {
  callDaemon,
  checkDaemonHealth,
  DAEMON_BASE_URL,
  type DaemonHealth,
} from "../shared/daemon-client.js";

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
