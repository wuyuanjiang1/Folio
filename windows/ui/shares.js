import {h, icon, btn, rpc, toast, confirm, bytes} from './core.js';

const STATUS_TEXT = {
  online: '在线',
  offline: '离线',
  paused: '已暂停',
  failed: '失败',
  connecting: '连接中'
};

const keyOf = (path, identity) =>
  `${String(path ?? '').trim().toLowerCase()}\u0000${String(identity ?? '').trim().toLowerCase()}`;

const baseName = path => {
  const parts = String(path ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '文件夹';
};

const errorText = error => error?.message || String(error || '操作失败');

export function mountShares(root, opts = {}) {
  let disposed = false;
  let busy = '';
  let refreshing = false;
  let pollInFlight = false;
  let loaded = false;
  let stateSeq = 0;
  let lastRefreshError = null;
  let transportError = '';
  let sharesKnown = false;
  let state = {
    paired: false,
    deviceNumber: '',
    address: '',
    message: '',
    writable: false,
    status: 'connecting'
  };

  const entries = [];
  const removedKeys = new Set();
  const pendingKeys = new Set();
  const offerPaths = new Set();
  const waits = new Set();
  let serverMap = new Map();

  const page = h('div', {class: 'shares-page'});
  const headActions = h('div', {class: 'actions'});
  const refreshBtn = btn('刷新', () => void refresh(), 'secondary', 'refresh');
  const addBtn = btn('添加文件夹', () => void pickFolder(), 'secondary', 'plus');
  headActions.append(refreshBtn, addBtn);

  const addressText = h('span', {class: 'truncate'});
  const deviceText = h('span', {class: 'small muted'});
  const pairPill = h('span', {class: 'pill warn'});
  const statusPill = h('span', {class: 'pill warn'});
  const connectionMessage = h('div', {class: 'small muted shares-message', 'aria-live': 'polite'});
  const pauseBtn = btn('暂停', () => {
    if (state.paired && state.status === 'paused') void applyShares(true);
    else void pauseSharing();
  }, 'secondary', 'pause');

  const codeInput = h('input', {
    class: 'pair-code',
    type: 'password',
    placeholder: '粘贴一次性配对码',
    autocomplete: 'off',
    'aria-label': '一次性配对码',
    onkeydown: event => {
      if (event.key === 'Enter') void pairOnly();
    }
  });
  codeInput.maxLength = 1024;
  codeInput.id = 'shares-pair-code';
  codeInput.spellcheck = false;

  const pairOnlyBtn = btn('仅配对', () => void pairOnly(), 'secondary', 'link');
  const importBtn = btn('导入配置', () => void importPairing(), 'secondary', 'link');
  const unpairedBox = h('div', {class: 'shares-unpaired'},
    h('div', {class: 'row wrap share-pair-row'},
      h('label', {class: 'small muted', for: 'shares-pair-code'}, '一次性配对码'),
      codeInput,
      pairOnlyBtn,
      importBtn
    ),
    h('div', {class: 'small muted shares-help'},
      '在网页「添加设备」获取配对码。仅配对不会开放本机文件，浏览其他设备需在网页单独授权。'
    )
  );
  codeInput.id = 'shares-pair-code';

  const connection = h('section', {class: 'panel shares-connection'},
    h('div', {class: 'row share-connection-row'},
      icon('server', 18),
      h('span', {class: 'small muted'}, '中心地址'),
      addressText,
      pairPill,
      statusPill,
      deviceText,
      h('span', {class: 'grow'}),
      pauseBtn
    ),
    connectionMessage,
    unpairedBox
  );

  const locationTitle = h('h2', null, '本机位置');
  const locationCount = h('span', {class: 'small muted'});
  const pendingNotice = h('div', {class: 'small shares-pending', 'aria-live': 'polite'});
  const rows = h('div', {class: 'share-list'});
  const locations = h('section', {class: 'panel shares-locations'},
    h('div', {class: 'row share-list-head'}, locationTitle, h('span', {class: 'grow'}), locationCount),
    pendingNotice,
    rows
  );

  const footerText = h('span', {class: 'grow truncate'});
  const dirtyPill = h('span', {class: 'pill'});
  const applyBtn = btn('应用更改', () => void applyShares(false), 'primary', 'check');
  const footer = h('footer', {class: 'panel shares-footer'},
    h('div', {class: 'row grow'},
      footerText,
      dirtyPill
    ),
    applyBtn
  );

  page.append(
    h('header', {class: 'page-head'}, h('h1', null, '磁盘共享'), headActions),
    connection,
    locations,
    footer
  );
  root.replaceChildren(page);

  function setButton(button, label, iconName) {
    button.replaceChildren(icon(iconName, 16), document.createTextNode(label));
  }

  function sleep(ms) {
    return new Promise(resolve => {
      const item = {
        id: setTimeout(() => {
          waits.delete(item);
          resolve();
        }, ms),
        resolve
      };
      waits.add(item);
    });
  }

  function updateServerMap(shares) {
    if (shares === null) shares = [];
    if (!Array.isArray(shares)) return;
    serverMap = new Map();
    for (const share of shares) {
      const path = share?.Path;
      if (path == null) continue;
      serverMap.set(keyOf(path, share?.Identity), {
        Path: path,
        Label: share?.Label,
        Identity: share?.Identity,
        Write: !!share?.Write
      });
    }
    sharesKnown = true;
  }

  function applyConnection(data) {
    state = {
      paired: !!data?.paired,
      deviceNumber: data?.deviceNumber ?? '',
      address: data?.address ?? '',
      message: data?.message ?? '',
      writable: !!data?.writable,
      status: STATUS_TEXT[data?.status] ? data.status : 'offline'
    };
    updateServerMap(data?.shares);
    window.dispatchEvent(new CustomEvent('local-state',{detail:data}));
  }

  function uniqueLabel(base, key) {
    const original = String(base || '文件夹');
    const used = new Set(
      entries.filter(entry => entry.key !== key)
        .map(entry => entry.label.trim().toLowerCase())
    );
    if (!used.has(original.trim().toLowerCase())) return original;
    for (let index = 2; ; index += 1) {
      const candidate = `${original} (${index})`;
      if (!used.has(candidate.trim().toLowerCase())) return candidate;
    }
  }

  function addDisk(disk, pending = false) {
    const path = disk?.Path;
    if (path == null || String(path).trim() === '') throw new Error('位置路径无效');
    const identity = disk?.Identity ?? null;
    const key = keyOf(path, identity);
    let entry = entries.find(item => item.key === key);
    const kind = ['drive', 'usb', 'folder'].includes(disk?.Kind) ? disk.Kind : 'folder';

    if (!entry) {
      const base = disk?.Label || (kind === 'folder' ? baseName(path) : path);
      entry = {
        key,
        path,
        identity,
        label: kind === 'folder' ? uniqueLabel(base, key) : String(base),
        kind,
        total: disk?.Total ?? null,
        free: disk?.Free ?? null,
        system: !!disk?.System,
        enabled: false,
        write: false,
        missing: false
      };
      entries.push(entry);
    } else {
      entry.path = path;
      entry.identity = identity;
      entry.kind = kind;
      entry.total = disk?.Total ?? null;
      entry.free = disk?.Free ?? null;
      entry.system = !!disk?.System;
      entry.missing = false;
    }

    removedKeys.delete(key);
    if (pending) pendingKeys.add(key);
    return entry;
  }

  function reconcile(data) {
    const disks = Array.isArray(data?.disks) ? data.disks : null;
    const shares = Array.isArray(data?.shares) ? data.shares : [];
    const diskMap = new Map();

    for (const share of shares) {
      if (share?.Path == null) continue;
      const key = keyOf(share.Path, share?.Identity);
      let entry = entries.find(item => item.key === key);
      if (!entry) {
        entry = {
          key,
          path: share.Path,
          identity: share?.Identity ?? null,
          label: String(share?.Label ?? share.Path),
          kind: 'missing',
          total: null,
          free: null,
          system: false,
          enabled: true,
          write: !!share?.Write,
          missing: true
        };
        entries.push(entry);
      }
      if (share?.Label != null) entry.label = String(share.Label);
      entry.path = share.Path;
      entry.identity = share?.Identity ?? null;
      removedKeys.delete(key);
    }

    if (disks) {
      for (const disk of disks) {
        if (disk?.Path == null) continue;
        const key = keyOf(disk.Path, disk?.Identity);
        diskMap.set(key, disk);
        if (!entries.some(item => item.key === key) && !removedKeys.has(key)) addDisk(disk);
      }

      for (const entry of entries) {
        const disk = diskMap.get(entry.key);
        if (!disk) {
          entry.missing = true;
          entry.total = null;
          entry.free = null;
          continue;
        }
        entry.path = disk.Path;
        entry.identity = disk?.Identity ?? null;
        entry.kind = ['drive', 'usb', 'folder'].includes(disk?.Kind) ? disk.Kind : 'folder';
        entry.total = disk?.Total ?? null;
        entry.free = disk?.Free ?? null;
        entry.system = !!disk?.System;
        entry.missing = false;
      }
    }
  }

  function selectedEntries() {
    return entries.filter(entry => entry.enabled);
  }

  function sharesPayload() {
    return selectedEntries().map(entry => ({
      Path: entry.path,
      Label: entry.label,
      Identity: entry.identity,
      Write: !!entry.write
    }));
  }

  function isDirty() {
    if (!sharesKnown) return false;
    const selected = selectedEntries();
    if (selected.length !== serverMap.size) return true;
    return selected.some(entry => {
      const server = serverMap.get(entry.key);
      return !server || !!server.Write !== !!entry.write ||
        server.Path !== entry.path || server.Identity !== entry.identity;
    });
  }

  function statusClass(status) {
    return status === 'online' ? 'good' : 'warn';
  }

  function renderConnection() {
    const locked = !!busy || refreshing;
    const address = String(state.address || '').trim();
    const number = String(state.deviceNumber ?? '').trim();
    const tail = number.length > 6 ? number.slice(-6) : number;

    addressText.textContent = address || '未配置';
    addressText.title = address;
    deviceText.hidden = !state.paired;
    statusPill.hidden = !state.paired || (state.status === 'paused' && !serverMap.size);
    deviceText.textContent = `设备尾号 ${tail || '—'}`;
    pairPill.textContent = state.paired ? '已配对' : '未配对';
    pairPill.className = `pill ${state.paired ? 'good' : 'warn'}`;
    statusPill.textContent = STATUS_TEXT[state.status] || state.status;
    statusPill.className = `pill ${statusClass(state.status)}`;

    const message = [state.message, transportError].filter(Boolean).join(' · ');
    connectionMessage.textContent = message;
    connectionMessage.hidden = !message;

    unpairedBox.hidden = state.paired;
    pauseBtn.hidden = !state.paired || !serverMap.size;
    setButton(
      pauseBtn,
      state.status === 'paused' ? '恢复' : '暂停',
      state.status === 'paused' ? 'play' : 'pause'
    );
    pauseBtn.disabled = locked || state.status === 'connecting';

    codeInput.disabled = locked || !loaded;
    pairOnlyBtn.disabled = locked || !loaded;
    importBtn.disabled = locked || !loaded;
  }

  function draftBadge(entry) {
    const server = serverMap.get(entry.key);
    if (!sharesKnown) return null;
    if (!server && entry.enabled) return ['待添加', 'warn'];
    if (server && !entry.enabled) return ['待移除', 'warn'];
    if (server && !!server.Write !== !!entry.write) return ['权限待更改', 'warn'];
    if (server) return ['已共享', 'good'];
    return null;
  }

  function removeEntry(entry) {
    if (busy || entry.enabled) return;
    if (serverMap.has(entry.key)) {
      toast('该位置仍在共享，请先取消勾选并应用更改', 'info');
      return;
    }
    const index = entries.indexOf(entry);
    if (index >= 0) entries.splice(index, 1);
    removedKeys.add(entry.key);
    pendingKeys.delete(entry.key);
    renderAll();
  }

  function renderRows() {
    const locked = !!busy || refreshing;
    locationCount.textContent = loaded ? `${entries.length} 项` : '正在读取…';

    const pendingNames = entries
      .filter(entry => pendingKeys.has(entry.key))
      .map(entry => entry.label);
    pendingNotice.hidden = !pendingNames.length;
    pendingNotice.textContent = pendingNames.length
      ? `待确认：${pendingNames.join('、')}。默认未开启且未保存。勾选并应用更改后才会共享。`
      : '';

    if (!entries.length) {
      rows.replaceChildren(
        h('div', {class: 'empty small muted'},
          loaded ? '暂无本地位置，可添加文件夹。' : '正在读取本地位置…'
        )
      );
      return;
    }

    rows.replaceChildren(...entries.map(entry => {
      const total = Number(entry.total);
      const free = Number(entry.free);
      const hasCapacity = Number.isFinite(total) && total > 0;
      const safeFree = Number.isFinite(free) ? Math.min(Math.max(free, 0), total) : 0;
      const badges = [];
      const badge = draftBadge(entry);

      if (entry.system) badges.push(h('span', {class: 'pill warn'}, '系统盘'));
      if (entry.missing) badges.push(h('span', {class: 'pill warn'}, '不可用'));
      if (pendingKeys.has(entry.key)) badges.push(h('span', {class: 'pill warn'}, '待确认'));
      if (badge) badges.push(h('span', {class: `pill ${badge[1]}`}, badge[0]));

      const mode = h('select', {
        class: 'share-mode',
        disabled: locked,
        'aria-label': `${entry.label} 访问权限`,
        onchange: event => {
          entry.write = event.currentTarget.value === 'write';
          renderFooter();
          renderRows();
        }
      },
        h('option', {value: 'read'}, '只读'),
        h('option', {value: 'write'}, '读写')
      );
      mode.value = entry.write ? 'write' : 'read';

      const toggle = h('input', {
        type: 'checkbox',
        disabled: locked,
        'aria-label': `启用 ${entry.label}`,
        onchange: event => {
          entry.enabled = event.currentTarget.checked;
          renderFooter();
          renderRows();
        }
      });
      toggle.checked = entry.enabled;

      const controls = [
        mode,
        h('div', {class: 'row share-enable'},
          h('label', {class: 'switch', title: '启用共享'}, toggle, h('span')),
          h('span', {class: 'small'}, '启用')
        )
      ];

      if (!entry.enabled && (entry.kind === 'folder' || entry.missing)) {
        const deleteBtn = btn('', () => removeEntry(entry), 'icon', 'trash');
        deleteBtn.title = serverMap.has(entry.key)
          ? '请先取消共享并应用更改'
          : '从列表移除';
        deleteBtn.setAttribute('aria-label', `移除 ${entry.label}`);
        deleteBtn.disabled = locked;
        controls.push(deleteBtn);
      }

      const capacity = h('div', {class: 'share-capacity'});
      if (entry.missing) {
        capacity.append(h('span', {class: 'small muted'}, '位置不可用'));
      } else if (hasCapacity) {
        const bar = h('progress', {
          class: 'capacity-bar',
          'aria-label': `已用 ${bytes(total - safeFree)}，可用 ${bytes(safeFree)}`
        });
        bar.max = total;
        bar.value = total - safeFree;
        capacity.append(
          h('span', {class: 'small muted'},
            `可用 ${bytes(safeFree)} / 总量 ${bytes(total)}`
          ),
          bar
        );
      } else {
        capacity.append(h('span', {class: 'small muted'}, '容量未知'));
      }

      return h('div', {
        class: `share-row${entry.enabled ? '' : ' is-off'}${entry.missing ? ' is-missing' : ''}${entry.system ? ' is-system' : ''}`
      },
        h('div', {class: 'share-kind'}, icon(
          entry.missing ? 'alert' : entry.kind === 'usb' ? 'usb' : entry.kind === 'drive' ? 'drive' : 'folder',
          20
        )),
        h('div', {class: 'grow share-main'},
          h('div', {class: 'row share-name'},
            h('strong', {class: 'truncate', title: entry.label}, entry.label),
            badges
          ),
          h('div', {class: 'small muted truncate share-path', title: entry.path}, entry.path),
          capacity
        ),
        h('div', {class: 'row share-controls'}, controls)
      );
    }));
  }

  function renderFooter() {
    const selected = selectedEntries();
    const writable = selected.filter(entry => entry.write).length;
    const locked = !!busy || refreshing || !loaded;
    const serverText = !state.paired ? '勾选后才会共享' : state.status==='paused' ? (serverMap.size?'共享已暂停':'本机未共享') : state.status==='online' ? '已共享 '+serverMap.size+' 项' : '等待连接';

    footerText.textContent =
      `已选择 ${selected.length} 项${writable ? `，其中 ${writable} 项可写` : ''} · ${serverText}`;
    footerText.title = footerText.textContent;

    const dirty = isDirty();
    dirtyPill.hidden = !dirty || !state.paired;
    dirtyPill.textContent = dirty ? '未应用' : '已保存';
    dirtyPill.className = `pill ${dirty ? 'warn' : 'good'}`;

    setButton(
      applyBtn,
      state.paired ? '应用更改' : '配对并共享',
      state.paired ? 'check' : 'link'
    );
    applyBtn.disabled = locked || state.status === 'connecting' || (state.paired && !dirty && state.status !== 'failed') || (!state.paired && selected.length === 0);
    applyBtn.setAttribute('aria-busy', busy === 'apply' ? 'true' : 'false');

    refreshBtn.disabled = !!busy || refreshing;
    addBtn.disabled = !!busy || refreshing;
    page.setAttribute('aria-busy', busy || refreshing ? 'true' : 'false');
  }

  function renderAll() {
    if (disposed) return;
    renderConnection();
    renderRows();
    renderFooter();
  }

  async function run(name, task) {
    if (busy || disposed) return;
    busy = name;
    renderAll();
    try {
      await task();
    } catch (error) {
      if (!disposed) toast(errorText(error), 'error');
    } finally {
      if (!disposed) {
        busy = '';
        renderAll();
      }
    }
  }

  async function loadFull() {
    if (refreshing || disposed) return false;
    refreshing = true;
    lastRefreshError = null;
    renderAll();
    const seq = ++stateSeq;
    try {
      const data = await rpc('state', {Code: 'refresh'});
      if (disposed || seq !== stateSeq) return false;
      transportError = '';
      applyConnection(data);
      reconcile(data);
      loaded = true;
      return true;
    } catch (error) {
      if (!disposed && seq === stateSeq) lastRefreshError = error;
      return false;
    } finally {
      refreshing = false;
      renderAll();
    }
  }

  async function refresh() {
    if (busy || refreshing || disposed) return;
    const ok = await loadFull();
    if (!ok && !disposed && lastRefreshError) toast(errorText(lastRefreshError), 'error');
  }

  async function readState() {
    const seq = ++stateSeq;
    const data = await rpc('state');
    if (disposed || seq !== stateSeq) return null;
    transportError = '';
    applyConnection(data);
    renderConnection();
    renderFooter();
    return data;
  }

  async function poll() {
    if (disposed || busy || refreshing || pollInFlight) return;
    pollInFlight = true;
    const seq = ++stateSeq;
    try {
      const data = await rpc('state');
      if (disposed || seq !== stateSeq) return;
      transportError = '';
      applyConnection(data);
      renderConnection();
      renderFooter();
    } catch (error) {
      if (!disposed && seq === stateSeq) {
        transportError = `状态更新失败：${errorText(error)}`;
        renderConnection();
      }
    } finally {
      pollInFlight = false;
    }
  }

  async function waitForPair() {
    const started = Date.now();
    let offlineCount = 0;
    while (!disposed && Date.now() - started < 30000) {
      let current;
      try {
        current = await readState();
      } catch (error) {
        throw new Error(`无法确认配对结果：${errorText(error)}`);
      }
      if (disposed) return null;
      if (current) {
        if (current.paired && current.status !== 'connecting') return current;
        if (!current.paired && current.status === 'failed') {
          throw new Error(current.message || '配对失败');
        }
        if (!current.paired && current.status === 'offline') {
          offlineCount += 1;
          if (offlineCount >= 3) {
            throw new Error(current.message || '配对未完成，请检查中心地址和网页端授权');
          }
        } else {
          offlineCount = 0;
        }
      }
      await sleep(900);
    }
    if (disposed) return null;
    throw new Error('等待配对结果超时，请检查中心地址和网页端授权后重试');
  }

  function requireCode() {
    const code = codeInput.value.trim();
    if (!code) {
      toast('请输入一次性配对码', 'error');
      codeInput.focus();
      return null;
    }
    return code;
  }

  function setServerFromPayload(shares) {
    serverMap = new Map();
    for (const share of shares) {
      serverMap.set(keyOf(share.Path, share.Identity), {
        Path: share.Path,
        Label: share.Label,
        Identity: share.Identity,
        Write: !!share.Write
      });
    }
    sharesKnown = true;
  }

  async function refreshAfterOperation(successText) {
    const ok = await loadFull();
    if (!ok && !disposed && lastRefreshError) {
      toast(`${successText}，但位置列表刷新失败`, 'info');
      return;
    }
    if (disposed) return;
    const kind = state.status === 'online' ? 'success' : state.status === 'failed' ? 'error' : 'info';
    toast(successText + (state.message ? '。'+state.message : ''),kind);
  }

  async function applyShares(resume) {
    await run('apply', async () => {
      const selected = selectedEntries();
      const serverCount = serverMap.size;
      const code = state.paired ? null : requireCode();
      if (!state.paired && !code) return;

      if (!selected.length) {
        if (sharesKnown && !serverCount) {
          toast('请先选择位置，或点击“仅配对”', 'info');
          return;
        }
        const confirmed = await confirm(
          '清空共享',
          '当前没有勾选任何位置。应用后，本机将停止共享所有已共享位置。',
          '清空共享',
          true
        );
        if (!confirmed) return;
      }

      const newlyWritable = selected.filter(entry =>
        entry.write && (!sharesKnown || !serverMap.get(entry.key)?.Write)
      );
      if (newlyWritable.length) {
        const names = newlyWritable.slice(0, 6).map(entry => entry.label).join('、');
        const more = newlyWritable.length > 6 ? `等 ${newlyWritable.length} 项` : '';
        const confirmed = await confirm(
          '开放写入',
          `中心将能修改和删除这些位置中的普通文件，包括 ${names}${more ? `（${more}）` : ''}。`,
          '允许写入',
          true
        );
        if (!confirmed) return;
      }

      const systemWritable = selected.filter(entry => entry.system && entry.write);
      if (systemWritable.length) {
        const names = systemWritable.map(entry => entry.label).join('、');
        const confirmed = await confirm(
          '允许写入系统盘中的普通文件？',
          `允许中心修改或删除 ${names} 盘中可访问的普通文件。系统目录和受保护文件仍会被排除。`,
          '允许系统盘写入',
          true
        );
        if (!confirmed) return;
      }

      const pairedNow = state.paired;
      let currentCode = null;
      if (!pairedNow) {
        currentCode = requireCode();
        if (!currentCode) return;
      }

      const shares = sharesPayload();
      const payload = {
        Shares: shares,
        ConfirmSystemWrite: systemWritable.length > 0
      };
      if (!pairedNow) payload.Code = currentCode;

      const submitted = await rpc('apply', payload);
      if (!submitted) throw new Error('共享更改未提交');

      if (!pairedNow) {
        const paired = await waitForPair();
        if (!paired) return;
      }

      setServerFromPayload(shares);
      pendingKeys.clear();
      await refreshAfterOperation(resume ? '共享已恢复' : '共享更改已提交');
    });
  }

  async function pauseSharing() {
    await run('pause', async () => {
      if (!state.paired) return;
      const submitted = await rpc('pause');
      if (!submitted) throw new Error('暂停请求未提交');
      try {
        await readState();
      } catch (error) {
        if (!disposed) toast(`暂停请求已提交，但状态刷新失败：${errorText(error)}`, 'info');
        return;
      }
      if (!disposed) toast('共享已暂停，已选择的位置和权限均保留', 'success');
    });
  }

  async function pairOnly() {
    await run('pair', async () => {
      if (state.paired) return;
      const code = requireCode();
      if (!code) return;
      const submitted = await rpc('pairOnly', {Code: code});
      if (!submitted) throw new Error('配对请求未提交');
      const paired = await waitForPair();
      if (!paired) return;
      codeInput.value = '';
      await refreshAfterOperation('配对成功，尚未共享任何位置');
    });
  }

  async function importPairing() {
    await run('import', async () => {
      if (state.paired) return;
      const imported = await rpc('import');
      if (!imported) {
        toast('未找到可导入的配对配置', 'info');
        return;
      }
      const paired = await waitForPair();
      if (!paired) return;
      codeInput.value = '';
      await refreshAfterOperation('配对配置已导入，尚未共享任何位置');
    });
  }

  async function pickFolder() {
    await run('pick', async () => {
      const disk = await rpc('pick');
      if (!disk) return;
      addDisk(disk);
      renderAll();
      toast('文件夹已添加但尚未开启。勾选并应用更改后才会共享', 'info');
    });
  }

  function offerPath(detail) {
    if (typeof detail === 'string') return detail;
    return detail?.Path ?? detail?.path ?? '';
  }

  async function addOffer(detail) {
    const path = String(offerPath(detail) || '').trim();
    if (!path) {
      toast('待添加文件夹路径无效', 'error');
      return;
    }
    const normalized = path.toLowerCase();
    if (offerPaths.has(normalized)) return;
    offerPaths.add(normalized);
    try {
      const disk = await rpc('offer', {Path: path});
      if (disposed) return;
      addDisk(disk, true);
      renderAll();
      toast('已加入待选，默认未开启且未保存。确认后勾选并应用更改才会共享', 'info');
    } catch (error) {
      if (!disposed) toast(errorText(error), 'error');
    } finally {
      offerPaths.delete(normalized);
    }
  }

  const onOfferFolder = event => void addOffer(event?.detail);
  window.addEventListener('offer-folder', onOfferFolder);

  renderAll();
  void refresh();
  if (opts.folder) void addOffer(opts.folder);

  const timer = setInterval(() => void poll(), 2500);

  return () => {
    disposed = true;
    clearInterval(timer);
    window.removeEventListener('offer-folder', onOfferFolder);
    for (const item of waits) {
      clearTimeout(item.id);
      item.resolve();
    }
    waits.clear();
  };
}
