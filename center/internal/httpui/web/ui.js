const SVG_NS = "http://www.w3.org/2000/svg";
const ICON_PATHS = {
  drive: ["M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z", "M3 14h18", "M7 17h.01", "M11 17h.01"],
  folder: ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"],
  file: ["M6 3h8l4 4v14H6z", "M14 3v4h4", "M9 13h6", "M9 17h6"],
  trash: ["M4 7h16", "M9 7V4h6v3", "M6 7l1 13h10l1-13", "M10 11v6", "M14 11v6"],
  arrow: ["M4 12h15", "M13 6l6 6-6 6"],
  download: ["M12 4v11", "M7 10l5 5 5-5", "M5 20h14"],
  upload: ["M12 16V5", "M7 10l5-5 5 5", "M5 20h14"],
  plus: ["M12 5v14", "M5 12h14"],
  refresh: ["M20 12a8 8 0 1 1-2.6-5.9", "M20 4v5h-5"],
  search: ["M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14z", "M16.2 16.2L21 21"],
  star: ["M12 2.6l2.9 5.9 6.5.95-4.7 4.58 1.1 6.47-5.8-3.05-5.8 3.05 1.1-6.47-4.7-4.58 6.5-.95z"],
  recent: ["M3.5 10A8.7 8.7 0 1 1 5 17", "M3.5 4.5V10H9", "M12 7v5l3.5 2"],
  transfers: ["M7 20V4m-4 4 4-4 4 4", "M17 4v16m-4-4 4 4 4-4"],
  settings: ["M12 8.5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 0 0 0-7z", "M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3a1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5a1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8a1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1a1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5a1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"],
  menu: ["M4 7h16", "M4 12h16", "M4 17h16"],
  close: ["M6 6l12 12", "M18 6L6 18"],
  back: ["M11 6l-6 6 6 6", "M5 12h15"],
  more: ["M6 12h.01", "M12 12h.01", "M18 12h.01"],
  edit: ["M4 20h4l10-10-4-4L4 16z", "M13 7l4 4"],
  copy: ["M9 9h10v11H9z", "M5 15H4V4h10v1"],
  move: ["M4 12h13", "M12 6l6 6-6 6", "M4 5v14"],
  lock: ["M5 11h14v10H5z", "M8 11V8a4 4 0 0 1 8 0v3", "M12 15v3"],
  user: ["M12 4a4 4 0 1 0 0 8a4 4 0 0 0 0-8z", "M4 21a8 8 0 0 1 16 0"],
  logout: ["M10 4H5v16h5", "M14 8l4 4-4 4", "M9 12h9"],
  eye: ["M2 12s4-7 10-7s10 7 10 7s-4 7-10 7S2 12 2 12z", "M12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6z"],
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  chevron: ["M9 6l6 6-6 6"],
  grid: ["M4 4h6v6H4z", "M14 4h6v6h-6z", "M4 14h6v6H4z", "M14 14h6v6h-6z"],
  link: ["M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.5 1.5", "M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5"],
  laptop: ["M4 5h16v11H4z", "M2 19h20"],
  server: ["M4 4h16v6H4z", "M4 14h16v6H4z", "M8 7h.01", "M8 17h.01", "M12 7h5", "M12 17h5"],
  dots: ["M12 6h.01", "M12 12h.01", "M12 18h.01"],
  home: ["M4 11l8-7 8 7", "M6 10v10h12V10", "M10 20v-6h4v6"]
};

let uid = 0;
const dialogs = [];
let toastHost = null;

function isNode(value) {
  return value && typeof value === "object" && typeof value.nodeType === "number";
}

function appendChild(parent, child) {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) {
    child.forEach((item) => appendChild(parent, item));
    return;
  }
  if (isNode(child)) {
    parent.appendChild(child);
    return;
  }
  parent.appendChild(document.createTextNode(String(child)));
}

function setStyle(element, value) {
  if (typeof value === "string") {
    element.setAttribute("style", value);
    return;
  }
  if (!value || typeof value !== "object") return;
  Object.keys(value).forEach((key) => {
    const item = value[key];
    if (item === null || item === undefined) return;
    if (key.indexOf("-") >= 0 || key.indexOf("--") === 0) {
      element.style.setProperty(key, String(item));
    } else {
      element.style[key] = item;
    }
  });
}

function setDataset(element, value) {
  if (!value || typeof value !== "object") return;
  Object.keys(value).forEach((key) => {
    if (value[key] === null || value[key] === undefined) return;
    element.dataset[key] = String(value[key]);
  });
}

export function h(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  let options = attrs;

  if (options === null || options === undefined || isNode(options) || Array.isArray(options) || typeof options !== "object") {
    if (options !== null && options !== undefined) children.unshift(options);
    options = {};
  }

  const entries = Object.keys(options);
  const deferred = [];

  if (Object.prototype.hasOwnProperty.call(options, "type")) {
    const type = options.type;
    if (type !== null && type !== undefined) element.setAttribute("type", String(type));
  }

  entries.forEach((name) => {
    if (name === "type") return;
    const value = options[name];

    if (value === null || value === undefined) return;

    if (name === "class" || name === "className") {
      element.setAttribute("class", Array.isArray(value) ? value.filter(Boolean).join(" ") : String(value));
      return;
    }

    if (name === "style") {
      setStyle(element, value);
      return;
    }

    if (name === "dataset") {
      setDataset(element, value);
      return;
    }

    if (name.length > 2 && name.slice(0, 2).toLowerCase() === "on" && typeof value === "function") {
      element.addEventListener(name.slice(2).toLowerCase(), value);
      return;
    }

    if (name === "value") {
      if (element.tagName === "SELECT") deferred.push(["value", value]);
      else element.value = value;
      return;
    }

    if (name === "checked" || name === "selected" || name === "disabled" || name === "hidden" || name === "indeterminate" || name === "readOnly" || name === "required" || name === "multiple" || name === "open") {
      element[name] = Boolean(value);
      return;
    }

    if (value === false) return;
    element.setAttribute(name, value === true ? "" : String(value));
  });

  children.forEach((child) => appendChild(element, child));

  deferred.forEach(([name, value]) => {
    if (name === "value") element.value = value;
  });

  return element;
}

export function icon(name, size = 18) {
  const svg = document.createElementNS(SVG_NS, "svg");
  const paths = ICON_PATHS[name] || ICON_PATHS.file;
  const dimension = String(size);

  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", dimension);
  svg.setAttribute("height", dimension);
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  paths.forEach((pathData) => {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", pathData);
    svg.appendChild(path);
  });

  return svg;
}

export function btn(label, onClick, variant = "secondary", iconName = "") {
  const button = h("button", {
    type: "button",
    class: "btn " + variant
  });

  if (iconName) button.appendChild(icon(iconName));
  if (label !== null && label !== undefined && label !== "") {
    button.appendChild(document.createTextNode(String(label)));
  } else {
    button.setAttribute("aria-label", iconName || "按钮");
  }

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (typeof onClick !== "function") return;
    try {
      const result = onClick(event);
      if (result && typeof result.then === "function") {
        result.catch((error) => {
          toast(error && error.message ? error.message : "操作失败，请稍后重试", "error");
        });
      }
    } catch (error) {
      toast(error && error.message ? error.message : "操作失败，请稍后重试", "error");
    }
  });

  return button;
}

function syncToastHost() {
  if (!toastHost) return;
  const host = dialogs.length ? dialogs[dialogs.length - 1] : document.body;
  if (toastHost.parentNode !== host) host.appendChild(toastHost);
}

function getToastHost() {
  if (!toastHost) {
    toastHost = h("div", {
      class: "toasts",
      "aria-live": "polite",
      "aria-atomic": "false",
      style: {
        position: "fixed",
        right: "20px",
        bottom: "20px",
        zIndex: "2147483647",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        maxWidth: "min(420px, calc(100vw - 40px))",
        pointerEvents: "none"
      }
    });
  }
  syncToastHost();
  return toastHost;
}

export function toast(message, kind = "success") {
  const type = kind === "error" ? "error" : "success";
  const item = h("div", {
    class: "toast " + type,
    role: type === "error" ? "alert" : "status",
    style: {
      pointerEvents: "auto"
    }
  });

  item.appendChild(icon(type === "error" ? "close" : "check", 16));
  item.appendChild(h("span", { class: "grow" }, String(message === null || message === undefined ? "" : message)));
  item.appendChild(btn("", () => item.remove(), "icon", "close"));

  getToastHost().appendChild(item);

  const timer = window.setTimeout(() => item.remove(), type === "error" ? 6000 : 3600);
  item.addEventListener("remove", () => window.clearTimeout(timer));
  return item;
}

export function dialog(title, contentNode, actions = []) {
  const titleId = "islet-dialog-title-" + (++uid);
  const previousFocus = document.activeElement;
  const element = h("dialog", {
    class: "modal",
    "aria-labelledby": titleId
  });
  const body = h("div", { class: "modal-body" });
  const footer = h("div", { class: "modal-actions" });
  let closed = false;

  appendChild(body, contentNode === null || contentNode === undefined ? "" : contentNode);
  (Array.isArray(actions) ? actions : [actions]).forEach((action) => appendChild(footer, action));

  element.appendChild(h("div", { class: "modal-head" },
    h("h2", { id: titleId }, String(title === null || title === undefined ? "" : title)),
    btn("", () => close(), "icon", "close")
  ));
  element.appendChild(body);
  if (footer.childNodes.length) element.appendChild(footer);

  function finish() {
    if (closed) return;
    closed = true;
    const index = dialogs.indexOf(element);
    if (index >= 0) dialogs.splice(index, 1);
    syncToastHost();
    element.remove();
    if (previousFocus && document.contains(previousFocus) && typeof previousFocus.focus === "function") {
      try {
        previousFocus.focus();
      } catch (error) {
        /* 焦点恢复失败不影响对话框关闭 */
      }
    }
  }

  function close() {
    if (closed) return;
    if (typeof element.close === "function" && element.open) {
      try {
        element.close();
      } catch (error) {
        /* 继续执行清理 */
      }
    }
    finish();
  }

  element.addEventListener("close", finish);
  document.body.appendChild(element);
  dialogs.push(element);
  syncToastHost();

  try {
    if (typeof element.showModal === "function") element.showModal();
    else element.setAttribute("open", "");
  } catch (error) {
    finish();
    throw new Error("无法打开对话框");
  }

  return { close, element };
}

export function ask(title, message, confirmLabel = "确认", danger = false) {
  return new Promise((resolve) => {
    let settled = false;
    let result = false;
    let instance;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      result = value;
      if (instance) instance.close();
      resolve(result);
    };

    const cancel = btn("取消", () => finish(false), "secondary");
    const confirm = btn(confirmLabel, () => finish(true), danger ? "danger" : "primary");
    const content = h("div", { class: "stack" }, h("p", {}, String(message === null || message === undefined ? "" : message)));

    try {
      instance = dialog(title, content, [cancel, confirm]);
      instance.element.addEventListener("close", () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      });
    } catch (error) {
      finish(false);
    }
  });
}

export function formatSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value < 1024) return Math.round(value) + " B";

  const units = ["KiB", "MiB", "GiB", "TiB", "PiB"];
  let size = value;
  let unit = -1;
  do {
    size /= 1024;
    unit += 1;
  } while (size >= 1024 && unit < units.length - 1);

  const digits = size >= 10 ? 1 : 2;
  return size.toFixed(digits).replace(/\.0+$|(\.\d*[1-9])0+$/, "$1") + " " + units[unit];
}

export function formatTime(iso) {
  if (iso === null || iso === undefined || iso === "") return "—";
  const date = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";

  const pad = (number) => String(number).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
  ].join("-") + " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
}

export function field(labelText, inputNode, hint = "") {
  const input = inputNode;
  const id = input && input.id ? input.id : "islet-field-" + (++uid);
  const hintId = hint ? id + "-hint" : "";

  if (input && !input.id) input.id = id;
  if (input && hintId) {
    const describedBy = input.getAttribute("aria-describedby");
    input.setAttribute("aria-describedby", describedBy ? describedBy + " " + hintId : hintId);
  }

  return h("div", { class: "field" },
    h("label", { for: id }, String(labelText === null || labelText === undefined ? "" : labelText)),
    input,
    hint ? h("div", { class: "muted", id: hintId }, String(hint)) : null
  );
}

function isRawBody(value) {
  if (value === null || value === undefined) return false;
  if (typeof Blob !== "undefined" && value instanceof Blob) return true;
  if (typeof ArrayBuffer !== "undefined" && value instanceof ArrayBuffer) return true;
  if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView && ArrayBuffer.isView(value)) return true;
  if (typeof FormData !== "undefined" && value instanceof FormData) return true;
  if (typeof URLSearchParams !== "undefined" && value instanceof URLSearchParams) return true;
  if (typeof ReadableStream !== "undefined" && value instanceof ReadableStream) return true;
  return false;
}

function resolveApiUrl(path) {
  if (typeof path !== "string" || path.indexOf("/api/") !== 0 || path.indexOf("//") === 0 || path.indexOf("\\") >= 0) {
    throw new Error("请求地址无效");
  }

  let url;
  try {
    url = new URL(path, window.location.origin);
  } catch (error) {
    throw new Error("请求地址无效");
  }

  if (url.origin !== window.location.origin || url.pathname.indexOf("/api/") !== 0) {
    throw new Error("请求地址无效");
  }

  return url;
}

function isLoginRequest(url) {
  return /\/login(?:\/|$)/i.test(url.pathname);
}

async function readResponse(response) {
  let text = "";
  try {
    text = await response.text();
  } catch (error) {
    return null;
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    return null;
  }
}

export async function api(path, body = undefined, opts = {}) {
  const url = resolveApiUrl(path);
  const options = opts && typeof opts === "object" ? opts : {};
  const timeout = options.timeout === undefined ? 30000 : Number(options.timeout);
  const externalSignal = options.signal;
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  let removeAbortListener = null;

  if (externalSignal) {
    if (externalSignal.aborted) throw new Error("请求已取消");
    const onAbort = () => controller.abort();
    externalSignal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => externalSignal.removeEventListener("abort", onAbort);
  }

  if (timeout > 0) {
    timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);
  }

  const headers = new Headers(options.headers || {});
  headers.set("X-Islet", "1");
  if (!headers.has("Accept")) headers.set("Accept", "application/json");

  const hasBody = body !== undefined;
  const hasOptionBody = options.body !== undefined;
  if (hasBody && hasOptionBody) {
    if (timer) window.clearTimeout(timer);
    if (removeAbortListener) removeAbortListener();
    throw new Error("请求体重复");
  }

  const rawBody = hasBody ? isRawBody(body) || options.raw === true : hasOptionBody;
  const requestBody = hasBody ? body : options.body;
  const method = options.method ? String(options.method).toUpperCase() : (hasBody || hasOptionBody ? "POST" : "GET");
  const init = {};

  Object.keys(options).forEach((key) => {
    if (["body", "headers", "method", "signal", "timeout", "raw"].indexOf(key) >= 0) return;
    init[key] = options[key];
  });

  init.method = method;
  init.headers = headers;
  init.credentials = "same-origin";
  init.cache = "no-store";
  init.signal = controller.signal;

  if (hasBody || hasOptionBody) {
    if (rawBody) {
      init.body = requestBody;
    } else {
      try {
        init.body = JSON.stringify(requestBody);
      } catch (error) {
        if (timer) window.clearTimeout(timer);
        if (removeAbortListener) removeAbortListener();
        throw new Error("请求数据无法序列化");
      }
      if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    }
  }

  let response;
  try {
    response = await fetch(url.pathname + url.search + url.hash, init);
  } catch (error) {
    if (timedOut) throw new Error("请求超时，请稍后重试");
    if (externalSignal && externalSignal.aborted) throw new Error("请求已取消");
    throw new Error("网络请求失败，请检查连接后重试");
  } finally {
    if (timer) window.clearTimeout(timer);
    if (removeAbortListener) removeAbortListener();
  }

  const payload = await readResponse(response);

  if (!response.ok) {
    const message = payload && typeof payload.error === "string" && payload.error.trim()
      ? payload.error
      : "请求失败（HTTP " + response.status + "）";
    // A write denied by a read-only share must not invalidate an admin session.
    const revoked = response.status === 403 && message === "需要管理员权限";
    if ((response.status === 401 || revoked) && !isLoginRequest(url) && !externalSignal?.aborted) {
      window.dispatchEvent(new Event("islet-expired"));
    }
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }

  if (payload === null) return null;
  if (typeof payload === "object" && Object.prototype.hasOwnProperty.call(payload, "data")) return payload.data;
  throw new Error("服务器响应格式不正确");
}
