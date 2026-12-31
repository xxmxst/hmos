import { execFile } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, utimes } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { DownloadEntry, DownloadResult, TransferProgress } from "../shared/files";

const execute = promisify(execFile);

interface DownloadOptions {
  signal: AbortSignal;
  progress(p: TransferProgress): void;
  pull(entry: DownloadEntry, temporary: string): Promise<void>;
  allocateName(entry: { name: string; directory: boolean }, used: Set<string>): string;
  disconnected(error: unknown): boolean;
}

async function checkFolder(folder: string): Promise<void> {
  if (!(await lstat(folder)).isDirectory() || relative(folder, await realpath(folder)) !== "")
    throw new Error("请选择电脑上的普通文件夹，不支持目录链接");
}

async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// NTFS 硬链接能原子地保留同名文件。FAT/exFAT 不支持硬链接时，
// 使用 File.Move 的不覆盖重载在同卷改名，避免 fs.rename 覆盖并发出现的文件。
async function publishFile(source: string, path: string, signal: AbortSignal) {
  try { await link(source, path); return; }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (process.platform !== "win32" || !["EPERM", "ENOTSUP", "ENOSYS", "EINVAL", "EACCES", "UNKNOWN"].includes(code ?? "")) throw error;
  }
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      "try { [IO.File]::Move($env:HM_MOVE_FROM, $env:HM_MOVE_TO) } catch [IO.PathTooLongException] { exit 3 } catch { exit 1 }"
    ], {
      env: { ...process.env, HM_MOVE_FROM: source, HM_MOVE_TO: path },
      windowsHide: true, timeout: 30_000, signal
    });
  } catch (error) {
    signal.throwIfAborted();
    const { code } = error as { code?: number | string };
    if (code === 3) throw new Error("路径过长，请选择更短的保存目录");
    if (code === "ENOENT") throw new Error("系统缺少 Windows PowerShell，请选择 NTFS 磁盘保存");
    throw new Error("无法完成文件改名，请检查保存目录权限或改选 NTFS 磁盘");
  }
}

async function pullFile(entry: DownloadEntry, temp: string, options: DownloadOptions, report: (size: number) => void) {
  let active = true;
  const timer = entry.size < 4 * 1024 * 1024 ? undefined : setInterval(() => {
    void lstat(temp).then(stat => {
      if (active) report(Math.min(entry.size, stat.size));
    }, () => {});
  }, 400);
  try {
    await options.pull(entry, temp);
    options.signal.throwIfAborted();
    const stat = await lstat(temp);
    if (!stat.isFile() || stat.size !== entry.size) throw new Error("文件大小与手机不符，请刷新后重试");
    if (entry.modified > 0) await utimes(temp, new Date(), new Date(entry.modified)).catch(() => {});
  } finally {
    active = false;
    clearInterval(timer);
  }
}

/** 直接下载到用户所选目录所在卷。每个顶层项目独立校验，完成后才显示为最终名称。 */
export async function saveDownload(directory: string, entries: DownloadEntry[], options: DownloadOptions): Promise<DownloadResult> {
  const { signal, progress, allocateName } = options;
  if (typeof directory !== "string" || !isAbsolute(directory) || directory.includes("\0") || /^\\\\[?.]\\/.test(directory))
    throw new Error("保存目录无效");
  const root = resolve(directory);
  await checkFolder(root);
  const used = new Set((await readdir(root)).map(name => name.normalize("NFC").toUpperCase()));
  const groups = new Map<string, DownloadEntry[]>();
  let bytes = 0, totalBytes = 0;
  for (const entry of entries) {
    const parts = entry.relative.split("\\");
    if (parts.some(p => !p || p === "." || p === ".." || /[/:\\\0]/.test(p))) throw new Error("文件名无效");
    const rootName = parts[0]!;
    if (!groups.has(rootName)) groups.set(rootName, []);
    groups.get(rootName)!.push(entry);
    totalBytes += entry.size;
  }
  const result: DownloadResult = { completed: 0, errors: [] };
  const total = groups.size;
  let offline: string | undefined;
  for (const [name, group] of groups) {
    signal.throwIfAborted();
    if (offline) { result.errors.push(name + "：" + offline); continue; }
    const first = group[0]!;
    let current = name;
    let staging: string | undefined;
    const report = (offset: number) => progress({ name: current, completed: result.completed, total, bytes: bytes + offset, totalBytes });
    try {
      await checkFolder(root);
      staging = await mkdtemp(join(root, ".hm-download-"));
      const item = join(staging, "item");
      // adb 只接触短临时路径，子目录深度与文件名不会影响 adb pull。
      const temp = join(staging, "part");
      for (const entry of group) {
        signal.throwIfAborted();
        current = entry.relative;
        report(0);
        const path = join(item, ...entry.relative.split("\\").slice(1));
        if (entry.directory) await mkdir(path);
        else {
          await pullFile(entry, temp, options, report);
          await rename(temp, path);
          bytes += entry.size;
        }
      }
      await checkFolder(root);
      for (;;) {
        signal.throwIfAborted();
        const candidate = join(root, allocateName({ name, directory: first.directory }, used));
        if (await exists(candidate)) continue;
        try {
          if (first.directory) await rename(item, candidate);
          else await publishFile(item, candidate, signal);
        } catch (error) {
          if (await exists(candidate)) continue;
          throw error;
        }
        result.completed++;
        report(0);
        break;
      }
    } catch (error) {
      signal.throwIfAborted();
      const failure = error as NodeJS.ErrnoException;
      const message = failure.code === "ENOSPC" ? "电脑可用空间不足" : failure.code === "ENAMETOOLONG"
        ? "路径过长，请选择更短的保存目录" : failure.code ? "无法写入电脑目录，请检查路径和权限" : failure.message;
      result.errors.push(current + "：" + message);
      if (options.disconnected(error)) offline = message;
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return result;
}
