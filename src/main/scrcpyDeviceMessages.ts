import type { EventEmitter } from "node:events";

export const MAX_DEVICE_CLIPBOARD_BYTES = 256 * 1024 - 5;

/** scrcpy 3/4/5 device-to-host messages share this stream framing. */
export class ScrcpyDeviceMessageParser {
  private pending = Buffer.alloc(0);
  private failed = false;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  constructor(private readonly receive: (text: string) => void, private readonly onError: () => void) {}

  push(chunk: Buffer): void {
    if (this.failed) return;
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    try {
      while (this.pending.length) {
        const type = this.pending[0];
        let size: number;
        if (type === 0) {
          if (this.pending.length < 5) return;
          const length = this.pending.readUInt32BE(1);
          if (length > MAX_DEVICE_CLIPBOARD_BYTES) throw new Error("Invalid clipboard length");
          size = 5 + length;
        } else if (type === 1) {
          size = 9; // SET_CLIPBOARD acknowledgement, not text.
        } else if (type === 2) {
          if (this.pending.length < 5) return;
          size = 5 + this.pending.readUInt16BE(3); // UHID output.
        } else {
          throw new Error("Unknown device message");
        }
        if (this.pending.length < size) return;
        const packet = this.pending.subarray(0, size);
        this.pending = this.pending.subarray(size);
        if (type === 0) {
          const text = this.decoder.decode(packet.subarray(5));
          if (text.includes("\0")) throw new Error("Invalid clipboard text");
          this.receive(text);
        }
      }
    } catch {
      this.dispose();
      this.onError();
    }
  }

  dispose(): void { this.failed = true; this.pending = Buffer.alloc(0); }
}

/** Ignore late replies from a closed/replaced connection, including buffered partial messages. */
export function attachScrcpyClipboard(
  socket: Pick<EventEmitter, "on" | "removeListener">,
  active: () => boolean,
  receive: (text: string) => void,
  onError: () => void
): () => void {
  const parser = new ScrcpyDeviceMessageParser(text => { if (active()) receive(text); },
    () => { if (active()) onError(); });
  // Keep framing while video recovery temporarily suspends delivery on the same socket.
  const onData = (chunk: Buffer) => parser.push(chunk);
  const dispose = () => {
    socket.removeListener("data", onData);
    socket.removeListener("close", dispose);
    parser.dispose();
  };
  socket.on("data", onData);
  socket.on("close", dispose);
  return dispose;
}
