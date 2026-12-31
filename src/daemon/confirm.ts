import { execFile } from "node:child_process";
import type { ConfirmationOutcome } from "./errors.js";

export type ConfirmFn = (message: string, title?: string) => Promise<ConfirmationOutcome>;

/** Ask for confirmation, treating any failure in the dialog itself as "unavailable". */
export async function requestConfirmation(
  confirm: ConfirmFn,
  message: string,
  title?: string,
): Promise<ConfirmationOutcome> {
  try {
    return await confirm(message, title);
  } catch (error) {
    console.warn(`[muse-daemon] confirmation dialog failed: ${String(error)}`);
    return "unavailable";
  }
}

export function kdialogConfirm(
  message: string,
  title = "Muse daemon confirmation",
): Promise<ConfirmationOutcome> {
  return new Promise((resolve) => {
    const text = message.length > 1500 ? `${message.slice(0, 1500)}\n...[truncated]` : message;
    execFile(
      "kdialog",
      ["--title", title, "--yesno", text],
      { timeout: 300_000, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve("approved");
          return;
        }
        const code: unknown = (error as { code?: unknown }).code;
        if (code === 1) {
          resolve("declined");
          return;
        }
        console.warn(
          `[muse-daemon] confirmation dialog unavailable: ${(stderr ?? "").trim() || error.message}`,
        );
        resolve("unavailable");
      },
    );
  });
}
