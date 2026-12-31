import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { PhoneFilesApi, TransferProgress } from "../shared/files";

const api: PhoneFilesApi = {
  device: () => ipcRenderer.invoke("files:device"),
  list: path => ipcRenderer.invoke("files:list", path),
  upload: async (path, files) => {
    const sources = files.map(file => webUtils.getPathForFile(file));
    if (sources.length === 0 || sources.some(item => !item)) throw new Error("请拖入电脑磁盘上的文件或文件夹");
    return ipcRenderer.invoke("files:upload", path, sources);
  },
  save: paths => ipcRenderer.invoke("files:save", paths),
  openFolder: () => ipcRenderer.invoke("files:open-folder"),
  onProgress: callback => {
    const listener = (_event: Electron.IpcRendererEvent, progress: TransferProgress) => callback(progress);
    ipcRenderer.on("files:progress", listener);
    return () => ipcRenderer.removeListener("files:progress", listener);
  }
};
contextBridge.exposeInMainWorld("phoneFiles", api);
