// 先构建应用，再运行 node scripts/smoke-save-notice.cjs。仅使用模拟视频和隔离目录。
const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, statSync } = require("node:fs");
const { dirname, extname, join, resolve } = require("node:path");
const root = resolve(__dirname, "..");

if (!process.versions.electron) {
  const env = { ...process.env, HMR_USB_AUTH_AUTO: "0" };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = require("node:child_process").spawn(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit"
  });
  child.on("error", error => { console.error(error); process.exitCode = 1; });
  child.on("exit", code => { process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow, ipcMain, shell, dialog } = require("electron");
  const { EventEmitter } = require("node:events");
  const tmp = join(root, ".tmp");
  mkdirSync(tmp, { recursive: true });
  const output = mkdtempSync(join(tmp, "save-notice-"));
  for (const key of ["userData", "videos", "pictures"]) {
    const folder = join(output, key);
    mkdirSync(folder);
    app.setPath(key, folder);
  }
  const recordings = join(app.getPath("videos"), "鸿蒙投屏助手", "录屏");
  const opened = [], requested = [], saved = [];
  const openPath = async folder => { opened.push(folder); return ""; };
  shell.openPath = openPath;
  assert.equal(shell.openPath, openPath, "必须先拦截资源管理器");
  let screenshot;
  const chooseFile = async () => ({ canceled: false, filePath: screenshot });
  dialog.showSaveDialog = chooseFile;
  assert.equal(dialog.showSaveDialog, chooseFile);
  app.on("browser-window-created", (_event, window) => {
    window.show = () => {};
    window.webContents.setBackgroundThrottling(false);
  });

  let mirror, win;
  function loadApp() {
    const on = EventEmitter.prototype.on;
    const handle = ipcMain.handle;
    EventEmitter.prototype.on = function (name, listener) {
      if (name === "status" && this.constructor.name === "MirrorBridge") mirror = this;
      return on.call(this, name, listener);
    };
    ipcMain.handle = (channel, handler) => handle.call(ipcMain, channel, async (event, ...args) => {
      switch (channel) {
        case "app:diagnostics": return { hdcCompatible: true, sdkAvailable: true, javaPath: "fixture" };
        case "devices:list": return [{ backend: "hdc", serial: "fixture", label: "模拟手机",
          transport: "USB", state: "ready", rawState: "Ready" }];
        case "mirror:start":
          mirror.currentStatus = { state: "streaming", message: "模拟投屏" };
          mirror.emit("status", mirror.currentStatus);
          return;
        case "mirror:control": case "mirror:stop": return;
        case "screen:capture-placeholder": case "screen:copy":
        case "clipboard:write": case "clipboard:paste": throw new Error("禁止访问设备或剪贴板");
        case "screen:save":
          // 无效设备标识使 captureForDevice 在调用 HDC / ADB 前直接使用渲染端的截图。
          args[0] = "";
          break;
        case "saved:open-folder": requested.push(args); break;
      }
      const result = await handler(event, ...args);
      if ((channel === "screen:save" || channel === "recording:finish") && result) {
        saved.push(result);
        event.sender.setBackgroundThrottling(false);
      }
      return result;
    });
    try { require(resolve(root, process.env.HMR_FILE_APP || "dist/main/main.cjs")); }
    finally { EventEmitter.prototype.on = on; ipcMain.handle = handle; }
    assert.ok(mirror, "未找到鸿蒙投屏桥接实例");
  }

  // 用 Canvas 产生真实视频帧，让内置录屏器编码并经正式 IPC 写入 MP4。
  async function playFixture() {
    const source = document.createElement("canvas");
    source.width = 360;
    source.height = 720;
    const ctx = source.getContext("2d");
    const video = document.querySelector("#fallback-video");
    video.muted = true;
    video.srcObject = source.captureStream(30);
    let tick = 0;
    setInterval(() => {
      ctx.fillStyle = "#234678";
      ctx.fillRect(0, 0, source.width, source.height);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(++tick % 300, 100, 40, 40);
    }, 33);
    await video.play();
  }

  function clickNotice(label) {
    const toast = document.querySelector("#toast.visible");
    const button = toast?.querySelector("#open-saved-folder");
    if (!button || button.disabled || !toast.textContent.includes(label)
      || !button.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const { x, y, width, height } = button.getBoundingClientRect();
    const hit = document.elementFromPoint(x + width / 2, y + height / 2);
    if (!hit || !button.contains(hit)) return false;
    button.click();
    return true;
  }

  const run = code => win.webContents.executeJavaScript(code, true);
  const pause = ms => new Promise(done => setTimeout(done, ms));
  async function until(check, label) {
    const end = Date.now() + 8000;
    do { if (await check()) return; await pause(50); } while (Date.now() < end);
    const toast = win && await run("document.querySelector('#toast')?.outerHTML");
    throw new Error(label + "超时，当前提示 " + toast);
  }

  async function verifyNotice(kind, folder) {
    const index = opened.length;
    const recording = kind === "recording";
    await until(() => saved.length > index, kind + " 保存");
    assert.equal(dirname(saved[index]), folder);
    assert.equal(extname(saved[index]), recording ? ".mp4" : ".png");
    assert.ok(statSync(saved[index]).size > 0, "保存文件为空");
    const label = recording ? "录屏已保存" : "截图已保存";
    await until(() => run("(" + clickNotice + ")(" + JSON.stringify(label) + ")"), label + "按钮");
    await until(() => opened.length > index, kind + " 打开文件夹");
    assert.deepEqual(requested[index], [kind]);
    assert.equal(opened[index], folder);
  }

  const deadline = setTimeout(() => { console.error("保存提示验证超时"); app.exit(1); }, 50000);
  app.whenReady().then(async () => {
    loadApp();
    await until(() => win = BrowserWindow.getAllWindows()[0], "创建窗口");
    await until(() => run("!!window.hmRemote && document.querySelector('#device-select')?.value === 'hdc:fixture' && !document.querySelector('#connect-button').disabled"), "选择模拟手机");
    assert.equal(win.isVisible(), false);
    await run("document.querySelector('#connect-button').click()");
    await until(() => run("!document.querySelector('#record-button').disabled"), "模拟连接");
    await run("(" + playFixture + ")()");
    await until(() => run("!document.querySelector('#fallback-video').hidden"), "模拟画面");
    for (const mode of ["full", "compact"]) {
      await run("window.hmRemote.setWindowMode('" + mode + "')");
      await until(() => run("document.querySelector('#app').dataset.windowMode === '" + mode + "'"), mode);
      await run("document.querySelector('#record-button').click()");
      await until(() => run("document.querySelector('#record-button').getAttribute('aria-pressed') === 'true' && !document.querySelector('#record-button').disabled"), "开始录屏");
      await pause(500);
      await run("document.querySelector('#record-button').click()");
      await verifyNotice("recording", recordings);
      const folder = join(output, "另选的截图目录 " + mode);
      mkdirSync(folder);
      screenshot = join(folder, "模拟手机.png");
      await run("document.querySelector('#screenshot-button').click()");
      await verifyNotice("screenshot", folder);
    }
    assert.equal(saved.length, 4);
    assert.equal(opened.length, 4);
    assert.equal(requested.length, 4);
    clearTimeout(deadline);
    console.log("完整和极简模式的录屏、截图保存提示及目录打开验证通过", output);
    app.exit(0);
  }).catch(error => { clearTimeout(deadline); console.error(error); app.exit(1); });
}
