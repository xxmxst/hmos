import { afterEach, describe, expect, it, vi } from "vitest";
import { ScreenRecorder } from "./screenRecorder";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function setup() {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const video = { videoWidth: 1079, videoHeight: 2400, readyState: 2 };
  const drawImage = vi.fn();
  const closeFrame = vi.fn();
  const closeEncoder = vi.fn();
  const configure = vi.fn();
  const flush = vi.fn().mockResolvedValue(undefined);
  const notify = vi.fn();
  const canvas = { width: 0, height: 0, getContext: () => ({ fillRect() {}, drawImage }) };
  vi.stubGlobal("document", { createElement: () => canvas });
  vi.stubGlobal("VideoFrame", class {
    timestamp: number;
    close = closeFrame;
    constructor(_source: unknown, init: VideoFrameInit) { this.timestamp = init.timestamp!; }
  });
  const support = vi.fn().mockResolvedValue({ supported: true });
  vi.stubGlobal("VideoEncoder", class {
    static isConfigSupported = support;
    state = "configured";
    configure = configure;
    close = closeEncoder;
    flush = flush;
    constructor(private readonly init: VideoEncoderInit) {}
    encode(frame: VideoFrame, { keyFrame }: VideoEncoderEncodeOptions) {
      this.init.output({
        type: keyFrame ? "key" : "delta", timestamp: frame.timestamp, byteLength: 8, copyTo: () => {}
      } as unknown as EncodedVideoChunk, keyFrame ? {
        decoderConfig: { codec: "avc1.420032", description: new Uint8Array([1, 2, 3]) }
      } : {});
    }
  });
  const api = {
    beginRecording: vi.fn().mockResolvedValue({ id: "test-session" }),
    appendRecording: vi.fn().mockResolvedValue(undefined),
    finishRecording: vi.fn().mockResolvedValue("test.mp4")
  };
  const recorder = new ScreenRecorder(api as never, () => video as never, () => true, () => {}, notify);
  return { recorder, api, notify, configure, closeEncoder, closeFrame, flush, canvas, drawImage, video, support };
}

describe("MP4 screen recording", () => {
  it("releases the session on encoder startup failure", async () => {
    const { recorder, configure, api, closeEncoder } = setup();
    configure.mockImplementation(() => { throw new Error("Encoder unavailable"); });
    await expect(recorder.start()).rejects.toThrow("Encoder unavailable");
    await expect(recorder.stop()).resolves.toBeUndefined();
    expect(recorder.busy).toBe(false);
    expect(recorder.recording).toBe(false);
    expect(api.finishRecording).toHaveBeenCalledOnce();
    expect(closeEncoder).toHaveBeenCalledOnce();
  });

  it("does not reserve a file on unsupported systems", async () => {
    const { recorder, support, api } = setup();
    support.mockResolvedValue({ supported: false });
    await expect(recorder.start()).rejects.toThrow("H.264");
    expect(api.beginRecording).not.toHaveBeenCalled();
    expect(recorder.busy).toBe(false);
  });

  it("cancels a start waiting for the main process and awaits the close", async () => {
    const { recorder, api } = setup();
    let release!: () => void;
    api.beginRecording.mockImplementation(() => new Promise(resolve => {
      release = () => resolve({ id: "cancelled" });
    }));
    const start = recorder.start();
    await vi.advanceTimersByTimeAsync(0);
    const stop = recorder.stop();
    release();
    await Promise.all([start, stop]);
    expect(api.finishRecording).toHaveBeenCalledWith("cancelled");
    expect(api.appendRecording).not.toHaveBeenCalled();
    expect(recorder.recording).toBe(false);
  });

  it("keeps one timeline across rotation, a stalled source and concurrent stop requests", async () => {
    const { recorder, api, configure, closeEncoder, closeFrame, canvas, video, drawImage, flush, notify } = setup();
    await recorder.start();
    expect(configure).toHaveBeenCalledWith(expect.objectContaining({ width: 1080, height: 2400, avc: { format: "avc" } }));
    video.readyState = 0;
    await vi.advanceTimersByTimeAsync(1200);
    expect(api.appendRecording).toHaveBeenCalledTimes(1);
    video.readyState = 2;
    video.videoWidth = 2400;
    video.videoHeight = 1080;
    await vi.advanceTimersByTimeAsync(1300);
    await Promise.all([recorder.stop(), recorder.stop()]);
    expect(canvas.width).toBe(1080);
    expect(drawImage).toHaveBeenLastCalledWith(video, 0, 957, 1080, 486);
    const frames = api.appendRecording.mock.calls.map(call => call[1]);
    expect(frames[0]).toMatchObject({ timestampUs: 0, keyFrame: true, config: { width: 1080, height: 2400 } });
    expect(frames[1].timestampUs).toBeGreaterThanOrEqual(1200000);
    expect(frames.filter(frame => frame.keyFrame)).toHaveLength(3);
    expect(closeFrame).toHaveBeenCalledTimes(frames.length);
    expect(closeEncoder).toHaveBeenCalledOnce();
    expect(flush).toHaveBeenCalledOnce();
    expect(api.finishRecording).toHaveBeenCalledOnce();
    expect(api.finishRecording).toHaveBeenCalledWith("test-session", 2500000);
    expect(notify).toHaveBeenLastCalledWith("录屏已保存：test.mp4", "recording");
    expect(recorder.busy).toBe(false);
  });

  it("does not report a failed write as saved", async () => {
    const { recorder, api, notify } = setup();
    api.appendRecording.mockRejectedValue(new Error("没有可用磁盘空间"));
    await recorder.start();
    await vi.advanceTimersByTimeAsync(50);
    await recorder.stop();
    expect(recorder.recording).toBe(false);
    expect(api.finishRecording).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenLastCalledWith("没有可用磁盘空间");
    expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("录屏已保存"));
  });
});
