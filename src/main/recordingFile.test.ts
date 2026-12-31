import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RecordingFile } from "./recordingFile";
import { Mp4Index, mp4Header } from "./mp4Index";
import type { RecordingFrame } from "../shared/types";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    if (!resolve(folder).startsWith(resolve(tmpdir(), "hmremote-recording-test-"))) throw new Error("Unexpected test directory");
    await rm(folder, { recursive: true, force: true });
  }
});
async function output(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "hmremote-recording-test-"));
  folders.push(folder);
  return join(folder, "test.mp4");
}
const bytes = (text: string, timestampUs = 0): RecordingFrame => ({
  data: Uint8Array.from(Buffer.from(text)).buffer, timestampUs, keyFrame: timestampUs === 0,
  config: { width: 1080, height: 2400, description: new Uint8Array([1, 66, 0, 51, 255, 225, 0]).buffer }
});

describe("recording file lifecycle", () => {
  it("flushes ordered concurrent chunks before closing the file", async () => {
    const file = new RecordingFile(), path = await output(), id = file.begin(path);
    const first = file.append(id, bytes("first")), second = file.append(id, bytes("second", 33000));
    const finished = file.finish(id, 2300000);
    await Promise.all([first, second]);
    expect(await finished).toBe(path);
    const result = await readFile(path);
    expect(result.toString("ascii", 4, 8)).toBe("ftyp");
    expect(result.readUInt32BE(result.indexOf("mdat") - 4)).toBe(19);
    expect(result.indexOf("firstsecond")).toBe(mp4Header.length);
    expect(result.indexOf("moov")).toBe(mp4Header.length + 11 + 4);
    expect(result.readUInt32BE(result.indexOf("mvhd") + 20)).toBe(2300);
    expect(result.readUInt32BE(result.indexOf("stts") + 16)).toBe(33);
    expect(result.readUInt32BE(result.indexOf("stts") + 24)).toBe(2267);
    expect(result.readUInt32BE(result.indexOf("stss") + 8)).toBe(1);
    expect(result.readUInt32BE(result.indexOf("stco") + 16)).toBe(mp4Header.length + 5);
    expect(result.includes("avcC")).toBe(true);
    expect(file.active).toBe(false);
  });
  it("does not create an empty file when recording is canceled before the first frame", async () => {
    const file = new RecordingFile(), path = await output(), id = file.begin(path);
    expect(await file.finish(id)).toBeNull();
    await expect(stat(path)).rejects.toThrow();
  });
  it("never overwrites an existing recording", async () => {
    const path = await output();
    await writeFile(path, "original recording");
    const file = new RecordingFile(), id = file.begin(path);
    await expect(file.append(id, bytes("new recording"))).rejects.toThrow("写入失败");
    await expect(file.finish(id)).rejects.toThrow("保存失败");
    expect((await readFile(path)).toString()).toBe("original recording");
    expect(file.active).toBe(false);
  });
  it("rejects expired sessions and frees the session after a disk error", async () => {
    const file = new RecordingFile(), path = await output(), id = file.begin(join(path, "missing", "file.mp4"));
    await expect(file.append("old", bytes("bad"))).rejects.toThrow("已失效");
    await expect(file.append(id, bytes("data"))).rejects.toThrow("写入失败");
    await expect(file.finish(id)).rejects.toThrow("保存失败");
    expect(file.active).toBe(false);
  });
  it("rejects an invalid first frame and never publishes it as a successful recording", async () => {
    const file = new RecordingFile(), path = await output(), id = file.begin(path);
    await expect(file.append(id, { ...bytes("bad"), keyFrame: false })).rejects.toThrow("关键帧");
    await expect(file.finish(id)).rejects.toThrow("保存失败");
    await expect(stat(path)).rejects.toThrow();
    expect(file.active).toBe(false);
  });
  it("keeps all sync samples in the index and uses 64-bit positions after 4 GiB", () => {
    const index = new Mp4Index();
    const data = new ArrayBuffer(8 * 1024 * 1024);
    for (let i = 0; i <= 512; ++i) {
      index.add({ ...bytes("test"), data, timestampUs: i * 10_000_000, keyFrame: i % 2 === 0 });
    }
    const { mediaHeader, movie } = index.finish(5130_000_000);
    expect(mediaHeader.readUInt32BE(0)).toBe(1);
    expect(mediaHeader.readBigUInt64BE(8)).toBe(BigInt(data.byteLength * 513 + 16));
    expect(movie.readBigUInt64BE(movie.indexOf("co64") + 12 + 512 * 8)).toBe(0x100000000n + BigInt(mp4Header.length));
    expect(movie.readUInt32BE(movie.indexOf("stss") + 8)).toBe(257);
    expect(movie.readUInt32BE(movie.indexOf("stss") + 12 + 256 * 4)).toBe(513);
    expect(movie.readUInt32BE(movie.indexOf("mvhd") + 20)).toBe(5130_000);
  });
  it("does not index out-of-order samples, changed codec parameters or invalid timestamps", () => {
    const index = new Mp4Index();
    index.add(bytes("first"));
    index.add(bytes("second", 34000));
    expect(() => index.add(bytes("third", 30000))).toThrow("时间戳");
    expect(() => index.add(bytes("fourth", NaN))).toThrow("时间戳");
    const changed = bytes("bad", 66000);
    changed.config!.width++;
    expect(() => index.add(changed)).toThrow("参数发生变化");
  });
});
