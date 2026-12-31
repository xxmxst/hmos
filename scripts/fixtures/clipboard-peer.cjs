const { randomBytes } = require("node:crypto");
const { createConnection } = require("node:net");
const { dirname, join } = require("node:path");

// Test-only producer: a separate control-only scrcpy session changes the Android clipboard
// without a PC copy request or pasting into any phone app. It restores the original text.
function setClipboardPacket(text, sequence = 0n) {
  const payload = Buffer.from(text, "utf8"), packet = Buffer.alloc(14 + payload.length);
  packet[0] = 9; packet.writeBigUInt64BE(sequence, 1); packet.writeUInt32BE(payload.length, 10);
  payload.copy(packet, 14); return packet; // paste=false
}

async function openClipboardPeer(mirror) {
  const adb = mirror.adb, serial = mirror.serial;
  const args = mirror.child.spawnargs, version = args[args.indexOf("com.genymobile.scrcpy.Server") + 1];
  if (!adb || !serial || !mirror.paths.scrcpy || !/^\d+\.\d+(?:\.\d+)?$/.test(version)) throw new Error("Main mirror is not ready");
  const scid = (randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, "0");
  const remote = `/data/local/tmp/hmremote-clipboard-probe-${scid}.jar`;
  const port = Number(await adb.run(["-s", serial, "forward", "tcp:0", `localabstract:scrcpy_${scid}`]));
  let child, socket, pending = Buffer.alloc(0), waiter, originalText, sequence = 1n;
  const stop = async () => {
    socket?.destroy();
    if (child && child.exitCode === null) {
      child.stdin.end();
      await new Promise(resolve => {
        const timer = setTimeout(() => { child.kill(); resolve(); }, 1000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    await adb.run(["-s", serial, "forward", "--remove", `tcp:${port}`], 3000).catch(() => {});
    await adb.run(["-s", serial, "shell", "rm", "-f", remote], 3000).catch(() => {});
  };
  function request(packet, type, seq) {
    if (waiter) throw new Error("Concurrent probe request");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiter = null; reject(new Error("Clipboard probe response timed out")); }, 4000);
      waiter = { type, seq, complete(error, value) { clearTimeout(timer); waiter = null; error ? reject(error) : resolve(value); } };
      socket.write(packet, error => { if (error) waiter?.complete(new Error("Clipboard probe write failed")); });
    });
  }
  const get = () => request(Buffer.from([8, 0]), 0);
  const set = text => { const seq = sequence++; return request(setClipboardPacket(text, seq), 1, seq); };
  try {
    await adb.push(serial, join(dirname(mirror.paths.scrcpy), "scrcpy-server"), remote);
    child = adb.spawnServer(serial, [
      `CLASSPATH=${remote}`, "app_process", "/", "com.genymobile.scrcpy.Server", version,
      `scid=${scid}`, "log_level=warn", "video=false", "audio=false", "control=true",
      "clipboard_autosync=false", "tunnel_forward=true", "cleanup=false", "power_on=false",
      "send_dummy_byte=true", "send_device_meta=false"
    ]);
    child.stdout.resume(); child.stderr.resume(); child.on("error", () => {});
    const end = Date.now() + 8000;
    while (!socket && Date.now() < end) {
      const candidate = createConnection({ host: "127.0.0.1", port });
      candidate.on("error", () => {});
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => finish(new Error("Not ready")), 800);
          const finish = error => {
            clearTimeout(timer); candidate.removeListener("data", onData); candidate.removeListener("close", onClose);
            error ? reject(error) : resolve();
          };
          const onData = chunk => { if (chunk[0] === 0 && chunk.length === 1) finish(); else finish(new Error("Invalid handshake")); };
          const onClose = () => finish(new Error("Closed"));
          candidate.once("data", onData); candidate.once("close", onClose);
        });
        socket = candidate;
      } catch { candidate.destroy(); await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    if (!socket) throw new Error("Clipboard probe connection failed");
    socket.on("data", chunk => {
      pending = Buffer.concat([pending, chunk]);
      try {
        while (pending.length) {
          const type = pending[0];
          if (type !== 0 && type !== 1) throw new Error("Invalid probe message");
          if (pending.length < (type === 0 ? 5 : 9)) return;
          const size = type === 0 ? 5 + pending.readUInt32BE(1) : 9;
          if (size > 256 * 1024) throw new Error("Oversized probe message");
          if (pending.length < size) return;
          const value = type === 0 ? pending.subarray(5, size).toString("utf8") : pending.readBigUInt64BE(1);
          pending = pending.subarray(size);
          if (waiter?.type === type && (type !== 1 || waiter.seq === value)) waiter.complete(null, value);
        }
      } catch { waiter?.complete(new Error("Invalid probe response")); }
    });
    socket.on("close", () => waiter?.complete(new Error("Clipboard probe closed")));
    originalText = await get();
    return { get, set, async close() { try { await set(originalText); } finally { await stop(); } } };
  } catch (error) { await stop(); throw error; }
}

module.exports = { openClipboardPeer, setClipboardPacket };
