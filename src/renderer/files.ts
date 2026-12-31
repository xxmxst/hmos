import "./files.css";
import type { PhoneEntry, PhoneFilesApi, TransferProgress } from "../shared/files";

declare global { interface Window { phoneFiles: PhoneFilesApi } }
const api = window.phoneFiles;
const root = "/sdcard";
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const list = get("items"), template = get<HTMLTemplateElement>("item");
const all = get<HTMLInputElement>("all"), progress = get<HTMLProgressElement>("progress");
const title = get("empty-title"), message = get("empty-text"), connection = get("connection");
const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const date = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
const selected = new Set<number>();
const menu = get("context"), openFolder = get<HTMLButtonElement>("open-folder"), saveButton = get<HTMLButtonElement>("save-files");
let highlighted: HTMLElement | null = null;
let entries: PhoneEntry[] = [];
let cwd = root, anchor = -1, cursor = -1, revision = 0;
let busy = false, loaded = false, dragDepth = 0;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : "文件操作失败";
}

function size(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  const unit = Math.min(4, Math.floor(Math.log2(bytes) / 10));
  return (bytes / 1024 ** unit).toFixed(1) + " " + ["B", "KB", "MB", "GB", "TB"][unit];
}

function icon(item: PhoneEntry) {
  if (item.directory) return "folder";
  if (/\.(png|webp|avif|jpe?g|gif|bmp|heic)$/i.test(item.name)) return "photo";
  if (/\.(mov|mp4|mkv|webm|avi|3gp)$/i.test(item.name)) return "video";
  if (/\.apk$/i.test(item.name)) return "apk";
  return "doc";
}

function paths() {
  return Array.from(selected, index => cwd + "/" + entries[index]!.name);
}

function selectionChanged() {
  const count = selected.size;
  all.checked = !!count && count === entries.length;
  all.indeterminate = !!count && !all.checked;
  get("count").textContent = (count ? "已选 " + count + " 项  /  " : "") + "共 " + entries.length + " 项";
  get("hint").textContent = count ? "Ctrl+S 保存到电脑" : "拖入文件或文件夹上传，右键保存到电脑";
  saveButton.disabled = !count || busy;
  list.querySelectorAll<HTMLElement>(".row").forEach((row, index) => {
    const checked = selected.has(index);
    if (row.ariaSelected !== String(checked)) row.ariaSelected = String(checked);
    row.querySelector("input")!.checked = checked;
    row.classList.toggle("current", cursor === index);
  });
  if (cursor >= 0) list.setAttribute("aria-activedescendant", "row-" + cursor);
  else list.removeAttribute("aria-activedescendant");
}

function select(index: number, toggle: boolean, range: boolean) {
  if (!entries[index] || busy) return;
  if (!toggle) selected.clear();
  if (range && anchor >= 0) {
    for (let i = Math.min(anchor, index); i <= Math.max(anchor, index); i++) selected.add(i);
  } else {
    anchor = index;
    if (selected.has(index)) selected.delete(index);
    else selected.add(index);
  }
  cursor = index;
  selectionChanged();
}

function selectAll(checked: boolean) {
  if (busy) return;
  selected.clear();
  if (checked) entries.forEach((_, index) => selected.add(index));
  anchor = cursor = checked && entries.length ? 0 : -1;
  selectionChanged();
}

function controls() {
  get<HTMLButtonElement>("up").disabled = busy || cwd === root;
  all.disabled = busy || !entries.length;
  saveButton.disabled = busy || !selected.size;
  document.querySelectorAll<HTMLButtonElement>("#refresh, #retry, [data-dir]").forEach(button => {
    button.disabled = busy;
    if (button.dataset.dir) button.setAttribute("aria-current", String(button.dataset.dir === cwd));
  });
}

function breadcrumbs() {
  const nav = get("path");
  nav.replaceChildren();
  let partPath = "";
  for (const name of cwd.slice(1).split("/")) {
    if (partPath) {
      const separator = document.createElement("span");
      separator.textContent = "›";
      nav.append(separator);
    }
    partPath += "/" + name;
    const part = document.createElement("button");
    part.dataset.dir = partPath;
    part.textContent = partPath === root ? "内部存储" : name;
    nav.append(part);
  }
  nav.scrollLeft = nav.scrollWidth;
}

async function navigate(path: string, uploaded: string[] = []) {
  if (busy) return;
  const id = ++revision;
  loaded = false;
  menu.hidden = true;
  cwd = path;
  entries = [];
  list.replaceChildren();
  selectAll(false);
  breadcrumbs();
  controls();
  get("empty").hidden = false;
  get("retry").hidden = true;
  title.textContent = "正在读取…";
  message.textContent = "";
  connection.textContent = "正在读取…";
  connection.dataset.state = "";
  try {
    const rows = await api.list(path);
    if (id !== revision) return;
    entries = rows.sort((a, b) => Number(b.directory) - Number(a.directory) || collator.compare(a.name, b.name));
    const fragment = document.createDocumentFragment();
    entries.forEach((item, index) => {
      const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
      row.id = "row-" + index;
      row.dataset.index = String(index);
      row.dataset.icon = icon(item);
      row.querySelector("use")!.setAttribute("href", "#" + row.dataset.icon);
      row.querySelector(".name span")!.textContent = item.name;
      row.title = item.name;
      row.querySelector(".size")!.textContent = item.directory ? "—" : size(item.size);
      row.querySelector(".time")!.textContent = item.modified ? date.format(item.modified) : "—";
      fragment.append(row);
    });
    list.append(fragment);
    list.scrollTop = 0;
    loaded = true;
    connection.textContent = "USB 已连接";
    connection.dataset.state = "ready";
    title.textContent = "此文件夹为空";
    message.textContent = "可以从电脑拖入文件或文件夹";
    get("empty").hidden = entries.length > 0;
    get("count").textContent = "共 " + entries.length + " 项";
    if (uploaded.length) {
      const names = new Set(uploaded);
      entries.forEach((item, index) => { if (names.has(item.name)) selected.add(index); });
      cursor = anchor = selected.values().next().value ?? -1;
      selectionChanged();
      list.children[cursor]?.scrollIntoView({ block: "nearest" });
    }
  } catch (error) {
    if (id !== revision) return;
    title.textContent = "无法读取目录";
    message.textContent = errorText(error);
    connection.textContent = /授权|连接|断开|离线/.test(message.textContent) ? "设备不可用" : "读取失败";
    get("retry").hidden = false;
  }
  controls();
}

function begin(label: string, choosingDirectory = false) {
  menu.hidden = true;
  busy = true;
  controls();
  get("transfer").hidden = choosingDirectory;
  openFolder.hidden = true;
  get("dismiss").hidden = true;
  get("action").textContent = label;
  get("detail").textContent = get("detail").title = "";
  get("failures").hidden = true;
  progress.hidden = false;
  progress.removeAttribute("value");
}

function finish(label: string, failures: string[] = [], detail = "") {
  busy = false;
  controls();
  get("action").textContent = label;
  get("detail").textContent = get("detail").title = detail;
  get("failures").textContent = failures.join("\n");
  get("failures").hidden = !failures.length;
  get("dismiss").hidden = false;
  progress.hidden = true;
}

api.onProgress((p: TransferProgress) => {
  if (!busy) return;
  get("transfer").hidden = false;
  const bytes = p.totalBytes ? size(p.bytes ?? 0) + " / " + size(p.totalBytes) + " · " : "";
  get("detail").textContent = bytes + p.completed + "/" + p.total + " 项 · " + p.name;
  progress.max = p.totalBytes || p.total || 1;
  progress.value = p.totalBytes ? p.bytes ?? 0 : p.completed;
});

function rowIndex(event: Event): number {
  return Number((event.target as HTMLElement).closest<HTMLElement>(".row")?.dataset.index);
}

list.addEventListener("click", event => {
  if (busy) { event.preventDefault(); return; }
  const index = rowIndex(event);
  if (!entries[index]) { selectAll(false); return; }
  select(index, event.ctrlKey || event.target instanceof HTMLInputElement, event.shiftKey);
});
list.addEventListener("dblclick", event => {
  const entry = entries[rowIndex(event)];
  if (!(event.target instanceof HTMLInputElement) && entry?.directory) void navigate(cwd + "/" + entry.name);
});
async function saveSelection() {
  if (!loaded || busy || !selected.size) return;
  const chosen = paths();
  begin("正在保存到电脑", true);
  try {
    const result = await api.save(chosen);
    if (!result) { finish(""); get("transfer").hidden = true; return; }
    get("transfer").hidden = false;
    finish(result.completed ? "已保存 " + result.completed + " 项" : "保存未完成", result.errors, result.directory);
    openFolder.hidden = !result.completed;
  } catch (error) {
    get("transfer").hidden = false;
    finish("保存失败", [errorText(error)]);
  }
}

const menuSave = get("context-save");
saveButton.onclick = menuSave.onclick = () => void saveSelection();
openFolder.onclick = async () => {
  if (busy || openFolder.hidden || openFolder.disabled) return;
  openFolder.disabled = true;
  try { await api.openFolder(); }
  catch (error) {
    if (!openFolder.hidden) {
      const failures = get("failures");
      const reason = errorText(error);
      if (!failures.textContent?.includes(reason)) failures.textContent = [failures.textContent, reason].filter(Boolean).join("\n");
      failures.hidden = false;
    }
  } finally { openFolder.disabled = false; }
};

list.addEventListener("contextmenu", event => {
  event.preventDefault();
  const index = rowIndex(event);
  if (busy || !entries[index]) { menu.hidden = true; return; }
  if (!selected.has(index)) select(index, false, false);
  menu.hidden = false;
  menu.style.left = Math.max(4, Math.min(event.clientX, innerWidth - menu.offsetWidth - 6)) + "px";
  menu.style.top = Math.max(4, Math.min(event.clientY, innerHeight - menu.offsetHeight - 6)) + "px";
  menuSave.focus({ preventScroll: true });
});
document.addEventListener("pointerdown", event => {
  if (!menu.contains(event.target as Node)) menu.hidden = true;
});
window.addEventListener("blur", () => { menu.hidden = true; clearDrop(); });
window.addEventListener("resize", () => { menu.hidden = true; });
list.addEventListener("scroll", () => { menu.hidden = true; });

function clearDrop() {
  dragDepth = 0;
  get("drop").hidden = true;
  highlighted?.classList.remove("receiving");
  highlighted = null;
}

function uploadTarget(event: DragEvent) {
  event.preventDefault();
  if (busy || !loaded || !event.dataTransfer?.types.includes("Files")) return null;
  const target = event.target instanceof Element ? event.target : null;
  const folder = target?.closest<HTMLElement>('[data-icon="folder"]');
  const entry = folder && entries[Number(folder.dataset.index)];
  if (folder && entry?.directory) return { path: cwd + "/" + entry.name, element: folder };
  const shortcut = target?.closest<HTMLElement>("[data-dir]");
  if (shortcut?.dataset.dir) return { path: shortcut.dataset.dir, element: shortcut };
  return { path: cwd, element: get("path").lastElementChild as HTMLElement };
}

function showDrop(event: DragEvent) {
  const target = uploadTarget(event);
  if (event.dataTransfer) event.dataTransfer.dropEffect = target ? "copy" : "none";
  if (!target || target.element === highlighted) return;
  menu.hidden = true;
  highlighted?.classList.remove("receiving");
  highlighted = target.element;
  highlighted.classList.add("receiving");
  get("drop").hidden = false;
  get("destination").textContent = "内部存储" + target.path.slice(root.length);
}
window.addEventListener("dragenter", event => { dragDepth++; showDrop(event); });
window.addEventListener("dragover", showDrop);
window.addEventListener("dragleave", () => { if (--dragDepth <= 0) clearDrop(); });
window.addEventListener("drop", async event => {
  const target = uploadTarget(event);
  clearDrop();
  if (!target) return;
  const files = Array.from(event.dataTransfer!.files);
  const destination = "内部存储" + target.path.slice(root.length);
  begin("正在上传到手机");
  get("detail").textContent = destination;
  try {
    const result = await api.upload(target.path, files);
    finish("已上传 " + result.completed + " 项" + (result.errors.length ? "，" + result.errors.length + " 项未完成" : ""), result.errors, destination);
    if (result.completed) { await navigate(target.path, result.names); return; }
  } catch (error) { finish("上传失败", [errorText(error)], destination); }
  if (cwd === target.path) void navigate(cwd);
});

const up = () => { if (cwd !== root) void navigate(cwd.slice(0, cwd.lastIndexOf("/"))); };
get("up").onclick = up;
get("refresh").onclick = get("retry").onclick = () => void navigate(cwd);
get("dismiss").onclick = () => { get("transfer").hidden = true; };
all.onchange = () => selectAll(all.checked);
document.addEventListener("click", event => {
  const path = (event.target as Element).closest<HTMLElement>("[data-dir]")?.dataset.dir;
  if (path) void navigate(path);
});
document.addEventListener("keydown", event => {
  if (!menu.hidden) {
    if (event.key === "Escape") { event.preventDefault(); menu.hidden = true; list.focus(); return; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      return;
    }
    if (event.key === "Tab") menu.hidden = true;
  }
  if (event.ctrlKey && event.code === "KeyS") {
    event.preventDefault();
    if (!event.repeat) void saveSelection();
    return;
  }
  if (event.key === "F5" || (event.ctrlKey && event.code === "KeyR")) {
    event.preventDefault(); void navigate(cwd); return;
  }
  if (busy) return;
  if (event.key === "Backspace" || (event.altKey && event.key === "ArrowUp")) { event.preventDefault(); up(); }
  else if (event.ctrlKey && event.code === "KeyA") { event.preventDefault(); selectAll(true); }
  else if (event.key === "Escape") selectAll(false);
  else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    list.focus();
    select(Math.max(0, Math.min(entries.length - 1, cursor + (event.key === "ArrowDown" ? 1 : -1))), false, event.shiftKey);
    list.children[cursor]?.scrollIntoView({ block: "nearest" });
  } else if (event.key === "Enter" && list.contains(event.target as Node) && entries[cursor]?.directory) {
    void navigate(cwd + "/" + entries[cursor]!.name);
  }
});

void api.device().then(label => { get("device").textContent = label.replace(/ · 已就绪$/, ""); });
void navigate(root);
