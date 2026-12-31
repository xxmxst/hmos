/** Default: isolated device, actual disk drops and Electron windows. --live: a single authorized USB phone. */
const { join, resolve } = require("node:path");
const { mkdirSync, writeFileSync, readdirSync, readFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const processes = require("node:child_process");
const { promisify } = require("node:util");

const live = process.argv.includes("--live");
if (!process.versions.electron) {
  const env = { ...process.env, HMR_USB_AUTH_AUTO: "0", HMR_ADB_PATH: resolve("vendor/scrcpy/adb.exe") };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = processes.spawn(require("electron"), [__filename, ...(live ? ["--live"] : [])], { env, windowsHide: true, stdio: "inherit" });
  child.on("exit", code => { process.exitCode = code ?? 1; });
  child.on("error", err => { console.error(err.stack); process.exitCode = 1; });
} else {
  const { app, BrowserWindow, ipcMain, clipboard, dialog, shell: electronShell } = require("electron");
  const out = resolve(".tmp", "file-window-" + Date.now());
  const profile = join(out, "profile"), returned = join(out, "returned");
  const target = "/sdcard/Download/HmWindow-" + randomUUID();
  const apk = join(out, "示例.apk"), dir = join(out, "旅行照片");
  const data = Buffer.alloc(live ? 32 * 1024 ** 2 : 64, 0xad);
  for (const folder of [profile, returned, join(dir, "空目录")]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(dir, "测试.bin"), data);
  writeFileSync(apk, "inert APK fixture");
  app.setPath("userData", profile);
  app.setPath("temp", out);
  const opened = [];
  const recordOpen = async path => { opened.push(path); return ""; };
  electronShell.openPath = recordOpen;
  assert.equal(electronShell.openPath, recordOpen, "Cannot safely intercept folder opening");
  let pendingChoice, reads = 0, openRequests = 0;
  const chooseFolder = async (win, options) => {
    assert.equal(win, files);
    assert(options.properties.includes("openDirectory"));
    assert(!pendingChoice, "Only one folder picker at a time");
    return new Promise(resolve => { pendingChoice = resolve; });
  };
  dialog.showOpenDialog = chooseFolder;
  assert.equal(dialog.showOpenDialog, chooseFolder);
  for (let i=0;i<5;i++) writeFileSync(join(dir,"图片 " + i + ".txt"), "样例 " + i);
  clipboard.writeText = () => {};
  const exec = promisify(processes.execFile);
  const adb = args => exec(process.env.HMR_ADB_PATH, args, { windowsHide: true, timeout: 20000 });
  const demo = { backend:"adb", serial:"fixture", transport:"USB", state:"ready", rawState:"device", label:"Android · 示例手机" };
  let serial, created = false, ready = false, installs = 0, uploads = [], saves = [], main, files;
  const pause = ms => new Promise(done => setTimeout(done, ms));
  const run = script => main.webContents.executeJavaScript(script, true);
  const view = script => files.webContents.executeJavaScript(script, true);
  const shell = script => adb(["-s", serial, "shell", script]);
  const phonePath = p => {
    assert(/^\/sdcard(?:\/[^/]+)*$/.test(p) && !p.includes(".."));
    return target + p.slice("/sdcard".length);
  };
  async function until(check, label, timeout = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeout) { if (await check()) return; await pause(80); }
    throw new Error("Timeout: " + label);
  }
  const fixture = [
    ["旅行照片", true, 0], ["演示.mp4", false, 29784166], ["清单.pdf", false, 129024],
    ["风景.jpg", false, 3355443], ["安装包.apk", false, 16777216]
  ].map(([name,directory,size]) => ({name,directory,size,modified:1737195600000}));
  const original = processes.execFile;
  if (!live) {
    const wrap = (...args) => original(...args);
    wrap[promisify.custom] = async (path, args, options) => {
      if (args[0] === "devices") return Promise.resolve({stdout:"fixture device model:Demo_Phone\n",stderr:""});
      // Exercise the real save handler, staging and publication without running ADB.
      if (args[0] === "-s" && args[1] === demo.serial) {
        reads++;
        if (args[2] === "shell") {
          const script = args.at(-1);
          const marker = script.match(/%n([a-f0-9-]{36})'/)?.[1];
          assert(marker, "Expected a file inventory");
          const rows = fixture.filter(item => script.includes("'./"+item.name+"'")).map(item =>
            (item.directory ? "41ed" : "81a4") + " " + (item.directory ? 0 : data.length) + " 1737195600 ./" + item.name + marker + "\n");
          return { stdout:Buffer.from(rows.join("") + marker), stderr:Buffer.alloc(0) };
        }
        if (args[2] === "pull") {
          assert(fixture.some(item => !item.directory && args[3] === "/sdcard/"+item.name));
          assert(resolve(args[4]).startsWith(join(returned,".hm-download-")));
          writeFileSync(args[4], data, { flag: "wx" });
          return {stdout:"",stderr:""};
        }
      }
      if (args[0] === "-s") throw new Error("No actual device operations permitted");
      return exec(path, args, options);
    };
    processes.execFile = wrap;
  }
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, handler) => {
    if (channel === "devices:list" && !live) return register(channel, async () => [demo, {...demo,serial:"other",backend:"hdc"}]);
    if (channel === "apk:install") return register(channel, () => { installs++; throw new Error("Unexpected install"); });
    if (channel === "files:list") return register(channel, (e,path) => {
      if (live) return handler(e, phonePath(path));
      if (path === "/sdcard/Documents") throw new Error("无权访问手机上的此目录或文件");
      return path === "/sdcard" ? fixture : [];
    });
    assert.notEqual(channel, "files:copy", "The file clipboard IPC must be removed");
    if (channel === "files:open-folder") return register(channel, (e, ...args) => {
      assert.equal(args.length, 0, "Renderer must not supply a path to open");
      openRequests++;
      return handler(e);
    });
    if (channel === "files:save") return register(channel, (e, paths) => {
      saves.push(paths);
      return handler(e, live ? paths.map(phonePath) : paths);
    });
    if (channel === "files:upload") return register(channel, async (e,path,local) => {
      assert.deepEqual(local, [apk,dir]);
      uploads.push(path);
      if (live) return handler(e, phonePath(path), local);
      e.sender.send("files:progress", { name:"示例.apk",completed:1,total:2 });
      await pause(150);
      return { completed:2,errors:[],names:["示例.apk","旅行照片"] };
    });
    register(channel, handler);
  };
  app.on("browser-window-created", (_e,win) => {
    win.show = () => {};
    win.webContents.setBackgroundThrottling(false);
  });
  async function test() {
    if (live) {
      const devices = (await adb(["devices"])).stdout.split(/\r?\n/).filter(s => /^\S+\s+device$/.test(s));
      assert.equal(devices.length,1,"Expected a single authorized phone");
      serial = devices[0].split(/\s+/)[0];
      assert(/^[A-Za-z0-9_.-]+$/.test(serial) && !serial.startsWith("emulator-"));
      await shell("mkdir " + target);
      created = true;
    }
    require(resolve(process.env.HMR_FILE_APP || "dist/main/main.cjs"));
    ipcMain.handle = register;
    app.removeAllListeners("window-all-closed");
    app.on("window-all-closed", () => {});
    await until(() => main = BrowserWindow.getAllWindows()[0], "main window");
    await until(() => run("!!window.hmRemote && !document.querySelector('#files-button').disabled"), "device ready");
    if (live) {
      assert.equal(await run("document.querySelector('#device-select').value==='adb:'+" + JSON.stringify(serial)),true);
    } else {
      await run("const s=document.querySelector('#device-select');s.value='hdc:other';s.dispatchEvent(new Event('change'))");
      assert(await run("document.querySelector('#files-button').disabled"));
      await run("s.value='adb:fixture';s.dispatchEvent(new Event('change'))");
    }
    const before = main.getBounds();
    await run("document.querySelector('#files-button').click()");
    await until(() => files = BrowserWindow.getAllWindows().find(w => w!==main), "file window");
    await until(() => view("!!window.phoneFiles && document.querySelector('#connection')?.dataset.state==='ready'"), "directory");
    assert.deepEqual(main.getBounds(), before);
    assert(await view("!window.hmRemote && !window.require"));
    assert(await view("!document.querySelector('#copy-files,#context-copy') && !window.phoneFiles.copy && !window.phoneFiles.drag"));
    assert(await view("document.querySelector('#open-folder').hidden"));
    let progressCount = 0;
    const send = files.webContents.send.bind(files.webContents);
    files.webContents.send = (channel, ...args) => {
      if (channel === "files:progress") progressCount++;
      return send(channel, ...args);
    };
    const context = i => view("document.getElementById('row-"+i+"').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:306,clientY:169}))");
    const click = id => view("document.getElementById('"+id+"').click()");
    const action = text => until(() => view("document.querySelector('#action').textContent==="+JSON.stringify(text)+" && document.querySelector('#connection').dataset.state==='ready'"),text,60000);
    const key = code => view("document.dispatchEvent(new KeyboardEvent('keydown',{code:'"+code+"',ctrlKey:true,cancelable:true,bubbles:true}))");
    async function save(trigger, count, cancel = false) {
      const selection = await view("Array.from(document.querySelectorAll('.row[aria-selected=true]'), r=>'/sdcard/'+r.title)");
      assert.equal(selection.length, count);
      const snapshot = () => ({ reads, progressCount, openRequests, opened:opened.length, names:readdirSync(returned) });
      const beforeSave = snapshot();
      const index = saves.length;
      await trigger();
      await until(() => pendingChoice, "folder picker");
      assert.equal(saves.length,index+1);
      assert.deepEqual([...saves[index]].sort(),selection.sort());
      assert(await view("document.querySelector('#transfer').hidden && document.querySelector('#save-files').disabled"));
      assert.deepEqual(snapshot(),beforeSave);
      pendingChoice({ canceled:cancel, filePaths:cancel ? [] : [returned] });
      pendingChoice = undefined;
      if (cancel) {
        await until(() => view("!document.querySelector('#save-files').disabled"), "cancel save");
        assert(await view("document.querySelector('#transfer').hidden && document.querySelector('#open-folder').hidden"));
        assert.deepEqual(snapshot(),beforeSave);
        return;
      }
      await action("已保存 "+count+" 项");
      assert(progressCount > beforeSave.progressCount, "No save progress after confirming destination");
      assert(await view("!document.querySelector('#transfer').hidden && !document.querySelector('#open-folder').hidden"));
      assert.equal(opened.length, beforeSave.opened);
      await click("open-folder");
      await until(() => opened.length > beforeSave.opened, "open saved directory");
      assert.equal(openRequests,beforeSave.openRequests+1);
      assert.deepEqual(opened.slice(beforeSave.opened), [returned]);
    }
    if (!live) {
      await view("document.querySelector('#row-0').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
      await until(() => view("document.querySelector('#empty-title').textContent==='此文件夹为空'"), "nested empty");
      await view("document.querySelector('[data-dir=\"/sdcard/Documents\"]').click()");
      await until(() => view("!document.querySelector('#retry').hidden"), "permission message");
      await view("document.querySelector('#up').click()");
      await until(() => view("document.querySelectorAll('.row').length===5"), "up");
      await view("document.querySelectorAll('.row input')[0].click();document.querySelectorAll('.row input')[1].click()");
      assert(await view("!document.querySelector('#row-0').draggable && !document.querySelector('#hint').textContent.includes('Ctrl+C')"));
      assert(await key("KeyC"), "Ctrl+C should no longer be intercepted");
      assert.equal(saves.length,0);
      assert(await view("document.querySelector('#transfer').hidden"));
      await context(0);
      assert(await view("!document.querySelector('#context').hidden && !document.querySelector('#save-files').disabled"));
      files.webContents.invalidate();
      await pause(1250);
      writeFileSync(join(out,"window.png"),(await files.webContents.capturePage()).toPNG());
      await save(() => click("context-save"), 2);
      assert(saves[0].includes("/sdcard/旅行照片"));
      assert.deepEqual(readdirSync(join(returned, "旅行照片")), []);
      const savedFile = saves[0].find(path => path !== "/sdcard/旅行照片").split("/").pop();
      assert(readFileSync(join(returned, savedFile)).equals(data));
      await context(2);
      await save(() => click("context-save"), 1, true);
      await save(() => key("KeyS"), 1);
      assert.deepEqual(saves[1], saves[2]);
      files.setSize(450,340);
      await pause(200);
      assert(await view("document.body.scrollWidth<=innerWidth && document.querySelector('section').getBoundingClientRect().right<=innerWidth"));
      writeFileSync(join(out,"small.png"),(await files.webContents.capturePage()).toPNG());
    }
    if (!live) await run("window.hmRemote.setWindowMode('compact')");
    await run("window.hmRemote.openFiles(document.querySelector('#device-select').value)");
    assert.equal(BrowserWindow.getAllWindows().length,2);
    await view("const input=document.createElement('input');input.type='file';input.multiple=true;input.hidden=true;document.body.append(input)");
    const debug = files.webContents.debugger;
    debug.attach("1.3");
    const { root } = await debug.sendCommand("DOM.getDocument");
    const { nodeId } = await debug.sendCommand("DOM.querySelector",{nodeId:root.nodeId,selector:'input[type=file]'});
    await debug.sendCommand("DOM.setFileInputFiles",{nodeId,files:[apk,dir]});
    debug.detach();
    await view("const dt=new DataTransfer();for(const file of input.files)dt.items.add(file)");
    async function drop(selector, path) {
      const trigger = type => view("("+selector+").dispatchEvent(new DragEvent('"+type+"',{dataTransfer:dt,bubbles:true,cancelable:true}))");
      await trigger("dragover");
      assert(await view("!!document.querySelector('.receiving') && !document.querySelector('#drop').hidden"));
      assert.equal(await view("document.querySelector('#destination').textContent"), "内部存储"+path.slice(7));
      const count = uploads.length;
      await trigger("drop");
      await until(() => uploads.length>count, "upload request");
      assert(await view("document.querySelector('#open-folder').hidden"));
      await action("已上传 2 项");
      assert.equal(uploads[count],path);
      assert.equal(installs,0);
      assert(await view("!document.querySelector('.receiving') && document.querySelector('#drop').hidden && document.querySelector('#open-folder').hidden"));
    }
    await drop("window", "/sdcard");
    if (!live) await click("all");
    else assert.equal(await view("document.querySelectorAll('.row[aria-selected=true]').length"),2);
    await save(() => click("save-files"), live ? 2 : 5);
    if (live) {
      const check = suffix => {
        const nested = join(returned,"旅行照片"+suffix);
        assert(readFileSync(join(nested,"测试.bin")).equals(data));
        assert(readFileSync(join(returned,"示例"+suffix+".apk")).equals(readFileSync(apk)));
        assert.deepEqual(readdirSync(join(nested,"空目录")),[]);
        for (let i=0;i<5;i++) assert.equal(readFileSync(join(nested,"图片 "+i+".txt"),"utf8"),"样例 "+i);
      };
      check("");
      await drop("document.querySelector('#row-1 .name span')","/sdcard");
      assert.equal(await view("document.querySelectorAll('.row').length"),4);
      assert.deepEqual(await view("Array.from(document.querySelectorAll('.row[aria-selected=true]'),r=>r.title)"),["旅行照片 (1)","示例 (1).apk"]);
      await save(() => key("KeyS"), 2);
      check(" (1)"); check("");
      console.log("USB folder, 32 MiB, 5 small files, APK, empty directory, duplicate naming and byte comparison passed.");
    } else {
      await drop("document.querySelector('#row-0 .name span')","/sdcard/旅行照片");
      await drop("document.querySelector('#path button')","/sdcard");
      await drop("document.querySelector('aside [data-dir=\"/sdcard/Download\"]')","/sdcard/Download");
    }
    main.close();
    await until(() => main.isDestroyed() && files.isDestroyed(),"clean shutdown");
    console.log("Phone file window, folder/APK drop, save picker, saved folder, selection, isolation and close passed.", live?"Live USB":"Fixture: "+out);
    ready = true;
  }
  async function cleanup() {
    if (!created) return;
    assert(/^\/sdcard\/Download\/HmWindow-[0-9a-f-]{36}$/.test(target));
    for (const suffix of [""," (1)"]) {
      const folder = "旅行照片"+suffix;
      const names = ["示例"+suffix+".apk",folder+"/测试.bin",...Array.from({length:5},(_,i)=>folder+"/图片 "+i+".txt")];
      await shell("cd " + target + " && rm -f " + names.map(n=>"'./"+n+"'").join(" ") +
        " && (test ! -d './"+folder+"/空目录' || rmdir './"+folder+"/空目录') && (test ! -d './"+folder+"' || rmdir './"+folder+"')");
    }
    await shell("rmdir "+target);
  }
  app.whenReady().then(test).catch(async err => {
    console.error(err.message);
    if (files && !files.isDestroyed()) console.error(await view("document.querySelector('#failures')?.textContent || document.querySelector('#empty-text')?.textContent"));
    if (main && !main.isDestroyed()) {
      console.error(await run("document.querySelector('#toast')?.textContent"));
      await run("window.hmRemote?.stop()").catch(()=>{});
    }
  }).finally(async () => {
    try { await cleanup(); } catch { console.error("Test directory cleanup incomplete:", target); ready = false; }
    if (!ready) app.exit(1);
    else app.quit();
  });
}
