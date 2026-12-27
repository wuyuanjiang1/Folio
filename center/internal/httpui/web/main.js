import { createDelivery } from "./delivery.js";
import { h, icon, btn, api, toast, dialog, ask, field } from "./ui.js";
import { showFiles } from "./files.js";
import { addDevice, manageDevice, localStoragePanel } from "./devices.js";
import { mountLibrary } from "./library.js";
import { createBrowserDownloads } from "./browser-downloads.js";

import { initStyle, styleSwitch, brandMark, glyph, blueprint } from './stylekit.js'
import { overview,deviceSymbol } from './overview.js'
initStyle()
const root = document.getElementById("root");
const ROUTE_STORAGE_KEY = "islet_routes";
const PASSWORD_MIN_BYTES = 10;
const PASSWORD_MAX_BYTES = 72;
const libraryTabs = new Map([
  ["search", ["全局搜索", "search"]],
  ["saved", ["我的收藏", "star"]],
  ["recent", ["最近访问", "recent"]],
  ["transfers", ["传输中心", "transfers"]]
]);

let authEpoch = 0;
let viewSeq = 0;
let loadSeq = 0;
let loggingOut = false;
let currentView = null;
let shell = null;
let tokenState = { user: "", tokens: new Map() };

const ctx = {
  user: null,
  devices: [],
  library: null,
  reload,
  open
};

function errorText(error) {
  return error && error.message ? error.message : "操作失败，请稍后重试";
}

function hasId(id) {
  return id !== "" && id !== null && id !== undefined;
}

function passwordBytes(value) {
  return new TextEncoder().encode(value).length;
}

function validPassword(value) {
  const size = passwordBytes(value);
  return size >= PASSWORD_MIN_BYTES && size <= PASSWORD_MAX_BYTES;
}

function setLabel(element, text) {
  element.setAttribute("aria-label", text);
  element.title = text;
}

function brand() {
  return h("div",{class:"brand"},brandMark(),h('b',{},'Folio'),h('span',{},'书匣'))
}

function iconButton(label, name, onClick) {
  const button = btn("", onClick, "icon", name);
  setLabel(button, label);
  return button;
}

function canManageDevice(info) {
  const value = String((info && info.kind) || "").toLowerCase();
  return value === "agent" || value === "local" || value === "sftp";
}

function readTokenState(userId) {
  const user = String(userId);
  let stored = null;
  try {
    stored = JSON.parse(sessionStorage.getItem(ROUTE_STORAGE_KEY) || "null");
  } catch {
    stored = null;
  }

  if (!stored || stored.user !== user || !stored.tokens || typeof stored.tokens !== "object") {
    tokenState = { user, tokens: new Map() };
    return;
  }

  const tokens = new Map();
  for (const [token, id] of Object.entries(stored.tokens)) {
    if (/^[a-f0-9]{32}$/.test(token) && hasId(id)) tokens.set(token, String(id));
  }
  tokenState = { user, tokens };
}

function saveTokenState() {
  try {
    const tokens = {};
    for (const [token, id] of tokenState.tokens) tokens[token] = id;
    sessionStorage.setItem(ROUTE_STORAGE_KEY, JSON.stringify({ user: tokenState.user, tokens }));
  } catch {
    /* 当前会话仍可使用内存路由 */
  }
}

function clearTokenState() {
  tokenState = { user: "", tokens: new Map() };
  try {
    sessionStorage.removeItem(ROUTE_STORAGE_KEY);
  } catch {
    /* 存储不可用时无需清理 */
  }
}

function randomToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
}

function tokenFor(id) {
  const value = String(id);
  for (const [token, deviceId] of tokenState.tokens) {
    if (deviceId === value) return token;
  }
  const token = randomToken();
  tokenState.tokens.set(token, value);
  saveTokenState();
  return token;
}

function encodePath(path) {
  return encodeURIComponent(String(path)).replace(/[!'()*]/g, char =>
    "%" + char.charCodeAt(0).toString(16).toUpperCase()
  );
}

function routeHash(id, path) {
  return "#/d/" + tokenFor(id) + "/" + encodePath(path || "");
}

function cleanRoute() {
  try {
    history.replaceState(null, "", location.pathname + location.search);
  } catch {
    location.hash = "";
  }
}

function readRoute() {
  if (!ctx.user || !ctx.user.admin) return { kind: "overview", invalid: true };
  const tab = /^#\/library\/([a-z]+)$/.exec(location.hash)?.[1];
  if (libraryTabs.has(tab)) return { kind: "library", tab };
  const match = /^#\/d\/([a-f0-9]{32})\/(.*)$/.exec(location.hash);
  if (!match) {
    return location.hash ? { kind: "overview", invalid: true } : { kind: "overview" };
  }

  const id = tokenState.tokens.get(match[1]);
  if (!hasId(id) || !ctx.devices.some(device => String(device.id) === id)) {
    return { kind: "overview", invalid: true };
  }

  let path = "";
  try {
    path = decodeURIComponent(match[2]);
  } catch {
    return { kind: "overview", invalid: true };
  }
  return { kind: "device", id, path };
}

function navigate(hash) {
  if (location.hash === hash) return;
  const target = location.pathname + location.search + hash;
  try {
    history.pushState(null, "", target);
  } catch {
    location.hash = hash;
  }
}

function closeNav() {
  if (!shell) return;
  shell.layout.classList.remove("nav-open");
  shell.menu.setAttribute("aria-expanded", "false");
}

function toggleNav() {
  if (!shell) return;
  const open = shell.layout.classList.toggle("nav-open");
  shell.menu.setAttribute("aria-expanded", String(open));
}

function openProfile() {
  const holder=h('div',{class:'stack profile-menu'})
  const box=dialog(ctx.user.name,holder)
  const go=fn=>()=>{box.close();fn()}
  if(ctx.user.admin)holder.append(btn('账号管理',go(openUsersDialog),'secondary','user'))
  holder.append(btn('修改密码',go(openPasswordDialog),'secondary','lock'),btn('退出登录',go(()=>logout()),'secondary','logout'))
}

function renderSidebar() {
  if (!shell) return
  const nav = h('nav', { class:'nav','aria-label':'中心导航' })
  const home = h('button', {
    type:'button',class:'nav-item nav-overview'+(!currentView||currentView.kind==='overview'?' active':''),
    onclick:()=>open()
  },icon('home'),h('span',{},ctx.user?.admin?'设备概览':'账号'))
  nav.append(home)
  if(ctx.user?.admin) {
    for (const [tab, [label, symbol]] of libraryTabs) {
      const active = currentView?.kind === 'library' && currentView.tab === tab
      nav.append(h('button', {
        type: 'button', class: 'nav-item nav-library' + (active ? ' active' : ''),
        'aria-current': active ? 'page' : null, onclick: () => openLibrary(tab)
      }, icon(symbol), h('span', {}, label)))
    }
    const shortcuts=h('div',{class:'center-quick'})
    nav.append(shortcuts)
    ctx.library?.mountQuick(shortcuts)
    nav.append(h('div',{class:'nav-section muted'},'全部设备',h('span',{},ctx.devices.length)))
    if(!ctx.devices.length)nav.append(h('span',{class:'muted nav-empty'},'暂无设备'))
    for (const d of ctx.devices) {
      const current=currentDevice()===d
      const name=d.name||'未命名设备'
      nav.append(h('button',{
        class:'nav-item nav-device'+(current?' active':''),type:'button',title:name+' · '+(d.online?'在线':'离线'),
        onclick:()=>open(d.id)
      },glyph(deviceSymbol(d),17),h('span',{class:'grow nav-name'},name),
        h('i',{class:'nav-led '+(d.online?'connected':''),'aria-label':d.online?'在线':'离线'})))
    }
  }
  const foot=h('div',{class:'nav-foot'})
  const account=h('button',{type:'button',class:'nav-profile','aria-label':'个人账号',title:ctx.user.name,onclick:openProfile},
    h('span',{class:'nav-avatar'},Array.from(ctx.user.name)[0]?.toUpperCase()),
    h('span',{class:'nav-profile-info'},h('b',{class:'hub-ellipsis'},ctx.user.name),h('small',{},ctx.user.admin?'管理员':'普通用户')),icon('more',16))
  foot.append(styleSwitch())
  if(ctx.user.admin)foot.append(btn('账号管理',openUsersDialog,'ghost nav-admin','user'))
  foot.append(account)
  shell.sidebar.replaceChildren(brand(),nav,foot)
}

function currentDevice() {
  if (!currentView || currentView.kind !== "device") return null;
  return ctx.devices.find(info => String(info.id) === String(currentView.id)) || null;
}

function renderTopbar() {
  if (!shell) return;
  const info = currentDevice();
  let title = "账号";
  if (ctx.user && ctx.user.admin) title = info ? info.name || "设备" : "管理中心";
  shell.title.textContent = title;

  const actions = h("div", { class: "actions toolbar" });
  if (ctx.user && ctx.user.admin) {
    const refreshButton=iconButton("刷新","refresh",event=>refresh(event.currentTarget))
    actions.append(refreshButton);
    if (ctx.library && currentView?.kind !== "library") {
      const send = btn("发送文件", () => ctx.library?.send(info ? {to: info.id} : {}), "secondary send-entry", "transfers");
      setLabel(send,"发送文件");
      actions.append(send);
    }
    if (ctx.user.localStorage) {
      const storage=btn("本机存储",e=>openLocalStorage(e.currentTarget),"secondary storage-entry","drive")
      setLabel(storage,'本机存储')
      actions.append(storage)
    }
    if (info && canManageDevice(info)) {
      actions.append(btn("管理设备", event => openManage(info, event.currentTarget), "secondary", "settings"));
    }
    const add=btn("添加设备",e=>openAdd(e.currentTarget),"primary add-entry","plus")
    setLabel(add,"添加设备")
    actions.append(add)
  }
  shell.actions.replaceChildren(actions);
}

function buildShell() {
  const sidebar = h("aside", { class: "sidebar" });
  const title = h("div", { class: "topbar-title grow" });
  const actions = h("div", { class: "topbar-actions" });
  const menu = iconButton("打开导航", "menu", toggleNav);
  menu.classList.add("menu-toggle");
  menu.setAttribute("aria-expanded", "false");
  menu.setAttribute("aria-controls", "islet-sidebar");

  const content = h("main", { class: "content" });
  const workspace = h("div", { class: "workspace" }, h("header", { class: "topbar" }, menu, title, actions), content);
  const scrim = h("div", { class: "scrim", onclick: closeNav });
  const layout = h("div", { class: "layout" }, sidebar, workspace, scrim);
  sidebar.id = "islet-sidebar";

  shell = { layout, sidebar, content, title, actions, menu };
  root.replaceChildren(layout);
  renderSidebar();
  renderTopbar();
}

function overviewPage(){
  return overview(ctx.devices,{open,add:openAdd,dialog,manage:openManage,canManage:canManageDevice,linkLocal:ctx.user.linkLocal,
    search: query => openLibrary("search", { query })})
}

function accountPage() {
  return h(
    "section",
    { class: "overview" },
    h("h1", { class: "page-title" }, "账号"),
    h(
      "div",
      { class: "panel stack" },
      h("h2", {}, "当前账号没有设备访问权限"),
      h("p", { class: "muted" }, "设备目录、设备管理、本机存储和账号管理仅对管理员开放。"),
      h(
        "div",
        { class: "actions" },
        btn("修改密码", openPasswordDialog, "primary", "lock"),
        btn("退出", logout, "secondary", "logout")
      )
    )
  );
}

function leaveView() {
  if (currentView?.cleanup) {
    currentView.cleanup();
    currentView.cleanup = null;
  }
  shell?.content.classList.remove("library-content");
}

// The transfer queue belongs to the signed-in admin, not the active page.
function createLibrarySession() {
  const controller = new AbortController();
  const call = req => api("/api/library", req, { signal: controller.signal });
  const downloads = createBrowserDownloads({ call, notify: message => {
    if (!controller.signal.aborted) toast(message).classList.add("download-notice");
  } });
  const delivery = createDelivery({
    call, local: downloads.local,
    notify: message => { if (!controller.signal.aborted) toast(message).classList.add("download-notice"); },
    onFolder: folder => { if (!controller.signal.aborted) openLibrary("search", { folder, query: "" }); },
    onSent: () => { if (!controller.signal.aborted) openLibrary("transfers"); }
  });
  return {
    mountQuick: delivery.mountQuick, pin: delivery.pin, places: delivery.places,
    call, download: downloads.download, local: delivery.local, send: delivery.send, open: openLibrary, query: "",
    dispose(forget = true) {
      controller.abort();
      delivery.dispose({forget});
      downloads.dispose();
      document.querySelectorAll(".download-notice").forEach(item => item.remove());
    }
  };
}

window.addEventListener("pagehide", event => {
  if (!event.persisted) ctx.library?.dispose(false);
});

function releaseLibrary() {
  leaveView();
  ctx.library?.dispose();
  ctx.library = null;
}

function openLibrary(tab, options = {}) {
  if (!ctx.library || !libraryTabs.has(tab)) return;
  navigate("#/library/" + tab);
  showLibrary(tab, options);
}

function showLibrary(tab, options = {}) {
  const library = ctx.library;
  if (!library || !shell) return;
  leaveView();
  const seq = ++viewSeq;
  const view = { kind: "library", tab };
  currentView = view;
  const host = h("div", { class: "library-host" });
  closeNav();
  shell.content.classList.add("library-content");
  shell.content.replaceChildren(host);
  renderSidebar();
  renderTopbar();
  const active = () => seq === viewSeq && library === ctx.library && host.isConnected;
  const reveal = async (entry, preview) => {
    const known = () => ctx.devices.some(d => String(d.id) === String(entry.device));
    if (!known()) await reload();
    if (!active()) return;
    if (!known()) throw new Error("设备已移除，请刷新列表");
    const path = entry.dir ? entry.path : entry.path.split("/").slice(0, -1).join("/");
    open(entry.device, path, entry.dir ? null : { entry, preview });
  };
  view.cleanup = mountLibrary(host, {
    tab, query: options.query ?? (tab === "search" ? library.query : ""),
    folder: options.folder, selection: options.selection, canTransfer: true,
    call(req) {
      if (active() && req.op === "search") library.query = req.q;
      if (active() && req.op === "list" && !req.device && !req.folders) library.query = "";
      return library.call(req);
    },
    open: entry => reveal(entry, true),
    reveal: entry => reveal(entry, false),
    download: library.download,
    local: library.local,
    send: library.send,
    navigate(next) {
      if (!active() || !libraryTabs.has(next) || view.tab === next) return;
      view.tab = next;
      navigate("#/library/" + next);
      renderSidebar();
    }
  });
}

function showOverview() {
  if (!ctx.user || !shell) return;
  leaveView();
  viewSeq += 1;
  currentView = { kind: "overview" };
  closeNav();
  shell.content.replaceChildren(ctx.user.admin ? overviewPage() : accountPage());
  renderSidebar();
  renderTopbar();
}

function showDevice(id, path, focus) {
  if (!ctx.user || !shell) return;
  leaveView();
  const seq = ++viewSeq;
  const epoch = authEpoch;
  currentView = { kind: "device", id: String(id), path: String(path || "") };
  closeNav();

  const host = h("div", { class: "files-host" });
  shell.content.replaceChildren(host);
  renderSidebar();
  renderTopbar();

  const showFailure = error => {
    if (seq !== viewSeq || epoch !== authEpoch || !host.isConnected) return;
    host.replaceChildren(
      h(
        "div",
        { class: "panel empty stack" },
        h("div", { class: "error" }, errorText(error)),
        btn("重试", () => showDevice(id, path, focus), "secondary", "refresh")
      )
    );
    toast(errorText(error), "error");
  };

  try {
    const result = showFiles(host, ctx, String(id), String(path || ""), focus);
    if (result && typeof result.then === "function") result.catch(showFailure);
  } catch (error) {
    showFailure(error);
  }
}

function applyRoute(route) {
  if (route.invalid) cleanRoute();
  if (route.kind === "device") showDevice(route.id, route.path);
  else if (route.kind === "library") showLibrary(route.tab);
  else showOverview();
}

function open(id = "", path = "", focus = null) {
  if (!ctx.user) return;
  if (!hasId(id)) {
    navigate("");
    showOverview();
    return;
  }
  const deviceId = String(id);
  const devicePath = String(path || "");
  navigate(routeHash(deviceId, devicePath));
  showDevice(deviceId, devicePath, focus);
}

function onPopState() {
  if (!ctx.user || !shell) return;
  const route = readRoute();
  if (route.kind === "library" && currentView?.kind === "library" && currentView.tab === route.tab) return;
  if (
    route.kind === "device" &&
    currentView &&
    currentView.kind === "device" &&
    String(currentView.id) === String(route.id) &&
    currentView.path === route.path
  ) return;
  if (route.kind === "overview" && currentView && currentView.kind === "overview" && !route.invalid) return;
  applyRoute(route);
}

async function reload() {
  const epoch = authEpoch;
  const sequence = ++loadSeq;
  if (!ctx.user || !ctx.user.admin) {
    ctx.devices = [];
    renderSidebar();
    return true;
  }

  try {
    const data = await api("/api/devices");
    if (epoch !== authEpoch || sequence !== loadSeq) return false;
    if (!Array.isArray(data)) throw new Error("设备列表格式不正确");
    ctx.devices = data;
    renderSidebar();
    return true;
  } catch (error) {
    if (epoch === authEpoch && sequence === loadSeq) toast(errorText(error), "error");
    return false;
  }
}

async function guardedAction(button, action) {
  if (button && button.disabled) return;
  const epoch = authEpoch;
  if (button) button.disabled = true;
  try {
    await action();
  } catch (error) {
    if (epoch === authEpoch) toast(errorText(error), "error");
  } finally {
    if (button) button.disabled = false;
  }
}

function openAdd(button) {
  return guardedAction(button, () => addDevice(ctx));
}

function openManage(info, button) {
  return guardedAction(button, () => manageDevice(ctx, info));
}

function openLocalStorage(button) {
  return guardedAction(button, () => localStoragePanel(ctx));
}

async function refresh(button) {
  if (button.disabled) return;
  const epoch = authEpoch;
  const seq = viewSeq;
  button.disabled = true;
  const ok = await ctx.reload();
  if (epoch !== authEpoch || seq !== viewSeq || !shell) return;
  button.disabled = false;
  if (!ok) return;
  if (currentView.kind === "device") showDevice(currentView.id, currentView.path);
  else if (currentView.kind === "library") showLibrary(currentView.tab);
  else showOverview();
}

function removeSensitiveDialogs() {
  document.querySelectorAll(".modal,.id-options").forEach(element => {
    if (element.open) element.close?.();
    element.remove();
  });
}

function renderLogin(error = "") {
  shell = null;
  currentView = null;

  const name = h("input", {
    type: "text",
    name: "username",
    placeholder: "用户名",
    autocomplete: "username",
    autocapitalize: "none",
    spellcheck: "false"
  });
  if (window.top === window) name.autofocus = true;

  const password = h("input", {
    type: "password",
    name: "password",
    placeholder: "密码",
    autocomplete: "current-password"
  });
  const errorNode = h("p", { class: "error", role: "alert" }, error);
  errorNode.hidden = !error;
  const submit = h("button", { class: "btn primary", type: "submit" }, "登录");

  const form = h(
    "form",
    {
      class: "stack",
      autocomplete: "on",
      onsubmit: async event => {
        event.preventDefault();
        if (submit.disabled) return;
        const username = name.value.trim();
        if (!username || !password.value) {
          errorNode.textContent = "请输入用户名和密码";
          errorNode.hidden = false;
          return;
        }

        const epoch = authEpoch;
        submit.disabled = true;
        submit.textContent = "正在登录…";
        errorNode.hidden = true;
        try {
          const user = await api("/api/login", { name: username, password: password.value });
          if (epoch !== authEpoch) return;
          password.value = "";
          await establish(user);
        } catch (requestError) {
          if (epoch !== authEpoch) return;
          errorNode.textContent = errorText(requestError);
          errorNode.hidden = false;
          submit.disabled = false;
          submit.textContent = "登录";
        }
      }
    },
    field("用户名", name),
    field("密码", password),
    errorNode,
    submit
  );

  const masthead=h('div',{class:'entry-head'},brand(),styleSwitch())
  const illustration=h('div',{class:'login-art','aria-hidden':'true'},h('div',{class:'id-drawing'},blueprint('nas')))
  const toggle=iconButton('显示密码','eye',()=>{
    const shown=password.type==='text'
    password.type=shown?'password':'text'
    toggle.setAttribute('aria-pressed',String(!shown))
    setLabel(toggle,shown?'显示密码':'隐藏密码')
  })
  toggle.classList.add('show-password')
  password.parentElement.classList.add('secret-field')
  password.after(toggle)
  root.replaceChildren(h('div',{class:'login'},masthead,h('div',{class:'login-box'},illustration,
    h('div',{class:'login-card stack'},h('h1',{},'登录管理中心'),form))))
  name.focus()
}

function clearSession(message = "") {
  authEpoch += 1;
  viewSeq += 1;
  loadSeq += 1;
  releaseLibrary();
  ctx.user = null;
  ctx.devices = [];
  currentView = null;
  shell = null;
  clearTokenState();
  cleanRoute();
  removeSensitiveDialogs();
  renderLogin(message);
}

async function establish(user) {
  if (!user || !hasId(user.id)) {
    clearSession("登录状态无效，请重新登录");
    return;
  }

  authEpoch += 1;
  viewSeq += 1;
  loadSeq += 1;
  releaseLibrary();
  ctx.user = {
    id: user.id,
    name: user.name || "用户",
    admin: Boolean(user.admin),
    disabled: Boolean(user.disabled),
    localStorage: Boolean(user.localStorage),
    linkLocal: Boolean(user.linkLocal)
  };
  ctx.devices = [];
  currentView = null;
  readTokenState(ctx.user.id);

  const epoch = authEpoch;
  if (ctx.user.admin) await ctx.reload();
  if (epoch !== authEpoch) return;
  if (ctx.user.admin) ctx.library = createLibrarySession();

  if (location.pathname === "/device-files" || location.pathname === "/device-files/") {
    const params = new URLSearchParams(location.search);
    const id = params.get("device");
    const path = params.get("path") || "";
    const pathValid = path === "" || (
      !path.startsWith("/") &&
      !path.includes("\\") &&
      !path.includes(":") &&
      !path.includes("\u0000") &&
      !path.split("/").some(part => part === "" || part === "." || part === "..")
    );
    const deviceValid = ctx.user.admin && id !== null && hasId(id) &&
      ctx.devices.some(device => String(device.id) === id);

    history.replaceState(null, "", deviceValid && pathValid ? "/" + routeHash(id, path) : "/");
  }

  buildShell();
  applyRoute(readRoute());
}

async function logout(button) {
  if (loggingOut) return;
  loggingOut = true;
  releaseLibrary();
  if (button) button.disabled = true;
  const epoch = authEpoch;
  let failure = null;

  try {
    await api("/api/logout", {});
  } catch (error) {
    failure = error;
  }

  if (epoch === authEpoch) {
    if (failure) toast("退出请求失败，已清除当前界面", "error");
    clearSession();
  }
  loggingOut = false;
}

function passwordDialog() {
  if (!ctx.user) return;
  const epoch = authEpoch;
  const oldPassword = h("input", { type: "password", name: "old-password", autocomplete: "current-password" });
  const newPassword = h("input", { type: "password", name: "new-password", autocomplete: "new-password" });
  const confirmPassword = h("input", { type: "password", name: "confirm-password", autocomplete: "new-password" });
  const errorNode = h("p", { class: "error", role: "alert" });
  errorNode.hidden = true;
  const submit = h("button", { class: "btn primary", type: "submit" }, "修改密码");

  const showError = message => {
    errorNode.textContent = message;
    errorNode.hidden = false;
  };

  const form = h(
    "form",
    {
      class: "stack",
      onsubmit: async event => {
        event.preventDefault();
        if (submit.disabled) return;
        errorNode.hidden = true;
        if (!oldPassword.value) return showError("请输入当前密码");
        if (!validPassword(newPassword.value)) return showError("新密码长度须为 10 至 72 字节");
        if (newPassword.value !== confirmPassword.value) return showError("两次输入的新密码不一致");

        submit.disabled = true;
        submit.textContent = "正在修改…";
        try {
          await api("/api/password", { oldPassword: oldPassword.value, newPassword: newPassword.value });
          if (epoch !== authEpoch) return;
          modal.close();
          toast("密码已修改，请重新登录");
          clearSession();
        } catch (error) {
          if (epoch !== authEpoch) return;
          showError(errorText(error));
          submit.disabled = false;
          submit.textContent = "修改密码";
        }
      }
    },
    field("当前密码", oldPassword),
    field("新密码", newPassword, "长度须为 10 至 72 字节"),
    field("确认新密码", confirmPassword),
    errorNode,
    submit
  );

  let modal;
  modal = dialog("修改密码", form, [btn("取消", () => modal.close(), "secondary")]);
}

function usersDialog() {
  if (!ctx.user || !ctx.user.admin) return;
  const epoch = authEpoch;
  const list = h("div", { class: "stack user-list" });
  const loadError = h("p", { class: "error", role: "alert" });
  loadError.hidden = true;

  const name = h("input", { type: "text", name: "new-username", autocomplete: "off", autocapitalize: "none", spellcheck: "false" });
  const password = h("input", { type: "password", name: "new-user-password", autocomplete: "new-password" });
  const admin = h("input", { type: "checkbox", name: "new-user-admin" });
  const createError = h("p", { class: "error", role: "alert" });
  createError.hidden = true;
  const createButton = h("button", { class: "btn primary", type: "submit" }, "新建账号");

  let modal;
  let loading = false;

  const alive = () => epoch === authEpoch && modal && modal.element.isConnected;

  async function loadUsers() {
    if (loading || !alive()) return;
    loading = true;
    loadError.hidden = true;
    list.replaceChildren(h("div", { class: "muted" }, "正在加载账号…"));
    try {
      const users = await api("/api/users");
      if (!alive()) return;
      if (!Array.isArray(users)) throw new Error("账号列表格式不正确");
      list.replaceChildren();
      for (const user of users) {
        const current = String(user.id) === String(ctx.user.id);
        const toggle = btn(
          user.disabled ? "启用" : "禁用",
          async () => {
            if (toggle.disabled || current) return;
            const shouldChange = user.disabled || await ask("禁用账号", "确认禁用账号“" + (user.name || "未命名用户") + "”？", "禁用", true);
            if (!alive() || !shouldChange) return;
            toggle.disabled = true;
            try {
              await api("/api/users/state", { id: user.id, disabled: !user.disabled });
              if (!alive()) return;
              toast(user.disabled ? "账号已启用" : "账号已禁用");
              await loadUsers();
            } catch (error) {
              if (!alive()) return;
              toast(errorText(error), "error");
              toggle.disabled = false;
            }
          },
          user.disabled ? "secondary" : "danger"
        );
        if (current) {
          toggle.disabled = true;
          toggle.title = "不能禁用当前账号";
        }

        const badges = h("div", { class: "actions" });
        if (user.admin) badges.append(h("span", { class: "badge" }, "管理员"));
        if (user.disabled) badges.append(h("span", { class: "badge offline" }, "已禁用"));
        if (current) badges.append(h("span", { class: "badge" }, "当前账号"));

        list.append(
          h(
            "div",
            { class: "row spread user-row" },
            h("div", { class: "stack grow" }, h("div", { class: "user-name" }, user.name || "未命名用户"), badges),
            toggle
          )
        );
      }
      if (!users.length) list.append(h("div", { class: "muted" }, "暂无账号"));
    } catch (error) {
      if (!alive()) return;
      loadError.textContent = errorText(error);
      loadError.hidden = false;
      list.replaceChildren();
      toast(errorText(error), "error");
    } finally {
      loading = false;
    }
  }

  const createForm = h(
    "form",
    {
      class: "stack",
      onsubmit: async event => {
        event.preventDefault();
        if (createButton.disabled) return;
        createError.hidden = true;
        const username = name.value.trim();
        if (!username) {
          createError.textContent = "请输入用户名";
          createError.hidden = false;
          return;
        }
        if (!validPassword(password.value)) {
          createError.textContent = "密码长度须为 10 至 72 字节";
          createError.hidden = false;
          return;
        }

        createButton.disabled = true;
        createButton.textContent = "正在新建…";
        try {
          await api("/api/users", { name: username, password: password.value, admin: admin.checked });
          if (!alive()) return;
          name.value = "";
          password.value = "";
          admin.checked = false;
          toast("账号已创建");
          await loadUsers();
        } catch (error) {
          if (!alive()) return;
          createError.textContent = errorText(error);
          createError.hidden = false;
          toast(errorText(error), "error");
        } finally {
          if (alive()) {
            createButton.disabled = false;
            createButton.textContent = "新建账号";
          }
        }
      }
    },
    h("h3", {}, "新建账号"),
    field("用户名", name),
    field("密码", password, "长度须为 10 至 72 字节"),
    field("管理员权限", admin),
    createError,
    createButton
  );

  const content = h("div", { class: "stack" }, h("h3", {}, "已有账号"), loadError, list, h("hr"), createForm);
  modal = dialog("账号管理", content, [btn("关闭", () => modal.close(), "secondary")]);
  loadUsers();
}

function openPasswordDialog() {
  passwordDialog();
}

function openUsersDialog() {
  usersDialog();
}

function renderSessionCheck() {
  root.replaceChildren(h("div", { class: "login" }, h("div", { class: "login-card" }, h("div", { class: "muted" }, "正在验证登录状态…"))));
}

async function boot() {
  const epoch = authEpoch;
  renderSessionCheck();
  try {
    const user = await api("/api/session");
    if (epoch !== authEpoch) return;
    await establish(user);
  } catch (error) {
    if (epoch !== authEpoch) return;
    clearTokenState();
    cleanRoute();
    renderLogin(error && error.status === 401 ? "" : "无法验证登录状态：" + errorText(error));
  }
}



window.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!document.querySelector('dialog[open]'))closeNav()
})
window.addEventListener("popstate", onPopState);
window.addEventListener("hashchange", onPopState);
window.addEventListener("islet-expired", () => {
  if (ctx.user) toast("登录已失效，请重新登录", "error");
  clearSession();
});

boot();
