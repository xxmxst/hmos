import type { RecordingFrame } from "../shared/types";

// One silent AVC track, no B-frames. The encoder outputs length-prefixed samples
// in display order, so decoding time and presentation time are identical.
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const box = (name: string, ...parts: Buffer[]) => Buffer.concat([
  u32(8 + parts.reduce((sum, part) => sum + part.length, 0)), Buffer.from(name), ...parts
]);
const full = (name: string, flags: number, ...parts: Buffer[]) => box(name, u32(flags), ...parts);
const matrix = Buffer.concat([u32(65536), Buffer.alloc(12), u32(65536), Buffer.alloc(12), u32(0x40000000)]);
const ftyp = box("ftyp", Buffer.from("isom"), u32(512), Buffer.from("isomiso2avc1mp41"));
const timescale = 1000;
const max32 = 0xffffffff;

/** Reserve 16 bytes before the first frame to support both 32- and 64-bit mdat. */
export const mp4Header = Buffer.concat([ftyp, Buffer.alloc(16)]);
export const mediaHeaderOffset = ftyp.length;

function entries(count: number, wide: boolean, value: (i: number) => number): Buffer {
  const table = Buffer.alloc(count * (wide ? 8 : 4));
  for (let i = 0; i < count; i++) {
    if (wide) table.writeBigUInt64BE(BigInt(value(i)), i * 8);
    else table.writeUInt32BE(value(i), i * 4);
  }
  return table;
}

/** Keep only the sample index in memory. Video data goes straight to disk. */
export class Mp4Index {
  private readonly sizes: number[] = [];
  private readonly times: number[] = [];
  private readonly keys: number[] = [];
  private config?: NonNullable<RecordingFrame["config"]>;
  private bytes = 0;

  add(frame: RecordingFrame): void {
    const { data, timestampUs, keyFrame, config } = frame;
    const time = Math.round(timestampUs / 1000);
    if (!Number.isSafeInteger(timestampUs) || timestampUs < 0 || time >= max32
        || (this.times.length ? time <= this.times.at(-1)! : time !== 0)) {
      throw new Error("录屏时间戳无效");
    }
    if (typeof keyFrame !== "boolean" || (!this.config && (!keyFrame || !config))) {
      throw new Error("录屏缺少首个 H.264 关键帧或编码参数");
    }
    if (config) {
      const { width, height, description } = config;
      if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 65535)
          || !(description instanceof ArrayBuffer) || description.byteLength < 7
          || description.byteLength > 65536 || new Uint8Array(description)[0] !== 1) {
        throw new Error("H.264 录屏参数无效");
      }
      if (this.config && (this.config.width !== width || this.config.height !== height
          || !Buffer.from(this.config.description).equals(Buffer.from(description)))) {
        throw new Error("录屏编码参数发生变化");
      }
      this.config = config;
    }
    this.bytes += data.byteLength;
    this.sizes.push(data.byteLength);
    this.times.push(time);
    if (keyFrame) this.keys.push(this.sizes.length); // MP4 samples start at 1.
  }

  finish(durationUs?: number): { mediaHeader: Buffer; movie: Buffer } {
    if (!this.config) throw new Error("录屏没有视频帧");
    const { width, height, description } = this.config;
    const last = this.times.at(-1)!;
    const duration = Math.max(last + 1, durationUs === undefined ? last + 33 : Math.round(durationUs / 1000));
    if (!Number.isSafeInteger(duration) || duration > max32) throw new Error("录屏时长无效");
    const mediaHeader = this.bytes + 8 <= max32
      ? Buffer.concat([box("free"), u32(this.bytes + 8), Buffer.from("mdat")])
      : Buffer.concat([u32(1), Buffer.from("mdat"), u64(this.bytes + 16)]);

    const clock = Buffer.concat([Buffer.alloc(8), u32(timescale), u32(duration)]);
    const mvhd = full("mvhd", 0, clock, u32(65536), u16(256), Buffer.alloc(10), matrix, Buffer.alloc(24), u32(2));
    const tkhd = full("tkhd", 7, Buffer.alloc(8), u32(1), u32(0), u32(duration), Buffer.alloc(16),
      matrix, u32(width * 65536), u32(height * 65536));
    const mdhd = full("mdhd", 0, clock, u16(0x55c4), u16(0)); // language und
    const hdlr = full("hdlr", 0, u32(0), Buffer.from("vide"), Buffer.alloc(12), Buffer.from("VideoHandler\0"));
    const vmhd = full("vmhd", 1, Buffer.alloc(8));
    const dinf = box("dinf", full("dref", 0, u32(1), full("url ", 1)));
    const avc1 = box("avc1", Buffer.alloc(6), u16(1), Buffer.alloc(16), u16(width), u16(height),
      u32(72 * 65536), u32(72 * 65536), u32(0), u16(1), Buffer.alloc(32), u16(24), u16(65535),
      box("avcC", Buffer.from(description)));

    // One sample per chunk lets readers seek directly, including across 4 GiB.
    const count = this.sizes.length;
    let position = mp4Header.length;
    const wide = position + this.bytes > max32;
    const offsets = entries(count, wide, i => {
      const offset = position;
      position += this.sizes[i]!;
      return offset;
    });
    const samples = box("stbl",
      full("stsd", 0, u32(1), avc1),
      full("stts", 0, u32(count), entries(count * 2, false, i =>
        i % 2 ? (this.times[(i + 1) / 2] ?? duration) - this.times[(i - 1) / 2]! : 1)),
      full("stss", 0, u32(this.keys.length), entries(this.keys.length, false, i => this.keys[i]!)),
      full("stsc", 0, u32(1), u32(1), u32(1), u32(1)),
      full("stsz", 0, u32(0), u32(count), entries(count, false, i => this.sizes[i]!)),
      full(wide ? "co64" : "stco", 0, u32(count), offsets)
    );
    const media = box("mdia", mdhd, hdlr, box("minf", vmhd, dinf, samples));
    return { mediaHeader, movie: box("moov", mvhd, box("trak", tkhd, media)) };
  }
}
