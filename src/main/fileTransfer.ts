/** A file window keeps its selected device until pending transfers finish. */
export class FileTransfer {
  private current: Promise<unknown> | null = null;
  private readonly lifetime = new AbortController();

  get pending() { return this.current; }

  dispose(): void {
    this.lifetime.abort();
  }

  async run<T>(copy: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.current) throw new Error("请等待当前传输完成");
    if (this.lifetime.signal.aborted) throw new Error("文件窗口已关闭");
    const task = Promise.resolve().then(() => copy(this.lifetime.signal));
    this.current = task;
    try { return await task; }
    finally { this.current = null; }
  }
}
