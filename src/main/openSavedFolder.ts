import { shell } from "electron";
import { stat } from "node:fs/promises";

/** Only open directories recorded by successful saves in the main process. */
export async function openSavedFolder(directory?: string): Promise<void> {
  if (!directory) throw new Error("还没有可打开的保存目录");
  const info = await stat(directory).catch(() => null);
  if (!info?.isDirectory()) throw new Error("保存目录已移动或不可访问");
  if (await shell.openPath(directory)) throw new Error("无法打开保存目录，请在资源管理器中查看");
}
