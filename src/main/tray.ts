import { Menu, Tray, nativeImage } from "electron";

export interface TrayHandlers {
  toggleWindow: () => void;
  stopDaemon: () => void;
  openAuditLog: () => void;
  quit: () => void;
}

export interface TrayState {
  windowVisible: boolean;
  daemonStatusLabel: string;
}

export interface TrayController {
  update: (state: TrayState) => void;
  destroy: () => void;
}

/** Create the system tray icon and rebuild its menu from the latest state. */
export function createTray(iconPath: string, handlers: TrayHandlers): TrayController {
  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    console.warn(`[muse] tray icon missing or unreadable: ${iconPath}`);
  }

  const tray = new Tray(icon);
  tray.setToolTip("Muse");
  tray.on("click", handlers.toggleWindow);

  return {
    update(state: TrayState): void {
      const menu = Menu.buildFromTemplate([
        {
          label: state.windowVisible ? "Hide Muse" : "Show Muse",
          click: handlers.toggleWindow,
        },
        { type: "separator" },
        { label: `Daemon: ${state.daemonStatusLabel}`, enabled: false },
        { label: "Stop daemon", click: handlers.stopDaemon },
        { label: "Open audit log", click: handlers.openAuditLog },
        { type: "separator" },
        { label: "Quit", click: handlers.quit },
      ]);
      tray.setContextMenu(menu);
    },
    destroy(): void {
      tray.destroy();
    },
  };
}
