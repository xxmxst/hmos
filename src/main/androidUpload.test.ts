import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TransferProgress } from "../shared/files";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("node:child_process", async original => {
  const cp = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...cp, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) };
});
import { AndroidFiles } from "./androidFiles";

const files = new AndroidFiles("fake-adb", "fixture");
let root: string, folder: string;
beforeEach(async () => {
  execute.mockReset();
  root = await mkdtemp(join(tmpdir(), "hm-upload-"));
  folder = join(root, "夹");
  await mkdir(folder);
  for (let i = 0; i < 9; i++) await writeFile(join(folder, i + ".bin"), "abc");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function mockAdb(push: (source: string, target: string) => Promise<void>) {
  execute.mockImplementation(async (_exe: string, args: string[]) => {
    expect(args.slice(0, 2)).toEqual(["-s", "fixture"]);
    if (args[2] === "push") return push(args[3]!, args[4]!);
    expect(args[2]).toBe("shell");
    const command = args.at(-1)!;
    const name = /target='\.\/([^']+)'/.exec(command)?.[1];
    const output = name === "夹" ? "./夹 (1)" : name ? "./" + name : "";
    return { stdout: Buffer.from(output), stderr: Buffer.alloc(0) };
  });
}

it("同一目录内限制并发，按顶层顺序复制，子文件沿用重命名后的目录并汇总字节", async () => {
  const next = join(root, "下一项.txt");
  await writeFile(next, "xyz");
  let active = 0, peak = 0, finished = 0;
  mockAdb(async (source, target) => {
    if (source === next) expect(finished).toBe(9);
    else expect(target.startsWith("/sdcard/夹 (1)/.hmremote-")).toBe(true);
    peak = Math.max(peak, ++active);
    await wait(8);
    active--;
    finished++;
  });
  const events: TransferProgress[] = [];
  const result = await files.upload("/sdcard", [folder, next], p => events.push(p), new AbortController().signal);
  expect(result).toEqual({ completed: 2, errors: [], names: ["夹 (1)", "下一项.txt"] });
  expect(peak).toBe(3);
  expect(events.at(-1)).toMatchObject({ completed: 2, total: 2, bytes: 30, totalBytes: 30 });
  const bytes = events.map(p => p.bytes ?? 0);
  expect(bytes).toEqual([...bytes].sort((a, b) => a - b));
});

it("并发传输失联时停止后续派发，等待在途文件退出，报告重命名后实际失败的路径", async () => {
  const next = join(root, "下一个");
  await writeFile(next, "xyz");
  let started = 0, settled = 0;
  mockAdb(async source => {
    started++;
    if (basename(source) === "0.bin") throw { stderr: "device offline" };
    await wait(30);
    settled++;
  });
  const result = await files.upload("/sdcard", [folder, next], vi.fn(), new AbortController().signal);
  expect(started).toBe(3);
  expect(settled).toBe(2);
  expect(result.completed).toBe(0);
  expect(result.errors[0]).toContain("夹 (1)/0.bin");
  expect(result.errors[1]).toContain("断开");
});

it("树内子文件超出共享存储路径上限时，在创建任何手机目录前报错", async () => {
  const parent = "/sdcard" + ("/" + "x".repeat(254)).repeat(16);
  const result = await files.upload(parent, [folder], vi.fn(), new AbortController().signal);
  expect(result.errors[0]).toContain("路径过长");
  expect(execute).not.toHaveBeenCalled();
});
