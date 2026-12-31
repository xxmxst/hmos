import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { attachScrcpyClipboard, MAX_DEVICE_CLIPBOARD_BYTES, ScrcpyDeviceMessageParser } from "./scrcpyDeviceMessages";
import { encodeScrcpyControl } from "./scrcpyProtocol";
import { AdbMirror } from "./adbMirror";
import type { MirrorStatus } from "../shared/types";

function clipboardMessage(text: string): Buffer {
  const payload = Buffer.from(text, "utf8"), header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}
function fixture() {
  const receive = vi.fn(), error = vi.fn();
  const parser = new ScrcpyDeviceMessageParser(receive, error);
  return { parser, receive, error };
}

describe("scrcpy device clipboard stream", () => {
  it("delivers phone-side copy notifications without any preceding PC copy request", () => {
    const socket = new EventEmitter(), receive = vi.fn(), error = vi.fn();
    attachScrcpyClipboard(socket, () => true, receive, error);
    socket.emit("data", clipboardMessage("手机菜单复制：中文🙂"));
    socket.emit("data", clipboardMessage("再次复制同一选区"));
    socket.emit("data", clipboardMessage("再次复制同一选区"));
    expect(receive.mock.calls).toEqual([["手机菜单复制：中文🙂"], ["再次复制同一选区"], ["再次复制同一选区"]]);
    expect(error).not.toHaveBeenCalled();
    socket.emit("close");
    socket.emit("data", clipboardMessage("断开后的内容"));
    expect(receive).toHaveBeenCalledTimes(3);
  });
  it("waits for the complete UTF-8 message across arbitrary packet boundaries", () => {
    const f = fixture(), text = "中文\r\ncopy🙂\n末行", packet = clipboardMessage(text);
    for (const byte of packet.subarray(0, -1)) f.parser.push(Buffer.from([byte]));
    expect(f.receive).not.toHaveBeenCalled();
    f.parser.push(packet.subarray(-1));
    expect(f.receive).toHaveBeenCalledWith(text); expect(f.receive).toHaveBeenCalledTimes(1);
    expect(f.error).not.toHaveBeenCalled();
  });
  it("consumes clipboard acknowledgements and UHID messages without misreading them as text", () => {
    const f = fixture();
    const ack = Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 7]);
    const hid = Buffer.from([2, 0, 1, 0, 2, 0xff, 0xaa]);
    const packets = Buffer.concat([ack, clipboardMessage("first"), hid, clipboardMessage("第二条")]);
    for (let i = 0; i < packets.length; i += 3) f.parser.push(packets.subarray(i, i + 3));
    expect(f.receive.mock.calls).toEqual([["first"], ["第二条"]]); expect(f.error).not.toHaveBeenCalled();
  });
  it("preserves empty text, BOM, and repeat copies instead of caching the last value", () => {
    const f = fixture();
    f.parser.push(Buffer.concat([clipboardMessage(""), clipboardMessage("\uFEFFsame"), clipboardMessage("\uFEFFsame")]));
    expect(f.receive.mock.calls).toEqual([[""], ["\uFEFFsame"], ["\uFEFFsame"]]);
  });
  it("accepts the protocol size boundary", () => {
    const f = fixture(), text = "a".repeat(MAX_DEVICE_CLIPBOARD_BYTES);
    const packet = clipboardMessage(text);
    f.parser.push(packet.subarray(0, 5000)); f.parser.push(packet.subarray(5000));
    expect(f.receive).toHaveBeenCalledWith(text); expect(f.error).not.toHaveBeenCalled();
  });
  it("rejects oversized headers without waiting for payload or resynchronizing at guessed offsets", () => {
    const f = fixture(), header = Buffer.alloc(5); header.writeUInt32BE(0xffffffff, 1);
    f.parser.push(header); f.parser.push(clipboardMessage("ignored"));
    expect(f.error).toHaveBeenCalledTimes(1); expect(f.receive).not.toHaveBeenCalled();
  });
  it.each([
    Buffer.from([0, 0, 0, 0, 1, 0xff]), clipboardMessage("bad\0text"), Buffer.from([255])
  ])("rejects invalid UTF-8, embedded NUL, or unknown message types", packet => {
    const f = fixture(); f.parser.push(packet);
    expect(f.error).toHaveBeenCalledTimes(1); expect(f.receive).not.toHaveBeenCalled();
  });
  it("discards partial bytes and ignores late events after cleanup", () => {
    const socket = new EventEmitter(), receive = vi.fn(), error = vi.fn();
    const dispose = attachScrcpyClipboard(socket, () => true, receive, error);
    const packet = clipboardMessage("old session");
    socket.emit("data", packet.subarray(0, 7)); dispose();
    socket.emit("data", packet.subarray(7)); socket.emit("data", clipboardMessage("late"));
    expect(receive).not.toHaveBeenCalled(); expect(socket.listenerCount("data")).toBe(0);
    expect(socket.listenerCount("close")).toBe(0);
  });
  it("drops old/inactive replies while retaining stream framing across a local video recovery", () => {
    const socket = new EventEmitter(), receive = vi.fn(), error = vi.fn(); let active = true;
    attachScrcpyClipboard(socket, () => active, receive, error);
    const old = clipboardMessage("old"); socket.emit("data", old.subarray(0, 6));
    active = false; socket.emit("data", old.subarray(6));
    active = true; socket.emit("data", clipboardMessage("fresh"));
    expect(receive.mock.calls).toEqual([["fresh"]]); expect(error).not.toHaveBeenCalled();
    socket.emit("close"); expect(socket.listenerCount("data")).toBe(0);
  });
  it("isolates a malformed clipboard response from video and socket lifecycle", () => {
    const socket = new EventEmitter(), close = vi.fn(), error = vi.fn(); socket.on("close", close);
    attachScrcpyClipboard(socket, () => true, vi.fn(), error);
    socket.emit("data", Buffer.from([127]));
    expect(error).toHaveBeenCalledTimes(1); expect(close).not.toHaveBeenCalled();
  });
});

describe("Android copy and cut commands", () => {
  const screen = { width: 1080, height: 2400, rotation: 0 as const };
  it.each([["KeyC", 1], ["KeyX", 2]] as const)("requests %s and its resulting clipboard atomically", (key, copyKey) => {
    expect(encodeScrcpyControl({ kind: "keyboard", key, ctrl: true, shift: false, alt: false }, screen))
      .toEqual([Buffer.from([8, copyKey])]);
  });
  it("preserves other key chords, Unicode input and host-to-phone paste", () => {
    for (const flags of [{ ctrl: false, alt: false, shift: false }, { ctrl: true, alt: false, shift: true }, { ctrl: true, alt: true, shift: false }]) {
      expect(encodeScrcpyControl({ kind: "keyboard", key: "KeyC", ...flags }, screen).every(message => message[0] === 0)).toBe(true);
    }
    const messages = encodeScrcpyControl({ kind: "text", text: "中文🙂" }, screen);
    expect(messages[0]?.[0]).toBe(9); expect(messages[0]?.subarray(14).toString()).toBe("中文🙂");
    expect(messages.some(message => message[0] === 8)).toBe(false);
  });
  it("routes copy through the current mirror socket and refuses it after disconnect", async () => {
    const mirror = new AdbMirror({ hdc: null, java: null, sdkJar: "sdk.jar", bridgeJar: "bridge.jar" });
    const writes: Buffer[] = [];
    const socket = { destroyed: false, writableLength: 0,
      write: (data: Buffer, done: () => void) => { writes.push(data); done(); },
      destroy: () => { socket.destroyed = true; } };
    const internal = mirror as unknown as { controlSocket: typeof socket; currentStatus: MirrorStatus; disposeClipboard: () => void };
    internal.controlSocket = socket; internal.currentStatus = { state: "streaming", message: "", screen };
    const dispose = vi.fn(); internal.disposeClipboard = dispose;
    const command = { kind: "keyboard" as const, key: "KeyC" as const, ctrl: true, alt: false, shift: false };
    await mirror.control(command); expect(writes).toEqual([Buffer.from([8, 1])]);
    await mirror.stop(); expect(dispose).toHaveBeenCalledTimes(1);
    await expect(mirror.control(command)).rejects.toThrow("尚未就绪"); expect(writes).toHaveLength(1);
  });
});
