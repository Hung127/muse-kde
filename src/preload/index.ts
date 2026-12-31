import { contextBridge, ipcRenderer } from "electron";

/**
 * window.museLocal — the ONLY bridge exposed to the Muse page.
 * Thin ipcRenderer.invoke wrappers; the daemon token never enters this
 * context. Sender-URL validation happens in the main process (ipc.ts).
 * This file must stay self-contained (sandboxed preloads may only require
 * electron + a few builtin modules), so it imports nothing else.
 */
const api = {
  health: (): Promise<unknown> => ipcRenderer.invoke("muse-local:health"),
  run: (argv: unknown, opts?: unknown): Promise<unknown> =>
    ipcRenderer.invoke("muse-local:run", argv, opts ?? {}),
  readFile: (filePath: string): Promise<unknown> => ipcRenderer.invoke("muse-local:readFile", filePath),
  writeFile: (filePath: string, content: string, opts?: unknown): Promise<unknown> =>
    ipcRenderer.invoke("muse-local:writeFile", filePath, content, opts ?? {}),
  listDir: (filePath: string): Promise<unknown> => ipcRenderer.invoke("muse-local:listDir", filePath),
  screenshot: (mode?: string): Promise<unknown> => ipcRenderer.invoke("muse-local:screenshot", mode ?? "full"),
  notify: (title: string, body: string, urgency?: string): Promise<unknown> =>
    ipcRenderer.invoke("muse-local:notify", title, body, urgency),
  listWindows: (): Promise<unknown> => ipcRenderer.invoke("muse-local:listWindows"),
  activateWindow: (id: string): Promise<unknown> => ipcRenderer.invoke("muse-local:activateWindow", id),
  moveWindow: (id: string, x: number, y: number): Promise<unknown> =>
    ipcRenderer.invoke("muse-local:moveWindow", id, x, y),
  resizeWindow: (id: string, width: number, height: number): Promise<unknown> =>
    ipcRenderer.invoke("muse-local:resizeWindow", id, width, height),
  closeWindow: (id: string): Promise<unknown> => ipcRenderer.invoke("muse-local:closeWindow", id),
  click: (x: number, y: number, opts?: unknown): Promise<unknown> =>
    ipcRenderer.invoke("muse-local:click", x, y, opts ?? {}),
  type: (text: string): Promise<unknown> => ipcRenderer.invoke("muse-local:type", text),
  key: (keys: string[]): Promise<unknown> => ipcRenderer.invoke("muse-local:key", keys),
  scroll: (x: number, y: number, dx: number, dy: number): Promise<unknown> =>
    ipcRenderer.invoke("muse-local:scroll", x, y, dx, dy),
};

contextBridge.exposeInMainWorld("museLocal", api);
