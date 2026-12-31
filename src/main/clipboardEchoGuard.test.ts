import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClipboardEchoGuard } from "./clipboardEchoGuard";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-20T00:00:00Z")); });
afterEach(() => vi.useRealTimers());
describe("OEM clipboard write echoes", () => {
  it("suppresses an immediate Unicode-input echo but keeps a subsequent same-text phone copy", () => {
    const guard = new ClipboardEchoGuard(); guard.remember("中文🙂");
    expect(guard.accept("中文🙂")).toBe(false);
    expect(guard.accept("中文🙂")).toBe(true);
  });
  it("never suppresses unrelated phone text while a computer write is pending", () => {
    const guard = new ClipboardEchoGuard(); guard.remember("host text");
    expect(guard.accept("phone text")).toBe(true);
    expect(guard.accept("host text")).toBe(false);
  });
  it("expires when the server suppressed its own echo, instead of blocking later phone copies", () => {
    const guard = new ClipboardEchoGuard(); guard.remember("same text");
    vi.advanceTimersByTime(1000);
    expect(guard.accept("same text")).toBe(true);
  });
  it("clears suppression for explicit copy/cut and session changes", () => {
    const guard = new ClipboardEchoGuard(); guard.remember("typed"); guard.clear();
    expect(guard.accept("typed")).toBe(true);
  });
  it("removes failed writes without affecting other pending text", () => {
    const guard = new ClipboardEchoGuard(), cancel = guard.remember("failed");
    guard.remember("later"); cancel();
    expect(guard.accept("failed")).toBe(true); expect(guard.accept("later")).toBe(false);
  });
  it("coalesces repeated identical host writes and bounds retained text", () => {
    const guard = new ClipboardEchoGuard(); guard.remember("same"); guard.remember("same");
    expect(guard.accept("same")).toBe(false); expect(guard.accept("same")).toBe(true);
    for (let i = 0; i < 17; i++) guard.remember(`entry ${i}`);
    expect(guard.accept("entry 0")).toBe(true); expect(guard.accept("entry 16")).toBe(false);
  });
});
