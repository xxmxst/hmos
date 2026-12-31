import type { HmRemoteApi, RecordingFrame } from "../shared/types";

const fps = 30;
const keyIntervalUs = 1_000_000;

function encoderConfig(width: number, height: number): VideoEncoderConfig {
  // AVC baseline has no B-frames. Select the lowest level fitting 30 fps.
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  const level = blocks <= 3600 ? "1f" : blocks <= 5120 ? "20"
    : blocks <= 8192 ? "28" : blocks <= 8704 ? "2a"
    : blocks <= 19660 ? "32" : blocks <= 32768 ? "33" : "34";
  return {
    codec: "avc1.4200" + level, width, height, framerate: fps, bitrate: 8_000_000,
    latencyMode: "realtime", avc: { format: "avc" }
  };
}

function copyDescription(value: AllowSharedBufferSource): ArrayBuffer {
  const bytes = ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
  return bytes.slice().buffer;
}

export class ScreenRecorder {
  private generation = 0;
  private starting: Promise<void> | null = null;
  private completed: Promise<void> | null = null;
  private endCapture: (() => Promise<void>) | null = null;
  busy = false;
  recording = false;

  constructor(
    private readonly api: HmRemoteApi,
    private readonly source: () => HTMLVideoElement | null,
    private readonly canStart: () => boolean,
    private readonly changed: () => void,
    private readonly notify: (message: string, saved?: "recording") => void
  ) {}

  async start(): Promise<void> {
    if (this.busy || this.recording || !this.canStart()) return;
    this.busy = true;
    this.changed();
    this.starting = this.begin(++this.generation);
    try { await this.starting; }
    finally { this.starting = null; this.busy = false; this.changed(); }
  }

  private async begin(generation: number): Promise<void> {
    const video = this.source();
    if (!video?.videoWidth || !video.videoHeight || video.readyState < 2) return;
    const canvas = document.createElement("canvas");
    // AVC 4:2:0 requires even dimensions. Keep this canvas fixed on rotation.
    canvas.width = Math.ceil(video.videoWidth / 2) * 2;
    canvas.height = Math.ceil(video.videoHeight / 2) * 2;
    const { width, height } = canvas;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("无法创建录屏画布");
    const config = encoderConfig(width, height);
    if (typeof VideoEncoder === "undefined" || !(await VideoEncoder.isConfigSupported(config)).supported) {
      throw new Error("当前系统不支持此分辨率的 H.264 录屏，请降低画质后重试");
    }
    if (generation !== this.generation || !this.canStart()) return;
    const session = await this.api.beginRecording();
    if (!session) return;
    const { id } = session;
    if (generation !== this.generation || !this.canStart()) {
      await this.api.finishRecording(id);
      return;
    }

    let failure: Error | null = null;
    let queue = Promise.resolve();
    let queuedBytes = 0;
    const fail = (error: unknown) => {
      failure ??= error instanceof Error ? error : new Error("录屏编码或写入失败");
      if (this.recording) void this.stop();
    };
    const output: EncodedVideoChunkOutputCallback = (chunk, metadata) => {
      if (failure) return;
      if (queuedBytes + chunk.byteLength > 16 * 1024 * 1024) {
        fail(new Error("录屏保存速度不足，已停止录制"));
        return;
      }
      try {
        const data = new ArrayBuffer(chunk.byteLength);
        chunk.copyTo(data);
        const frame: RecordingFrame = { data, timestampUs: chunk.timestamp, keyFrame: chunk.type === "key" };
        const description = metadata?.decoderConfig?.description;
        if (description) frame.config = { width, height, description: copyDescription(description) };
        queuedBytes += data.byteLength;
        queue = queue.then(() => this.api.appendRecording(id, frame))
          .catch(fail).finally(() => { queuedBytes -= data.byteLength; });
      } catch (error) { fail(error); }
    };

    let encoder: VideoEncoder | undefined;
    try {
      encoder = new VideoEncoder({ output, error: fail });
      encoder.configure(config);
      const started = performance.now();
      const elapsedUs = () => Math.round((performance.now() - started) * 1000);
      let nextKey = 0;
      let previous = -1000;
      const capture = (timestamp: number) => {
        if (!encoder || encoder.encodeQueueSize >= 3 || timestamp - previous < 1000) return;
        const current = this.source();
        if (!current?.videoWidth || !current.videoHeight || current.readyState < 2) return;
        const scale = Math.min(width / current.videoWidth, height / current.videoHeight);
        const w = current.videoWidth * scale, h = current.videoHeight * scale;
        context.fillStyle = "black";
        context.fillRect(0, 0, width, height);
        context.drawImage(current, (width - w) / 2, (height - h) / 2, w, h);
        const frame = new VideoFrame(canvas, { timestamp });
        try {
          const keyFrame = timestamp >= nextKey;
          encoder.encode(frame, { keyFrame });
          previous = timestamp;
          if (keyFrame) nextKey = timestamp + keyIntervalUs;
        } finally { frame.close(); }
      };
      capture(0);
      if (!nextKey) throw new Error("录屏启动时视频尚未就绪");
      const timer = setInterval(() => {
        try { capture(elapsedUs()); } catch (error) { fail(error); }
      }, 1000 / fps);
      this.endCapture = async () => {
        clearInterval(timer);
        const duration = elapsedUs();
        try { if (encoder?.state === "configured") await encoder.flush(); }
        catch (error) { fail(error); }
        finally { if (encoder?.state !== "closed") encoder?.close(); }
        await queue;
        const path = await this.api.finishRecording(id, duration);
        if (failure) throw failure;
        if (!path) throw new Error("未收到有效录屏帧，请降低画质后重试");
        this.notify(`录屏已保存：${path}`, "recording");
      };
      this.recording = true;
      this.notify("已开始录屏，结束后自动保存到系统视频目录（仅画面，MP4）");
    } catch (error) {
      if (encoder?.state !== "closed") encoder?.close();
      await this.api.finishRecording(id).catch(() => {});
      throw error;
    }
  }

  async stop(): Promise<void> {
    ++this.generation;
    if (this.starting) await this.starting.catch(() => {});
    if (!this.endCapture) { await this.completed; return; }
    const end = this.endCapture;
    this.endCapture = null;
    this.recording = false;
    this.busy = true;
    this.changed();
    this.completed = end().catch(error => {
      this.notify(error instanceof Error ? error.message : "录屏保存失败");
    }).finally(() => {
      this.completed = null;
      this.busy = false;
      this.changed();
    });
    await this.completed;
  }
}
