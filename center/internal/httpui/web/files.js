import { h, icon, btn, api, toast, dialog, ask, formatSize, formatTime, field } from "./ui.js";

const sessions = new WeakMap();
let menuState = null;
const MAX_SELECTION = 100;

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "log", "json", "jsonl", "js", "mjs", "cjs", "ts", "tsx", "jsx",
  "css", "scss", "less", "html", "htm", "xml", "csv", "yml", "yaml", "ini", "conf", "cfg",
  "toml", "env", "sh", "bash", "zsh", "ps1", "py", "go", "rs", "java", "c", "h", "cpp", "hpp",
  "cs", "php", "rb", "sql", "vue", "svelte", "graphql", "svg", "properties", "gitignore"
]);
const TEXT_NAMES = new Set(["dockerfile", "makefile", "license", "readme", "notice", "authors"]);
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"]);
const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "opus"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "webm", "ogv", "mov"]);

function text(value) {
  return document.createTextNode(value === null || value === undefined ? "" : String(value));
}

function errorMessage(error) {
  return error && typeof error.message === "string" && error.message ? error.message : "操作失败";
}

function sameId(a, b) {
  return String(a) === String(b);
}

function normalizePath(path) {
  let value = path === null || path === undefined ? "" : String(path);
  while (value.startsWith("/")) value = value.slice(1);
  while (value.endsWith("/")) value = value.slice(0, -1);
  return value;
}

function baseName(path) {
  const value = String(path || "");
  const index = value.lastIndexOf("/");
  return index < 0 ? value : value.slice(index + 1);
}

function parentPath(path) {
  const value = String(path || "");
  const index = value.lastIndexOf("/");
  return index < 0 ? "" : value.slice(0, index);
}

function joinPath(directory, name) {
  return directory ? `${directory}/${name}` : String(name);
}

function extensionOf(path) {
  const name = baseName(path);
  const index = name.lastIndexOf(".");
  return index < 0 ? "" : name.slice(index + 1).toLowerCase();
}

function isTextEntry(entry) {
  const name = baseName(entry.path).toLowerCase();
  return TEXT_EXTENSIONS.has(extensionOf(entry.path)) || TEXT_NAMES.has(name) || name === ".gitignore";
}

function mediaKind(entry) {
  const extension = extensionOf(entry.path);
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (AUDIO_EXTENSIONS.has(extension)) return "audio";
  if (VIDEO_EXTENSIONS.has(extension)) return "video";
  return "";
}

function isYearOneTime(value) {
  if (!value) return false;
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return false;
    return date.getUTCFullYear() === 1
      || (typeof value === "string" && /^\d{4}/.test(value) && Number(value.slice(0, 4)) === 1);
  } catch (error) {
    return false;
  }
}

function isPlaceholderTime(value) {
  if (!value) return true;
  if (typeof value === "number" && (value === 0 || value === 1)) return true;
  try {
    const timestamp = new Date(value).getTime();
    return !Number.isNaN(timestamp) && (timestamp === 0 || timestamp === 1000 || isYearOneTime(value));
  } catch (error) {
    return false;
  }
}

function timeText(value, directory) {
  if (!value || (directory && isPlaceholderTime(value))) return "—";
  try {
    return formatTime(value);
  } catch (error) {
    return "—";
  }
}

function sizeText(entry) {
  if (entry.dir) return "—";
  try {
    return formatSize(entry.size);
  } catch (error) {
    return "—";
  }
}

function devicePath(id, suffix) {
  return `/api/devices/${encodeURIComponent(String(id))}${suffix}`;
}

function withQuery(path, values) {
  const query = new URLSearchParams();
  Object.keys(values).forEach((key) => {
    const value = values[key];
    if (value !== undefined && value !== null) query.set(key, String(value));
  });
  const result = query.toString();
  return result ? `${path}?${result}` : path;
}

function listUrl(id, path, query, offset) {
  const values = { path, offset };
  if (query) values.q = query;
  return withQuery(devicePath(id, "/list"), values);
}

function contentUrl(id, entry, preview) {
  const values = {
    path: entry.path,
    size: entry.size,
    modified: entry.modified
  };
  if (preview) values.preview = 1;
  return withQuery(devicePath(id, "/content"), values);
}

function textUrl(id, entry) {
  return withQuery(devicePath(id, "/text"), { path: entry.path });
}

function actionUrl(id) {
  return devicePath(id, "/action");
}

function entryData(entry) {
  return {
    path: entry.path,
    size: entry.size,
    dir: entry.dir,
    modified: entry.modified
  };
}

function alive(session) {
  return !session.disposed && session.container.isConnected && sessions.get(session.container) === session;
}

function canRead(session) {
  return session.loaded && !!session.info && !!session.info.online;
}

// Scoped managed clients expose each enabled pool root at <disk.name><root>.
// Effective() omits '-' roots and aligns disk.roots with disk.limits ("r"/"w").
function scopedRoots(info) {
  if (!info || !Array.isArray(info.disks)) return [];
  const roots = [];
  const add = (disk, root, writable) => {
    const name = String(disk.name || "").replace(/^\/+|\/+$/g, "");
    const sub = String(root || "").replace(/^\/+|\/+$/g, "");
    const prefix = normalizePath(name ? (sub ? `${name}/${sub}` : name) : sub);
    if (prefix) roots.push({ prefix, writable: !!writable });
  };
  info.disks.forEach((disk) => {
    if (!disk || !Array.isArray(disk.roots)) return;
    if (typeof disk.limits === "string" && disk.limits) {
      disk.roots.forEach((root, index) => {
        const mode = disk.limits[index];
        if (mode === "r" || mode === "w") add(disk, root, mode === "w");
      });
    } else if (disk.enabled !== false && info.disks.some((item) => item && typeof item.limits === "string" && item.limits)) {
      // Whole-disk pool mixed into a scoped view; Effective() keeps legacy limits empty.
      disk.roots.forEach((root) => add(disk, root, !!disk.writable));
    }
  });
  return roots;
}

function isScopedDevice(info) {
  return scopedRoots(info).length > 0;
}

// Can create/upload directly inside this directory (not the mount root itself).
function canWriteDirFor(info, directory) {
  if (!info || !info.online) return false;
  if (!isScopedDevice(info)) return !!info.writable;
  const target = normalizePath(directory);
  if (!target) return false;
  for (const root of scopedRoots(info)) {
    if (target === root.prefix || target.startsWith(`${root.prefix}/`)) return root.writable;
  }
  return false;
}

// Can rename, trash, edit or move the entry itself (strictly inside a writable root).
function canModifyPathFor(info, entryPath) {
  if (!info || !info.online) return false;
  if (!isScopedDevice(info)) return !!info.writable;
  const target = normalizePath(entryPath);
  for (const root of scopedRoots(info)) {
    if (root.writable && target.startsWith(`${root.prefix}/`)) return true;
  }
  return false;
}

// Virtual parent directory (not writable itself) containing writable roots.
function hasWritableBelow(info, directory) {
  if (!isScopedDevice(info)) return false;
  const target = normalizePath(directory);
  return scopedRoots(info).some((root) => root.writable
    && (target === "" || root.prefix.startsWith(`${target}/`)));
}

function canWriteDir(session, directory) {
  return canRead(session) && canWriteDirFor(session.info, directory);
}

function canModifyPath(session, entryPath) {
  return canRead(session) && canModifyPathFor(session.info, entryPath);
}

function mergeDevice(list, device) {
  if (!device) return;
  const index = list.findIndex((item) => sameId(item.id, device.id));
  if (index < 0) list.push(Object.assign({}, device));
  else list[index] = Object.assign({}, list[index], device);
}

function deviceList(session, overrides) {
  const list = Array.isArray(session.ctx.devices)
    ? session.ctx.devices.filter(Boolean).map((item) => Object.assign({}, item))
    : [];
  if (session.hasInfo) mergeDevice(list, session.info);
  if (overrides) {
    overrides.forEach((device, key) => {
      const index = list.findIndex((item) => sameId(item.id, key));
      if (index >= 0) list[index] = Object.assign({}, list[index], device);
      else list.push(Object.assign({}, device));
    });
  }
  return list;
}

function deviceName(device) {
  return device && device.name ? String(device.name) : device ? String(device.id) : "未知设备";
}

function iconButton(name, label, onClick, disabled) {
  const button = h("button", {
    class: "btn icon",
    type: "button",
    title: label,
    "aria-label": label,
    onclick: onClick
  }, icon(name));
  if (disabled) button.disabled = true;
  return button;
}

function closeDialog(instance) {
  try {
    instance.close();
  } catch (error) {
    /* 对话框已关闭 */
  }
}

function showFormError(node, message) {
  node.hidden = !message;
  node.replaceChildren();
  if (message) node.append(text(message));
}

function nameError(name) {
  if (!name || !name.trim()) return "名称不能为空";
  if (name.includes("/")) return "名称不能包含 /";
  if (name === "." || name === "..") return "名称无效";
  return "";
}

async function perform(session, key, operation) {
  if (session.busy.has(key)) return false;
  session.busy.add(key);
  try {
    await operation();
    return true;
  } finally {
    session.busy.delete(key);
  }
}

async function reloadDevices(session) {
  try {
    await session.ctx.reload();
  } catch (error) {
    if (alive(session)) toast(errorMessage(error), "error");
  }
}

async function afterMutation(session) {
  if (!alive(session)) return;
  await reloadDevices(session);
  if (alive(session)) await load(session, { clear: false });
}

function closeMenu(session) {
  if (!menuState || (session && menuState.session !== session)) return;
  const current = menuState;
  menuState = null;
  document.removeEventListener("click", current.onDocument, true);
  document.removeEventListener("keydown", current.onKey, true);
  window.removeEventListener("scroll", current.onScroll, true);
  window.removeEventListener("resize", current.onResize, true);
  if (current.element.parentNode) current.element.parentNode.removeChild(current.element);
}

function openMenu(session, anchor, items) {
  closeMenu();
  if (!items.length) return;

  const element = h("div", { class: "file-menu actions stack", role: "menu" });
  items.forEach((item) => {
    item.setAttribute("role", "menuitem");
    item.style.width = "100%";
    item.style.justifyContent = "flex-start";
    item.style.whiteSpace = "nowrap";
    element.append(item);
  });

  const host = document.body || document.documentElement;
  host.append(element);
  element.style.position = "fixed";
  element.style.zIndex = "1000";
  element.style.minWidth = "190px";
  element.style.maxHeight = "70vh";
  element.style.overflowY = "auto";
  element.style.padding = "6px";
  element.style.background = "var(--surface, #fff)";
  element.style.border = "1px solid var(--border, #d0d5dd)";
  element.style.boxShadow = "0 8px 24px rgba(0,0,0,.18)";

  const rect = anchor.getBoundingClientRect();
  const width = element.offsetWidth || 190;
  const height = element.offsetHeight || 160;
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
  let left = rect.right - width;
  let top = rect.bottom + 4;
  if (left < 8) left = 8;
  if (left + width > viewportWidth - 8) left = Math.max(8, viewportWidth - width - 8);
  if (top + height > viewportHeight - 8) top = Math.max(8, rect.top - height - 4);
  element.style.left = `${left}px`;
  element.style.top = `${top}px`;

  const state = {
    session,
    element,
    onDocument: (event) => {
      if (!element.contains(event.target)) closeMenu(session);
    },
    onKey: (event) => {
      if (event.key === "Escape") closeMenu(session);
    },
    onScroll: () => closeMenu(session),
    onResize: () => closeMenu(session)
  };
  menuState = state;
  element.addEventListener("click", (event) => event.stopPropagation());
  setTimeout(() => {
    if (menuState === state) document.addEventListener("click", state.onDocument, true);
  }, 0);
  document.addEventListener("keydown", state.onKey, true);
  window.addEventListener("scroll", state.onScroll, true);
  window.addEventListener("resize", state.onResize, true);
}

function menuButton(label, iconName, handler, variant) {
  return btn(label, () => {
    closeMenu();
    handler();
  }, variant || "ghost", iconName);
}

function navigate(session, path) {
  if (!alive(session)) return;
  if (!session.query && normalizePath(path) === session.path) return;
  try {
    session.ctx.open(session.id, normalizePath(path));
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

function renderStatus(session) {
  const info = session.info;
  if (!info) {
    session.ui.status.replaceChildren(
      h("div", { class: "panel file-status" }, h("span", { class: "muted" }, text("正在读取设备状态…")))
    );
    return;
  }

  const unshared = Array.isArray(info.disks)
    && info.disks.length > 0
    && info.disks.every((disk) => !!disk && disk.enabled === false);
  const scoped = isScopedDevice(info);
  const dirWritable = scoped && canWriteDirFor(info, session.path);
  const writableBelow = scoped && hasWritableBelow(info, session.path);
  const badges = h("div", { class: "row" },
    h("span", { class: info.online ? "badge online" : "badge offline" }, text(info.online ? "在线" : "离线")),
    info.writable ? null : h("span", { class: "badge" }, text("只读")),
    scoped && info.writable && !session.query && !dirWritable && !writableBelow
      ? h("span", { class: "badge" }, text("当前目录只读"))
      : null,
    scoped && info.writable && (writableBelow || session.query && !dirWritable)
      ? h("span", { class: "badge" }, text("部分目录可写"))
      : null,
    info.scanning ? h("span", { class: "badge" }, text("扫描中")) : null,
    unshared ? h("span", { class: "badge" }, text("未共享")) : null
  );
  const head = h("div", { class: "row spread" },
    h("div", { class: "row" }, h("strong", {}, text(info.name || session.id)), badges),
    h("span", { class: "muted" }, text(isYearOneTime(info.last) ? "尚未扫描" : info.last ? `最近扫描 ${timeText(info.last)}` : ""))
  );
  const notes = [];
  if (!info.online) {
    notes.push(h("div", { class: "error" }, text("设备离线，暂不能访问文件内容或执行操作。")));
  } else {
    if (!info.writable) notes.push(h("div", { class: "muted" }, text("此设备只读，可浏览、下载或复制到可写设备。")));
    else if (scoped && !session.query) {
      if (dirWritable) {
        notes.push(h("div", { class: "muted" }, text(writableBelow ? "当前目录可写，部分子目录可能只读。" : "当前目录可写。")));
      } else if (writableBelow) {
        notes.push(h("div", { class: "muted" }, text("当前目录为只读汇总目录，不能在此新建或上传，但可进入可写子目录操作。")));
      } else {
        notes.push(h("div", { class: "muted" }, text("当前目录只读，可浏览、下载或复制到可写位置。")));
      }
    }
    if (info.scanning) notes.push(h("div", { class: "muted" }, text("设备正在扫描，列表可能不是最新状态。")));
    if (unshared) notes.push(h("div", { class: "muted" }, text("这台设备还没有共享磁盘，可以在管理设备中勾选要开放的存储卷。")));
  }

  session.ui.status.replaceChildren(h("div", { class: "panel file-status" }, head, ...notes));
}

function renderToolbar(session) {
  const ui = session.ui;
  const writable = !session.query && canWriteDir(session, session.path);
  const online = canRead(session);
  ui.newButton.hidden = !writable;
  ui.uploadButton.hidden = !writable;
  ui.uploadButton.disabled = session.uploading;
  ui.fileInput.disabled = !writable || session.uploading;
  ui.scanButton.disabled = !online || session.scanning || session.loading;
  ui.refreshButton.disabled = session.refreshing || session.loading;
  ui.refreshButton.title = session.query ? "刷新索引搜索结果" : "刷新当前目录";
  ui.refreshButton.setAttribute("aria-label", ui.refreshButton.title);
  ui.trashButton.disabled = !session.loaded;
}

function renderBreadcrumbs(session) {
  const nodes = [];
  const add = (label, path, current) => {
    const crumb = h("button", {
      class: "crumb",
      type: "button",
      onclick: () => navigate(session, path)
    }, text(label));
    if (current) crumb.setAttribute("aria-current", "page");
    nodes.push(crumb);
  };

  add("根目录", "", !session.path);
  let current = "";
  session.path.split("/").filter(Boolean).forEach((part, index, parts) => {
    current = joinPath(current, part);
    add(part, current, index === parts.length - 1 && !session.query);
  });
  if (session.query) nodes.push(h("span", { class: "crumb" }, text(`搜索：${session.query}`)));
  session.ui.breadcrumbs.replaceChildren(...nodes);
}

function visit(session, path) {
  if (!session.library || !path || !alive(session)) return;
  // Reading or downloading still works if updating the history fails.
  session.library.call({ op: "visit", device: session.id, path }).catch(() => {});
}

function libraryEntry(session, entry) {
  const info = session.info;
  return {
    ...entryData(entry), device: session.id, name: deviceName(info), label: info.label || deviceName(info),
    online: !!info.online, last: info.last, starred: !!entry.starred,
    writable: entry.dir ? canWriteDir(session, entry.path) : canModifyPath(session, entry.path)
  };
}

function syncStar(session, entry, button) {
  const label = entry.starred ? "取消收藏" : "收藏";
  button.title = label;
  button.setAttribute("aria-label", label + " " + baseName(entry.path));
  button.setAttribute("aria-pressed", String(!!entry.starred));
  button.disabled = session.busy.has("star:" + entry.path);
}

async function toggleStar(session, entry, button) {
  const path = entry.path;
  const enabled = !entry.starred;
  button.disabled = true;
  try {
    await perform(session, "star:" + path, async () => {
      await session.library.call({ op: "star", device: session.id, path, enabled });
      const current = session.rows.get(path);
      if (current) current.entry.starred = enabled;
    });
  } catch (error) {
    if (alive(session)) toast(errorMessage(error), "error");
  } finally {
    const current = session.rows.get(path);
    if (current) syncStar(session, current.entry, current.star);
  }
}

function syncSelection(session) {
  if (!session.library) return;
  const { all, scope, batch, count, download, copy } = session.ui;
  const online = canRead(session);
  const size = session.selected.size;
  let selectedInRange = 0;
  let index = 0;
  for (const [path, { row, check }] of session.rows) {
    check.checked = session.selected.has(path);
    check.disabled = !online;
    row.classList.toggle("selected", check.checked);
    if (check.checked && index < MAX_SELECTION) selectedInRange++;
    index++;
  }
  const limited = session.rows.size > MAX_SELECTION;
  scope.textContent = limited ? "全选前 " + MAX_SELECTION + " 项" : "名称";
  all.title = limited ? scope.textContent : "全选已显示项目";
  all.setAttribute("aria-label", all.title);
  all.disabled = !online || !session.rows.size;
  all.checked = size > 0 && selectedInRange === Math.min(session.rows.size, MAX_SELECTION);
  all.indeterminate = size > 0 && !all.checked;
  batch.hidden = !size;
  count.textContent = "已选 " + size + " 项";
  download.disabled = copy.disabled = !online || !size || session.loading || session.queuing;
  if (session.ui.send) session.ui.send.disabled = copy.disabled;
}

function selectedEntries(session) {
  return Array.from(session.selected, path => libraryEntry(session, session.rows.get(path).entry));
}

async function queueDownload(session, entries) {
  if (!alive(session) || !canRead(session) || session.queuing || !entries.length) return;
  session.queuing = true;
  syncSelection(session);
  try {
    const queued = await session.library.download(entries);
    if (queued && alive(session)) {
      session.selected.clear();
      session.library.open("transfers");
    }
  } catch (error) {
    if (alive(session)) toast(errorMessage(error), "error");
  } finally {
    session.queuing = false;
    if (alive(session)) syncSelection(session);
  }
}

function batchControls(session) {
  const all = h("input", { type: "checkbox", onchange: () => {
    session.selected.clear();
    if (all.checked) {
      for (const path of session.rows.keys()) {
        session.selected.add(path);
        if (session.selected.size === MAX_SELECTION) break;
      }
    }
    syncSelection(session);
  } });
  const scope = h("span");
  const count = h("strong", { "aria-live": "polite" });
  const download = btn("批量下载", () => queueDownload(session, selectedEntries(session)), "primary", "download");
  const send = session.library.send && btn("发送到…", () => {
    const entries = selectedEntries(session);
    if (entries.length && canRead(session) && !session.loading) session.library.send({entries});
  }, "secondary", "transfers");
  const copy = btn("跨设备复制", () => {
    const selection = selectedEntries(session);
    if (selection.length && canRead(session)) session.library.open("transfers", { selection });
  }, "secondary", "copy");
  const clear = btn("取消选择", () => {
    session.selected.clear();
    syncSelection(session);
  }, "ghost");
  const batch = h("div", { class: "file-batch", hidden: true },
    h("div", { class: "row" }, count, clear), h("div", { class: "row" }, download, send || null, copy));
  return { all, scope, count, download, send, copy, batch };
}

function downloadLink(session, entry) {
  if (!canRead(session)) {
    return iconButton("download", "设备离线，无法下载", null, true);
  }
  const link = h("a", {
    class: "btn icon",
    href: contentUrl(session.id, entry, false),
    onclick: () => visit(session, entry.path),
    title: "下载",
    "aria-label": "下载"
  }, icon("download"));
  link.setAttribute("download", baseName(entry.path));
  return link;
}

function previewButton(session, entry) {
  const kind = mediaKind(entry);
  const textFile = isTextEntry(entry);
  if (!kind && !textFile) return null;
  const label = kind ? "预览" : "文本预览";
  return iconButton(kind ? "eye" : "edit", label, () => {
    if (kind) openMedia(session, entry, kind);
    else openText(session, entry);
  }, !canRead(session));
}

function rowMenuItems(session, entry) {
  const items = [];
  const online = canRead(session);
  const writable = canModifyPath(session, entry.path);
  const targets = deviceList(session).some((device) => device.online
    && (isScopedDevice(device) ? hasWritableBelow(device, "") : !!device.writable));

  if (!entry.dir && !mediaKind(entry) && !isTextEntry(entry)) {
    items.push(menuButton("文本预览", "eye", () => openText(session, entry)));
  }
  if (writable) {
    items.push(menuButton("重命名", "edit", () => openRename(session, entry)));
    items.push(menuButton("移到回收站", "trash", () => trashEntry(session, entry), "danger"));
  }
  const copy = menuButton("复制到…", "copy", () => openTransfer(session, entry, "copy"));
  if (!targets) {
    copy.disabled = true;
    copy.title = "没有在线的可写设备";
  }
  items.push(copy);
  if (writable) {
    const move = menuButton("移动到…", "move", () => openTransfer(session, entry, "move"));
    if (!targets) {
      move.disabled = true;
      move.title = "没有在线的可写设备";
    }
    items.push(move);
  }
  if (!online) items.forEach((item) => { item.disabled = true; });
  return items;
}

function fileRow(session, entry) {
  const directory = !!entry.dir;
  const name = baseName(entry.path);
  const nameNode = directory
    ? h("button", {
      class: "file-link",
      type: "button",
      title: entry.path,
      onclick: () => navigate(session, entry.path)
    }, text(name))
    : h("span", { class: "file-name-text", title: entry.path }, text(name));
  const nameCell = h("div", { class: "file-name" },
    h("span", { class: "file-icon" }, icon(directory ? "folder" : "file")),
    h("span", { class: "file-name-wrap" }, nameNode,
      session.query && parentPath(entry.path)
        ? h("span", { class: "muted file-path" }, text(parentPath(entry.path)))
        : null)
  );
  const actions = h("div", { class: "file-actions" });
  let star, check;
  if (session.library) {
    check = h("input", {
      type: "checkbox", "aria-label": "选择 " + name, onchange: () => {
        if (!check.checked) session.selected.delete(entry.path);
        else if (session.selected.size >= MAX_SELECTION) toast("一次最多选择 " + MAX_SELECTION + " 项", "error");
        else session.selected.add(entry.path);
        syncSelection(session);
      }
    });
    nameCell.prepend(check);
    star = iconButton("star", "收藏", () => toggleStar(session, entry, star));
    star.classList.add("file-star");
    syncStar(session, entry, star);
    actions.append(star);
    if (directory) {
      actions.append(iconButton("download", "下载文件夹",
        () => queueDownload(session, [libraryEntry(session, entry)]), !canRead(session)));
    }
  }
  if (!directory) {
    const preview = previewButton(session, entry);
    if (preview) actions.append(preview);
    actions.append(downloadLink(session, entry));
  }
  const items = rowMenuItems(session, entry);
  if (items.length && canRead(session)) {
    const more = iconButton("more", "更多操作", () => openMenu(session, more, items));
    actions.append(more);
  }

  const row = h("div", { class: directory ? "file-row folder" : "file-row" },
    nameCell,
    h("div", { class: "file-size" }, text(sizeText(entry))),
    h("div", { class: "file-time" }, text(timeText(entry.modified, directory))),
    actions
  );
  session.rows.set(entry.path, { entry, row, star, check });
  return row;
}

function renderList(session) {
  const body = session.ui.listBody;
  body.replaceChildren();
  session.rows.clear();
  if (session.listError && session.entries.length) {
    body.append(h("div", { class: "error" }, text(session.listError)));
  }
  if (session.entries.length) {
    const fragment = document.createDocumentFragment();
    session.entries.forEach((entry) => {
      if (entry && typeof entry.path === "string") fragment.append(fileRow(session, entry));
    });
    body.append(fragment);
    return;
  }
  if (session.loading) {
    body.append(h("div", { class: "empty" }, text("正在加载…")));
  } else if (session.listError) {
    body.append(h("div", { class: "empty error" }, text(session.listError)));
  } else if (session.query) {
    body.append(h("div", { class: "empty" }, text("没有匹配项")));
  } else {
    body.append(h("div", { class: "empty" }, text("此文件夹为空")));
  }
}

function renderFooter(session) {
  let status;
  if (session.loadingMore) status = "正在加载更多…";
  else if (session.loading) status = "正在刷新…";
  else if (session.query) status = `搜索结果：共 ${session.total} 项，已显示 ${session.entries.length} 项`;
  else status = `共 ${session.total} 项，已显示 ${session.entries.length} 项`;
  session.ui.footerStatus.replaceChildren(text(status));
  session.ui.moreHost.replaceChildren();
  if (!session.loading && !session.noMore && session.nextOffset < session.total) {
    session.ui.moreHost.append(btn("加载更多", () => load(session, { append: true }), "secondary"));
  }
}

function renderAll(session) {
  renderStatus(session);
  renderToolbar(session);
  renderBreadcrumbs(session);
  renderList(session);
  syncSelection(session);
  renderFooter(session);
}

function invalidateList(session, clear) {
  session.listSeq += 1;
  session.loading = false;
  session.loadingMore = false;
  if (clear) {
    session.selected.clear();
    session.entries = [];
    session.total = 0;
    session.nextOffset = 0;
    session.noMore = false;
    session.listError = "";
  }
  renderAll(session);
}

async function load(session, options) {
  const append = !!(options && options.append);
  const clear = !!(options && options.clear);
  if (append && (session.loading || session.noMore || session.nextOffset >= session.total)) return;

  if (clear) {
    session.selected.clear();
    session.entries = [];
    session.total = 0;
    session.nextOffset = 0;
    session.noMore = false;
  }
  const offset = append ? session.nextOffset : 0;
  const path = session.path;
  const query = session.query;
  const sequence = ++session.listSeq;
  session.loading = true;
  session.loadingMore = append;
  session.listError = "";
  renderAll(session);

  try {
    const data = await api(listUrl(session.id, path, query, offset));
    if (!alive(session) || sequence !== session.listSeq) return;
    if (!data || !Array.isArray(data.entries)) throw new Error("目录读取失败");
    const rawCount = data.entries.length;
    const incoming = data.entries.filter((entry) => entry && typeof entry.path === "string");
    if (data.info) {
      session.info = Object.assign({}, session.info || {}, data.info);
      session.hasInfo = true;
    }
    if (append) {
      const seen = new Set(session.entries.map((entry) => entry.path));
      incoming.forEach((entry) => {
        if (!seen.has(entry.path)) {
          seen.add(entry.path);
          session.entries.push(entry);
        }
      });
    } else {
      session.entries = incoming;
      session.selected.clear();
    }
    session.total = typeof data.total === "number" ? data.total : incoming.length;
    session.nextOffset = offset + rawCount;
    session.noMore = rawCount === 0 || session.nextOffset >= session.total;
    session.loaded = true;
    if (!session.visited && !query && path) {
      session.visited = true;
      visit(session, path);
    }
  } catch (error) {
    if (!alive(session) || sequence !== session.listSeq) return;
    session.listError = errorMessage(error);
    toast(session.listError, "error");
  } finally {
    if (alive(session) && sequence === session.listSeq) {
      session.loading = false;
      session.loadingMore = false;
      renderAll(session);
    }
  }
}

async function refresh(session) {
  if (session.refreshing || session.loading) return;
  session.refreshing = true;
  renderToolbar(session);
  await reloadDevices(session);
  session.refreshing = false;
  if (!alive(session)) return;
  await load(session, { clear: false });
}

async function rescan(session) {
  if (session.scanning || !canRead(session)) return;
  session.scanning = true;
  renderToolbar(session);
  try {
    await api(devicePath(session.id, "/scan"), undefined, { method: "POST" });
    toast("已提交本设备的共享目录索引更新");
    await reloadDevices(session);
    if (alive(session)) await load(session, { clear: false });
  } catch (error) {
    toast(errorMessage(error), "error");
  } finally {
    session.scanning = false;
    if (alive(session)) renderAll(session);
  }
}

function scheduleSearch(session) {
  if (session.searchTimer) clearTimeout(session.searchTimer);
  session.query = session.ui.searchInput.value.trim();
  invalidateList(session, true);
  session.searchTimer = setTimeout(() => {
    session.searchTimer = 0;
    if (alive(session)) load(session, { clear: true });
  }, 300);
}

function submitSearch(session, event) {
  if (event && event.preventDefault) event.preventDefault();
  if (session.searchTimer) clearTimeout(session.searchTimer);
  session.searchTimer = 0;
  session.query = session.ui.searchInput.value.trim();
  invalidateList(session, true);
  load(session, { clear: true });
}

function openMkdir(session) {
  if (session.query || !canWriteDir(session, session.path)) return;
  const input = h("input", { type: "text", name: "name", autocomplete: "off", placeholder: "文件夹名称" });
  const errorNode = h("div", { class: "error" });
  errorNode.hidden = true;
  const create = btn("创建", () => submit(), "primary", "plus");
  let dialogInstance;
  let submitting = false;

  async function submit(event) {
    if (event && event.preventDefault) event.preventDefault();
    if (submitting || !alive(session)) return;
    const name = input.value;
    const problem = nameError(name);
    showFormError(errorNode, problem);
    if (problem) return;
    submitting = true;
    create.disabled = true;
    try {
      const done = await perform(session, `mkdir:${session.path}`, async () => {
        await api(actionUrl(session.id), { op: "mkdir", path: session.path, name });
      });
      if (!done) return;
      toast("文件夹已创建");
      closeDialog(dialogInstance);
      await afterMutation(session);
    } catch (error) {
      showFormError(errorNode, errorMessage(error));
      toast(errorMessage(error), "error");
    } finally {
      submitting = false;
      create.disabled = false;
    }
  }

  const form = h("form", { class: "stack", onsubmit: submit }, field("名称", input), errorNode);
  dialogInstance = dialog("新建文件夹", form, [
    btn("取消", () => closeDialog(dialogInstance), "secondary"),
    create
  ]);
  input.focus();
}

function openRename(session, entry) {
  if (!canModifyPath(session, entry.path)) return;
  const input = h("input", { type: "text", name: "name", autocomplete: "off" });
  input.value = baseName(entry.path);
  const errorNode = h("div", { class: "error" });
  errorNode.hidden = true;
  const save = btn("保存", () => submit(), "primary", "check");
  let dialogInstance;
  let submitting = false;

  async function submit(event) {
    if (event && event.preventDefault) event.preventDefault();
    if (submitting || !alive(session)) return;
    const name = input.value;
    const problem = nameError(name);
    showFormError(errorNode, problem);
    if (problem) return;
    if (name === baseName(entry.path)) {
      closeDialog(dialogInstance);
      return;
    }
    submitting = true;
    save.disabled = true;
    try {
      const done = await perform(session, `rename:${entry.path}`, async () => {
        await api(actionUrl(session.id), Object.assign({ op: "rename" }, entryData(entry), { name }));
      });
      if (!done) return;
      toast("已重命名");
      closeDialog(dialogInstance);
      await afterMutation(session);
    } catch (error) {
      showFormError(errorNode, errorMessage(error));
      toast(errorMessage(error), "error");
    } finally {
      submitting = false;
      save.disabled = false;
    }
  }

  const form = h("form", { class: "stack", onsubmit: submit }, field("新名称", input), errorNode);
  dialogInstance = dialog("重命名", form, [
    btn("取消", () => closeDialog(dialogInstance), "secondary"),
    save
  ]);
  input.focus();
  input.select();
}

async function trashEntry(session, entry) {
  if (!canModifyPath(session, entry.path)) return;
  try {
    const confirmed = await ask(
      "移到回收站",
      `将“${entry.path}”移到回收站？`,
      "移到回收站",
      true
    );
    if (!confirmed || !alive(session)) return;
    const done = await perform(session, `trash:${entry.path}`, async () => {
      await api(actionUrl(session.id), Object.assign({ op: "trash" }, entryData(entry)));
    });
    if (!done) return;
    toast("已移到回收站");
    await afterMutation(session);
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

function openTrash(session) {
  if (!session.loaded) return;
  const content = h("div", { class: "stack" });
  const close = btn("关闭", () => closeDialog(dialogInstance), "secondary");
  let dialogInstance;
  let records = [];

  function render() {
    content.replaceChildren();
    if (!records.length) {
      content.append(h("div", { class: "empty" }, text("回收站为空")));
      return;
    }
    const online = canRead(session);
    const anyRestorable = online && records.some((record) => canModifyPathFor(session.info, record.path));
    if (!anyRestorable) {
      content.append(h("div", { class: "muted" }, text(!online
        ? "设备离线，不能恢复文件。"
        : isScopedDevice(session.info)
          ? "回收站中的文件所属目录均为只读，不能恢复。"
          : "只读设备，不能恢复文件。")));
    }
    const list = h("div", { class: "file-list" });
    records.forEach((record) => {
      const allowed = canModifyPath(session, record.path);
      const restore = btn("恢复", () => restoreRecord(record), "secondary", "back");
      restore.disabled = !allowed;
      if (!allowed) {
        restore.title = !online
          ? "设备离线，不能恢复文件"
          : isScopedDevice(session.info)
            ? "原目录只读，无法恢复到此路径"
            : "当前设备不可写";
      }
      list.append(h("div", { class: "file-row" },
        h("div", { class: "file-name" },
          h("span", { class: "file-icon" }, icon("file")),
          h("span", { class: "file-name-wrap" },
            h("span", { class: "file-name-text" }, text(record.path)),
            record.reason ? h("span", { class: "muted file-path" }, text(record.reason)) : null)),
        h("div", { class: "file-size" }, text("")),
        h("div", { class: "file-time" }, text(timeText(record.removed))),
        h("div", { class: "file-actions" }, restore)
      ));
    });
    content.append(list);
  }

  async function restoreRecord(record) {
    if (!canModifyPath(session, record.path)) return;
    try {
      const done = await perform(session, `restore:${record.id}`, async () => {
        await api(actionUrl(session.id), { op: "restore", record: record.id });
      });
      if (!done) return;
      records = records.filter((item) => item.id !== record.id);
      toast("已恢复");
      render();
      await afterMutation(session);
    } catch (error) {
      toast(errorMessage(error), "error");
    }
  }

  async function loadTrash() {
    content.replaceChildren(h("div", { class: "muted" }, text("正在加载…")));
    try {
      const data = await api(devicePath(session.id, "/trash"));
      if (!alive(session)) {
        closeDialog(dialogInstance);
        return;
      }
      records = Array.isArray(data) ? data : [];
      render();
    } catch (error) {
      if (!alive(session)) return;
      content.replaceChildren(h("div", { class: "empty error" }, text(errorMessage(error))));
      toast(errorMessage(error), "error");
    }
  }

  dialogInstance = dialog("回收站", content, [close]);
  loadTrash();
}

function openText(session, entry) {
  if (!canRead(session)) {
    toast("设备离线，无法读取文件", "error");
    return;
  }
  const textarea = h("textarea", { class: "editor", spellcheck: "false", wrap: "off" });
  textarea.disabled = true;
  const status = h("div", { class: "muted" }, text("正在读取…"));
  const save = btn("保存", () => saveText(), "primary", "check");
  save.disabled = true;
  let dialogInstance;
  let version;
  let saving = false;
  let closed = false;

  async function saveText() {
    if (saving || !canModifyPath(session, entry.path) || !alive(session) || version === undefined) return;
    saving = true;
    save.disabled = true;
    textarea.disabled = true;
    try {
      const done = await perform(session, `edit:${entry.path}`, async () => {
        await api(actionUrl(session.id), Object.assign(
          { op: "edit" },
          entryData(entry),
          { text: textarea.value, version }
        ));
      });
      if (!done) return;
      toast("已保存");
      closed = true;
      closeDialog(dialogInstance);
      await afterMutation(session);
    } catch (error) {
      toast(errorMessage(error), "error");
    } finally {
      saving = false;
      if (!closed) {
        textarea.disabled = false;
        save.disabled = !canModifyPath(session, entry.path);
      }
    }
  }

  const content = h("div", { class: "stack" }, status, textarea);
  dialogInstance = dialog(baseName(entry.path), content, [
    btn("关闭", () => {
      closed = true;
      closeDialog(dialogInstance);
    }, "secondary"),
    save
  ]);
  if (dialogInstance.element && dialogInstance.element.addEventListener) {
    dialogInstance.element.addEventListener("close", () => { closed = true; });
  }

  api(textUrl(session.id, entry)).then((data) => {
    if (!alive(session) || closed) return;
    if (!data || typeof data.text !== "string") throw new Error("文本读取失败");
    visit(session, entry.path);
    textarea.value = data.text;
    version = data.version;
    textarea.disabled = false;
    const canSave = canModifyPath(session, entry.path);
    status.replaceChildren(text(canSave ? "" : isScopedDevice(session.info) ? "当前文件所在目录只读，无法保存。" : "只读设备，无法保存。"));
    if (!canSave) {
      textarea.readOnly = true;
      save.hidden = true;
    } else {
      save.disabled = false;
    }
  }).catch((error) => {
    if (!alive(session) || closed) return;
    status.replaceChildren(text(errorMessage(error)));
    status.className = "error";
    toast(errorMessage(error), "error");
  });
}

function openMedia(session, entry, kind) {
  if (!canRead(session)) {
    toast("设备离线，无法预览文件", "error");
    return;
  }
  const url = contentUrl(session.id, entry, true);
  let node;
  if (kind === "image") {
    node = h("img", { class: "preview", src: url, alt: baseName(entry.path) });
  } else if (kind === "audio") {
    node = h("audio", { class: "preview", src: url, preload: "metadata" });
    node.controls = true;
  } else {
    node = h("video", { class: "preview", src: url, preload: "metadata" });
    node.controls = true;
  }
  let failed = false;
  node.addEventListener(kind === "image" ? "load" : "loadedmetadata", () => visit(session, entry.path), { once: true });
  node.addEventListener("error", () => {
    if (failed) return;
    failed = true;
    toast("无法预览此文件", "error");
  });
  const download = h("a", { class: "btn secondary", href: contentUrl(session.id, entry, false) }, icon("download"), text("下载"));
  download.setAttribute("download", baseName(entry.path));
  let paused = false;
  const pauseMedia = () => {
    if (paused || !node.pause) return;
    paused = true;
    node.pause();
  };
  const dialogInstance = dialog(baseName(entry.path), node, [
    download,
    btn("关闭", () => {
      pauseMedia();
      closeDialog(dialogInstance);
    }, "secondary")
  ]);
  if (dialogInstance.element && dialogInstance.element.addEventListener) {
    dialogInstance.element.addEventListener("close", pauseMedia);
  }
}

function openTransfer(session, entry, mode) {
  if (!canRead(session)) {
    toast("设备离线，无法执行此操作", "error");
    return;
  }
  if (mode === "move" && !canModifyPath(session, entry.path)) return;

  const infoMap = new Map();
  let targetId = "";
  let targetPath = "";
  let targetName = baseName(entry.path);
  let sequence = 0;
  let loading = false;
  let ready = false;
  let errorText = "";
  let entries = [];
  let nextOffset = 0;
  let total = 0;
  let noMore = false;
  let submitting = false;
  let closed = false;
  let refreshing = false;
  let dialogInstance;

  const select = h("select", { class: "grow", "aria-label": "目标设备" });
  const refreshButton = iconButton("refresh", "刷新设备", () => refreshDevices());
  const deviceRow = h("div", { class: "row" }, select, refreshButton);
  const breadcrumbs = h("div", { class: "breadcrumbs" });
  const browserBody = h("div", { class: "file-body" });
  const browserMore = h("div", { class: "row" });
  const browser = h("div", { class: "file-list transfer-list" },
    h("div", { class: "file-head" },
      h("div", { class: "file-name" }, text("文件夹")),
      h("div", { class: "file-size" }, text("")),
      h("div", { class: "file-time" }, text("")),
      h("div", { class: "file-actions" }, text(""))
    ),
    browserBody,
    browserMore
  );
  const targetStatus = h("div", { class: "muted" });
  const nameInput = h("input", { type: "text", name: "name", autocomplete: "off" });
  nameInput.value = targetName;
  const nameErrorNode = h("div", { class: "error" });
  nameErrorNode.hidden = true;
  const writeValue = h("span", { class: "grow" });
  const sourceValue = h("span", { class: "grow" });
  const summary = h("div", { class: "panel stack" },
    h("div", { class: "row spread" }, h("span", { class: "muted" }, text("写入位置")), writeValue),
    h("div", { class: "row spread" }, h("span", { class: "muted" }, text("原件变化")), sourceValue)
  );
  const confirm = btn(mode === "copy" ? "复制" : "移动", () => submit(), mode === "copy" ? "primary" : "danger", mode === "copy" ? "copy" : "move");
  const form = h("form", { class: "stack", onsubmit: submit },
    field("目标设备", deviceRow),
    targetStatus,
    breadcrumbs,
    browser,
    field("新文件名", nameInput),
    nameErrorNode,
    summary
  );

  function currentDevice() {
    return deviceList(session, infoMap).find((device) => sameId(device.id, targetId));
  }

  function usable(device) {
    return canWriteDirFor(device, targetPath);
  }

  function rebuildDevices() {
    const devices = deviceList(session, infoMap);
    const available = devices.filter((device) => device && device.online
      && (isScopedDevice(device) ? hasWritableBelow(device, "") : !!device.writable));
    select.replaceChildren();
    if (!available.length) {
      select.append(h("option", { value: "" }, text("没有在线的可写设备")));
      select.disabled = true;
      targetId = "";
      return;
    }
    devices.forEach((device) => {
      const state = !device.online ? "（离线）"
        : isScopedDevice(device) && device.writable ? "（部分目录可写）"
          : !device.writable ? "（只读）" : "";
      const option = h("option", { value: String(device.id) }, text(`${deviceName(device)}${state}`));
      option.disabled = !available.some((item) => sameId(item.id, device.id));
      select.append(option);
    });
    select.disabled = false;
    if (!available.some((device) => sameId(device.id, targetId))) {
      const preferred = available.find((device) => !sameId(device.id, session.id));
      targetId = String((preferred || available[0]).id);
    }
    select.value = targetId;
  }

  function targetCrumb(label, path, current) {
    const crumb = h("button", {
      class: "crumb",
      type: "button",
      onclick: () => {
        targetPath = path;
        loadFolders(true);
      }
    }, text(label));
    if (current) crumb.setAttribute("aria-current", "page");
    return crumb;
  }

  function renderBrowser() {
    const nodes = [targetCrumb("根目录", "", !targetPath)];
    let current = "";
    targetPath.split("/").filter(Boolean).forEach((part, index, parts) => {
      current = joinPath(current, part);
      nodes.push(targetCrumb(part, current, index === parts.length - 1));
    });
    breadcrumbs.replaceChildren(...nodes);
    browserBody.replaceChildren();
    browserMore.replaceChildren();

    if (!targetId) {
      browserBody.append(h("div", { class: "empty" }, text("没有可用的目标设备")));
      return;
    }
    if (loading && !entries.length) {
      browserBody.append(h("div", { class: "empty" }, text("正在读取目标目录…")));
      return;
    }
    if (errorText && !entries.length) {
      browserBody.append(h("div", { class: "empty error" }, text(errorText)));
      return;
    }
    const directories = entries.filter((entry) => entry.dir);
    if (!directories.length) {
      browserBody.append(h("div", { class: "empty" }, text("此文件夹中没有子文件夹")));
    } else {
      directories.forEach((entry) => {
        browserBody.append(h("div", { class: "file-row folder" },
          h("div", { class: "file-name" },
            h("span", { class: "file-icon" }, icon("folder")),
            h("button", {
              class: "file-link",
              type: "button",
              onclick: () => {
                targetPath = entry.path;
                loadFolders(true);
              }
            }, text(baseName(entry.path)))),
          h("div", { class: "file-size" }, text("")),
          h("div", { class: "file-time" }, text("")),
          h("div", { class: "file-actions" }, iconButton("arrow", "打开文件夹", () => {
            targetPath = entry.path;
            loadFolders(true);
          }))
        ));
      });
    }
    if (!loading && !noMore && nextOffset < total) {
      browserMore.append(btn("加载更多", () => loadFolders(false), "secondary"));
    }
  }

  function renderTargetStatus() {
    const device = currentDevice();
    let value;
    if (!device) value = "没有可用的目标设备";
    else if (loading) value = "正在读取目标目录…";
    else if (errorText) value = errorText;
    else if (!device.online) value = "目标设备离线";
    else if (!usable(device)) {
      value = isScopedDevice(device) ? "当前目标目录只读，请选择可写目录" : "目标设备只读";
    } else if (isScopedDevice(device) && hasWritableBelow(device, targetPath)) {
      value = `目标目录：${targetPath || "根目录"}（当前目录可写，部分子目录只读）`;
    }
    else value = `目标目录：${targetPath || "根目录"}`;
    targetStatus.replaceChildren(text(value));
    targetStatus.className = errorText ? "error" : "muted";
  }

  function update() {
    const device = currentDevice();
    const destination = joinPath(targetPath, targetName);
    writeValue.replaceChildren(text(device ? `${deviceName(device)} / ${destination || "根目录"}` : "未选择"));
    sourceValue.replaceChildren(text(mode === "copy" ? "原件保持不变" : "原件将从当前目录移除，并写入目标位置"));
    const problem = nameError(targetName);
    showFormError(nameErrorNode, problem);
    const sameDestination = !!device && sameId(device.id, session.id) && destination === entry.path;
    confirm.disabled = submitting || !ready || !usable(device) || !!problem || sameDestination;
    renderTargetStatus();
  }

  async function loadFolders(reset) {
    const device = currentDevice();
    const request = ++sequence;
    if (!device) {
      loading = false;
      ready = false;
      entries = [];
      errorText = "";
      renderBrowser();
      update();
      return;
    }
    const path = targetPath;
    const offset = reset ? 0 : nextOffset;
    if (reset) {
      entries = [];
      nextOffset = 0;
      total = 0;
      noMore = false;
      errorText = "";
    }
    loading = true;
    ready = false;
    renderBrowser();
    update();
    try {
      const data = await api(listUrl(device.id, path, "", offset));
      if (!alive(session) || request !== sequence) return;
      if (!data || !Array.isArray(data.entries)) throw new Error("目标目录读取失败");
      if (data.info) infoMap.set(String(device.id), data.info);
      const rawCount = data.entries.length;
      const incoming = data.entries.filter((entry) => entry && typeof entry.path === "string");
      if (reset) entries = incoming;
      else {
        const seen = new Set(entries.map((entry) => entry.path));
        incoming.forEach((entry) => {
          if (!seen.has(entry.path)) {
            seen.add(entry.path);
            entries.push(entry);
          }
        });
      }
      total = typeof data.total === "number" ? data.total : incoming.length;
      nextOffset = offset + rawCount;
      noMore = rawCount === 0 || nextOffset >= total;
      errorText = "";
      ready = true;
    } catch (error) {
      if (!alive(session) || request !== sequence) return;
      ready = false;
      errorText = errorMessage(error);
      toast(errorText, "error");
    } finally {
      if (alive(session) && request === sequence) {
        loading = false;
        renderBrowser();
        update();
      }
    }
  }

  async function refreshDevices() {
    if (refreshing) return;
    refreshing = true;
    refreshButton.disabled = true;
    try {
      await session.ctx.reload();
      if (!alive(session)) return;
      rebuildDevices();
      targetPath = "";
      renderBrowser();
      update();
      if (targetId) await loadFolders(true);
    } catch (error) {
      toast(errorMessage(error), "error");
    } finally {
      refreshing = false;
      refreshButton.disabled = false;
    }
  }

  async function submit(event) {
    if (event && event.preventDefault) event.preventDefault();
    if (submitting || closed || !alive(session)) return;
    const device = currentDevice();
    const problem = nameError(targetName);
    if (problem) {
      showFormError(nameErrorNode, problem);
      return;
    }
    if (!ready || !usable(device) || (mode === "move" && !canModifyPathFor(session.info, entry.path))) {
      toast("目标目录不可用", "error");
      return;
    }
    const destination = joinPath(targetPath, targetName);
    if (sameId(device.id, session.id) && destination === entry.path) {
      toast("目标位置与原件相同，请修改文件名或选择其他目录", "error");
      return;
    }
    submitting = true;
    confirm.disabled = true;
    try {
      if (mode === "move") {
        const confirmed = await ask(
          "确认移动",
          `将“${entry.path}”移动到“${deviceName(device)} / ${destination || "根目录"}”？`,
          "移动",
          true
        );
        if (!confirmed) return;
      }
      if (closed || !alive(session)) return;
      const done = await perform(session, `${mode}:${entry.path}`, async () => {
        await api(actionUrl(session.id), {
          op: mode,
          path: entry.path,
          size: entry.size,
          dir: entry.dir,
          modified: entry.modified,
          to: device.id,
          target: targetPath,
          name: targetName
        });
      });
      if (!done) return;
      toast(mode === "copy" ? "复制完成" : "移动完成");
      closed = true;
      closeDialog(dialogInstance);
      await afterMutation(session);
    } catch (error) {
      toast(errorMessage(error), "error");
    } finally {
      submitting = false;
      if (!closed && alive(session)) update();
    }
  }

  select.addEventListener("change", () => {
    targetId = select.value;
    targetPath = "";
    loadFolders(true);
  });
  nameInput.addEventListener("input", () => {
    targetName = nameInput.value;
    update();
  });

  dialogInstance = dialog(mode === "copy" ? "复制到…" : "移动到…", form, [
    btn("取消", () => {
      closed = true;
      closeDialog(dialogInstance);
    }, "secondary"),
    confirm
  ]);
  if (dialogInstance.element && dialogInstance.element.addEventListener) {
    dialogInstance.element.addEventListener("close", () => { closed = true; });
  }

  rebuildDevices();
  renderBrowser();
  update();
  if (targetId) loadFolders(true);
}

function uploadError(payload, status) {
  const value = payload && (payload.error !== undefined ? payload.error : payload.message);
  if (typeof value === "string" && value) return value;
  if (value && typeof value.message === "string" && value.message) return value.message;
  return status ? `上传失败（状态码 ${status}）` : "上传失败";
}

function uploadOne(session, job, directory) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      job.xhr = null;
      if (error) reject(error);
      else resolve(value);
    };
    job.xhr = xhr;
    xhr.open("POST", withQuery(devicePath(session.id, "/upload"), {
      path: directory,
      name: job.file.name,
      bytes: job.file.size
    }), true);
    xhr.setRequestHeader("X-Islet", "1");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      const percent = Math.max(0, Math.min(100, Math.round(event.loaded * 100 / event.total)));
      job.bar.style.width = `${percent}%`;
      job.status.replaceChildren(text(`上传中 ${percent}%`));
    };
    xhr.onload = () => {
      let payload = null;
      try {
        payload = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch (error) {
        payload = null;
      }
      const successful = xhr.status >= 200 && xhr.status < 300
        && !(payload && (payload.ok === false || payload.error));
      if (successful) finish(null, payload && payload.data !== undefined ? payload.data : payload);
      else finish(new Error(uploadError(payload, xhr.status)));
    };
    xhr.onerror = () => finish(new Error("网络错误，上传失败"));
    xhr.ontimeout = () => finish(new Error("上传超时"));
    xhr.onabort = () => finish({ cancelled: true });
    try {
      xhr.send(job.file);
    } catch (error) {
      finish(new Error("无法开始上传"));
    }
  });
}

function setUploadState(job, state, message) {
  job.state = state;
  job.status.replaceChildren(text(message));
  if (state === "done") job.bar.style.width = "100%";
  if (state === "error") job.row.classList.add("error");
  if (state === "done" || state === "error" || state === "cancelled") job.cancel.disabled = true;
}

function cancelUpload(job) {
  if (job.state === "done" || job.state === "error" || job.state === "cancelled") return;
  job.cancelled = true;
  if (job.xhr) {
    try {
      job.xhr.abort();
    } catch (error) {
      setUploadState(job, "cancelled", "已取消");
    }
  } else {
    setUploadState(job, "cancelled", "已取消");
  }
}

function makeUploadJob(session, file) {
  const bar = h("i");
  const status = h("span", { class: "muted" }, text("等待中"));
  const cancel = iconButton("close", "取消上传", () => cancelUpload(job));
  const row = h("div", { class: "progress" },
    h("div", { class: "row spread" },
      h("span", { class: "grow" }, text(`${file.name}（${sizeText({ dir: false, size: file.size })}）`)),
      status,
      cancel),
    h("div", { class: "meter" }, bar)
  );
  const job = { file, row, bar, status, cancel, xhr: null, cancelled: false, state: "waiting" };
  return job;
}

async function startUploads(session, files) {
  if (!files.length) return;
  if (session.uploading) {
    toast("已有上传任务正在进行", "error");
    return;
  }
  if (!canWriteDir(session, session.path)) {
    toast("设备不可写，无法上传", "error");
    return;
  }
  const directory = session.path;
  session.uploading = true;
  session.uploadJobs = files.map((file) => makeUploadJob(session, file));
  session.ui.uploadHost.replaceChildren(...session.uploadJobs.map((job) => job.row));
  renderToolbar(session);

  let completed = 0;
  for (const job of session.uploadJobs) {
    if (session.disposed) break;
    if (job.cancelled) continue;
    if (!canWriteDirFor(session.info, directory)) {
      setUploadState(job, "error", "设备不可写");
      toast("设备不可写，无法上传", "error");
      continue;
    }
    session.currentUpload = job;
    setUploadState(job, "uploading", "上传中");
    try {
      await uploadOne(session, job, directory);
      if (job.cancelled) setUploadState(job, "cancelled", "已取消");
      else {
        completed += 1;
        setUploadState(job, "done", "已完成");
      }
    } catch (error) {
      if (error && error.cancelled) setUploadState(job, "cancelled", "已取消");
      else {
        setUploadState(job, "error", errorMessage(error));
        toast(errorMessage(error), "error");
      }
    }
    session.currentUpload = null;
  }
  session.uploading = false;
  if (!session.disposed) {
    renderToolbar(session);
    if (completed) await afterMutation(session);
  }
}

function disposeSession(session) {
  session.disposed = true;
  if (session.searchTimer) clearTimeout(session.searchTimer);
  closeMenu(session);
  session.uploadJobs.forEach((job) => {
    if (job.state === "waiting") {
      job.cancelled = true;
      setUploadState(job, "cancelled", "已取消");
    }
  });
  if (session.currentUpload) {
    session.currentUpload.cancelled = true;
    try {
      session.currentUpload.xhr.abort();
    } catch (error) {
      /* 上传已结束 */
    }
  }
}

export async function showFiles(container, ctx, id, path, focus = null) {
  const previous = sessions.get(container);
  if (previous) disposeSession(previous);
  closeMenu();

  if (id === undefined || id === null || id === "") {
    container.replaceChildren(h("div", { class: "files" },
      h("div", { class: "empty error" }, text("未指定设备"))
    ));
    return;
  }

  const known = Array.isArray(ctx.devices)
    ? ctx.devices.find((device) => device && sameId(device.id, id))
    : null;
  const session = {
    container,
    ctx,
    library: ctx.library,
    selected: new Set(),
    rows: new Map(),
    queuing: false,
    // Opening a library result records the file itself, not its parent folder.
    visited: !!focus?.preview,
    id,
    path: normalizePath(path),
    query: "",
    info: known ? Object.assign({}, known) : { id, name: String(id), online: false, writable: false },
    hasInfo: false,
    loaded: false,
    entries: [],
    total: 0,
    nextOffset: 0,
    noMore: false,
    listError: "",
    listSeq: 0,
    loading: false,
    loadingMore: false,
    refreshing: false,
    scanning: false,
    uploading: false,
    uploadJobs: [],
    currentUpload: null,
    searchTimer: 0,
    busy: new Set(),
    disposed: false,
    ui: null
  };
  sessions.set(container, session);

  const status = h("div", { class: "file-status-host" });
  const breadcrumbs = h("div", { class: "breadcrumbs" });
  const fileInput = h("input", { type: "file", multiple: true });
  fileInput.hidden = true;
  const newButton = btn("新建文件夹", () => openMkdir(session), "secondary", "plus");
  const uploadButton = btn("上传", () => fileInput.click(), "primary", "upload");
  const scanButton = btn("更新设备索引", () => rescan(session), "secondary", "refresh");
  scanButton.title = "扫描这台设备的全部共享目录";
  const trashButton = btn("回收站", () => openTrash(session), "secondary", "trash");
  const refreshButton = iconButton("refresh", "刷新当前目录", () => refresh(session));
  const searchInput = h("input", {
    type: "search",
    placeholder: "搜索本目录及子目录的索引",
    "aria-label": "搜索本目录及子目录的索引",
    autocomplete: "off",
    oninput: () => scheduleSearch(session)
  });
  const searchForm = h("form", { class: "search grow", onsubmit: (event) => submitSearch(session, event) },
    searchInput,
    h("button", { class: "btn icon", type: "submit", title: "搜索", "aria-label": "搜索" }, icon("search"))
  );
  fileInput.addEventListener("change", () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = "";
    startUploads(session, files);
  });

  const toolbar = h("div", { class: "toolbar" },
    h("div", { class: "row" }, newButton, uploadButton, fileInput),
    h("div", { class: "row" }, scanButton, trashButton, refreshButton),
    searchForm
  );
  const listBody = h("div", { class: "file-body" });
  const selection = session.library ? batchControls(session) : {};
  const fileList = h("div", { class: "file-list" },
    h("div", { class: "file-head" },
      session.library
        ? h("label", { class: "file-name" }, selection.all, selection.scope)
        : h("div", { class: "file-name" }, text("名称")),
      h("div", { class: "file-size" }, text("大小")),
      h("div", { class: "file-time" }, text("修改时间")),
      h("div", { class: "file-actions" }, text("操作"))
    ),
    listBody
  );
  const footerStatus = h("div", { class: "muted" });
  const moreHost = h("div", { class: "row" });
  const uploadHost = h("div", { class: "stack" });
  const footer = h("div", { class: "file-footer" }, footerStatus, moreHost, uploadHost);
  const root = h("div", { class: "files" }, status, breadcrumbs, toolbar, selection.batch, fileList, footer);

  session.ui = {
    ...selection,
    status,
    breadcrumbs,
    newButton,
    uploadButton,
    fileInput,
    scanButton,
    trashButton,
    refreshButton,
    searchInput,
    listBody,
    footerStatus,
    moreHost,
    uploadHost
  };
  container.replaceChildren(root);
  renderAll(session);
  await load(session, { clear: true });
  if (!focus || !alive(session) || !session.loaded || session.query) return;
  const target = focus.entry;
  // A large directory may not contain the requested file on its first page.
  if (!session.rows.has(target.path) && !session.noMore) {
    searchInput.value = session.query = baseName(target.path);
    await load(session, { clear: true });
    if (!alive(session) || session.query !== baseName(target.path)) return;
  }
  const match = session.rows.get(target.path);
  if (!match && session.noMore) {
    toast("此文件已不在原目录，请刷新索引后重试", "error");
    return;
  }
  if (match) {
    match.row.classList.add("file-located");
    match.row.scrollIntoView({ block: "center" });
    match.row.tabIndex = -1;
    match.row.focus({ preventScroll: true });
  }
  if (!focus.preview || !canRead(session)) return;
  const entry = match?.entry || target;
  const kind = mediaKind(entry);
  if (kind) openMedia(session, entry, kind);
  else if (isTextEntry(entry)) openText(session, entry);
  else toast("该格式暂不支持在线预览，可下载后查看");
}
