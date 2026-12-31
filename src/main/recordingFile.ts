import { randomUUID } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import type { RecordingFrame } from "../shared/types";
import { mediaHeaderOffset, mp4Header, Mp4Index } from "./mp4Index";

interface RecordingSession {
  id: string;
  path: string;
  file: FileHandle | null;
  queue: Promise<void>;
  queuedBytes: number;
  index: Mp4Index;
  finishing: boolean;
  failed: boolean;
}

/** 分块写入，不在内存中累计整段录屏；首次收到数据后才创建文件。 */
export class RecordingFile {
  private session: RecordingSession | null = null;
  get active(): boolean { return this.session !== null; }

  begin(path: string): string {
    if (this.session) throw new Error("已有录屏正在保存，请稍候");
    const id = randomUUID();
    this.session = { id, path, file: null, queue: Promise.resolve(), queuedBytes: 0,
      index: new Mp4Index(), finishing: false, failed: false };
    return id;
  }

  async append(id: string, frame: RecordingFrame): Promise<void> {
    const session = this.requireSession(id);
    if (session.finishing || session.failed) throw new Error("录屏已停止或文件写入失败");
    const data = frame?.data;
    if (!(data instanceof ArrayBuffer) || data.byteLength === 0 || data.byteLength > 8 * 1024 * 1024) {
      throw new Error("录屏数据块无效或超过 8 MiB");
    }
    if (session.queuedBytes + data.byteLength > 16 * 1024 * 1024) {
      throw new Error("录屏写入速度不足，请检查磁盘空间后重试");
    }
    session.queuedBytes += data.byteLength;
    const task = session.queue.then(async () => {
      if (session.failed) throw new Error("录屏文件写入失败");
      session.index.add(frame);
      if (!session.file) {
        session.file = await open(session.path, "wx");
        await session.file.writeFile(mp4Header);
      }
      await session.file.writeFile(Buffer.from(data));
    }).catch((error) => {
      session.failed = true;
      if (error instanceof Error && !("code" in error)) throw error;
      throw new Error("录屏文件写入失败，请检查保存位置和磁盘空间");
    }).finally(() => { session.queuedBytes -= data.byteLength; });
    session.queue = task.catch(() => {});
    await task;
  }

  async finish(id: string, durationUs?: number): Promise<string | null> {
    const session = this.requireSession(id);
    if (session.finishing) throw new Error("录屏正在保存");
    session.finishing = true;
    try {
      await session.queue;
      if (session.failed) throw new Error("录屏保存失败，文件可能不完整，请检查磁盘空间");
      if (!session.file) return null;
      const { movie, mediaHeader } = session.index.finish(durationUs);
      await session.file.writeFile(movie);
      const { bytesWritten } = await session.file.write(mediaHeader, 0, mediaHeader.length, mediaHeaderOffset);
      if (bytesWritten !== mediaHeader.length) throw new Error("MP4 文件头写入不完整");
      await session.file.sync();
      return session.path;
    } catch (error) {
      throw new Error("录屏保存失败，文件可能不完整，请检查磁盘空间", { cause: error });
    } finally {
      try { await session.file?.close(); } finally { if (this.session === session) this.session = null; }
    }
  }

  private requireSession(id: string): RecordingSession {
    if (!this.session || this.session.id !== id) throw new Error("录屏会话已失效");
    return this.session;
  }
}
