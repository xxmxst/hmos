import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { basename, isAbsolute, join, posix } from "node:path";
import { promisify } from "node:util";
import type { DownloadEntry, DownloadResult, PhoneEntry, TransferProgress, UploadResult } from "../shared/files";
import { saveDownload } from "./saveDownload";
import { validateAdbSerial } from "./adb";

const execute = promisify(execFile);
const root = "/sdcard";
const maxDownloadEntries = 100_000;
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function checkName(name: string): void {
  if (!name || name === "." || name === ".." || /[\/\0]/.test(name) || Buffer.from(name).toString() !== name)
    throw new Error("文件名无效，请刷新后重试");
  if (Buffer.byteLength(name) > 255) throw new Error("文件名过长，请缩短名称后重试");
}

function checkPath(path: string): void {
  if (path === root) return;
  if (typeof path !== "string" || !path.startsWith(root + "/")) throw new Error("只支持手机共享存储目录");
  if (Buffer.byteLength(path) >= 4096) throw new Error("手机文件路径过长");
  path.slice(root.length + 1).split("/").forEach(checkName);
}

// /sdcard 本身是系统链接。其余层级用相对名称逐级检查，拒绝越过共享存储的链接。
function enterDirectory(path: string): string {
  checkPath(path);
  const parts = path.split("/").slice(2);
  if (!parts.length) parts.push(".");
  return `cd -P ${root} || exit 41
for part in ${parts.map((part) => shellQuote("./" + part)).join(" ")}; do
  [ ! -L "$part" ] || exit 42
  cd -P "$part" || exit 41
done
[ -r . ] && [ -x . ] || exit 41`;
}

class Unavailable extends Error {}

function adbFailure(error: unknown): Error {
  const { stderr, code, killed } = error as { stderr?: string; code?: number | string; killed?: boolean };
  const message = String(stderr ?? "");
  if (code === "ENOENT") return new Unavailable("未找到 ADB，请检查 Android 工具配置");
  if (killed) return new Unavailable("文件操作超时，请检查 USB 连接");
  if (/unauthorized/i.test(message)) return new Unavailable("设备未授权，请在手机上允许 USB 调试");
  if (/offline|device .*not found|no devices|closed|disconnected|protocol fault|connection reset/i.test(message))
    return new Unavailable("手机已断开，请检查 USB 连接");
  if (code === 42) return new Error("不支持访问符号链接");
  if (code === 43) return new Error("目标已被占用，请刷新后重试");
  if (code === 44) return new Error("文件未完整写入，请检查设备连接和剩余空间");
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return new Error("目录过大，请分批选择");
  if (/no space left|quota exceeded/i.test(message)) return new Error("手机可用空间不足");
  if (/no such file|not a directory/i.test(message)) return new Error("手机上的项目已不存在，请刷新");
  if (code === 41 || /permission denied|not permitted|read-only/i.test(message))
    return new Error("无权访问手机上的此目录或文件");
  return new Error("ADB 文件操作失败，请检查 USB 连接、目录和权限");
}

function splitName(name: string, directory: boolean): [string, string] {
  const index = directory ? -1 : name.lastIndexOf(".");
  return index > 0 ? [name.slice(0, index), name.slice(index)] : [name, ""];
}

function windowsName(entry: Pick<PhoneEntry, "name" | "directory">, used: Set<string>): string {
  let name = entry.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "") || "_";
  if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:\.|$)/i.test(name)) name = "_" + name;
  let [base, ext] = splitName(name, entry.directory);
  if (ext.length > 240) { base = name; ext = ""; }
  for (let n = 0; ; n++) {
    const suffix = n ? ` (${n})` + ext : ext;
    const candidate = base.slice(0, 255 - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix;
    const key = candidate.normalize("NFC").toUpperCase();
    if (!used.has(key)) {
      used.add(key);
      return candidate;
    }
  }
}

interface LocalItem {
  path: string;
  suffix: string;
  size: number;
  directory: boolean;
}

async function scanLocal(path: string, signal: AbortSignal): Promise<LocalItem[]> {
  const items: LocalItem[] = [];
  async function visit(file: string, suffix: string) {
    signal.throwIfAborted();
    checkName(basename(file));
    const stat = await lstat(file).catch(() => { throw new Error(`无法读取 ${basename(file)}`); });
    if (!stat.isDirectory() && !stat.isFile()) throw new Error(`不支持链接或特殊文件 ${basename(file)}`);
    items.push({ path: file, suffix, size: stat.isFile() ? stat.size : 0, directory: stat.isDirectory() });
    if (stat.isDirectory()) {
      const names = await readdir(file).catch(() => { throw new Error(`无法读取目录 ${basename(file)}`); });
      for (const name of names) await visit(join(file, name), suffix + "/" + name);
    }
  }
  await visit(path, "");
  return items;
}

// 在目标目录分配名称，包含其他程序刚写入、同名但不同类型、以及悬空链接的情况。
function chooseTarget(name: string, directory: boolean, rename: boolean): string {
  let conflict = "exit 43";
  if (rename) {
    let [base, ext] = splitName(name, directory);
    if (Buffer.byteLength(ext) > 230) { base = name; ext = ""; }
    while (Buffer.byteLength(base + ext) > 240) base = Array.from(base).slice(0, -1).join("");
    conflict = `n=$((n+1))
  target=${shellQuote("./" + base + " (")}"$n"${shellQuote(")" + ext)}`;
  }
  return `target=${shellQuote("./" + name)}
n=0
while [ -e "$target" ] || [ -L "$target" ]; do
  ${conflict}
done`;
}

export class AndroidFiles {
  constructor(private readonly adbPath: string, private readonly serial: string) {
    validateAdbSerial(serial);
  }

  private async run(script: string, signal?: AbortSignal, timeout = 45_000): Promise<string> {
    signal?.throwIfAborted();
    const job = execute(this.adbPath, ["-s", this.serial, "shell", "-T", "-n", script], {
      windowsHide: true, timeout, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, ...(signal ? { signal } : {})
    });
    const result = await job.catch((error) => { signal?.throwIfAborted(); throw adbFailure(error); });
    if (result.stderr.length) throw adbFailure(result);
    return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
  }

  // Windows 上 adb shell 的 stdin 可能在二进制内容中提前结束，文件只走 ADB sync。
  private async push(item: LocalItem, target: string, signal: AbortSignal, progress: (bytes: number) => void): Promise<void> {
    let active = true;
    let polling = false;
    const timer = item.size < 4 * 1024 * 1024 ? undefined : setInterval(async () => {
      if (polling) return;
      polling = true;
      const count = await this.run("stat -c %s " + shellQuote(target), signal, 4_000).catch(() => "");
      polling = false;
      if (active && count && Number.isSafeInteger(Number(count))) progress(Number(count));
    }, 750);
    try {
      await execute(this.adbPath, ["-s", this.serial, "push", item.path, target], {
        windowsHide: true, signal, timeout: Math.min(2_147_483_647, 120_000 + Math.ceil(item.size / 100))
      });
    } catch (error) {
      signal.throwIfAborted();
      throw adbFailure(error);
    } finally {
      active = false;
      clearInterval(timer);
    }
  }

  // 一条命令批量 stat。每次重新生成分隔符，文件名中的换行、空格等无需转义。
  private async inventory(parent: string, names?: string[], signal?: AbortSignal): Promise<PhoneEntry[]> {
    const marker = randomUUID();
    const selection = names ? names.map((name) => shellQuote("./" + name)).join(" ") : ". -mindepth 1 -maxdepth 1";
    const rows = await this.run(`${enterDirectory(parent)}
find ${selection} -exec stat -c '%f %s %Y %n${marker}' {} + && printf '%s' '${marker}'`, signal);
    const invalid = new Error("手机返回的文件列表不完整，请刷新后重试");
    if (!rows.endsWith(marker)) throw invalid;
    // 部分 Windows 版 adb 即便在 -T 下也会将换行转换为 CRLF。
    const records = rows.slice(0, -marker.length).split(new RegExp(marker + "\\r?\\n"));
    if (records.pop() !== "") throw invalid;
    const entries: PhoneEntry[] = [];
    for (const row of records) {
      const parts = /^([a-f\d]+) (\d+) (-?\d+) \.\/(.+)$/is.exec(row);
      if (!parts) throw invalid;
      const [, mode, bytes, seconds, name] = parts;
      const kind = parseInt(mode!, 16) & 0xf000;
      if (kind !== 0x4000 && kind !== 0x8000) {
        if (names) throw new Error("所选内容包含链接或特殊文件，请重新选择");
        continue;
      }
      if ((!names && name!.includes("/")) || (names && !names.some((n) => name === n || name!.startsWith(n + "/"))))
        throw invalid;
      const size = kind === 0x4000 ? 0 : Number(bytes);
      const modified = Number(seconds) * 1000;
      if (!Number.isSafeInteger(size) || !Number.isSafeInteger(modified)) throw invalid;
      checkPath(parent + "/" + name);
      entries.push({ name: name!, directory: kind === 0x4000, size, modified });
    }
    return entries;
  }

  async upload(path: string, localPaths: string[], progress: (p: TransferProgress) => void, signal: AbortSignal): Promise<UploadResult> {
    checkPath(path);
    if (!Array.isArray(localPaths) || !localPaths.length || localPaths.some((local) =>
      typeof local !== "string" || local.includes("\0") || !isAbsolute(local) || /^\\\\[?.]\\/.test(local)))
      throw new Error("请拖入电脑上的文件或文件夹");
    const result: UploadResult = { completed: 0, errors: [], names: [] };
    const selections: LocalItem[][] = [];
    const total = localPaths.length;
    let totalBytes = 0;
    let bytes = 0;
    for (const local of localPaths) {
      signal.throwIfAborted();
      progress({ name: "正在扫描 " + basename(local), completed: 0, total });
      try {
        const items = await scanLocal(local, signal);
        // 先检查整棵树，避免写入一半才发现深层路径超限。
        for (const item of items) checkPath(path + "/" + basename(local) + item.suffix);
        totalBytes += items.reduce((sum, item) => sum + item.size, 0);
        selections.push(items);
      } catch (error) {
        signal.throwIfAborted();
        result.errors.push(`${basename(local)}：${(error as Error).message}`);
      }
    }
    let disconnected: string | undefined;
    for (const tree of selections) {
      const name = basename(tree[0]!.path);
      let destination = path + "/" + name;
      let itemName = name;
      if (disconnected) { result.errors.push(`${name}：${disconnected}`); continue; }
      try {
        const smallFiles: LocalItem[] = [];
        let writtenItems = 0;
        const write = async (item: LocalItem) => {
          signal.throwIfAborted();
          const relative = posix.basename(destination) + item.suffix;
          const report = (offset: number) => progress({
            name: tree.length === 1 ? relative : `[${writtenItems}/${tree.length}] ${relative}`,
            completed: result.completed, total, bytes: bytes + Math.min(offset, item.size), totalBytes
          });
          report(0);
          const written = await this.send(item, destination + item.suffix, signal, report);
          if (!item.suffix) destination = path + "/" + written;
          bytes += item.size;
          writtenItems++;
        };
        // 顶层项目按原顺序命名。父目录和大文件串行处理，避免多个大文件争用投屏的 USB 通道。
        for (const item of tree) {
          if (item.suffix && !item.directory && item.size < 4 * 1024 * 1024) {
            smallFiles.push(item);
          } else {
            itemName = posix.basename(destination) + item.suffix;
            await write(item);
          }
        }
        // 小文件耗时主要在 ADB 进程启动。出现错误后停止派发，等已启动的传输和临时文件清理完毕。
        let next = 0;
        const worker = async () => {
          while (next < smallFiles.length) {
            const item = smallFiles[next++]!;
            try { await write(item); }
            catch (error) {
              next = smallFiles.length;
              return { item, error };
            }
          }
        };
        const outcomes = await Promise.all(Array.from({ length: Math.min(3, smallFiles.length) }, worker));
        const failure = outcomes.find(f => f?.error instanceof Unavailable) ?? outcomes.find(Boolean);
        if (failure) {
          itemName = posix.basename(destination) + failure.item.suffix;
          throw failure.error;
        }
        result.completed++;
        result.names.push(posix.basename(destination));
        progress({ name: posix.basename(destination), completed: result.completed, total, bytes, totalBytes });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Unavailable) disconnected = error.message;
        result.errors.push(`${itemName}：${(error as Error).message}`);
      }
    }
    return result;
  }

  private async send(item: LocalItem, remote: string, signal: AbortSignal, progress: (offset: number) => void): Promise<string> {
    checkPath(remote);
    const dir = enterDirectory(posix.dirname(remote));
    const choose = chooseTarget(posix.basename(remote), item.directory, !item.suffix);
    let target: string;
    if (item.directory) {
      target = await this.run(`${dir}
${choose}
mkdir "$target" || exit 1
printf '%s' "$target"`, signal);
    } else {
      // 移到目标名称前先在同目录独占临时文件，避免覆盖已有项目或以半个文件冒充成功。
      const temp = ".hmremote-" + randomUUID() + ".part";
      const staging = `${dir}
tmp='./${temp}'`;
      await this.run(`${staging}
set -C
: > "$tmp" || exit 1`, signal);
      try {
        await this.push(item, posix.dirname(remote) + "/" + temp, signal, progress);
        target = await this.run(`${staging}
[ ! -L "$tmp" ] && [ -f "$tmp" ] && [ "$(stat -c %s "$tmp")" = "${item.size}" ] || exit 44
${choose}
mv -n "$tmp" "$target" || exit 1
[ ! -e "$tmp" ] || exit 43
printf '%s' "$target"`, signal);
      } catch (error) {
        await this.run(`${staging}
[ ! -L "$tmp" ] && [ -f "$tmp" ] && rm -f "$tmp"`, undefined, 4_000).catch(() => {});
        throw error;
      }
    }
    if (!target.startsWith("./")) throw new Error("手机未确认文件写入结果");
    const name = target.slice(2);
    checkName(name);
    return name;
  }

  list(path: string): Promise<PhoneEntry[]> {
    return this.inventory(path);
  }

  async download(paths: string[], directory: string, progress: (p: TransferProgress) => void, signal: AbortSignal): Promise<DownloadResult> {
    signal.throwIfAborted();
    const entries = await this.prepareDownload(paths, signal);
    return saveDownload(directory, entries, {
      progress, signal, allocateName: windowsName, disconnected: error => error instanceof Unavailable,
      pull: async (entry, destination) => {
        try {
          await execute(this.adbPath, ["-s", this.serial, "pull", entry.remote, destination], {
            windowsHide: true, signal, timeout: Math.min(2_147_483_647, 120_000 + Math.ceil(entry.size / 100))
          });
        } catch (error) {
          signal.throwIfAborted();
          if (/no space left|quota exceeded|not enough space/i.test(String((error as { stderr?: string }).stderr)))
            throw new Error("电脑可用空间不足");
          throw adbFailure(error);
        }
      }
    });
  }

  async prepareDownload(paths: string[], signal: AbortSignal): Promise<DownloadEntry[]> {
    if (!Array.isArray(paths) || !paths.length) throw new Error("请选择要保存的文件或文件夹");
    const groups = new Map<string, Set<string>>();
    for (const path of paths) {
      checkPath(path);
      if (path === root) throw new Error("请先选择手机存储内的文件或目录");
      const parent = posix.dirname(path);
      if (!groups.has(parent)) groups.set(parent, new Set());
      groups.get(parent)!.add(posix.basename(path));
    }
    const entries: DownloadEntry[] = [];
    const used = new Map<string, Set<string>>();
    for (const [parent, names] of groups) {
      // 将较大的多选拆为几条命令，避免超出 Windows 命令行及 ADB 服务名长度。
      const batches: string[][] = [[]];
      let length = 0;
      for (const name of names) {
        const bytes = Buffer.byteLength(shellQuote(name)) + 3;
        if (length + bytes > 7000) { batches.push([]); length = 0; }
        batches.at(-1)!.push(name);
        length += bytes;
      }
      for (const batch of batches) {
        const rows = await this.inventory(parent, batch, signal);
        if (entries.length + rows.length > maxDownloadEntries) throw new Error("保存项目过多，请分批选择");
        const directories = new Map<string, string>([[".", ""]]);
        const pending = new Set(batch);
        // 不依赖 find 的输出顺序，确保父目录的 Windows 名始终先确定。
        rows.sort((a, b) => a.name.length - b.name.length);
        for (const row of rows) {
          const dir = directories.get(posix.dirname(row.name));
          if (dir === undefined) throw new Error("目录内容已改变，请刷新后重试");
          if (!used.has(dir)) used.set(dir, new Set());
          const name = windowsName({ ...row, name: posix.basename(row.name) }, used.get(dir)!);
          const relative = dir ? dir + "\\" + name : name;
          if (row.directory) directories.set(row.name, relative);
          pending.delete(row.name);
          entries.push({ remote: parent + "/" + row.name, relative, size: row.size, directory: row.directory, modified: row.modified });
        }
        if (pending.size) throw new Error("部分文件已不存在或不可读，请刷新后重试");
      }
    }
    return entries;
  }
}
