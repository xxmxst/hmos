const { join, resolve } = require("node:path");
const { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } = require("node:fs");
const assert = require("node:assert/strict");

// 显式运行才连接唯一的 Android USB 实机。弹窗与点击均在电脑端模拟，绝不撤销或创建手机授权。
// 录屏仅保存在忽略目录 .tmp，既有投屏会话和全局 ADB server 不受此脚本清理。
if (!process.versions.electron) {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.HMR_USB_AUTH_AUTO;
  const child = require("node:child_process").spawn(require("electron"), [__filename], {
    cwd: process.cwd(), env, windowsHide: true, stdio: "inherit"
  });
  child.on("error", error => { console.error(error.message); process.exitCode = 1; });
  child.on("exit", code => { process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow } = require("electron");
  const { promisify } = require("node:util");
  const processes = require("node:child_process");
  const original = processes.execFile, realExec = promisify(original);
  const publicKey = readFileSync(join(require("node:os").homedir(), ".android", "adbkey.pub"), "utf8").trim().split(/\s+/)[0];
  const fingerprint = require("node:crypto").createHash("md5").update(Buffer.from(publicKey, "base64"))
    .digest("hex").toUpperCase().match(/../g).join(":");
  let phase = "live", checked = false, targetSerial, window, done = false;
  let focusReads = 0, dumpReads = 0, taps = 0, allowed = 0, fixtureWindow = "abcdef";
  const wrapper = (...args) => original(...args);
  wrapper[promisify.custom] = async (file, args, options) => {
    if (/adb(?:\.exe)?$/i.test(file) && args[0] === "-s") {
      if (args.includes("dumpsys") && args.includes("displays")) {
        assert.equal(args[1], targetSerial, "Inspection must use the selected device");
        focusReads++;
        if (phase !== "live") return { stdout: `mCurrentFocus=Window{${fixtureWindow} u0 com.android.systemui/.usb.UsbDebuggingActivity}`, stderr: "" };
        const result = await realExec(file, args, options);
        assert(/mCurrentFocus=/.test(result.stdout), "Current phone exposes focused window information");
        return result;
      }
      if (args.includes("uiautomator")) {
        // Also intercept an unexpected real dialog so the smoke test never grants authorization.
        dumpReads++;
        const key = phase === "mismatch" ? fingerprint.replace(/^../, fingerprint.startsWith("00") ? "01" : "00") : fingerprint;
        return { stdout: `<hierarchy rotation="0"><node package="com.android.systemui" bounds="[0,0][1080,2400]">
          <node package="com.android.systemui" text="允许USB调试？" />
          <node package="com.android.systemui" text="这台计算机的 RSA 密钥指纹如下： ${key}" />
          <node package="com.android.systemui" class="android.widget.CheckBox" text="一律允许使用这台计算机进行调试" checkable="true" checked="${checked}" enabled="true" clickable="true" bounds="[100,1100][900,1200]" />
          <node package="com.android.systemui" text="允许" resource-id="android:id/button1" enabled="true" clickable="true" bounds="[600,1300][900,1400]" />
          </node></hierarchy>`, stderr: "" };
      }
      if (args.includes("input") && args.includes("tap")) {
        assert.equal(args[1], targetSerial, "Click must remain bound to the selected device");
        assert.equal(phase, "match", "No taps for ordinary use or mismatched keys");
        taps++;
        if (args.at(-1) === "1150") { assert(!checked); checked = true; }
        else { assert(checked); assert.equal(args.at(-1), "1350"); allowed++; }
        return { stdout: "", stderr: "" };
      }
    }
    return realExec(file, args, options);
  };
  processes.execFile = wrapper;
  const output = resolve(process.cwd(), ".tmp", `usb-debugging-${Date.now()}`);
  const userData = join(output, "user-data"), videos = join(output, "videos");
  mkdirSync(userData, { recursive: true }); mkdirSync(videos, { recursive: true });
  writeFileSync(join(userData, "window-state.json"), JSON.stringify({ mode: "full" }));
  app.setPath("userData", userData); app.setPath("videos", videos);
  app.on("browser-window-created", (_event, target) => { target.show = () => {}; target.webContents.setBackgroundThrottling(false); });
  app.on("before-quit", event => { if (!done) event.preventDefault(); });
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, label, timeout = 25000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await check()) return; await pause(150); }
    throw new Error(`Timed out: ${label}`);
  }
  const run = code => window.webContents.executeJavaScript(code, true);
  const deadline = setTimeout(() => { console.error("USB debugging smoke timed out"); done = true; app.exit(1); }, 150000);
  app.whenReady().then(async () => {
    require(join(process.cwd(), "dist/main/main.cjs"));
    app.removeAllListeners("window-all-closed"); app.on("window-all-closed", () => {});
    await until(() => window = BrowserWindow.getAllWindows()[0], "window");
    await until(() => run("!!window.hmRemote && document.querySelector('#device-select').options.length>0"), "devices");
    const devices = (await run("window.hmRemote.listDevices()")).filter(d => d.backend === "adb" && d.state === "ready" && d.transport === "USB");
    assert.equal(devices.length, 1, "This explicit test needs exactly one authorized Android USB device");
    targetSerial = devices[0].serial;
    await run(`document.querySelector('#device-select').value=${JSON.stringify("adb:" + targetSerial)}; document.querySelector('#device-select').dispatchEvent(new Event('change')); document.querySelector('#connect-button').click()`);
    await until(() => run("document.querySelector('#status-title').textContent==='已连接'"), "streaming");
    await until(() => focusReads > 0, "real focused-window inspection");
    assert.equal(taps, 0);
    console.log("Live phone: focused-window inspection succeeds; ordinary screen is not clicked");
    await run("document.querySelector('#record-button').click()");
    await until(() => run("document.querySelector('#record-button').getAttribute('aria-pressed')==='true'"), "recording");
    await run("window.__originalVideo=Array.from(document.querySelectorAll('video')).find(v=>!v.hidden&&v.videoWidth>0); void 0");
    phase = "mismatch";
    await until(() => dumpReads > 0, "mismatched dialog read");
    await pause(400); assert.equal(taps, 0);
    console.log("Simulated popup: different fingerprint results in no clicks");
    await run("document.querySelector('#keyboard-input').dispatchEvent(new CompositionEvent('compositionstart',{data:''}))");
    phase = "match";
    const beforeIme = dumpReads;
    await pause(6000); assert.equal(taps, 0); assert.equal(dumpReads, beforeIme);
    await run("document.querySelector('#keyboard-input').dispatchEvent(new CompositionEvent('compositionend',{data:''}))");
    await until(() => allowed === 1, "checked and allowed after composition");
    assert.equal(taps, 2);
    console.log("Simulated popup: checkbox then allow; IME composition pauses automation");
    await run("window.hmRemote.setWindowMode('compact')");
    await run("document.querySelector('#ocr-button').click()");
    await until(() => run("!document.querySelector('#ocr-overlay').hidden"), "OCR overlay");
    fixtureWindow = "fedcba"; checked = false;
    await until(() => run("!document.querySelector('#ocr-retry').disabled"), "OCR completion", 45000);
    const beforeOcr = taps;
    await pause(6000); assert.equal(taps, beforeOcr, "Completed OCR overlay still pauses automatic clicks");
    await run("document.querySelector('#ocr-exit').click()");
    await until(() => allowed === 2, "automation resumes after OCR exit");
    assert.equal(taps, 4);
    assert(await run("__originalVideo===Array.from(document.querySelectorAll('video')).find(v=>!v.hidden&&v.videoWidth>0)"), "Video element remains continuous");
    assert(await run("document.querySelector('#status-title').textContent==='已连接' && document.querySelector('#record-button').getAttribute('aria-pressed')==='true'"));
    console.log("OCR exit and compact mode: automatic handling resumes while video and recording remain active");
    const beforeClose = taps;
    window.close();
    await until(() => window.isDestroyed(), "close after recording save");
    const folder = join(videos, "鸿蒙投屏助手", "录屏");
    const files = readdirSync(folder).filter(name => name.endsWith(".mp4"));
    assert.equal(files.length, 1); assert(statSync(join(folder, files[0])).size > 1000);
    await pause(6000); assert.equal(taps, beforeClose);
    console.log("Close saved one recording and stopped automatic detection; no simulated tap reached the phone");
    clearTimeout(deadline); done = true; app.quit();
  }).catch(error => {
    console.error(error.message); clearTimeout(deadline); done = true;
    // Keep the normal recording/session cleanup, then return a failing exit status.
    app.once("will-quit", () => app.exit(1));
    app.quit();
  });
}
