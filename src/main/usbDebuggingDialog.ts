import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const SYSTEM_UI = "com.android.systemui";
export interface DialogPoint { x: number; y: number; }
export interface UsbDebuggingDialog {
  fingerprint: string;
  checked: boolean;
  checkbox: DialogPoint;
  allow: DialogPoint;
}

/** Android's dialog displays MD5 of the decoded ADB public key, not the PEM private key. */
export function adbPublicKeyFingerprint(publicKey: string): string | null {
  const token = publicKey.trim().split(/\s+/)[0];
  if (!token || !/^[A-Za-z0-9+/]+={0,2}$/.test(token)) return null;
  const bytes = Buffer.from(token, "base64");
  // Android's 2048-bit RSAPublicKey wire structure (64 little-endian words).
  if (bytes.length !== 524 || bytes.readUInt32LE(0) !== 64
    || ![3, 65537].includes(bytes.readUInt32LE(520)) || bytes.toString("base64") !== token) return null;
  return createHash("md5").update(bytes).digest("hex").toUpperCase().match(/../g)!.join(":");
}

export async function readDefaultAdbFingerprint(): Promise<string | null> {
  // A remote/custom server may use a different identity. Never guess or read private keys.
  if (["ADB_VENDOR_KEYS", "ADB_SERVER_SOCKET", "ANDROID_USER_HOME", "ANDROID_SDK_HOME",
    "ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT"].some(name => process.env[name])) return null;
  try {
    const text = await readFile(join(homedir(), ".android", "adbkey.pub"), "utf8");
    return text.length <= 8192 ? adbPublicKeyFingerprint(text) : null;
  } catch { return null; }
}

/** Read current focus only; an old USB activity elsewhere in dumpsys is not evidence. */
export function focusedUsbDebuggingWindow(output: string): string | null {
  const focuses = [...output.matchAll(/^\s*mCurrentFocus\s*=\s*(.+)$/gm)].map(match => match[1]!.trim());
  if (focuses.length !== 1) return null;
  const focus = focuses[0]!;
  return /^Window\{[a-f\d]+\s+u\d+\s+com\.android\.systemui\/(?:com\.android\.systemui)?\.usb\.UsbDebuggingActivity\}$/.test(focus)
    ? focus : null;
}

type Bounds = { left: number; top: number; right: number; bottom: number };
type UiNode = Record<string, string>;
function bounds(value: string | undefined): Bounds | null {
  const match = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(value ?? "");
  if (!match) return null;
  const [left, top, right, bottom] = match.slice(1).map(Number) as [number, number, number, number];
  if (left >= right || top >= bottom || right > 32768 || bottom > 32768) return null;
  return { left, top, right, bottom };
}
function center(node: UiNode, root: Bounds): DialogPoint | null {
  const box = bounds(node.bounds);
  if (!box || box.left < root.left || box.top < root.top || box.right > root.right || box.bottom > root.bottom
    || box.right - box.left < 8 || box.bottom - box.top < 8) return null;
  return { x: Math.floor((box.left + box.right) / 2), y: Math.floor((box.top + box.bottom) / 2) };
}
function unescapeXml(value: string): string {
  return value.replace(/&([^;]+);/g, (_all, entity: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (named[entity]) return named[entity];
    const number = /^#x[\da-f]+$/i.test(entity) ? parseInt(entity.slice(2), 16)
      : /^#\d+$/.test(entity) ? Number(entity.slice(1)) : NaN;
    if (!Number.isSafeInteger(number) || number < 0 || number > 0x10ffff) throw new Error("Invalid XML entity");
    return String.fromCodePoint(number);
  });
}

/** Restricted UIAutomator XML reader: no entities, DTD, arbitrary tags or truncated trees. */
function nodesFromDump(output: string): UiNode[] | null {
  if (output.length > 1024 * 1024 || /<!/.test(output)) return null;
  const start = output.indexOf("<hierarchy "), end = output.indexOf("</hierarchy>", start);
  if (start < 0 || end < 0 || output.indexOf("<hierarchy ", start + 1) >= 0) return null;
  const xml = output.slice(start, end + "</hierarchy>".length);
  const stack: string[] = [], nodes: UiNode[] = [];
  let offset = 0, roots = 0;
  for (const match of xml.matchAll(/<([^>]+)>/g)) {
    if (xml.slice(offset, match.index).trim()) return null;
    offset = match.index! + match[0].length;
    const tag = match[1]!;
    if (tag.startsWith("/")) { if (stack.pop() !== tag.slice(1)) return null; continue; }
    const opening = /^(hierarchy|node)\b([\s\S]*?)(\/?)$/.exec(tag);
    if (!opening || (opening[1] === "hierarchy" ? stack.length !== 0 : stack.length === 0)) return null;
    const attributes: UiNode = {};
    const remainder = opening[2]!.replace(/\s+([\w-]+)="([^"<>]*)"/g, (_all, name: string, value: string) => {
      if (name in attributes) throw new Error("Duplicate XML attribute");
      attributes[name] = unescapeXml(value);
      return "";
    });
    if (remainder.trim()) return null;
    if (opening[1] === "node") {
      if (stack.length === 1) roots++;
      nodes.push(attributes);
    }
    if (!opening[3]) stack.push(opening[1]!);
  }
  return stack.length === 0 && offset === xml.length && roots === 1 ? nodes : null;
}

export function parseUsbDebuggingDialog(output: string, expectedFingerprint: string): UsbDebuggingDialog | null {
  try {
    if (!/^(?:[A-F\d]{2}:){15}[A-F\d]{2}$/i.test(expectedFingerprint)) return null;
    const nodes = nodesFromDump(output);
    if (!nodes?.length || nodes.some(node => node.package !== SYSTEM_UI)) return null;
    const root = bounds(nodes[0]!.bounds);
    if (!root) return null;
    const text = (node: UiNode) => (node.text ?? "").replace(/\s+/g, "");
    const titles = nodes.filter(node => /^(?:(?:是否)?允许USB调试(?:吗)?[？?]?|AllowUSBdebugging\?)$/i.test(text(node)));
    if (titles.length !== 1) return null;
    const messages = nodes.filter(node => /RSA/i.test(text(node)) && /指纹|fingerprint/i.test(text(node)));
    if (messages.length !== 1) return null;
    const fingerprints = text(messages[0]!).replace(/：/g, ":").match(/[a-f\d]{2}(?::[a-f\d]{2})+/gi);
    if (fingerprints?.length !== 1 || fingerprints[0]!.toUpperCase() !== expectedFingerprint.toUpperCase()) return null;
    const checkboxes = nodes.filter(node => node.class === "android.widget.CheckBox" && node.checkable === "true"
      && /^(?:(?:一律|始终|总是)允许(?:使用|通过|来自)?(?:这台|此台|该|此)(?:计算机|电脑)(?:的)?(?:进行)?(?:USB)?调试|Alwaysallowfromthiscomputer\.?)$/i.test(text(node)));
    const buttons = nodes.filter(node => node["resource-id"] === "android:id/button1"
      && /^(?:允许|确定|同意|授权|Allow|OK)$/i.test(text(node)));
    if (checkboxes.length !== 1 || buttons.length !== 1) return null;
    const checkbox = checkboxes[0]!, button = buttons[0]!;
    if ([checkbox, button].some(node => node.enabled !== "true" || node.clickable !== "true"
      || node["visible-to-user"] === "false") || !["true", "false"].includes(checkbox.checked ?? "")) return null;
    const checkPoint = center(checkbox, root), allowPoint = center(button, root);
    if (!checkPoint || !allowPoint) return null;
    return { fingerprint: expectedFingerprint.toUpperCase(), checked: checkbox.checked === "true", checkbox: checkPoint, allow: allowPoint };
  } catch { return null; }
}
