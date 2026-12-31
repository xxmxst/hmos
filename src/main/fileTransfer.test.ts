import { describe, expect, it } from "vitest";
import { FileTransfer } from "./fileTransfer";

describe("手机文件传输任务", () => {
  it("关窗取消原任务，不允许重新开始", async () => {
    const transfer = new FileTransfer();
    const pending = transfer.run(async signal => { signal.throwIfAborted(); });
    transfer.dispose();
    await expect(pending).rejects.toThrow();
    await expect(transfer.run(async () => {})).rejects.toThrow("已关闭");
  });
  it("同一设备不能同时传输，另一设备互不干扰，发生错误后可以重试", async () => {
    const first = new FileTransfer(), second = new FileTransfer();
    let fail!: () => void;
    const running = first.run(() => new Promise((_resolve, reject) => {
      fail = () => reject(new Error("已断线"));
    }));
    expect(first.pending).not.toBeNull();
    await expect(first.run(async () => true)).rejects.toThrow("等待");
    await expect(second.run(async () => 2)).resolves.toBe(2);
    fail();
    await expect(running).rejects.toThrow("已断线");
    expect(first.pending).toBeNull();
    await expect(first.run(async () => 1)).resolves.toBe(1);
  });
});
