import type { ControlCommand } from "../shared/types";
import { focusedUsbDebuggingWindow, parseUsbDebuggingDialog, type DialogPoint } from "./usbDebuggingDialog";

export interface UsbDebuggingTarget { serial: string; sessionId: number; adbPath: string; }
interface AutoAllowHost {
  target(): UsbDebuggingTarget | null;
  fingerprint(): Promise<string | null>;
  run(target: UsbDebuggingTarget, args: string[], timeout: number): Promise<string>;
  report?(event: "allowed" | "unrecognized" | "unavailable"): void;
}

/** Independent of video health: a failed inspection must never disconnect or reset playback. */
export class UsbDebuggingAutoAllow {
  private enabled = false;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private task: Promise<void> | null = null;
  private quietUntil = 0;
  private touchDown = false;
  private nextAttempt = 0;
  private handledWindow: string | null = null;

  constructor(private readonly host: AutoAllowHost) {}

  start(): void {
    if (this.enabled) return;
    this.enabled = true;
    ++this.generation;
    this.handledWindow = null;
    this.nextAttempt = this.quietUntil = 0;
    this.touchDown = false;
    this.schedule();
  }

  stop(): void {
    this.enabled = false;
    ++this.generation;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  manualInput(command?: ControlCommand): void {
    ++this.generation;
    this.quietUntil = Date.now() + 1500;
    if (command?.kind === "touch") this.touchDown = command.phase !== "up";
  }

  poll(): Promise<void> {
    if (!this.enabled || this.task || this.touchDown || Date.now() < this.quietUntil) return this.task ?? Promise.resolve();
    const target = this.host.target();
    if (!target) return Promise.resolve();
    const generation = this.generation;
    const current = () => {
      const now = this.host.target();
      return this.enabled && generation === this.generation && now?.serial === target.serial
        && now.sessionId === target.sessionId && now.adbPath === target.adbPath;
    };
    this.task = this.inspect(target, current).catch(() => {
      if (current()) this.host.report?.("unavailable");
    }).finally(() => { this.task = null; });
    return this.task;
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll().finally(() => { if (this.enabled && !this.timer) this.schedule(); });
    }, 5000);
    this.timer.unref?.();
  }

  private async inspect(target: UsbDebuggingTarget, current: () => boolean): Promise<void> {
    const run = (args: string[], timeout = 3000) => this.host.run(target, ["-s", target.serial, ...args], timeout);
    const focus = async () => focusedUsbDebuggingWindow(await run(["shell", "dumpsys", "window", "displays"]));
    const window = await focus();
    if (!current()) return;
    if (!window) { this.handledWindow = null; this.nextAttempt = 0; return; }
    if (window === this.handledWindow || Date.now() < this.nextAttempt) return;
    this.nextAttempt = Date.now() + 15_000;
    const fingerprint = await this.host.fingerprint();
    if (!current() || !fingerprint) return;
    const snapshot = async () => parseUsbDebuggingDialog(await run(["exec-out", "uiautomator", "dump", "/dev/tty"], 8000), fingerprint);
    let dialog = await snapshot();
    if (!current()) return;
    if (!dialog) { this.host.report?.("unrecognized"); return; }
    const tap = async (point: DialogPoint): Promise<boolean> => {
      if (!current() || await focus() !== window || !current()) return false;
      await run(["shell", "input", "tap", String(point.x), String(point.y)]);
      return current();
    };
    if (!dialog.checked) {
      if (!await tap(dialog.checkbox)) return;
      // A fresh tree confirms the check and supplies current button bounds after layout changes.
      dialog = await snapshot();
      if (!current() || !dialog?.checked) return;
    }
    if (!await tap(dialog.allow)) return;
    this.handledWindow = window;
    this.host.report?.("allowed");
  }
}
