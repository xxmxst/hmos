import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UsbDebuggingAutoAllow, type UsbDebuggingTarget } from "./usbDebuggingAutoAllow";
import { adbPublicKeyFingerprint, focusedUsbDebuggingWindow, parseUsbDebuggingDialog, readDefaultAdbFingerprint } from "./usbDebuggingDialog";

// Artificial key and UI; no real device identifiers, fingerprints or captures.
const FINGERPRINT = "B0:AD:74:71:93:BD:9E:89:6E:CF:E8:41:9D:7C:02:BA";
const FOCUS = "Window{abc123 u0 com.android.systemui/com.android.systemui.usb.UsbDebuggingActivity}";
const focused = (focus = FOCUS) => `Display: mDisplayId=0\n  mCurrentFocus=${focus}\n`;
function dialog(checked = false, fingerprint = FINGERPRINT, english = false): string {
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">
    <node package="com.android.systemui" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="com.android.systemui" text="${english ? "Allow USB debugging?" : "是否允许 USB 调试？"}" resource-id="android:id/alertTitle" bounds="[100,800][900,900]" />
      <node package="com.android.systemui" text="${english ? "The computer’s RSA key fingerprint is:" : "这台计算机的 RSA 密钥指纹如下："}&#10;${fingerprint}" resource-id="android:id/message" bounds="[100,900][900,1100]" />
      <node package="com.android.systemui" text="${english ? "Always allow from this computer" : "始终允许使用这台计算机进行调试"}" class="android.widget.CheckBox" resource-id="android:id/alwaysUse" checkable="true" checked="${checked}" enabled="true" clickable="true" bounds="[100,1100][900,1200]" />
      <node package="com.android.systemui" text="${english ? "Cancel" : "取消"}" resource-id="android:id/button2" enabled="true" clickable="true" bounds="[100,1300][400,1400]" />
      <node package="com.android.systemui" text="${english ? "Allow" : "允许"}" resource-id="android:id/button1" enabled="true" clickable="true" bounds="[600,1300][900,1400]" />
    </node></hierarchy>UI hierarchy dumped to: /dev/tty`;
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-19T00:00:00Z")); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("USB debugging dialog identity", () => {
  it("matches the Android public-key fingerprint independent of the user@host comment", () => {
    const bytes = Buffer.alloc(524, 0x25);
    bytes.writeUInt32LE(64, 0); bytes.writeUInt32LE(65537, 520);
    expect(adbPublicKeyFingerprint(`${bytes.toString("base64")} synthetic@test\n`)).toBe(FINGERPRINT);
    expect(adbPublicKeyFingerprint("-----BEGIN PRIVATE KEY-----")).toBeNull();
    expect(adbPublicKeyFingerprint(Buffer.alloc(524).toString("base64"))).toBeNull();
  });
  it("does not assume the default identity for custom or remote ADB servers", async () => {
    vi.stubEnv("ADB_SERVER_SOCKET", "tcp:remote.invalid:5037");
    expect(await readDefaultAdbFingerprint()).toBeNull();
  });
  it("requires the current SystemUI activity, not an activity mentioned in history", () => {
    expect(focusedUsbDebuggingWindow(focused())).toBe(FOCUS);
    expect(focusedUsbDebuggingWindow(focused(FOCUS.replace("com.android.systemui.usb", ".usb")))).not.toBeNull();
    expect(focusedUsbDebuggingWindow(`old=${FOCUS}\n${focused("Window{bbb u0 other.app/.Main}")}`)).toBeNull();
    expect(focusedUsbDebuggingWindow(focused(FOCUS.replace("UsbDebuggingActivity", "UsbDebuggingSecondaryUserActivity")))).toBeNull();
    expect(focusedUsbDebuggingWindow(focused() + focused("null"))).toBeNull();
  });
  it.each([false, true])("reads exact Chinese and English dialog controls (English: %s)", english => {
    expect(parseUsbDebuggingDialog(dialog(false, FINGERPRINT, english), FINGERPRINT)).toEqual({
      fingerprint: FINGERPRINT, checked: false, checkbox: { x: 500, y: 1150 }, allow: { x: 750, y: 1350 }
    });
    expect(parseUsbDebuggingDialog(dialog(true, FINGERPRINT, english), FINGERPRINT)?.checked).toBe(true);
  });
  it("accepts line-wrapped lowercase fingerprints without fuzzy substitutions", () => {
    const wrapped = FINGERPRINT.toLowerCase().replace(":6e:", ":&#10;6e:");
    expect(parseUsbDebuggingDialog(dialog(false, wrapped), FINGERPRINT)).not.toBeNull();
    expect(parseUsbDebuggingDialog(dialog(false, FINGERPRINT.replace("B0", "BO")), FINGERPRINT)).toBeNull();
  });
  it.each([
    FINGERPRINT.replace("B0", "B1"), FINGERPRINT.slice(3), `${FINGERPRINT}:AA`, `${FINGERPRINT} ${FINGERPRINT}`
  ])("refuses mismatched, partial, extended or duplicate fingerprints: %s", fingerprint => {
    expect(parseUsbDebuggingDialog(dialog(false, fingerprint), FINGERPRINT)).toBeNull();
  });
  it.each([
    ["com.android.systemui", "untrusted.app"], ["是否允许 USB 调试？", "允许 USB 安装？"],
    ['resource-id="android:id/button1"', 'resource-id="android:id/button2"'],
    ['checked="false"', 'checked="unknown"'], ['enabled="true"', 'enabled="false"'],
    ['bounds="[600,1300][900,1400]"', 'bounds="[600,1300][1900,1400]"'],
    ["</hierarchy>", ""], ["RSA", "RSA_COPY_WITHOUT_LABEL".replace("RSA", "未知")]
  ])("refuses unrecognized, disabled or incomplete trees (%s)", (from, to) => {
    expect(parseUsbDebuggingDialog(dialog().replaceAll(from, to), FINGERPRINT)).toBeNull();
  });
  it("does not choose among duplicated confirmation controls or multiple roots", () => {
    const button = /<node[^>]*resource-id="android:id\/button1"[^>]*\/>/.exec(dialog())![0];
    expect(parseUsbDebuggingDialog(dialog().replace("</node>", `${button}</node>`), FINGERPRINT)).toBeNull();
    expect(parseUsbDebuggingDialog(dialog().replace("</hierarchy>", `${button}</hierarchy>`), FINGERPRINT)).toBeNull();
  });
});

function fixture() {
  const state = {
    target: { serial: "test-original-phone", sessionId: 1, adbPath: "adb.exe" } as UsbDebuggingTarget | null,
    focus: FOCUS, checked: false, fingerprint: FINGERPRINT, xml: null as string | null,
    afterRun: null as ((args: string[]) => void | Promise<void>) | null
  };
  const taps: string[][] = [];
  const report = vi.fn();
  const fingerprint = vi.fn(async () => FINGERPRINT as string | null);
  const run = vi.fn(async (_target: UsbDebuggingTarget, args: string[], _timeout: number) => {
    await state.afterRun?.(args);
    if (args.includes("dumpsys")) return focused(state.focus);
    if (args.includes("uiautomator")) return state.xml ?? dialog(state.checked, state.fingerprint);
    if (args.includes("tap")) {
      taps.push(args);
      if (args.at(-1) === "1150") state.checked = !state.checked;
      return "";
    }
    throw new Error("Unexpected ADB command");
  });
  const service = new UsbDebuggingAutoAllow({ target: () => state.target, fingerprint, run, report });
  service.start();
  return { service, state, taps, report, run, fingerprint };
}

describe("repeated USB debugging authorization", () => {
  it("checks always-allow, rereads it, and confirms the bound device without a user prompt", async () => {
    const f = fixture(); await f.service.poll();
    expect(f.taps).toEqual([
      ["-s", "test-original-phone", "shell", "input", "tap", "500", "1150"],
      ["-s", "test-original-phone", "shell", "input", "tap", "750", "1350"]
    ]);
    expect(f.run.mock.calls.filter(call => call[1].includes("uiautomator"))).toHaveLength(2);
    expect(f.report).toHaveBeenCalledWith("allowed");
    f.service.stop();
  });
  it("never unchecks an already checked box", async () => {
    const f = fixture(); f.state.checked = true; await f.service.poll();
    expect(f.taps.map(args => args.at(-1))).toEqual(["1350"]);
    f.service.stop();
  });
  it("only reads window focus during ordinary use", async () => {
    const f = fixture(); f.state.focus = "Window{bbb u0 normal.app/.Main}";
    await vi.advanceTimersByTimeAsync(25_000);
    expect(f.run).toHaveBeenCalledTimes(5);
    expect(f.fingerprint).not.toHaveBeenCalled(); expect(f.taps).toHaveLength(0);
    f.service.stop(); await vi.advanceTimersByTimeAsync(20_000); expect(f.run).toHaveBeenCalledTimes(5);
  });
  it("does not run outside a ready current Android session", async () => {
    const f = fixture(); f.state.target = null; await f.service.poll();
    expect(f.run).not.toHaveBeenCalled(); f.service.stop();
  });
  it("ignores unknown host keys and mismatched dialog keys", async () => {
    const f = fixture(); f.fingerprint.mockResolvedValue(null); await f.service.poll();
    expect(f.run).toHaveBeenCalledTimes(1); expect(f.taps).toHaveLength(0); f.service.stop();
    const g = fixture(); g.state.fingerprint = FINGERPRINT.replace("B0", "A0"); await g.service.poll();
    expect(g.taps).toHaveLength(0); expect(g.report).toHaveBeenCalledWith("unrecognized"); g.service.stop();
  });
  it.each(["disconnect", "switch", "session", "stop", "manual"])("cancels stale asynchronous results after %s", async action => {
    const f = fixture();
    f.state.afterRun = args => {
      if (!args.includes("uiautomator")) return;
      if (action === "disconnect") f.state.target = null;
      if (action === "switch") f.state.target = { ...f.state.target!, serial: "another-phone" };
      if (action === "session") f.state.target = { ...f.state.target!, sessionId: 2 };
      if (action === "stop") f.service.stop();
      if (action === "manual") f.service.manualInput({ kind: "key", key: "Back" });
    };
    await f.service.poll(); expect(f.taps).toHaveLength(0); f.service.stop();
  });
  it("does not click if focus changed while the hierarchy was being read", async () => {
    const f = fixture(); f.state.afterRun = args => { if (args.includes("uiautomator")) f.state.focus = "null"; };
    await f.service.poll(); expect(f.taps).toHaveLength(0); f.service.stop();
  });
  it("requires checked state and unchanged fingerprint after the checkbox tap", async () => {
    const f = fixture(); f.state.xml = dialog(false); await f.service.poll();
    expect(f.taps.map(args => args.at(-1))).toEqual(["1150"]); f.service.stop();
    const g = fixture(); g.state.afterRun = args => { if (args.includes("tap")) g.state.fingerprint = FINGERPRINT.replace("B0", "A0"); };
    await g.service.poll(); expect(g.taps.map(args => args.at(-1))).toEqual(["1150"]); g.service.stop();
  });
  it("uses the updated confirmation position after checkbox layout changes", async () => {
    const f = fixture(); f.state.afterRun = args => {
      if (args.includes("uiautomator") && f.state.checked) f.state.xml = dialog(true).replace('[600,1300][900,1400]', '[500,1400][900,1500]');
    };
    await f.service.poll(); expect(f.taps[1]?.slice(-2)).toEqual(["700", "1450"]); f.service.stop();
  });
  it("does not repeatedly click a processed dialog, but handles a later occurrence", async () => {
    const f = fixture(); await f.service.poll(); await vi.advanceTimersByTimeAsync(30_000);
    expect(f.taps).toHaveLength(2);
    f.state.focus = "null"; await f.service.poll();
    f.state.focus = FOCUS.replace("abc123", "def456"); await f.service.poll();
    expect(f.taps).toHaveLength(3); f.service.stop();
  });
  it("backs off unrecognized dialogs without closing the connection", async () => {
    const f = fixture(); f.state.xml = "ERROR: no idle state";
    await vi.advanceTimersByTimeAsync(16_000);
    expect(f.run.mock.calls.filter(call => call[1].includes("uiautomator"))).toHaveLength(1);
    expect(f.taps).toHaveLength(0); expect(f.state.target?.sessionId).toBe(1); f.service.stop();
  });
  it("contains ADB failures and resumes inspection without restarting ADB or the mirror", async () => {
    const f = fixture(); f.run.mockRejectedValueOnce(new Error("device offline"));
    await expect(f.service.poll()).resolves.toBeUndefined();
    expect(f.taps).toHaveLength(0); expect(f.report).toHaveBeenCalledWith("unavailable");
    await f.service.poll(); expect(f.taps).toHaveLength(2); f.service.stop();
  });
  it("defers to held touch and recent manual typing", async () => {
    const f = fixture(); f.service.manualInput({ kind: "touch", phase: "down", x: 10, y: 10 });
    await vi.advanceTimersByTimeAsync(10_000); expect(f.run).not.toHaveBeenCalled();
    f.service.manualInput({ kind: "touch", phase: "up", x: 10, y: 10 });
    await f.service.poll(); expect(f.run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500); await f.service.poll(); expect(f.taps).toHaveLength(2); f.service.stop();
  });
  it("serializes overlapping checks and cancels an in-flight check on stop", async () => {
    const f = fixture(); let resume!: () => void;
    f.state.afterRun = () => new Promise<void>(resolve => { resume = resolve; });
    const a = f.service.poll(), b = f.service.poll();
    expect(f.run).toHaveBeenCalledTimes(1); expect(a).toBe(b);
    f.service.stop(); resume(); await a; expect(f.taps).toHaveLength(0);
  });
});
