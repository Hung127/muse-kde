import { ipcMain, type IpcMainInvokeEvent } from "electron";
import type {
  HealthResult,
  InputResult,
  NotifyResult,
  ScreenshotResult,
  ShellRunResult,
  WindowsActionResult,
  WindowsListResult,
  FilesListResult,
  FilesReadResult,
  FilesWriteResult,
} from "../shared/types.js";
import { callDaemon } from "./daemon-client.js";
import { isAllowedIpcSenderUrl } from "./url-guard.js";

/**
 * IPC bridge between the sandboxed Muse page (via preload's
 * window.museLocal) and the daemon. The token never leaves the main
 * process. Every handler first validates that the sending frame really is
 * on https://muse.ai — the Meta auth bootstrap hosts allowed for top-level
 * navigation get NO bridge access.
 */

function assertSender(event: IpcMainInvokeEvent, channel: string): void {
  const url = event.senderFrame?.url ?? "";
  if (!isAllowedIpcSenderUrl(url)) {
    throw new Error(`museLocal: refusing ${channel} from non-muse.ai sender (${url || "unknown"})`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, channel: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${channel}: argument must be an object`);
  return value;
}

function expectString(value: unknown, channel: string, field: string): string {
  if (typeof value !== "string") throw new Error(`${channel}: "${field}" must be a string`);
  return value;
}

function optionalString(
  obj: Record<string, unknown>,
  field: string,
  channel: string,
): string | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${channel}: "${field}" must be a string`);
  return value;
}

function expectFiniteNumber(value: unknown, channel: string, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${channel}: "${field}" must be a number`);
  }
  return value;
}

const health = async (event: IpcMainInvokeEvent): Promise<HealthResult> => {
  assertSender(event, "muse-local:health");
  return callDaemon<HealthResult>("/health", {}, 5_000);
};

export function registerIpcHandlers(): void {
  ipcMain.handle("muse-local:health", health);

  ipcMain.handle("muse-local:run", (event, argv: unknown, opts: unknown) => {
    assertSender(event, "muse-local:run");
    const options = opts === undefined ? {} : expectRecord(opts, "muse-local:run");
    const body: Record<string, unknown> = {};
    if (argv !== undefined) {
      if (!Array.isArray(argv) || argv.some((a) => typeof a !== "string")) {
        throw new Error('muse-local:run: "argv" must be an array of strings (or use opts.command)');
      }
      body.argv = argv;
    }
    const command = optionalString(options, "command", "muse-local:run");
    if (command !== undefined) body.command = command;
    const cwd = optionalString(options, "cwd", "muse-local:run");
    if (cwd !== undefined) body.cwd = cwd;
    if (options.timeout_seconds !== undefined) {
      body.timeout_seconds = expectFiniteNumber(options.timeout_seconds, "muse-local:run", "timeout_seconds");
    }
    return callDaemon<ShellRunResult>("/shell/run", body);
  });

  ipcMain.handle("muse-local:readFile", (event, filePath: unknown) => {
    assertSender(event, "muse-local:readFile");
    return callDaemon<FilesReadResult>("/files/read", { path: expectString(filePath, "muse-local:readFile", "path") });
  });

  ipcMain.handle("muse-local:writeFile", (event, filePath: unknown, content: unknown, opts: unknown) => {
    assertSender(event, "muse-local:writeFile");
    const options = opts === undefined ? {} : expectRecord(opts, "muse-local:writeFile");
    const body: Record<string, unknown> = {
      path: expectString(filePath, "muse-local:writeFile", "path"),
      content: expectString(content, "muse-local:writeFile", "content"),
    };
    if (options.overwrite !== undefined) {
      if (typeof options.overwrite !== "boolean") {
        throw new Error('muse-local:writeFile: "overwrite" must be a boolean');
      }
      body.overwrite = options.overwrite;
    }
    return callDaemon<FilesWriteResult>("/files/write", body);
  });

  ipcMain.handle("muse-local:listDir", (event, filePath: unknown) => {
    assertSender(event, "muse-local:listDir");
    return callDaemon<FilesListResult>("/files/list", { path: expectString(filePath, "muse-local:listDir", "path") });
  });

  ipcMain.handle("muse-local:screenshot", (event, mode: unknown) => {
    assertSender(event, "muse-local:screenshot");
    const m = mode === undefined ? "full" : expectString(mode, "muse-local:screenshot", "mode");
    return callDaemon<ScreenshotResult>("/screenshot", { mode: m }, 180_000);
  });

  ipcMain.handle("muse-local:notify", (event, title: unknown, bodyText: unknown, urgency: unknown) => {
    assertSender(event, "muse-local:notify");
    const body: Record<string, unknown> = {
      title: expectString(title, "muse-local:notify", "title"),
      body: expectString(bodyText, "muse-local:notify", "body"),
    };
    if (urgency !== undefined) body.urgency = urgency;
    return callDaemon<NotifyResult>("/notify", body);
  });

  ipcMain.handle("muse-local:listWindows", (event) => {
    assertSender(event, "muse-local:listWindows");
    return callDaemon<WindowsListResult>("/windows/list", {});
  });

  ipcMain.handle("muse-local:activateWindow", (event, windowId: unknown) => {
    assertSender(event, "muse-local:activateWindow");
    return callDaemon<WindowsActionResult>("/windows/activate", {
      window_id: expectString(windowId, "muse-local:activateWindow", "window_id"),
    });
  });

  ipcMain.handle("muse-local:moveWindow", (event, windowId: unknown, x: unknown, y: unknown) => {
    assertSender(event, "muse-local:moveWindow");
    return callDaemon<WindowsActionResult>("/windows/move", {
      window_id: expectString(windowId, "muse-local:moveWindow", "window_id"),
      x: expectFiniteNumber(x, "muse-local:moveWindow", "x"),
      y: expectFiniteNumber(y, "muse-local:moveWindow", "y"),
    });
  });

  ipcMain.handle("muse-local:resizeWindow", (event, windowId: unknown, width: unknown, height: unknown) => {
    assertSender(event, "muse-local:resizeWindow");
    return callDaemon<WindowsActionResult>("/windows/resize", {
      window_id: expectString(windowId, "muse-local:resizeWindow", "window_id"),
      width: expectFiniteNumber(width, "muse-local:resizeWindow", "width"),
      height: expectFiniteNumber(height, "muse-local:resizeWindow", "height"),
    });
  });

  ipcMain.handle("muse-local:closeWindow", (event, windowId: unknown) => {
    assertSender(event, "muse-local:closeWindow");
    return callDaemon<WindowsActionResult>("/windows/close", {
      window_id: expectString(windowId, "muse-local:closeWindow", "window_id"),
    });
  });

  ipcMain.handle("muse-local:click", (event, x: unknown, y: unknown, opts: unknown) => {
    assertSender(event, "muse-local:click");
    const options = opts === undefined ? {} : expectRecord(opts, "muse-local:click");
    const body: Record<string, unknown> = {
      x: expectFiniteNumber(x, "muse-local:click", "x"),
      y: expectFiniteNumber(y, "muse-local:click", "y"),
    };
    const button = optionalString(options, "button", "muse-local:click");
    if (button !== undefined) body.button = button;
    if (options.double !== undefined) body.double = options.double;
    return callDaemon<InputResult>("/input/click", body);
  });

  ipcMain.handle("muse-local:type", (event, text: unknown) => {
    assertSender(event, "muse-local:type");
    return callDaemon<InputResult>("/input/type", { text: expectString(text, "muse-local:type", "text") }, 180_000);
  });

  ipcMain.handle("muse-local:key", (event, keys: unknown) => {
    assertSender(event, "muse-local:key");
    if (!Array.isArray(keys) || keys.some((k) => typeof k !== "string")) {
      throw new Error('muse-local:key: "keys" must be an array of strings');
    }
    return callDaemon<InputResult>("/input/key", { keys });
  });

  ipcMain.handle("muse-local:scroll", (event, x: unknown, y: unknown, dx: unknown, dy: unknown) => {
    assertSender(event, "muse-local:scroll");
    return callDaemon<InputResult>("/input/scroll", {
      x: expectFiniteNumber(x, "muse-local:scroll", "x"),
      y: expectFiniteNumber(y, "muse-local:scroll", "y"),
      dx: expectFiniteNumber(dx, "muse-local:scroll", "dx"),
      dy: expectFiniteNumber(dy, "muse-local:scroll", "dy"),
    });
  });
}
