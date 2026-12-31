import { BrowserWindow, dialog, ipcMain, screen, type WebContents } from "electron";
import { join } from "node:path";
import { parseDeviceKey } from "../shared/types";
import type { TransferProgress } from "../shared/files";
import { AdbClient } from "./adb";
import { AndroidFiles } from "./androidFiles";
import { FileTransfer } from "./fileTransfer";
import { openSavedFolder } from "./openSavedFolder";

interface Session {
  win: BrowserWindow;
  label: string;
  adbPath: string;
  serial: string;
  files: AndroidFiles;
  transfer: FileTransfer;
  savedDirectory?: string;
}

/** The isolated files preload cannot select a device, send phone input or install an APK. */
export class FileWindows {
  private readonly sessions = new Map<WebContents, Session>();

  constructor(private readonly getAdbPath: () => string | null | undefined) {
    ipcMain.handle("files:device", event => this.get(event.sender).label);
    ipcMain.handle("files:list", (event, path: string) => this.get(event.sender).files.list(path));
    ipcMain.handle("files:upload", (event, path: string, local: string[]) => {
      const { transfer, files } = this.get(event.sender);
      return transfer.run(signal => files.upload(path, local, this.progress(event.sender), signal));
    });
    ipcMain.handle("files:open-folder", event => openSavedFolder(this.get(event.sender).savedDirectory));
    ipcMain.handle("files:save", (event, paths: string[]) => {
      const session = this.get(event.sender);
      const { transfer, files, win } = session;
      return transfer.run(async signal => {
        const choice = await dialog.showOpenDialog(win, {
          title: "选择保存到电脑的文件夹", buttonLabel: "保存到此处",
          properties: ["openDirectory", "createDirectory"]
        });
        const directory = choice.filePaths[0];
        if (choice.canceled || !directory) return null;
        const progress = this.progress(event.sender);
        progress({ name: "正在读取所选文件", completed: 0, total: paths.length });
        const { completed, errors } = await files.download(paths, directory, progress, signal);
        if (completed) session.savedDirectory = directory;
        return { completed, errors, directory };
      });
    });
  }

  private get(sender: WebContents): Session {
    const session = this.sessions.get(sender);
    if (!session || session.win.isDestroyed()) throw new Error("文件窗口不可用");
    return session;
  }

  private progress(sender: WebContents) {
    return (p: TransferProgress) => {
      if (!sender.isDestroyed()) sender.send("files:progress", p);
    };
  }

  async open(key: unknown, owner: WebContents): Promise<void> {
    if (typeof key !== "string" || !key.startsWith("adb:")) throw new Error("请选择 Android USB 设备");
    const { serial } = parseDeviceKey(key);
    const adbPath = this.getAdbPath();
    if (!adbPath) throw new Error("请先配置 Android 投屏工具");
    const devices = await new AdbClient(adbPath).listDevices();
    const target = devices.find(d => d.serial === serial && d.transport === "USB");
    if (target?.state !== "ready") throw new Error("请检查手机连接和 USB 调试授权");
    if (owner.isDestroyed()) return;
    const existing = [...this.sessions.values()].find(item => item.serial === serial && item.adbPath === adbPath);
    if (existing) {
      if (existing.win.isMinimized()) existing.win.restore();
      existing.win.show();
      return;
    }
    const bounds = BrowserWindow.fromWebContents(owner)!.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    const width = Math.min(820, area.width), height = Math.min(610, area.height);
    const right = bounds.x + bounds.width + 10;
    const x = right + width <= area.x + area.width ? right
      : bounds.x - width - 10 >= area.x ? bounds.x - width - 10 : area.x + area.width - width;
    const win = new BrowserWindow({
      x: Math.max(area.x, x), y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
      width, height, minWidth: 450, minHeight: 340, show: false,
      title: "手机文件", backgroundColor: "#10151e", autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, "../preload/files.cjs"),
        contextIsolation: true, sandbox: true, nodeIntegration: false
      }
    });
    win.removeMenu();
    const contents = win.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", event => event.preventDefault());
    const files = new AndroidFiles(adbPath, serial);
    const transfer = new FileTransfer();
    this.sessions.set(contents, { win, files, transfer, adbPath, serial, label: target.label });
    let closing = false;
    win.on("close", event => {
      if (!transfer.pending) return;
      event.preventDefault();
      if (closing) return;
      closing = true;
      win.setTitle("手机文件 · 传输结束后关闭");
      const close = () => { if (!win.isDestroyed()) win.close(); };
      void transfer.pending.then(close, close);
    });
    win.on("closed", () => {
      transfer.dispose();
      this.sessions.delete(contents);
    });
    try {
      await win.loadFile(join(__dirname, "../renderer/files.html"));
      if (!win.isDestroyed()) win.show();
    } catch {
      if (!win.isDestroyed()) win.destroy();
      throw new Error("无法打开手机文件窗口");
    }
  }

  dispose(): void {
    for (const { win } of this.sessions.values()) win.close();
  }
}
