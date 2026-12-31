const { join, resolve } = require("node:path");
const { mkdirSync, writeFileSync, readdirSync, statSync } = require("node:fs");
const assert = require("node:assert/strict");

// 显式运行时连接唯一 Android USB 手机。输入/剪切用模拟控制回复，实机使用独立控制会话改变并恢复剪贴板，不向应用粘贴。
// 不输出手机剪贴板内容；测试结束恢复电脑原有的常用剪贴板格式。
if (!process.versions.electron) {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = require("node:child_process").spawn(require("electron"), [__filename], {
    cwd: process.cwd(), env, windowsHide: true, stdio: "inherit"
  });
  child.on("error", error => { console.error(error.message); process.exitCode = 1; });
  child.on("exit", code => { process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow, clipboard, ipcMain } = require("electron");
  const { EventEmitter } = require("node:events");
  const originalEmit = EventEmitter.prototype.emit;
  let mirror, window, peer, done = false, live = false, copies = 0, cuts = 0, liveReplies = 0, lastLiveText;
  const sourceText = "Android 选中文字\n中文、English、🙂";
  const typed = [], originalClipboard = { text: clipboard.readText(), html: clipboard.readHTML(), rtf: clipboard.readRTF() };
  const originalImage = clipboard.readImage();
  if (!originalImage.isEmpty()) originalClipboard.image = originalImage;
  const restoreClipboard = () => clipboard.write(originalClipboard);
  const output = resolve(process.cwd(), ".tmp", `android-clipboard-${Date.now()}`);
  const userData = join(output, "user-data"), videos = join(output, "videos");
  mkdirSync(userData, { recursive: true }); mkdirSync(videos, { recursive: true });
  writeFileSync(join(userData, "window-state.json"), JSON.stringify({ mode: "full" }));
  app.setPath("userData", userData); app.setPath("videos", videos);
  EventEmitter.prototype.emit = function (event, ...args) {
    if (this.constructor.name === "AdbMirror") mirror = this;
    return originalEmit.call(this, event, ...args);
  };
  // Only focus the desktop keyboard sink. Never send the synthetic pointer events to the phone.
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, (event, ...args) => {
    if (channel === "mirror:control" && args[0]?.kind === "touch") return;
    return listener(event, ...args);
  });
  app.on("browser-window-created", (_event, target) => { target.show = () => {}; target.webContents.setBackgroundThrottling(false); });
  app.on("before-quit", event => { if (!done) event.preventDefault(); });
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, label, timeout = 20000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await check()) return; await pause(100); }
    throw new Error(`Timed out: ${label}`);
  }
  const run = code => window.webContents.executeJavaScript(code, true);
  const key = key => run(`document.querySelector('#keyboard-input').dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},ctrlKey:true,bubbles:true,cancelable:true}))`);
  const deadline = setTimeout(() => { restoreClipboard(); console.error("Clipboard smoke timed out"); app.exit(1); }, 100000);
  app.whenReady().then(async () => {
    require(join(process.cwd(), "dist/main/main.cjs"));
    ipcMain.handle = handle;
    app.removeAllListeners("window-all-closed"); app.on("window-all-closed", () => {});
    await until(() => window = BrowserWindow.getAllWindows()[0], "window");
    await until(() => run("!!window.hmRemote && document.querySelector('#device-select').options.length>0"), "devices");
    const devices = (await run("window.hmRemote.listDevices()")).filter(d => d.backend === "adb" && d.state === "ready" && d.transport === "USB");
    assert.equal(devices.length, 1, "Test requires exactly one ready Android USB device");
    await run(`document.querySelector('#device-select').value=${JSON.stringify("adb:" + devices[0].serial)}; document.querySelector('#device-select').dispatchEvent(new Event('change')); document.querySelector('#connect-button').click()`);
    await until(() => mirror?.status.state === "streaming", "video");
    const socket = mirror.controlSocket, originalWrite = socket.write.bind(socket);
    socket.write = function (data, callback) {
      if (live) {
        // Exercise the real Unicode control path but never paste test text into the user's app.
        if (data[0] === 9) { data = Buffer.from(data); data[9] = 0; }
        return originalWrite(data, callback);
      }
      if (data[0] === 8) {
        if (data[1] === 1) copies++; else if (data[1] === 2) cuts++; else throw new Error("Unexpected copy key");
        const text = Buffer.from(sourceText), header = Buffer.alloc(5); header.writeUInt32BE(text.length, 1);
        const packet = Buffer.concat([header, text]);
        setImmediate(() => { socket.emit("data", packet.subarray(0, 7)); socket.emit("data", packet.subarray(7)); });
      } else if (data[0] === 9) typed.push(data.subarray(14).toString("utf8"));
      else if (data[0] === 1) typed.push(data.subarray(5).toString("utf8"));
      else throw new Error("Unexpected synthetic control message");
      callback?.(); return true;
    };
    await run(`window.__focusCopy=()=>{
      const v=Array.from(document.querySelectorAll('video')).find(v=>!v.hidden&&v.videoWidth>0),r=v.getBoundingClientRect();
      v.setPointerCapture=()=>{};
      const p={clientX:r.left+r.width/2,clientY:r.top+r.height/2,button:0,pointerId:991,bubbles:true,cancelable:true};
      v.dispatchEvent(new PointerEvent('pointerdown',p));v.dispatchEvent(new PointerEvent('pointerup',p));
      return document.activeElement===document.querySelector('#keyboard-input');
    }; void 0`);
    await run("document.querySelector('#record-button').click()");
    await until(() => run("document.querySelector('#record-button').getAttribute('aria-pressed')==='true'"), "recording");
    for (const mode of ["full", "compact"]) {
      await run(`window.hmRemote.setWindowMode('${mode}')`); await pause(200);
      assert(await run("__focusCopy()"));
      clipboard.writeText("computer sentinel"); await key("c");
      await until(() => clipboard.readText() === sourceText, `${mode} copy`);
      await until(() => run("document.querySelector('#toast').textContent==='手机文字已复制到电脑'"), "copy toast");
      clipboard.writeText("changed on computer"); await key("c");
      await until(() => clipboard.readText() === sourceText, "repeat copy of same phone text");
    }
    assert.equal(copies, 4);
    clipboard.writeText("cut sentinel"); await key("x");
    await until(() => clipboard.readText() === sourceText, "cut result"); assert.equal(cuts, 1);
    const sentinel = "keep desktop clipboard"; clipboard.writeText(sentinel);
    await run(`const input=document.querySelector('#keyboard-input');
      input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'c',ctrlKey:true,isComposing:true,bubbles:true,cancelable:true}));
      input.dispatchEvent(new CompositionEvent('compositionend',{data:'中文🙂',bubbles:true}));
      input.dispatchEvent(new InputEvent('input',{data:'中文🙂',inputType:'insertText',bubbles:true}));`);
    await until(() => typed.length === 1, "Chinese input"); assert.equal(copies, 4);
    assert.equal(typed[0], "中文🙂"); assert.equal(clipboard.readText(), sentinel);
    await key("v"); await until(() => typed.length === 2, "PC paste to phone");
    assert.equal(typed[1], sentinel); assert.equal(clipboard.readText(), sentinel);
    console.log("Full/compact Ctrl+C and repeat copy, Ctrl+X, Chinese/emoji/newlines, IME and Ctrl+V passed (synthetic phone content)");
    mirror.on("clipboard", text => { if (live) { lastLiveText = text; liveReplies++; } });
    assert(mirror.child.spawnargs.includes("clipboard_autosync=true"), "Main server must subscribe to clipboard changes");
    live = true;
    const { openClipboardPeer } = require("./fixtures/clipboard-peer.cjs");
    peer = await openClipboardPeer(mirror);
    const originalPhone = await peer.get();
    for (const mode of ["full", "compact", "minimized"]) {
      if (mode === "minimized") window.minimize();
      else await run(`window.hmRemote.setWindowMode('${mode}')`);
      // Independent producer uses the actual phone ClipboardManager; the app sends no copy request.
      const text = `Phone copy ${mode} ${Date.now()} 中文\n🙂`;
      const before = liveReplies;
      clipboard.writeText("PC sentinel before phone copy");
      await peer.set(text);
      await until(() => liveReplies > before && clipboard.readText() === text, `${mode} unsolicited phone clipboard sync`);
      assert.equal(lastLiveText, text);
    }
    console.log("Live phone clipboard changes auto-synced without PC Ctrl+C in full, compact and minimized modes");
    const beforeOwnWrite = liveReplies;
    clipboard.writeText("PC clipboard must survive Unicode injection");
    const unicode = `电脑输入 中文🙂 ${Date.now()}`;
    await mirror.control({ kind: "text", text: unicode }); // Actual input path; socket wrapper disables only paste.

    await until(async () => await peer.get() === unicode, "phone clipboard updated by main session");
    await pause(700);
    assert.equal(liveReplies, beforeOwnWrite, "Main-session clipboard writes must not echo to the PC");
    assert.equal(clipboard.readText(), "PC clipboard must survive Unicode injection");
    await peer.close(); peer = null;
    await until(() => clipboard.readText() === originalPhone, "original phone clipboard restored");
    console.log("Main-session Unicode clipboard writes did not echo; original phone text restored without logging its content");
    assert.equal(mirror.status.state, "streaming");
    assert(await run("document.querySelector('#record-button').getAttribute('aria-pressed')==='true'"));
    window.close(); await until(() => window.isDestroyed(), "recording saved on close");
    const folder = join(videos, "鸿蒙投屏助手", "录屏"), files = readdirSync(folder).filter(f => f.endsWith(".mp4"));
    assert.equal(files.length, 1); assert(statSync(join(folder, files[0])).size > 1000);
    const saved = "closed session sentinel"; clipboard.writeText(saved);
    socket.emit("data", Buffer.from([0, 0, 0, 0, 3, 98, 97, 100]));
    assert.equal(clipboard.readText(), saved);
    console.log("Video/recording remained active; close saved one recording and late clipboard data was ignored");
    restoreClipboard(); clearTimeout(deadline); done = true; app.quit();
  }).catch(async error => {
    console.error(error.message); await peer?.close().catch(() => {}); restoreClipboard(); clearTimeout(deadline); done = true;
    app.removeAllListeners("window-all-closed"); app.on("window-all-closed", () => app.quit());
    app.once("will-quit", () => app.exit(1)); app.quit();
  });
}
