import { copyFile, link as linkFile, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransferProgress } from "../shared/files";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, link: vi.fn(fs.link) };
});
vi.mock("node:child_process", async (original) => {
  const cp = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...cp, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) };
});

import { AndroidFiles } from "./androidFiles";

const target = new AndroidFiles("adb-test", "selected");
const signal = new AbortController().signal;
let sandbox: string;
let phone: string;

beforeEach(async () => {
  execute.mockReset();
  vi.mocked(linkFile).mockClear();
  sandbox = await mkdtemp(join(tmpdir(), "hm-files-"));
  phone = join(sandbox, "phone");
  await mkdir(phone);
});
afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

function inventory(rows: string[], lineEnd = "\n") {
  execute.mockImplementationOnce((_exe, args: string[]) => {
    const marker = /%n([a-f0-9-]+)'/.exec(args.at(-1)!)![1]!;
    const stdout = rows.map((row) => row + marker + lineEnd).join("") + marker;
    return Promise.resolve({ stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });
  });
}

describe("Android 文件列表与下载清单", () => {
  it("固定设备，路径作为单引号参数，名称不按空白或换行拆分", async () => {
    inventory(["41fd 4096 1712345678 ./拍摄 相册", "81a4 5000000000 1 ./-x'$(x)\n .mp4 ", "a1ff 2 1 ./link"], "\r\n");
    const items = await target.list("/sdcard/O'Connell & $x");
    expect(items).toEqual([
      { name: "拍摄 相册", directory: true, size: 0, modified: 1712345678000 },
      { name: "-x'$(x)\n .mp4 ", directory: false, size: 5_000_000_000, modified: 1000 }
    ]);
    const [exe, args] = execute.mock.calls[0]!;
    expect(exe).toBe("adb-test");
    expect(args.slice(0, 5)).toEqual(["-s", "selected", "shell", "-T", "-n"]);
    expect(args.at(-1)).toContain("'./O'\\''Connell & $x'");
    expect(args.at(-1)).toContain('[ ! -L "$part" ]');
  });

  it("不允许伪造根目录、路径跳转、NUL、选中根目录或构造 ADB 选项", async () => {
    expect(() => new AndroidFiles("adb", "-a")).toThrow("序列号");
    for (const path of ["/sdcard2", "/data", "/sdcard//x", "/sdcard/..", "/sdcard/a/./b", "/sdcard/\0"]) {
      await expect(target.list(path)).rejects.toThrow();
      await expect(target.upload(path, [phone], vi.fn(), signal)).rejects.toThrow();
      await expect(target.prepareDownload([path], signal)).rejects.toThrow();
    }
    await expect(target.prepareDownload(["/sdcard"], signal)).rejects.toThrow();
    await expect(target.upload("/sdcard", ["relative"], vi.fn(), signal)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });

  it("区分空目录、访问受限、USB 授权失效、设备离线和输出被截断", async () => {
    inventory([]);
    expect(await target.list("/sdcard")).toEqual([]);
    for (const [stderr, reason] of [["Permission denied", "无权"], ["device unauthorized", "未授权"], ["device offline", "断开"]] as const) {
      execute.mockRejectedValueOnce({ stderr });
      await expect(target.list("/sdcard")).rejects.toThrow(reason);
    }
    execute.mockResolvedValueOnce({ stdout: Buffer.from("bad"), stderr: "" });
    await expect(target.list("/sdcard")).rejects.toThrow("不完整");
  });

  it("下载保留空目录，Windows 保留字和重名均安全改名，实际源路径不变", async () => {
    inventory(["81a4 9 1 ./Dir/A.txt", "81a4 0 1 ./Dir/a.txt", "41ed 0 1 ./Dir",
      "41ed 0 1 ./Dir/空", "81a4 2 1 ./Dir/CON.txt", "81a4 10 1 ./a:b?", "81a4 2 1 ./Dir/文件 . "]);
    const items = await target.prepareDownload(["/sdcard/Dir", "/sdcard/a:b?", "/sdcard/Dir"], signal);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(items[0]!.relative).toBe("Dir");
    expect(items.map((item) => item.relative)).toEqual(expect.arrayContaining([
      "Dir\\A.txt", "Dir\\a (1).txt", "Dir\\空", "Dir\\_CON.txt", "a_b_", "Dir\\文件"
    ]));
    expect(items.find((item) => item.relative === "Dir\\a (1).txt")).toMatchObject({ remote: "/sdcard/Dir/a.txt", size: 0 });
  });

  it("不输出无效、越界、链接、字段缺失的下载项", async () => {
    for (const records of [[], ["a1ff 2 0 ./Dir"], ["81a4 0 1 ./another"], ["41ed 0 1 ./Dir", "81a4 0 1 ./Dir/../x"]]) {
      inventory(records);
      await expect(target.prepareDownload(["/sdcard/Dir"], signal)).rejects.toThrow();
    }
  });
});

describe("Android 保存到电脑", () => {
  it("混选文件及文件夹，包含空目录和零字节，遇到同名时保留原件，按顶层项目计数", async () => {
    const dest = join(sandbox, "电脑目录");
    await mkdir(join(dest, "照片"), { recursive: true });
    await writeFile(join(dest, "照片", "旧图片"), "old");
    await writeFile(join(dest, "新 包.apk"), "existing");
    await writeFile(join(dest, "新 包 (1).apk"), "old");
    inventory(["41ed 0 1 ./照片", "41ed 0 1 ./照片/空", "81a4 3 1 ./照片/1.jpg", "81a4 0 1 ./照片/0", "81a4 2 1 ./新 包.apk"]);
    execute.mockImplementation(async (path, args: string[]) => {
      expect(path).toBe("adb-test");
      expect(args.slice(0, 3)).toEqual(["-s", "selected", "pull"]);
      expect(args[4]).toMatch(/\.hm-download-.+[\\/]part$/);
      const bytes = args[3]!.endsWith(".jpg") ? [0, 128, 255] : args[3]!.endsWith(".apk") ? [4, 5] : [];
      await writeFile(args[4]!, Buffer.from(bytes));
    });
    const progress = vi.fn();
    const result = await target.download(["/sdcard/照片", "/sdcard/新 包.apk"], dest, progress, signal);
    const dir = join(dest, "照片 (1)"), apk = join(dest, "新 包 (2).apk");
    expect(result).toEqual({ completed: 2, errors: [] });
    expect(execute).toHaveBeenCalledTimes(4);
    expect((await readFile(join(dir, "1.jpg"))).equals(Buffer.from([0, 128, 255]))).toBe(true);
    expect((await readFile(join(dir, "0"))).length).toBe(0);
    expect(await readdir(join(dir, "空"))).toEqual([]);
    expect(await readdir(join(dest, "照片"))).toEqual(["旧图片"]);
    expect(await readFile(join(dest, "新 包.apk"), "utf8")).toBe("existing");
    expect((await readFile(apk)).equals(Buffer.from([4, 5]))).toBe(true);
    expect(progress.mock.calls.at(-1)![0]).toMatchObject({ completed: 2, total: 2, bytes: 5, totalBytes: 5 });
    expect((await readdir(dest)).some(name => name.startsWith(".hm-"))).toBe(false);
  });

  it("不再受 Windows 虚拟文件描述符 259 字符限制", async () => {
    const part = "x".repeat(140), long = "y".repeat(140);
    inventory(["41ed 0 1 ./Dir", "41ed 0 1 ./Dir/" + part, "81a4 3 1 ./Dir/" + part + "/" + long]);
    execute.mockImplementation(async (_exe, args: string[]) => writeFile(args[4]!, "123"));
    const result = await target.download(["/sdcard/Dir"], sandbox, vi.fn(), signal);
    expect(result.errors).toEqual([]);
    expect(await readFile(join(sandbox, "Dir", part, long), "utf8")).toBe("123");
  });

  it("保存时新出现同名文件也不能覆盖，目录链接不会被跟随", async () => {
    const name = join(sandbox, "a.txt"), link = join(sandbox, "链接");
    await symlink(phone, link, process.platform === "win32" ? "junction" : "dir");
    inventory(["81a4 3 1 ./a.txt"]);
    await expect(target.download(["/sdcard/a.txt"], link, vi.fn(), signal)).rejects.toThrow("目录链接");
    inventory(["81a4 3 1 ./a.txt", "41ed 0 1 ./链接"]);
    execute.mockImplementation(async (_exe, args: string[]) => {
      await writeFile(name, "original");
      await writeFile(args[4]!, "new");
    });
    const result = await target.download(["/sdcard/a.txt", "/sdcard/链接"], sandbox, vi.fn(), signal);
    expect(result.errors).toEqual([]);
    expect(result.completed).toBe(2);
    expect(await readFile(join(sandbox, "a (1).txt"), "utf8")).toBe("new");
    expect(await readdir(join(sandbox, "链接 (1)"))).toEqual([]);
    expect(await readFile(name, "utf8")).toBe("original");
    expect(await readdir(phone)).toEqual([]);
  });

  it.skipIf(process.platform !== "win32")("磁盘不支持硬链接时同卷改名并保留并发创建的同名原件，无需再次复制或拉取", async () => {
    const cp = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const run = promisify(cp.execFile);
    const name = "中文 $a & O'Neil";
    const original = join(phone, name + ".txt"), saved = join(phone, name + " (1).txt");
    vi.mocked(linkFile).mockRejectedValueOnce({ code: "ENOTSUP" }).mockRejectedValueOnce({ code: "EPERM" });
    inventory(["81a4 3 1 ./" + name + ".txt"]);
    let id: bigint | undefined;
    execute.mockImplementationOnce(async (_exe, args: string[]) => {
      expect(args[2]).toBe("pull");
      expect(args[4]!.startsWith(join(phone, ".hm-download-"))).toBe(true);
      await writeFile(args[4]!, "new");
      id = (await stat(args[4]!, { bigint: true })).ino;
    });
    execute.mockImplementation(async (exe: string, args: string[], opts) => {
      expect(exe).toMatch(/powershell\.exe$/i);
      expect(args).toContain("-NoProfile");
      expect(args).toContain("-NonInteractive");
      expect(args.join(" ")).not.toContain(name);
      expect(opts.windowsHide).toBe(true);
      if (opts.env.HM_MOVE_TO === original) await writeFile(original, "untouched", { flag: "wx" });
      return run(exe, args, opts);
    });
    const result = await target.download(["/sdcard/" + name + ".txt"], phone, vi.fn(), signal);
    expect(result).toEqual({ completed: 1, errors: [] });
    expect(execute).toHaveBeenCalledTimes(4);
    expect(await readFile(original, "utf8")).toBe("untouched");
    expect(await readFile(saved, "utf8")).toBe("new");
    expect((await stat(saved, { bigint: true })).ino).toBe(id);
    expect(await readdir(phone)).toHaveLength(2);
  }, 30_000);

  it.skipIf(process.platform !== "win32")("无硬链接且系统移动工具不可用时说明原因并清除临时文件", async () => {
    vi.mocked(linkFile).mockRejectedValueOnce({ code: "ENOTSUP" });
    inventory(["81a4 3 1 ./a"]);
    execute.mockImplementationOnce(async (_exe, args: string[]) => writeFile(args[4]!, "new"));
    execute.mockRejectedValueOnce({ code: "ENOENT" });
    const result = await target.download(["/sdcard/a"], phone, vi.fn(), signal);
    expect(result.completed).toBe(0);
    expect(result.errors[0]).toContain("Windows PowerShell");
    expect(await readdir(phone)).toEqual([]);
  });

  it("截断文件不会发布，其他完整项目仍可保存", async () => {
    inventory(["41ed 0 1 ./A", "81a4 4 1 ./A/x", "81a4 2 1 ./b"]);
    execute.mockImplementation(async (_exe, args: string[]) => writeFile(args[4]!, "12"));
    const result = await target.download(["/sdcard/A", "/sdcard/b"], phone, vi.fn(), signal);
    expect(result.completed).toBe(1);
    expect(await readFile(join(phone, "b"), "utf8")).toBe("12");
    expect(result.errors[0]).toContain("大小");
    expect(await readdir(phone)).toEqual(["b"]);
  });

  it("中途断线只尝试一次，取消后也会删除当前任务的临时文件", async () => {
    inventory(["81a4 4 1 ./a", "81a4 2 1 ./b"]);
    execute.mockRejectedValueOnce({ stderr: "device offline" });
    const result = await target.download(["/sdcard/a", "/sdcard/b"], phone, vi.fn(), signal);
    expect(result.errors).toHaveLength(2);
    expect(result.completed).toBe(0);
    expect(execute).toHaveBeenCalledTimes(2);
    const abort = new AbortController();
    inventory(["81a4 4 1 ./a"]);
    execute.mockImplementation(async (_exe, args: string[]) => {
      await writeFile(args[4]!, "1234");
      abort.abort();
    });
    await expect(target.download(["/sdcard/a"], phone, vi.fn(), abort.signal)).rejects.toThrow();
    expect(await readdir(phone)).toEqual([]);
  });
});

describe("Android 文件上传", () => {
  it("中途拔线后未传输的项目也报告失败，不再启动其余命令", async () => {
    const file = join(sandbox, "一.apk");
    await writeFile(file, "apk");
    execute.mockRejectedValueOnce({ stderr: "device offline" });
    const result = await target.upload("/sdcard", [file, phone], vi.fn(), signal);
    expect(execute).toHaveBeenCalledOnce();
    expect(result.completed).toBe(0);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[1]).toContain("断开");
  });

  it("取消未开始的上传和下载，缺失本机文件给出错误", async () => {
    const stopped = AbortSignal.abort();
    await expect(target.prepareDownload(["/sdcard/x"], stopped)).rejects.toThrow();
    await expect(target.upload("/sdcard", [phone], vi.fn(), stopped)).rejects.toThrow();
    const result = await target.upload("/sdcard", [join(sandbox, "gone")], vi.fn(), signal);
    expect(result.errors[0]).toContain("gone");
    expect(execute).not.toHaveBeenCalled();
  });

  // 使用宿主机 POSIX shell 代替 adbd，实际执行同一批命令。所有路径固定在临时夹内。
  const shell = process.platform === "win32" ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe") : "/bin/sh";
  it.skipIf(!existsSync(shell) || process.platform === "darwin")("实际执行目录命令，混选中文、空文件及目录，保留重名原件和逐字节内容", async () => {
    const cp = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const run = promisify(cp.execFile);
    execute.mockImplementation((_exe, args: string[], opts) => {
      expect(args.slice(0, 2)).toEqual(["-s", "selected"]);
      if (args[2] === "push") {
        expect(args[4]).toMatch(/^\/sdcard\/Download O'Neill\/(?:图片\.集 \(1\)\/)?\.hmremote-[0-9a-f-]+\.part$/);
        return copyFile(args[3]!, join(phone, args[4]!.slice("/sdcard/".length)));
      }
      expect(args[2]).toBe("shell");
      const script = args.at(-1)!;
      expect(script.startsWith("cd -P /sdcard ")).toBe(true);
      return run(shell, ["-c", "PATH=/usr/bin:/bin\n" + script.replace("cd -P /sdcard ", "cd -P . ")], { ...opts, cwd: phone });
    });
    const sub = "Download O'Neill";
    const dest = join(phone, sub);
    const tree = join(sandbox, "图片.集");
    const file = join(sandbox, "新 包.apk");
    const content = Buffer.from(Array.from({ length: 256 * 1024 }, (_, i) => i % 256));
    await mkdir(join(tree, "空目录"), { recursive: true });
    await mkdir(join(dest, "图片.集"), { recursive: true });
    await writeFile(join(tree, "零 字节.txt"), "");
    await writeFile(join(tree, "二进制.dat"), content);
    await writeFile(file, content);
    await writeFile(join(dest, "新 包.apk"), "existing");
    await writeFile(join(dest, "新 包 (1).apk"), "old");
    const events: TransferProgress[] = [];
    const state = await target.upload("/sdcard/" + sub, [file, tree], (event) => events.push(event), signal);
    expect(state).toEqual({ completed: 2, errors: [], names: ["新 包 (2).apk", "图片.集 (1)"] });
    expect(events.at(-1)).toMatchObject({ completed: 2, total: 2, bytes: content.length * 2, totalBytes: content.length * 2 });
    expect(await readFile(join(dest, "新 包.apk"), "utf8")).toBe("existing");
    expect(await readFile(join(dest, "新 包 (1).apk"), "utf8")).toBe("old");
    expect((await readFile(join(dest, "新 包 (2).apk"))).equals(content)).toBe(true);
    expect(await readdir(join(dest, "图片.集"))).toEqual([]);
    expect((await readFile(join(dest, "图片.集 (1)", "二进制.dat"))).equals(content)).toBe(true);
    expect((await target.list("/sdcard/" + sub)).map((item) => item.name).sort()).toEqual((await readdir(dest)).sort());
    const download = await target.prepareDownload(["/sdcard/" + sub + "/图片.集 (1)"], signal);
    expect(download).toHaveLength(4);
    expect(download).toContainEqual(expect.objectContaining({ relative: "图片.集 (1)\\空目录", directory: true }));
    expect(download).toContainEqual(expect.objectContaining({ relative: "图片.集 (1)\\零 字节.txt", size: 0 }));
    expect(download).toContainEqual(expect.objectContaining({ relative: "图片.集 (1)\\二进制.dat", size: content.length }));
  }, 30_000);
});
