// Run with node scripts/smoke-recording.cjs [seconds]. No phone or real desktop content.
const { join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { mkdirSync, writeFileSync } = require("node:fs");
const checkMp4Playback = require("./mp4-playback.cjs");
const seconds = Number(process.argv[2] ?? 5);
if (!Number.isFinite(seconds) || seconds < 2) throw new Error("Choose a recording length of at least two seconds");

if (!process.versions.electron) {
  const { spawn } = require("node:child_process");
  const { buildSync } = require("esbuild");
  const output = resolve(".tmp", "mp4-smoke-" + Date.now());
  mkdirSync(output, { recursive: true });
  buildSync({ entryPoints: ["src/main/recordingFile.ts"], outfile: join(output, "file.cjs"), bundle: true, platform: "node", format: "cjs" });
  buildSync({ entryPoints: ["src/renderer/screenRecorder.ts"], outfile: join(output, "recorder.js"), bundle: true, format: "iife", globalName: "recording" });
  writeFileSync(join(output, "page.html"), '<!doctype html><title>MP4 recording test</title><script src="recorder.js"></script>');
  writeFileSync(join(output, "preload.cjs"), `
    const { contextBridge, ipcRenderer } = require("electron");
    contextBridge.exposeInMainWorld("api", {
      beginRecording: () => ipcRenderer.invoke("begin"),
      appendRecording: (id, frame) => ipcRenderer.invoke("append", id, frame),
      finishRecording: (id, duration) => ipcRenderer.invoke("finish", id, duration)
    });
  `);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [__filename, String(seconds), output], { env, windowsHide: true, stdio: "inherit" });
  child.on("error", error => { console.error(error); process.exitCode = 1; });
  child.on("exit", code => { process.exitCode = code ?? 1; });
} else {
  const output = process.argv[3];
  const { app, BrowserWindow, ipcMain } = require("electron");
  const { RecordingFile } = require(join(output, "file.cjs"));
  const file = new RecordingFile();
  const path = join(output, "sample.mp4");
  let frames = 0, keys = 0;
  app.setPath("userData", join(output, "profile"));
  ipcMain.handle("begin", () => ({ id: file.begin(path) }));
  ipcMain.handle("append", (_event, id, frame) => {
    frames++;
    if (frame.keyFrame) keys++;
    return file.append(id, frame);
  });
  ipcMain.handle("finish", (_event, id, duration) => file.finish(id, duration));
  setTimeout(() => { console.error("Timed out"); app.exit(1); }, seconds * 1000 + 45000);
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, webPreferences: { preload: join(output, "preload.cjs"), backgroundThrottling: false } });
    await win.loadFile(join(output, "page.html"));
    const run = code => win.webContents.executeJavaScript(code, true);
    const messages = await run(`(async () => {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      canvas.width = canvas.videoWidth = 720;
      canvas.height = canvas.videoHeight = 1280;
      canvas.readyState = 2;
      const started = performance.now();
      const paint = () => {
        const elapsed = (performance.now() - started) / 1000;
        ctx.fillStyle = "hsl(" + (elapsed * 90) + " 60% 25%)";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = "white";
        ctx.font = "bold 80px sans-serif";
        ctx.fillText(elapsed.toFixed(2) + " s", 100, 240);
      };
      paint();
      const timer = setInterval(paint, 33);
      const messages = [];
      const controller = new recording.ScreenRecorder(window.api, () => canvas, () => true, () => {}, msg => messages.push(msg));
      await controller.start();
      await new Promise(resolve => setTimeout(resolve, ${seconds * 1000}));
      clearInterval(timer);
      await controller.stop();
      return messages;
    })()`);
    console.log(messages, { frames, keys });
    if (!messages.at(-1)?.includes("录屏已保存") || keys < 2 || file.active) throw new Error("Recording failed");
    const playback = await run(`(${checkMp4Playback.toString()})(${JSON.stringify(pathToFileURL(path).href)})`);
    if (Math.abs(playback.duration - seconds) > 1) throw new Error("Unexpected MP4 duration");
    console.log("MP4 playback and seeking passed", playback);
    app.exit(0);
  }).catch(error => { console.error(error); app.exit(1); });
}
