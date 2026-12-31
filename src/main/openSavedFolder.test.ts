import { afterEach, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openSavedFolder } from "./openSavedFolder";

const openPath = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ shell: { openPath } }));
afterEach(() => { openPath.mockReset(); });

it("只将现存目录交给资源管理器，不打开文件或已删除目录", async () => {
  await expect(openSavedFolder()).rejects.toThrow("没有可打开");
  await expect(openSavedFolder(process.execPath)).rejects.toThrow("不可访问");
  await expect(openSavedFolder(join(tmpdir(), randomUUID()))).rejects.toThrow("不可访问");
  expect(openPath).not.toHaveBeenCalled();
  openPath.mockResolvedValue("");
  await expect(openSavedFolder(tmpdir())).resolves.toBeUndefined();
  expect(openPath).toHaveBeenCalledWith(tmpdir());
});

it("资源管理器报告失败时提示用户", async () => {
  openPath.mockResolvedValue("failed");
  await expect(openSavedFolder(tmpdir())).rejects.toThrow("无法打开保存目录");
});
