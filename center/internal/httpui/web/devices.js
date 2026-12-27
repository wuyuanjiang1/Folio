import { h, btn, api, toast, dialog, ask, formatSize, field } from "./ui.js";

function isAdmin(ctx) {
  return !!(ctx && ctx.user && ctx.user.admin);
}

function requireAdmin(ctx) {
  if (!isAdmin(ctx)) throw new Error("仅管理员可执行此操作");
}

function errText(err, fallback) {
  const msg = err && typeof err.message === "string" ? err.message.trim() : "";
  return msg || fallback || "操作失败，请重试";
}

function showEl(el) {
  el.hidden = false;
  el.style.display = "";
}

function hideEl(el) {
  el.hidden = true;
  el.style.display = "none";
}

function showBox(box, content) {
  const raw = Array.isArray(content) ? content : [content];
  const list = raw.filter(function (item) {
    return item !== null && item !== undefined && item !== false;
  });
  box.replaceChildren(...list);
  showEl(box);
}

function hideBox(box) {
  box.replaceChildren();
  hideEl(box);
}

function parsePort(raw) {
  const s = String(raw === null || raw === undefined ? "" : raw).trim();
  if (!/^[0-9]+$/.test(s)) return 0;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 1 && n <= 65535 ? n : 0;
}

async function copyText(text) {
  if (!text) throw new Error("没有可复制的内容");
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (err) {
      // 使用兼容方式重试
    }
  }
  if (typeof document === "undefined" || !document.body) {
    throw new Error("当前环境不支持复制，请手动复制");
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  ta.style.top = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch (err) {
    ok = false;
  }
  ta.remove();
  if (!ok) throw new Error("复制失败，请手动选择内容复制");
}

async function refreshAndOpen(ctx, id) {
  if (!ctx) return;
  let refreshed = false;
  if (typeof ctx.reload === "function") {
    try {
      refreshed = (await ctx.reload()) === true;
      if (!refreshed) toast("刷新设备列表失败", "error");
    } catch (err) {
      toast(errText(err, "刷新设备列表失败"), "error");
    }
  } else {
    toast("刷新设备列表失败", "error");
  }
  const exists = refreshed && Array.isArray(ctx.devices) && ctx.devices.some((device) => device && device.id === id);
  if (typeof ctx.open === "function") {
    try {
      const result = ctx.open(exists ? id : "", "");
      if (result && typeof result.then === "function") await result;
    } catch (err) {
      toast(errText(err, "打开设备失败"), "error");
    }
  }
}

function messageDialog(title, message, cls) {
  let dlg = null;
  const content = h("div", { class: "stack" },
    h("div", { class: cls || "notice" }, message)
  );
  dlg = dialog(title, content, [
    btn("关闭", function () { if (dlg) dlg.close(); }, "secondary")
  ]);
  return dlg;
}

function adminOnlyDialog(title) {
  return messageDialog(title, "仅管理员可以管理设备和存储。", "notice warning");
}

function createPoolManager(ctx, opts) {
  const root = h("div", { class: "panel stack" });
  const statusWrap = h("div", { class: "row" });
  const header = h("div", { class: "row spread" },
    h("strong", {}, opts.title || "存储卷"),
    statusWrap
  );
  const listWrap = h("div", { class: "stack" },
    h("div", { class: "muted" }, "正在加载存储卷…")
  );
  const errorBox = h("div", { class: "error stack" });
  hideBox(errorBox);
  const saveBtn = btn("保存设置", onSave, "primary");
  const reloadBtn = btn("重新加载", load, "secondary", "refresh");
  const actions = h("div", { class: "actions" }, saveBtn, reloadBtn);
  root.append(header, listWrap, errorBox, actions);

  let revision = null;
  let states = [];
  let loaded = false;
  let loading = false;
  let saving = false;
  let confirming = false;
  let onlineState = typeof opts.online === "boolean" ? opts.online : undefined;
  let rowSyncs = [];

  renderStatus();
  updateActions();

  function locked() {
    return loading || saving || confirming;
  }

  function renderStatus() {
    statusWrap.replaceChildren();
    if (typeof onlineState === "boolean") {
      statusWrap.append(
        h("span", { class: "badge " + (onlineState ? "online" : "offline") }, onlineState ? "在线" : "离线")
      );
    }
  }

  function updateActions() {
    saveBtn.disabled = locked() || !loaded || states.length === 0;
    reloadBtn.disabled = locked();
    saveBtn.textContent = saving ? "正在保存…" : "保存设置";
  }

  function clearError() {
    hideBox(errorBox);
  }

  function showError(msg, retryFn) {
    const row = h("div", { class: "row spread" },
      h("span", { class: "grow" }, msg)
    );
    if (typeof retryFn === "function") {
      row.append(btn("重试", retryFn, "secondary", "refresh"));
    }
    showBox(errorBox, row);
  }

  function syncAllRows() {
    for (const sync of rowSyncs) {
      sync();
    }
  }

  function keyForId(id) {
    return typeof id + ":" + String(id);
  }

  async function load() {
    if (loading || saving || confirming) return;
    loading = true;
    loaded = false;
    revision = null;
    states = [];
    rowSyncs = [];
    clearError();
    listWrap.replaceChildren(h("div", { class: "muted" }, "正在加载存储卷…"));
    updateActions();

    try {
      requireAdmin(ctx);
      const data = await api(opts.getPath);
      if (!data || typeof data !== "object") throw new Error("服务器返回的存储卷数据无效");
      if (!Array.isArray(data.pools)) throw new Error("服务器返回的存储卷数据无效");
      if (data.revision === undefined || data.revision === null) throw new Error("服务器未返回存储卷版本");

      revision = data.revision;
      if (typeof data.online === "boolean") onlineState = data.online;

      states = data.pools.map(function (pool) {
        const p = pool && typeof pool === "object" ? pool : {};
        const enabled = !!p.enabled;
        return {
          pool: p,
          checked: enabled,
          writable: enabled ? !!p.writable : false,
          originalEnabled: enabled,
          originalWritable: enabled ? !!p.writable : false,
          available: p.available !== false,
          canWrite: !!p.canWrite
        };
      });

      loaded = true;
      loading = false;
      renderStatus();
      renderPools();
    } catch (err) {
      loading = false;
      loaded = false;
      revision = null;
      states = [];
      rowSyncs = [];
      listWrap.replaceChildren();
      renderStatus();
      showError(errText(err, "加载存储卷失败，请重试"), load);
    } finally {
      updateActions();
    }
  }

  function renderPools() {
    listWrap.replaceChildren();
    rowSyncs = [];
    if (!states.length) {
      listWrap.append(h("div", { class: "empty" }, "没有可管理的存储卷"));
      return;
    }
    for (const st of states) {
      const built = buildPoolRow(st);
      rowSyncs.push(built.sync);
      listWrap.append(built.row);
    }
    syncAllRows();
  }

  function buildPoolRow(st) {
    const p = st.pool;
    const idText = p.id !== null && p.id !== undefined ? String(p.id) : "";
    const nameText = p.name !== null && p.name !== undefined && String(p.name) !== ""
      ? String(p.name)
      : (idText || "未命名存储卷");
    const available = st.available;
    const canWrite = st.canWrite;

    const checkbox = h("input", { type: "checkbox", "aria-label": "选择存储卷 " + nameText });
    const checkLabel = h("label", { class: "check" },
      checkbox,
      h("span", { class: "disk-name" }, nameText)
    );

    checkbox.onchange = function () {
      if (!available) {
        checkbox.checked = st.checked;
        return;
      }
      st.checked = checkbox.checked;
      if (!st.checked) st.writable = false;
      sync();
    };

    const badges = h("div", { class: "row" },
      h("span", { class: "badge " + (available ? "online" : "offline") }, available ? "可用" : "不可用")
    );
    if (p.system) badges.append(h("span", { class: "badge" }, "系统卷"));

    const readonlyOpt = h("option", { value: "0" }, "只读");
    const writeOpt = h("option", { value: "1" }, "读写");
    const perm = h("select", { "aria-label": "存储卷 " + nameText + " 权限" }, readonlyOpt, writeOpt);

    perm.onchange = function () {
      if (!st.checked) {
        perm.value = st.writable ? "1" : "0";
        return;
      }
      if (perm.value === "1" && !canWrite && !st.writable) {
        perm.value = "0";
        return;
      }
      st.writable = perm.value === "1";
      sync();
    };

    function sync() {
      const lock = locked();
      checkbox.checked = st.checked;
      checkbox.disabled = lock || !available;
      perm.value = st.writable ? "1" : "0";
      perm.disabled = lock || !available || !st.checked;
      writeOpt.disabled = lock || !available || !st.checked || !canWrite;
    }

    const totalRaw = Number(p.total);
    const freeRaw = Number(p.free);
    const hasTotal = Number.isFinite(totalRaw) && totalRaw >= 0;
    const hasFree = Number.isFinite(freeRaw) && freeRaw >= 0;
    let used = 0;
    let pct = 0;
    if (hasTotal && hasFree) {
      const free = Math.min(freeRaw, totalRaw);
      used = Math.max(0, totalRaw - free);
      pct = totalRaw > 0 ? Math.max(0, Math.min(100, (used / totalRaw) * 100)) : 0;
    }

    const pathText = p.path !== null && p.path !== undefined && String(p.path) !== ""
      ? String(p.path)
      : "未提供路径";
    const totalText = hasTotal ? formatSize(totalRaw) : "未知";
    const usedText = hasTotal && hasFree ? formatSize(used) : "未知";
    const meta = h("div", { class: "disk-meta" },
      "路径：" + pathText + " · 总容量：" + totalText + " · 已用：" + usedText
    );

    const meter = h("div", { class: "meter" }, h("i"));
    const fill = meter.firstElementChild;
    if (fill) fill.style.width = pct.toFixed(1) + "%";

    const row = h("div", { class: "disk-row" },
      h("div", { class: "row spread" }, checkLabel, h("div", { class: "row" }, badges, perm)),
      meta,
      meter
    );

    if (p.system || p.limits || p.roots?.length) {
      const roots = Array.isArray(p.roots) ? p.roots : []
      const scoped = typeof p.limits === 'string' && p.limits.length > 0
      const box=h('div',{class:'local-limits'})
      box.append(h('b',{},scoped?'客户端允许的范围':'允许访问的目录'))
      if (!roots.length) box.append(h('span',{class:'muted'},'未报告可访问的目录'))
      roots.forEach((path,i)=>{
        const mode=scoped?p.limits[i]:null
        const name=scoped?({w:'可读写',r:'只读','-':'已关闭'}[mode]||'未知'):''
        box.append(h('div',{class:'local-limit'},h('code',{},String(path)),h('small',{class:mode==='-'?'muted':''},name)))
      })
      if(scoped)box.append(h('span',{class:'muted'},'这里设置整卷的中心授权。客户端关闭的目录仍不可访问，只读目录仍不可写。'))
      row.append(box)
    }

    if (!available && st.checked) {
      row.append(h("div", { class: "warning" }, "该存储卷当前不可用，保存时将保留原有配置。"));
    }

    sync();
    return { row: row, sync: sync };
  }

  async function onSave() {
    if (loading || saving || confirming || !loaded || !states.length) return;

    const selected = states.filter(function (s) { return s.checked; }).map(function (s) {
      return { id: s.pool.id, writable: !!s.writable };
    });
    const originalSelected = states.filter(function (s) { return s.originalEnabled; });

    const originalW = new Map();
    for (const s of states) {
      if (s.originalEnabled) originalW.set(keyForId(s.pool.id), !!s.originalWritable);
    }
    const nextW = new Map();
    for (const entry of selected) nextW.set(keyForId(entry.id), !!entry.writable);

    const allKeys = new Set();
    for (const k of originalW.keys()) allKeys.add(k);
    for (const k of nextW.keys()) allKeys.add(k);

    let permissionChanged = false;
    for (const k of allKeys) {
      if ((originalW.get(k) || false) !== (nextW.get(k) || false)) {
        permissionChanged = true;
        break;
      }
    }

    const anyWritable = selected.some(function (e) { return !!e.writable; });
    const allRevoked = selected.length === 0 && originalSelected.length > 0;
    let confirmWrite = false;

    if (anyWritable || permissionChanged || allRevoked) {
      confirming = true;
      syncAllRows();
      updateActions();

      const sentences = [];
      if (allRevoked) {
        sentences.push("本次保存将撤销全部存储卷访问权限，所有存储卷将不再向书匣开放。");
      }
      if (anyWritable) {
        const count = selected.filter(function (e) { return !!e.writable; }).length;
        sentences.push("本次保存包含 " + count + " 个读写存储卷，写入操作可能修改或删除卷内文件。");
      } else if (permissionChanged) {
        sentences.push("本次保存将调整存储卷的读写权限。");
      }
      sentences.push("确定继续吗？");

      let ok = false;
      try {
        ok = await ask(
          allRevoked ? "确认撤销全部访问" : "确认存储权限变更",
          sentences.join(" "),
          allRevoked && !anyWritable ? "撤销全部" : "确认保存",
          anyWritable || allRevoked
        );
      } catch (err) {
        confirming = false;
        syncAllRows();
        updateActions();
        showError(errText(err, "确认失败，请重试"), onSave);
        return;
      }

      confirming = false;
      if (!ok) {
        syncAllRows();
        updateActions();
        return;
      }
      if (anyWritable) confirmWrite = true;
    }

    saving = true;
    clearError();
    syncAllRows();
    updateActions();

    try {
      requireAdmin(ctx);
      const result = await api(opts.postPath, {
        revision: revision,
        selected: selected,
        confirmWrite: confirmWrite
      });
      const resultId = result && typeof result === "object" && result.id !== undefined && result.id !== null
        ? String(result.id)
        : "";
      toast("存储设置已保存");
      try {
        if (typeof opts.onSuccess === "function") {
          await opts.onSuccess(resultId || opts.fallbackOpenId || "");
        } else {
          await refreshAndOpen(ctx, resultId || opts.fallbackOpenId || "");
        }
      } catch (cbErr) {
        toast(errText(cbErr, "刷新失败，请手动返回设备列表"), "error");
      } finally {
        saving = false;
        syncAllRows();
        updateActions();
      }
    } catch (err) {
      saving = false;
      showError(errText(err, "保存存储设置失败，请重试"), onSave);
      syncAllRows();
      updateActions();
    }
  }

  return { element: root, load: load };
}

export function addDevice(ctx) {
  if (!isAdmin(ctx)) return adminOnlyDialog("添加设备");

  let dlg = null;
  let pairPanel = null;
  let sftpPanel = null;

  const content = h("div", { class: "stack" });
  const tabs = h("div", { class: "tabs" });
  tabs.setAttribute("role", "tablist");
  const tabPair = h("button", { type: "button", class: "tab active" }, "新客户端");
  const tabSftp = h("button", { type: "button", class: "tab" }, "SFTP");
  tabPair.setAttribute("role", "tab");
  tabSftp.setAttribute("role", "tab");
  tabs.append(tabPair, tabSftp);

  function activate(which) {
    const pair = which === "pair";
    tabPair.className = "tab" + (pair ? " active" : "");
    tabSftp.className = "tab" + (!pair ? " active" : "");
    tabPair.setAttribute("aria-selected", pair ? "true" : "false");
    tabSftp.setAttribute("aria-selected", !pair ? "true" : "false");
    if (pairPanel) {
      if (pair) showEl(pairPanel.dom);
      else hideEl(pairPanel.dom);
    }
    if (sftpPanel) {
      if (!pair) showEl(sftpPanel.dom);
      else hideEl(sftpPanel.dom);
    }
  }

  tabPair.onclick = function () { activate("pair"); };
  tabSftp.onclick = function () { activate("sftp"); };

  function buildPairPanel() {
    const dom = h("div", { class: "stack" });

    let endpointAddress = "";
    let endpointLoading = false;
    let endpointRequest = 0;
    let pairing = false;
    let pairCode = "";
    let pairId = "";
    let pairVersion = 0;
    let copying = false;
    let copyBtn = null;

    const endpointInput = h("input", {
      type: "text",
      placeholder: "正在获取主控地址…",
      "aria-label": "主控地址"
    });
    endpointInput.readOnly = true;

    const nameInput = h("input", {
      type: "text",
      placeholder: "设备名称",
      "aria-label": "设备名称"
    });

    const endpointError = h("div", { class: "error" });
    hideBox(endpointError);
    const pairError = h("div", { class: "error" });
    hideBox(pairError);
    const pairStatus = h("div", { class: "muted" });
    hideBox(pairStatus);
    const pairResult = h("div", { class: "stack" });

    const endpointField = field("主控地址", endpointInput);
    const nameField = field("设备名称", nameInput);
    const pairBtn = btn("生成配对码", generatePair, "primary", "link");
    pairBtn.disabled = true;
    const pairActions = h("div", { class: "actions" }, pairBtn);

    dom.append(endpointField, endpointError, nameField, pairActions, pairError, pairStatus, pairResult);

    nameInput.oninput = onNameInput;
    nameInput.onchange = onNameInput;

    function updatePairActions() {
      pairBtn.disabled = pairing || endpointLoading || !endpointAddress;
    }

    function onNameInput() {
      pairVersion += 1;
      hideBox(pairError);
      if (pairCode) {
        pairCode = "";
        pairId = "";
        renderPairResult();
      }
      updatePairActions();
    }

    async function loadEndpoint() {
      if (endpointLoading) return;
      endpointLoading = true;
      const request = ++endpointRequest;
      endpointAddress = "";
      endpointInput.value = "";
      endpointInput.placeholder = "正在获取主控地址…";
      hideBox(endpointError);
      updatePairActions();

      try {
        requireAdmin(ctx);
        const data = await api("/api/endpoint");
        if (request !== endpointRequest) return;
        const address = data && typeof data.address === "string" ? data.address.trim() : "";
        if (!address) throw new Error("未获取到主控地址");
        endpointAddress = address;
        endpointInput.value = address;
        endpointInput.placeholder = "";
      } catch (err) {
        if (request !== endpointRequest) return;
        endpointAddress = "";
        endpointInput.value = "";
        endpointInput.placeholder = "获取失败";
        showBox(endpointError, h("div", { class: "row spread" },
          h("span", { class: "grow" }, errText(err, "获取主控地址失败，请重试")),
          btn("重试", loadEndpoint, "secondary", "refresh")
        ));
      } finally {
        if (request === endpointRequest) {
          endpointLoading = false;
          updatePairActions();
        }
      }
    }

    async function generatePair() {
      if (pairing) return;
      const name = nameInput.value.trim();
      if (!name) {
        showBox(pairError, "请输入设备名称");
        nameInput.focus();
        return;
      }
      if (!endpointAddress) {
        showBox(pairError, "主控地址尚未就绪，请重试获取");
        return;
      }

      const version = pairVersion;
      pairing = true;
      hideBox(pairError);
      showBox(pairStatus, "正在生成配对码…");
      updatePairActions();

      let data = null;
      try {
        requireAdmin(ctx);
        data = await api("/api/connect/pair", { name: name, address: endpointAddress });
      } catch (err) {
        hideBox(pairStatus);
        pairing = false;
        updatePairActions();
        if (version === pairVersion) {
          showBox(pairError, errText(err, "生成配对码失败，请重试"));
        }
        return;
      }

      hideBox(pairStatus);
      if (version !== pairVersion) {
        pairing = false;
        updatePairActions();
        showBox(pairError, "设备名称已变更，请重新生成配对码。");
        return;
      }

      const code = data && data.code !== undefined && data.code !== null ? String(data.code) : "";
      if (!code) {
        pairing = false;
        updatePairActions();
        showBox(pairError, "服务器未返回配对码，请重试");
        return;
      }

      pairCode = code;
      pairId = data && data.id !== undefined && data.id !== null ? String(data.id) : "";
      renderPairResult();

      try {
        await refreshAndOpen(ctx, pairId || "");
      } finally {
        pairing = false;
        updatePairActions();
      }
    }

    function renderPairResult() {
      copyBtn = null;
      pairResult.replaceChildren();
      if (!pairCode) return;
      copyBtn = btn("复制配对码", copyPairCode, "secondary", "copy");
      const finishBtn = btn("完成", finishPairing, "primary", "check");
      pairResult.append(
        h("div", { class: "muted" }, "一次性配对码"),
        h("div", { class: "pair-code" }, pairCode),
        h("div", { class: "actions" }, copyBtn, finishBtn)
      );
    }

    async function copyPairCode() {
      if (copying || !pairCode) return;
      copying = true;
      if (copyBtn) copyBtn.disabled = true;
      try {
        await copyText(pairCode);
        toast("配对码已复制");
      } catch (err) {
        toast(errText(err, "复制失败，请手动选择配对码复制"), "error");
      } finally {
        copying = false;
        if (copyBtn) copyBtn.disabled = false;
      }
    }

    function finishPairing() {
      if (dlg) dlg.close();
    }

    return { dom: dom, start: loadEndpoint };
  }

  function buildSftpPanel() {
    const dom = h("div", { class: "stack" });

    let busy = null;
    let pin = "";
    let pinVersion = 0;
    let pinContext = "";
    let pinStale = false;

    const nameInput = h("input", {
      type: "text",
      placeholder: "设备名称",
      "aria-label": "设备名称"
    });
    const hostInput = h("input", {
      type: "text",
      placeholder: "IP 或主机名",
      "aria-label": "主机地址"
    });
    const portInput = h("input", {
      type: "number",
      value: "22",
      "aria-label": "端口"
    });
    portInput.value = "22";
    const userInput = h("input", {
      type: "text",
      placeholder: "SSH 用户名",
      "aria-label": "用户名"
    });
    const passwordInput = h("input", {
      type: "password",
      "aria-label": "密码"
    });
    const rootInput = h("input", {
      type: "text",
      placeholder: "/",
      "aria-label": "根目录"
    });

    const writableInput = h("input", { type: "checkbox", "aria-label": "允许写入" });
    const writableLabel = h("label", { class: "check" },
      writableInput,
      h("span", {}, "允许写入")
    );
    const writableWarning = h("div", { class: "warning" },
      "开启写入后，连接可修改、删除远程文件；测试和保存时需确认。"
    );
    hideEl(writableWarning);

    const pinBox = h("div", { class: "stack" });
    hideBox(pinBox);
    const statusBox = h("div", { class: "stack" });
    hideBox(statusBox);

    const probeBtn = btn("读取指纹", probe, "secondary", "lock");
    const testBtn = btn("测试连接", runTest, "secondary", "link");
    const saveBtn = btn("保存", saveSftp, "primary", "check");
    const actions = h("div", { class: "actions" }, probeBtn, testBtn, saveBtn);

    dom.append(
      field("设备名称", nameInput),
      field("主机地址", hostInput),
      field("端口", portInput),
      field("用户名", userInput),
      field("密码", passwordInput),
      field("根目录", rootInput),
      h("div", { class: "stack" }, writableLabel, writableWarning),
      pinBox,
      statusBox,
      actions
    );

    nameInput.oninput = clearSftpStatus;
    nameInput.onchange = clearSftpStatus;

    hostInput.oninput = onConnectionInput;
    hostInput.onchange = onConnectionInput;
    portInput.oninput = onConnectionInput;
    portInput.onchange = onConnectionInput;
    userInput.oninput = onConnectionInput;
    userInput.onchange = onConnectionInput;
    passwordInput.oninput = onConnectionInput;
    passwordInput.onchange = onConnectionInput;
    rootInput.oninput = onConnectionInput;
    rootInput.onchange = onConnectionInput;

    writableInput.onchange = onWritableChange;

    function updateActions() {
      const lock = busy !== null;
      probeBtn.disabled = lock;
      testBtn.disabled = lock;
      saveBtn.disabled = lock;
    }

    function clearSftpStatus() {
      hideBox(statusBox);
    }

    function showSftpError(msg) {
      showBox(statusBox, h("div", { class: "error" }, msg));
    }

    function showSftpSuccess(msg) {
      showBox(statusBox, h("div", { class: "notice" }, msg));
    }

    function showSftpLoading(msg) {
      showBox(statusBox, h("div", { class: "muted" }, msg));
    }

    function onWritableChange() {
      clearSftpStatus();
      if (writableInput.checked) showEl(writableWarning);
      else hideEl(writableWarning);
    }

    function connectionKey() {
      return JSON.stringify([
        hostInput.value.trim(),
        parsePort(portInput.value),
        userInput.value.trim(),
        passwordInput.value,
        rootInput.value
      ]);
    }

    function onConnectionInput() {
      clearSftpStatus();
      pinVersion += 1;
      const hadPin = Boolean(pin);
      pin = "";
      pinContext = "";
      if (hadPin) pinStale = true;
      if (busy === "probe") return;
      if (pinStale) {
        showBox(pinBox, h("div", { class: "warning" }, "连接设置已变更，请重新读取并核对主机指纹。"));
      } else {
        hideBox(pinBox);
      }
    }

    function collectSftpForm() {
      const name = nameInput.value.trim();
      if (!name) return { error: "请输入设备名称", field: nameInput };

      const host = hostInput.value.trim();
      if (!host) return { error: "请输入主机地址", field: hostInput };

      const port = parsePort(portInput.value);
      if (!port) return { error: "端口必须是 1 到 65535 的整数", field: portInput };

      const user = userInput.value.trim();
      if (!user) return { error: "请输入用户名", field: userInput };

      if (!pin) return { error: "请先读取并核对主机指纹", field: probeBtn };

      const key = connectionKey();
      if (pinContext !== key) {
        pin = "";
        pinContext = "";
        pinStale = true;
        showBox(pinBox, h("div", { class: "warning" }, "连接设置已变更，请重新读取并核对主机指纹。"));
        return { error: "连接设置已变更，请重新读取并核对主机指纹", field: probeBtn };
      }

      return {
        payload: {
          name: name,
          host: host,
          port: port,
          user: user,
          password: passwordInput.value,
          root: rootInput.value,
          pin: pin,
          writable: !!writableInput.checked,
          confirmWrite: false
        }
      };
    }

    async function probe() {
      if (busy) return;
      const host = hostInput.value.trim();
      const port = parsePort(portInput.value);
      if (!host) {
        showSftpError("请输入主机地址");
        hostInput.focus();
        return;
      }
      if (!port) {
        showSftpError("端口必须是 1 到 65535 的整数");
        portInput.focus();
        return;
      }

      const version = pinVersion;
      const key = connectionKey();
      busy = "probe";
      pin = "";
      pinContext = "";
      pinStale = false;
      updateActions();
      clearSftpStatus();
      showBox(pinBox, h("div", { class: "muted" }, "正在读取主机指纹…"));

      try {
        requireAdmin(ctx);
        const data = await api("/api/connect/probe", { host: host, port: port });
        if (version !== pinVersion || key !== connectionKey()) {
          pinStale = true;
          showBox(pinBox, h("div", { class: "warning" }, "连接设置已变更，请重新读取并核对主机指纹。"));
          return;
        }
        const got = data && data.pin !== undefined && data.pin !== null ? String(data.pin).trim() : "";
        if (!got) throw new Error("未读取到主机指纹");
        pin = got;
        pinContext = key;
        pinStale = false;
        showBox(pinBox, [
          h("div", { class: "notice warning" }, "请核对以下主机指纹是否与目标主机一致："),
          h("div", { class: "pair-code" }, pin)
        ]);
      } catch (err) {
        if (version !== pinVersion || key !== connectionKey()) {
          pinStale = true;
          showBox(pinBox, h("div", { class: "warning" }, "连接设置已变更，请重新读取并核对主机指纹。"));
        } else {
          pin = "";
          pinContext = "";
          showBox(pinBox, h("div", { class: "error" }, errText(err, "读取主机指纹失败，请重试")));
        }
      } finally {
        busy = null;
        updateActions();
      }
    }

    async function confirmWriteFor(payload, title, message) {
      if (!payload.writable) {
        payload.confirmWrite = false;
        return true;
      }
      let ok = false;
      try {
        ok = await ask(title, message, "允许写入", true);
      } catch (err) {
        throw new Error(errText(err, "确认失败，请重试"));
      }
      if (!ok) return false;
      payload.confirmWrite = true;
      return true;
    }

    async function runTest() {
      if (busy) return;
      const form = collectSftpForm();
      if (form.error) {
        showSftpError(form.error);
        if (form.field && typeof form.field.focus === "function") form.field.focus();
        return;
      }

      const payload = form.payload;
      const version = pinVersion;
      const key = pinContext;
      busy = "test";
      updateActions();
      clearSftpStatus();

      let confirmed = false;
      try {
        confirmed = await confirmWriteFor(
          payload,
          "确认允许写入",
          "开启写入后，连接可修改、删除远程文件。确定继续测试吗？"
        );
      } catch (err) {
        busy = null;
        updateActions();
        showSftpError(errText(err, "确认失败，请重试"));
        return;
      }
      if (!confirmed) {
        busy = null;
        updateActions();
        return;
      }

      showSftpLoading("正在测试连接…");
      try {
        requireAdmin(ctx);
        await api("/api/connect/test", payload);
        if (version !== pinVersion || key !== pinContext || key !== connectionKey()) {
          pin = "";
          pinContext = "";
          pinStale = true;
          showBox(pinBox, h("div", { class: "warning" }, "连接设置已变更，请重新读取并核对主机指纹。"));
          showSftpError("连接设置已变更，本次测试结果已失效。");
          return;
        }
        showSftpSuccess("连接测试成功");
        toast("连接测试成功");
      } catch (err) {
        if (version !== pinVersion || key !== pinContext) {
          showSftpError("连接设置已变更，本次测试结果已失效。");
        } else {
          showSftpError(errText(err, "连接测试失败，请检查设置后重试"));
        }
      } finally {
        busy = null;
        updateActions();
      }
    }

    async function saveSftp() {
      if (busy) return;
      const form = collectSftpForm();
      if (form.error) {
        showSftpError(form.error);
        if (form.field && typeof form.field.focus === "function") form.field.focus();
        return;
      }

      const payload = form.payload;
      busy = "save";
      updateActions();
      clearSftpStatus();

      let confirmed = false;
      try {
        confirmed = await confirmWriteFor(
          payload,
          "确认允许写入",
          "开启写入后，连接可修改、删除远程文件。确定保存并允许写入吗？"
        );
      } catch (err) {
        busy = null;
        updateActions();
        showSftpError(errText(err, "确认失败，请重试"));
        return;
      }
      if (!confirmed) {
        busy = null;
        updateActions();
        return;
      }

      showSftpLoading("正在保存连接…");
      let id = "";
      try {
        requireAdmin(ctx);
        const data = await api("/api/connect/save", payload);
        id = data && data.id !== undefined && data.id !== null ? String(data.id) : "";
      } catch (err) {
        busy = null;
        updateActions();
        showSftpError(errText(err, "保存连接失败，请检查设置后重试"));
        return;
      }

      busy = null;
      updateActions();
      if (dlg) dlg.close();
      toast("设备已添加");
      await refreshAndOpen(ctx, id);
    }

    return { dom: dom };
  }

  pairPanel = buildPairPanel();
  sftpPanel = buildSftpPanel();
  content.append(tabs, pairPanel.dom, sftpPanel.dom);

  dlg = dialog("添加设备", content, [
    btn("关闭", function () { if (dlg) dlg.close(); }, "secondary")
  ]);

  activate("pair");
  pairPanel.start();
  return dlg;
}

export function manageDevice(ctx, info) {
  if (!isAdmin(ctx)) return adminOnlyDialog("管理设备");
  if (!info || typeof info !== "object") {
    return messageDialog("管理设备", "设备信息无效。", "error");
  }

  let dlg = null;
  let manager = null;
  const content = h("div", { class: "stack" });

  const nameText = info.name !== null && info.name !== undefined && String(info.name) !== ""
    ? String(info.name)
    : "未命名设备";
  const kindText = info.kind === "agent"
    ? "客户端"
    : info.kind === "sftp"
      ? "SFTP"
      : info.kind === "local"
        ? "本机"
        : "设备";
  const online = !!info.online;

  content.append(h("div", { class: "row spread" },
    h("div", { class: "row" },
      h("strong", {}, nameText),
      h("span", { class: "badge" }, kindText)
    ),
    h("span", { class: "badge " + (online ? "online" : "offline") }, online ? "在线" : "离线")
  ));

  if (info.kind === "local") {
    const openLocalBtn = btn("管理本机存储", function () {
      if (dlg) dlg.close();
      localStoragePanel(ctx);
    }, "secondary", "drive");
    content.append(h("div", { class: "panel stack" },
      h("strong", {}, "本机存储"),
      h("div", { class: "muted" }, "管理 NAS 本机可选存储卷。"),
      h("div", { class: "actions" }, openLocalBtn)
    ));
  } else if (info.kind === "agent" && Array.isArray(info.disks) && info.disks.length > 0) {
    const idText = info.id !== null && info.id !== undefined ? String(info.id) : "";
    const path = "/api/devices/" + encodeURIComponent(idText) + "/disks";
    manager = createPoolManager(ctx, {
      getPath: path,
      postPath: path,
      title: "受管磁盘",
      online: info.online,
      fallbackOpenId: idText,
      onSuccess: async function (openId) {
        if (dlg) dlg.close();
        await refreshAndOpen(ctx, openId || idText || "");
      }
    });
    content.append(manager.element);
  } else {
    const hint = info.kind === "agent"
      ? "此客户端未上报受管磁盘，请在客户端本机选择磁盘。"
      : info.kind === "sftp"
        ? "访问权限取决于 SFTP 账号和连接配置。"
        : "请在目标主机本机选择磁盘。";
    content.append(h("div", { class: "notice" }, hint));
  }

  if (info.kind === "agent") {
    let busy = false;
    const explorer = h("input", { type: "checkbox", "aria-label": "允许这台客户端浏览所有已共享设备" });
    const transfer = h("input", { type: "checkbox", "aria-label": "客户端跨设备复制" });
    const error = h("div", { class: "error", role: "alert", hidden: true });

    function syncPermissions() {
      explorer.checked = info.explorer === true;
      transfer.checked = explorer.checked && info.transfer === true;
      explorer.disabled = busy;
      transfer.disabled = busy || !explorer.checked;
    }

    async function setPermission(key, enabled) {
      const copying = key === "transfer";
      if (busy || (copying && enabled && !info.explorer)) return syncPermissions();
      busy = true;
      syncPermissions();
      hideBox(error);
      try {
        if (enabled) {
          const confirmed = copying
            ? await ask("开启客户端跨设备复制",
              "开启后，“" + nameText + "”可以复制共享文件，也可发送本机文件到所有可写共享目录。接收端离线时，文件会暂存在中心。确认允许写入吗？",
              "允许复制", true)
            : await ask("开启浏览授权",
              "开启后，这台客户端可访问其他设备已共享的文件。跨设备复制需要单独授权。", "允许浏览");
          if (!confirmed) return;
        }
        if (!dlg.element.isConnected) return;
        requireAdmin(ctx);
        const admin = ctx.user;
        await api(copying ? "/api/explorer-transfer" : "/api/explorer", { id: info.id, enabled });
        if (ctx.user !== admin) return;
        info[key] = enabled;
        // Disabling browsing revokes copying on the server in the same change.
        if (!copying) info.transfer = false;
        toast((enabled ? "已开启" : "已关闭") + (copying ? "客户端跨设备复制" : "客户端浏览授权"));
        if (dlg.element.isConnected) await refreshAndOpen(ctx, String(info.id));
        else await ctx.reload();
        const latest = ctx.devices.find(device => String(device.id) === String(info.id));
        if (latest) {
          info.explorer = latest.explorer;
          info.transfer = latest.transfer;
        }
      } catch (err) {
        showBox(error, h("div", { class: "row spread" },
          h("span", { class: "grow" }, errText(err, "更新客户端授权失败，请重试")),
          btn("重试", () => setPermission(key, enabled), "secondary", "refresh")
        ));
      } finally {
        busy = false;
        syncPermissions();
      }
    }

    explorer.onchange = () => setPermission("explorer", explorer.checked);
    transfer.onchange = () => setPermission("transfer", transfer.checked);
    syncPermissions();
    content.append(h("div", { class: "panel stack client-access" },
      h("strong", {}, "客户端浏览"),
      h("label", { class: "check" }, explorer, h("span", {}, "允许这台客户端浏览所有已共享设备")),
      h("label", { class: "check" }, transfer, h("strong", {}, "客户端跨设备复制")),
      h("div", { class: "muted" }, "需先开启浏览。此授权允许复制共享文件和发送本机文件，目标限于可写共享目录。关闭浏览或复制会终止未完成的投递。"),
      error
    ));
  }

  if (info.kind === "agent" || info.kind === "sftp") {
    let removing = false;
    let confirmingRemove = false;
    let removeBtn = null;
    const removeError = h("div", { class: "error" });
    hideBox(removeError);

    const showRemoveError = function (msg) {
      showBox(removeError, h("div", { class: "row spread" },
        h("span", { class: "grow" }, msg),
        btn("重试", onRemove, "secondary", "refresh")
      ));
    };

    const onRemove = async function () {
      if (removing || confirmingRemove) return;
      confirmingRemove = true;
      if (removeBtn) removeBtn.disabled = true;

      const deviceName = info.name !== null && info.name !== undefined && String(info.name) !== ""
        ? String(info.name)
        : "该设备";
      let ok = false;
      try {
        ok = await ask(
          "断开设备",
          "确定要断开“" + deviceName + "”吗？断开后仅从控制端移除此设备，不会删除设备上的实体文件。",
          "断开设备",
          true
        );
      } catch (err) {
        confirmingRemove = false;
        if (removeBtn) removeBtn.disabled = false;
        showRemoveError(errText(err, "确认失败，请重试"));
        return;
      }

      confirmingRemove = false;
      if (!ok) {
        if (removeBtn) removeBtn.disabled = removing;
        return;
      }

      removing = true;
      if (removeBtn) removeBtn.disabled = true;
      hideBox(removeError);

      try {
        requireAdmin(ctx);
        await api("/api/connect/remove", { id: info.id });
        toast("设备已断开");
        if (dlg) dlg.close();
        await refreshAndOpen(ctx, "");
      } catch (err) {
        removing = false;
        if (removeBtn) removeBtn.disabled = false;
        showRemoveError(errText(err, "断开设备失败，请重试"));
      }
    };

    removeBtn = btn("断开设备", onRemove, "danger", "trash");
    content.append(h("div", { class: "panel stack" },
      h("strong", {}, "断开设备"),
      h("div", { class: "muted" }, "仅从控制端移除此设备，不会删除设备上的实体文件。"),
      removeError,
      h("div", { class: "actions" }, removeBtn)
    ));
  }

  dlg = dialog("管理设备", content, [
    btn("关闭", function () { if (dlg) dlg.close(); }, "secondary")
  ]);
  if (manager) manager.load();
  return dlg;
}

export function localStoragePanel(ctx) {
  if (!isAdmin(ctx)) return adminOnlyDialog("本机存储");

  let dlg = null;
  let localId = "";
  if (ctx && Array.isArray(ctx.devices)) {
    for (const d of ctx.devices) {
      if (d && d.kind === "local" && d.id !== undefined && d.id !== null) {
        localId = String(d.id);
        break;
      }
    }
  }

  const manager = createPoolManager(ctx, {
    getPath: "/api/local",
    postPath: "/api/local",
    title: "存储卷",
    fallbackOpenId: localId,
    onSuccess: async function (openId) {
      if (dlg) dlg.close();
      await refreshAndOpen(ctx, openId || localId || "");
    }
  });

  const content = h("div", { class: "stack" }, manager.element);
  dlg = dialog("本机存储", content, [
    btn("关闭", function () { if (dlg) dlg.close(); }, "secondary")
  ]);
  manager.load();
  return dlg;
}
