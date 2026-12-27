// Offline, interactive mock of the Folio 书匣 Windows Tauri IPC boundary.
// Pure JS IIFE: no Node, no imports, no eval, no filesystem/network/device access.
// Usage:
//   - Playwright: page.addInitScript({ path: 'windows/tests/browser-fixture.js' })
//     then open windows/ui/index.html (file:// works in Chromium with
//     --allow-file-access-from-files, or via any static file server).
//   - WebView / offline preview: inject this script before app.js runs, or open
//     index.html?fixture=... only when the host injects it first.
// Query params:
//   ?state=unpaired|denied|empty|offline|failed|error|nowinfsp (also: partial, large)
//   ?page=files|search|saved|recent|transfers|shares|settings   initial page
//   ?transfer=denied              retain browsing but deny cross-device copy
//   ?folder=<windows path>        candidate folder to offer on the shares page
(() => {
  'use strict';
  if (typeof window === 'undefined' || window.__ISLET_FIXTURE_INSTALLED__) return;
  window.__ISLET_FIXTURE_INSTALLED__ = true;

  const params = new URLSearchParams(window.location.search || '');
  const mode = params.get('state') || '';
  const supportedModes = new Set([
    '', 'unpaired', 'denied', 'empty', 'offline', 'failed', 'error', 'nowinfsp', 'partial', 'large'
  ]);
  if (!supportedModes.has(mode)) {
    // Unknown state names behave as the normal online paired fixture.
  }

  const clone = (value) => {
    if (value === undefined) return undefined;
    if (typeof structuredClone === 'function') {
      try { return structuredClone(value); } catch (_) { /* fall through */ }
    }
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  };

  const TB = 2 ** 40;
  const GB = 2 ** 30;
  const MB = 2 ** 20;
  const modified = Date.parse('2026-12-22T08:30:00Z') / 1000;

  const dir = (Name, tb, used) => ({
    Name,
    Dir: true,
    Size: 0,
    Modified: tb ? 1 : modified,
    Capacity: (tb || 0) * TB,
    Free: tb ? Math.round(tb * TB * (1 - used / 100)) : 0
  });
  const file = (Name, Size, days) => ({
    Name,
    Dir: false,
    Size,
    Modified: modified - days * 86400,
    Capacity: 0,
    Free: 0
  });

  const text = '书匣 · 文件预览\n\n这是隔离环境中的示例文档。\n<示例标签> 应当以纯文本显示。';
  const textBytes = new TextEncoder().encode(text).length;

  // Device names follow the Windows task fixture; child volumes use NAS share
  // names for the NAS and Windows drive-letter labels for Windows machines.
  const devices = [
    dir('家庭 NAS', 8, 64),
    dir('MacBook Pro', 1, 42),
    dir('工作电脑 (本机)', 2, 68)
  ];
  const volumes = [
    [dir('影音库', 6, 70), dir('家庭相册', 2, 46)],
    [dir('Macintosh HD', 1, 42)],
    [dir('C', 1, 58), dir('D', 2, 74)]
  ];
  const files = [
    dir('旅行照片'),
    dir('设计素材'),
    dir('工作文档'),
    file('说明.txt', textBytes, 1),
    file('海岸日落.png', 3512890, 2),
    file('旅行纪录片.mp4', 1280 * MB, 3),
    file('项目手册.pdf', 7085239, 4),
    file('归档备份.zip', 126 * MB, 5)
  ];

  if (mode === 'large') {
    for (let i = 1; i <= 205; i++) files.push(file('批量样例 ' + i + '.txt', textBytes, 1));
  }
  const tree = new Map([['', mode === 'empty' ? [] : devices]]);
  devices.forEach(({ Name }, i) => {
    tree.set(Name, volumes[i]);
    for (const volume of volumes[i]) {
      const base = Name + '/' + volume.Name;
      tree.set(base, files);
      for (const item of files.filter(f => f.Dir)) {
        tree.set(base + '/' + item.Name, files.filter(f => !f.Dir));
      }
    }
  });

  // Local Windows disks, matching Go platform_windows.go shapes:
  // Label is the bare drive letter ("C"), Path is "C:\", Kind drive|usb|folder.
  const localDisks = [
    {
      Label: 'C', Path: 'C:\\', Identity: '\\\\?\\Volume{demo-system}\\-3c19a4f2',
      Kind: 'drive', System: true, Total: TB, Free: Math.round(TB * 0.42)
    },
    {
      Label: 'D', Path: 'D:\\', Identity: '\\\\?\\Volume{demo-data}\\-7b42c881',
      Kind: 'drive', System: false, Total: 2 * TB, Free: Math.round(2 * TB * 0.36)
    },
    {
      Label: 'U', Path: 'E:\\', Identity: '\\\\?\\Volume{demo-usb}\\-19f0e6aa',
      Kind: 'usb', System: false, Total: 128 * GB, Free: Math.round(86 * GB)
    }
  ];
  const customFolder = (p, label, total, free, sys) => ({
    Path: p,
    Label: label || String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '文件夹',
    Identity: (sys ? localDisks[0] : localDisks[1]).Identity,
    Kind: 'folder',
    Total: total || 2 * TB,
    Free: free == null ? Math.round(1.3 * TB) : free,
    System: !!sys
  });

  const pickFolderCandidate = customFolder('D:\\共享文件夹\\旅行照片', '旅行照片');
  const defaultShareDisk = customFolder('D:\\共享资料', '共享资料', 2 * TB, Math.round(1.36 * TB));
  const extraDisks = () => [defaultShareDisk, customFolder('D:\\共享文件夹\\旅行照片', '旅行照片')];

  let paired = mode !== 'unpaired';
  let granted = paired && mode !== 'denied';
  let transferGranted = params.get('transfer') !== 'denied';
  let status = !paired
    ? 'paused'
    : mode === 'offline'
      ? 'offline'
      : mode === 'failed'
        ? 'failed'
        : 'online';
  let message = status === 'failed'
    ? '配对失败。请检查中心机地址、配对码有效期和配置目录写权限。'
    : status === 'offline'
      ? '连接已断开，正在自动重试。'
      : '';
  const address = 'center.example.test:16213';
  const deviceNumber = '752164';
  let shares = paired
    ? [{ Path: defaultShareDisk.Path, Label: defaultShareDisk.Label, Identity: defaultShareDisk.Identity, Write: false }]
    : [];
  const writableLink = true;

  // Drive mount (WinFsp) simulation, matching explorer_windows.go.
  const occupiedLetters = new Set(['C', 'D', 'E']);
  const noWinFsp = mode === 'nowinfsp';
  let explorerEnabled = paired && !noWinFsp;
  let explorerLetterPref = '';
  let explorerMounted = explorerEnabled ? 'W' : '';
  let explorerStatus = !explorerEnabled
    ? 'disabled'
    : !granted || mode === 'denied'
      ? 'denied'
      : mode === 'offline' || mode === 'failed'
        ? 'offline'
        : 'mounted';
  let explorerMessage = explorerStatus === 'denied'
    ? '请在网页「设备文件」中选中这台电脑，开启「浏览授权」。授权后会自动连接。'
    : explorerStatus === 'offline'
      ? '暂时无法连接中心服务器，将自动重试。'
      : '';
  let explorerDevices = explorerStatus === 'mounted' ? (mode === 'empty' ? 0 : devices.length) : 0;
  let lastOpenedExplorer = '';

  let prefs = { startup: false, menu: false };
  let pendingTarget = null;
  const initialPage = params.get('page');
  if (['files', 'search', 'saved', 'recent', 'transfers', 'shares', 'settings'].includes(initialPage)) {
    pendingTarget = { page: initialPage, folder: params.get('folder') || null };
  }
  const initialFolder = params.get('folder');
  if (initialFolder && !pendingTarget) {
    pendingTarget = { page: 'shares', folder: initialFolder };
  }

  let counter = 0;
  let download = null;
  let downloadStart = 0;
  let cancelNextSaveFlag = false;
  let cancelNextPickFlag = false;
  const savedNames = new Set();
  const jobs = new Map();
  const listeners = new Map(); // event -> Set<fn>
  const internalListeners = new Map(); // eventId -> { event, handlerKey }

  const uid = (prefix) => prefix + '-' + (++counter).toString(16).padStart(8, '0') + '-' + Date.now().toString(16).slice(-4);
  const hexId = () => {
    counter += 1;
    let s = counter.toString(16).padStart(16, '0') + Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
    return s.slice(0, 32);
  };

  function previewImage() {
    try {
      const c = document.createElement('canvas');
      c.width = 720;
      c.height = 450;
      const ctx = c.getContext('2d');
      if (!ctx) return fallbackPng;
      const sky = ctx.createLinearGradient(0, 0, 0, 290);
      sky.addColorStop(0, '#6675b7');
      sky.addColorStop(1, '#ffbd84');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, 720, 290);
      ctx.fillStyle = '#ffeba9';
      ctx.beginPath();
      ctx.arc(480, 240, 70, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#447493';
      ctx.fillRect(0, 290, 720, 160);
      ctx.fillStyle = '#25486a';
      ctx.beginPath();
      ctx.moveTo(0, 190);
      ctx.lineTo(360, 335);
      ctx.lineTo(0, 440);
      ctx.fill();
      return c.toDataURL('image/png').split(',')[1];
    } catch (_) {
      return fallbackPng;
    }
  }
  // 1x1 PNG fallback if canvas is unavailable.
  const fallbackPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  let cachedImage = null;
  function imageBody() {
    if (!cachedImage) cachedImage = previewImage();
    return cachedImage;
  }

  const deniedMessage = '请在网页「设备文件」中选中这台电脑，点「浏览授权」，确认后刷新。';
  const directoryError = '目录暂时不可用，请检查中心连接、授权状态和共享位置。';
  const offlineMessage = '无法连接中心服务器，请检查网络和配对状态。';

  function findLocalDisk(p) {
    const norm = String(p || '').replace(/\//g, '\\').toLowerCase();
    for (const d of localDisks) {
      const dp = d.Path.toLowerCase();
      if (norm === dp || (dp.endsWith('\\') && norm === dp.slice(0, -1))) return d;
    }
    return null;
  }

  function normalizeWindowsPath(p) {
    return String(p || '').replace(/\//g, '\\').replace(/\\+/g, '\\');
  }

  function diskLabelFromPath(p) {
    const clean = String(p).replace(/[\\/]+$/, '');
    const base = clean.split(/[\\/]/).pop() || '';
    return base;
  }

  function makeDiskFromPath(p) {
    const ld = findLocalDisk(p);
    if (ld) return clone(ld);
    const norm = normalizeWindowsPath(p);
    const drive = norm.slice(0, 2).toUpperCase();
    const known = localDisks.find(d => d.Path.slice(0, 2).toUpperCase() === drive);
    return {
      Path: norm,
      Label: diskLabelFromPath(norm) || '文件夹',
      Identity: (known || localDisks[0]).Identity,
      Kind: 'folder',
      Total: known ? known.Total : 2 * TB,
      Free: known ? known.Free : Math.round(1.3 * TB),
      System: false
    };
  }

  function validateShares(vs) {
    if (!Array.isArray(vs)) throw new Error('无效操作。');
    if (vs.length > 40) throw new Error('一次最多选择 40 个位置。');
    const labels = new Set();
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i] || {};
      const p = normalizeWindowsPath(v.Path);
      const label = String(v.Label || '');
      if (!/^[A-Za-z]:\\.+/.test(p) && !/^[A-Za-z]:\\$/.test(p)) {
        throw new Error('系统和受保护目录不能共享，请选择普通资料文件夹。');
      }
      const root = p.length === 3 && p[1] === ':';
      if (/^(C:\\(Windows|Program Files|Program Files \(x86\)|ProgramData)|C:\\Users\\[^\\]+\\AppData)(\\|$)/i.test(p)) {
        throw new Error('不能直接共享程序目录、配置目录或系统受保护目录。');
      }
      if (!label || /[\\/:：]/.test(label) || label.startsWith('.') || label.trim() !== label) {
        throw new Error('请检查共享位置和名称。');
      }
      labels.add(label.toLowerCase());
      for (let j = 0; j < i; j++) {
        const prev = vs[j] || {};
        const pp = normalizeWindowsPath(prev.Path).toLowerCase();
        const pl = String(prev.Label || '').toLowerCase();
        if (label.toLowerCase() === pl || p.toLowerCase() === pp ||
            (pp.endsWith('\\') ? p.toLowerCase().startsWith(pp) : p.toLowerCase().startsWith(pp + '\\')) ||
            (p.toLowerCase().endsWith('\\') ? pp.startsWith(p.toLowerCase()) : pp.startsWith(p.toLowerCase() + '\\'))) {
          throw new Error('共享位置重叠或名称重复，请只保留其中一个。');
        }
      }
      void root;
    }
  }

  function computeExplorerView() {
    if (noWinFsp) {
      return { Status: 'unsupported', Enabled: false, Installed: false, Paired: paired, Letter: explorerLetterPref, Mounted: '', Message: '', Devices: 0 };
    }
    const installed = true;
    let st = explorerStatus;
    let mounted = explorerMounted;
    let msg = explorerMessage;
    let count = explorerDevices;

    if (explorerEnabled) {
      if (!paired || !granted) {
        st = 'denied';
        mounted = '';
        msg = paired
          ? '请在网页「设备文件」中选中这台电脑，开启「浏览授权」。授权后会自动连接。'
          : '请先在「磁盘共享」中配对中心服务器。';
        count = 0;
      } else if (mode === 'offline' || mode === 'failed' || status === 'offline' || status === 'failed') {
        if (st === 'mounted' || st === 'connecting') {
          st = 'offline';
          mounted = '';
          msg = '暂时无法连接中心服务器，将自动重试。';
          count = 0;
        }
      }
    }
    if (st !== 'mounted') {
      mounted = '';
      if (st !== 'connecting' && st !== 'busy') count = 0;
    }
    return {
      Enabled: explorerEnabled,
      Paired: paired,
      Installed: installed,
      Letter: explorerLetterPref,
      Mounted: mounted,
      Status: st,
      Message: msg,
      Devices: count
    };
  }

  function syncExplorerAfterLinkChange() {
    if (noWinFsp || !explorerEnabled) return;
    if (!paired || !granted) {
      explorerStatus = 'denied';
      explorerMounted = '';
      explorerDevices = 0;
      explorerMessage = paired
        ? '请在网页「设备文件」中选中这台电脑，开启「浏览授权」。授权后会自动连接。'
        : '';
    } else if (mode === 'offline' || mode === 'failed') {
      explorerStatus = 'offline';
      explorerMounted = '';
      explorerDevices = 0;
      explorerMessage = '暂时无法连接中心服务器，将自动重试。';
    } else {
      explorerStatus = 'mounted';
      explorerMounted = explorerLetterPref || explorerMounted || 'W';
      explorerDevices = mode === 'empty' ? 0 : devices.length;
      explorerMessage = '';
    }
  }

  let statusTimer = null;
  function transientStatus(targetStatus, ms, nextStatus) {
    if (statusTimer) clearTimeout(statusTimer);
    status = targetStatus;
    message = '';
    statusTimer = setTimeout(() => {
      statusTimer = null;
      if (nextStatus) {
        status = nextStatus;
        message = nextStatus === 'offline' ? '连接已断开，正在自动重试。' : '';
      }
    }, ms);
  }

  function scheduleJob(view, compute, delayMs) {
    jobs.set(view.ID, view);
    setTimeout(() => {
      if (!jobs.has(view.ID)) return;
      if (view.State === 'canceled' || view.cancelRequested) return;
      try {
        compute(view);
        view.State = view.Message ? 'error' : 'done';
      } catch (e) {
        view.State = 'error';
        view.Message = (e && e.message) || String(e);
      }
      view.Bytes = view.Body ? view.Body.length : view.Bytes;
    }, delayMs);
    return view.ID;
  }

  function canReadRemote() {
    if (!paired) throw new Error('请先在「磁盘共享」中完成配对。');
  }

  // In the four-client demo, reflect the same fake folders through the old
  // SFTP reader as through the index. Preserve the Windows capacity examples.
  function fixtureRows(path) {
    const fallback = tree.get(path);
    if (mode || !window.isletFixtureOptions || !window.isletLibraryFixture) return fallback;
    if (!configured) configureLibrary();
    const [label, ...parts] = path.split('/');
    const relative = parts.join('/');
    try {
      const device = label ? window.isletLibraryFixture({op: 'resolve', label, path: relative}).item.device : '';
      const rows = [];
      let offset = 0;
      for (;;) {
        const data = window.isletLibraryFixture({op: 'list', device, path: relative, offset});
        if (!data.items?.length) break;
        for (const item of data.items) {
          if (!item.online) continue;
          const name = item.path ? item.path.split('/').pop() : item.label;
          const old = fallback?.find(r => r.Name === name);
          rows.push({
            Name: name, Dir: item.dir, Size: item.size,
            Modified: Math.floor(Date.parse(item.modified) / 1000) || 1,
            Capacity: old?.Capacity || 0, Free: old?.Free || 0
          });
        }
        offset += data.items.length;
        if (offset >= data.total || !Number.isFinite(data.total)) break;
      }
      return rows;
    } catch {
      return fallback;
    }
  }

  function startReadJob(p) {
    canReadRemote();
    const path = String(p.Path || '').replace(/^\/+/, '');
    const view = {
      ID: hexId(),
      State: 'working',
      Message: '',
      Bytes: 0,
      Total: 0,
      Rows: null,
      Count: 0,
      Mime: '',
      Body: '',
      cancelRequested: false,
      cancel: null
    };
    const compute = (v) => {
      if (!granted) {
        v.Message = deniedMessage;
        return;
      }
      if (mode === 'partial' && path === '家庭 NAS') {
        v.Message = directoryError;
        return;
      }
      if (mode === 'offline' || mode === 'failed' || status === 'offline' || status === 'failed') {
        v.Message = p.Op === 'fileList' ? directoryError : offlineMessage;
        return;
      }
      if (p.Op === 'fileList') {
        const rows = fixtureRows(path);
        if (!rows) {
          v.Message = directoryError;
          return;
        }
        v.Rows = clone(rows);
        v.Count = v.Rows.length;
        return;
      }
      // filePreview
      const entry = findEntry(path);
      const size = Number(p.Size) || (entry ? entry.Size : 0);
      const entryModified = entry ? entry.Modified : Number(p.Modified);
      if (entry && p.Modified !== undefined && Number(p.Modified) !== entryModified) {
        v.Message = '文件已变化，请刷新目录。';
        return;
      }
      if (entry && entry.Dir) {
        v.Message = '无法打开文件，请刷新目录或检查权限。';
        return;
      }
      const ext = (path.split('.').pop() || '').toLowerCase();
      const textExt = new Set(['txt', 'md', 'log', 'csv', 'json', 'yaml', 'yml', 'ini', 'py', 'go', 'js', 'ts', 'html', 'css']);
      if (textExt.has(ext) && size <= MB) {
        v.Mime = 'text/plain';
        v.Body = text;
        v.Total = size || textBytes;
        v.Bytes = v.Total;
        return;
      }
      if (['png', 'gif', 'jpg', 'jpeg', 'webp'].includes(ext) && size <= 16 * MB) {
        v.Mime = 'image/png';
        v.Body = imageBody();
        v.Total = size;
        v.Bytes = size;
        return;
      }
      v.Message = '此文件请另存到本机后打开。';
    };
    return scheduleJob(view, compute, 90 + Math.floor(Math.random() * 60));
  }

  function findEntry(path) {
    const parts = String(path).split('/');
    const name = parts[parts.length - 1];
    const parent = parts.slice(0, -1).join('/');
    const rows = fixtureRows(parent);
    if (!rows) return null;
    return rows.find(r => r.Name === name) || null;
  }

  let downloadDuration = 6500;
  function progress() {
    if (!download) return null;
    const terminal = download.State === 'done' || download.State === 'error' || download.State === 'canceled';
    const elapsed = performance.now() - downloadStart;
    if (!terminal) {
      if (download.cancelRequested) {
        download.State = 'canceled';
        download.Message = '';
      } else if (download.failWith && elapsed >= 450) {
        download.State = 'error';
        download.Message = download.failWith;
        download.failWith = '';
      } else {
        const ms = download.Total ? downloadDuration : 0;
        if (elapsed < 220) {
          download.State = 'connecting';
          download.Bytes = 0;
          download.BytesPerSecond = 0;
          download.RemainingSeconds = -1;
        } else if (elapsed < ms + 220) {
          download.State = 'working';
          const ratio = Math.min(1, (elapsed - 220) / ms);
          download.Bytes = Math.floor(download.Total * ratio);
          download.BytesPerSecond = Math.ceil(download.Total / (ms / 1000));
          download.RemainingSeconds = download.BytesPerSecond > 0
            ? Math.max(1, Math.ceil((download.Total - download.Bytes) / download.BytesPerSecond))
            : 0;
        } else if (elapsed < ms + 520) {
          download.State = 'saving';
          download.Bytes = download.Total;
          download.BytesPerSecond = 0;
          download.RemainingSeconds = -1;
        } else {
          download.State = 'done';
          download.Bytes = download.Total;
          download.BytesPerSecond = 0;
          download.RemainingSeconds = 0;
        }
      }
    }
    if (download.State !== 'working') download.BytesPerSecond = 0;
    download.RemainingSeconds = download.State === 'done'
      ? 0
      : download.State === 'working' ? download.RemainingSeconds : -1;
    return {
      ID: download.ID,
      Name: download.Name,
      State: download.State,
      Message: download.Message,
      Bytes: download.Bytes,
      Total: download.Total,
      BytesPerSecond: download.BytesPerSecond,
      RemainingSeconds: download.RemainingSeconds,
      Stalled: !!download.Stalled
    };
  }
  const reservedBasename = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

  function validateRemotePath(path) {
    if (typeof path !== 'string' || !path || path.includes('\\') || path.includes(':') || /[\x00-\x1f]/.test(path)) {
      throw new Error('远端路径无效');
    }
    const parts = path.split('/');
    for (const part of parts) {
      if (!part || part === '.' || part === '..') throw new Error('远端路径必须是规范相对路径');
    }
    const base = parts[parts.length - 1];
    if (base.trim() !== base || base.endsWith('.') || base.length > 255 ||
        /[<>:"/\\|?*]/.test(base) || reservedBasename.test(base)) {
      throw new Error('远端文件名不是安全的 Windows 文件名');
    }
    return base;
  }

  function saveRemote(args) {
    const path = args && typeof args.path === 'string' ? args.path : '';
    const size = Number(args && args.size);
    const mod = Number(args && args.modified);
    if (!Number.isFinite(size) || size < 0) throw new Error('文件大小无效');
    const basename = validateRemotePath(path);
    if (!granted || !paired) {
      // save_remote fails synchronously from worker only when unpaired;
      // denied browsing produces a failed background download task.
      if (!paired) throw new Error('请先在「磁盘共享」中完成配对。');
    }

    const p = progress();
    if (p && (p.State === 'connecting' || p.State === 'working' || p.State === 'saving' || p.State === 'canceling')) {
      throw new Error('已有下载正在进行。');
    }

    if (cancelNextSaveFlag) {
      cancelNextSaveFlag = false;
      return null;
    }

    // Simulate the native Save dialog destination (never touches real disk).
    let destination = 'D:\\下载\\' + basename;
    if (savedNames.has(destination.toLowerCase())) {
      const dot = basename.lastIndexOf('.');
      const stem = dot > 0 ? basename.slice(0, dot) : basename;
      const ext = dot > 0 ? basename.slice(dot) : '';
      let n = 1;
      while (savedNames.has(('D:\\下载\\' + stem + ' (' + n + ')' + ext).toLowerCase())) n++;
      destination = 'D:\\下载\\' + stem + ' (' + n + ')' + ext;
    }
    savedNames.add(destination.toLowerCase());

    download = {
      ID: hexId(),
      Name: destination.split('\\').pop(),
      State: 'connecting',
      Message: '',
      Bytes: 0,
      Total: size,
      BytesPerSecond: 0,
      RemainingSeconds: -1,
      Stalled: false,
      cancelRequested: false,
      failWith: !granted ? deniedMessage : ''
    };
    downloadStart = performance.now();
    void mod;
    return download.ID;
  }

  function handleExplorer(op, p) {
    if (noWinFsp) {
      if (op === 'explorerState') return computeExplorerView();
      throw new Error('当前平台不支持资源管理器挂载。');
    }
    switch (op) {
      case 'explorerState':
        return computeExplorerView();
      case 'explorerSet': {
        if (typeof p.Enabled !== 'boolean') throw new Error('请求字段无效：Enabled');
        const letter = p.Letter === undefined ? '' : p.Letter;
        if (typeof letter !== 'string' || (letter !== '' && !/^[D-Z]$/.test(letter))) {
          throw new Error('请选择有效的盘符。');
        }
        if (p.Enabled && !paired) throw new Error('请先在「磁盘共享」中配对中心服务器。');
        const mountedBefore = computeExplorerView().Mounted;
        if (p.Enabled && letter && letter !== mountedBefore && occupiedLetters.has(letter)) {
          throw new Error('这个盘符已被占用，请选择其他盘符或自动分配。');
        }
        explorerEnabled = p.Enabled;
        explorerLetterPref = letter;
        if (!explorerEnabled) {
          explorerStatus = 'disabled';
          explorerMounted = '';
          explorerMessage = '';
          explorerDevices = 0;
        } else {
          syncExplorerAfterLinkChange();
          if (explorerStatus === 'mounted') {
            explorerMounted = letter || explorerMounted || 'W';
          }
        }
        return computeExplorerView();
      }
      case 'explorerRetry':
        syncExplorerAfterLinkChange();
        if (explorerEnabled && paired && granted && status !== 'offline' && status !== 'failed') {
          explorerStatus = 'mounted';
          explorerMounted = explorerLetterPref || explorerMounted || 'W';
          explorerDevices = mode === 'empty' ? 0 : devices.length;
          explorerMessage = '';
        }
        return computeExplorerView();
      case 'explorerOpen': {
        const st = computeExplorerView();
        if (st.Status !== 'mounted' || !st.Mounted) {
          throw new Error('设备盘尚未连接，请在资源管理器设置中检查授权。');
        }
        lastOpenedExplorer = st.Mounted + ':\\';
        emitLocalEvent('fixture-explorer-open', { path: lastOpenedExplorer });
        return true;
      }
      default:
        throw new Error('不支持的操作');
    }
  }

  const OPERATIONS = new Set([
    'state', 'apply', 'pick', 'offer', 'import', 'pause', 'pairOnly',
    'explorerSet', 'explorerState', 'explorerRetry', 'explorerOpen',
    'fileList', 'filePoll', 'filePreview', 'fileDone', 'fileCancel', 'downloadStatus',
    'library', 'localTasks'
  ]);

  function validatePayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('请求必须为 JSON 对象');
    }
    for (const key of Object.keys(payload)) {
      const value = payload[key];
      let valid = false;
      switch (key) {
        case 'Op': case 'Path': case 'Code': case 'Letter': case 'Job':
          valid = typeof value === 'string'; break;
        case 'Enabled': case 'ConfirmSystemWrite':
          valid = typeof value === 'boolean'; break;
        case 'Shares':
          valid = Array.isArray(value); break;
        case 'Offset': case 'Size': case 'Modified':
          valid = typeof value === 'number'; break;
        default:
          valid = false;
      }
      if (!valid) throw new Error('请求字段无效：' + key);
    }
    if (typeof payload.Op !== 'string' || !OPERATIONS.has(payload.Op)) {
      throw new Error('不支持的操作');
    }
  }

  function disk(op, p) {
    switch (op) {
      case 'state': {
        if (mode === 'error' && !errorRecovered) throw new Error('存储服务暂时不可用');
        const ds = p.Code === 'refresh'
          ? localDisks.concat(extraDisks())
          : null;
        return {
          status,
          message,
          address: paired ? address : '',
          deviceNumber: paired ? deviceNumber : '',
          deliveryKey: paired ? 'b'.repeat(64) : '',
          paired,
          legacy: '',
          shares: clone(shares),
          disks: ds,
          writable: paired ? writableLink : false,
          platform: 'windows'
        };
      }
      case 'pairOnly': {
        if (paired || status === 'connecting' || shares.length) {
          throw new Error('当前无法仅配对，请先检查连接状态。');
        }
        if (!String(p.Code || '').trim()) throw new Error('请先粘贴配对码。');
        paired = true;
        granted = false; // Pairing alone does not grant browsing on the server.
        transientStatus('connecting', 600, 'paused');
        syncExplorerAfterLinkChange();
        return true;
      }
      case 'import': {
        if (paired) throw new Error('此客户端已经配对。');
        if (cancelNextPickFlag) {
          cancelNextPickFlag = false;
          return null;
        }
        paired = true;
        granted = false;
        transientStatus('connecting', 600, 'paused');
        syncExplorerAfterLinkChange();
        return true;
      }
      case 'pick': {
        if (cancelNextPickFlag) {
          cancelNextPickFlag = false;
          return null;
        }
        return clone(pickFolderCandidate);
      }
      case 'offer': {
        const raw = String(p.Path || '').trim();
        if (!raw) throw new Error('请选择本地文件夹。');
        const norm = normalizeWindowsPath(raw);
        if (!/^[A-Za-z]:\\/.test(norm) || /^[A-Za-z]:\\?$/.test(norm)) {
          throw new Error('请选择本地文件夹。');
        }
        if (/^[cC]:\\(Windows|Program Files|Program Files \(x86\)|ProgramData|PerfLogs|Recovery)(\\|$)/i.test(norm)) {
          throw new Error('系统和受保护目录不能共享。');
        }
        return makeDiskFromPath(norm);
      }
      case 'apply': {
        if (p.Code && paired) throw new Error('已经配对，请勿更换配对码。');
        const nextShares = (p.Shares || []).map(s => ({
          Path: normalizeWindowsPath(s.Path),
          Label: String(s.Label || ''),
          Identity: s.Identity || null,
          Write: !!s.Write
        }));
        if (!nextShares.length) {
          shares = [];
          status = 'paused';
          message = '';
          return true;
        }
        if (!paired && !String(p.Code || '').trim()) throw new Error('请先粘贴配对码。');
        validateShares(nextShares);
        for (const s of nextShares) {
          if (s.Write && findLocalDisk(s.Path) && findLocalDisk(s.Path).System && !p.ConfirmSystemWrite) {
            throw new Error('请确认系统盘读写权限。');
          }
          if (s.Write && !p.ConfirmSystemWrite && /^[cC]:\\$/.test(s.Path)) {
            throw new Error('请确认系统盘读写权限。');
          }
        }
        shares = nextShares;
        if (p.Code) {
          paired = true;
          transientStatus('connecting', 500, 'online');
        } else {
          status = 'online';
          message = '';
        }
        syncExplorerAfterLinkChange();
        return true;
      }
      case 'pause':
        status = 'paused';
        message = '';
        if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
        return true;
      case 'explorerState':
      case 'explorerSet':
      case 'explorerOpen':
      case 'explorerRetry':
        return handleExplorer(op, p);
      case 'fileList':
      case 'filePreview':
        return startReadJob(Object.assign({ Op: op }, p));
      case 'filePoll': {
        const job = jobs.get(p.Job);
        if (!job) throw new Error('任务已结束，请刷新后重试。');
        let offset = Number(p.Offset) || 0;
        const allRows = Array.isArray(job.Rows) ? job.Rows : null;
        const count = allRows ? allRows.length : 0;
        if (offset < 0 || offset > count) offset = 0;
        return {
          ID: job.ID,
          State: job.State,
          Message: job.Message,
          Bytes: job.Bytes,
          Total: job.Total,
          Rows: allRows ? clone(allRows.slice(offset, Math.min(count, offset + 300))) : null,
          Count: allRows ? count : 0,
          Mime: job.Mime || '',
          Body: job.Body || ''
        };
      }
      case 'fileCancel': {
        if (download && download.ID === p.Job) {
          const state = progress().State;
          if (state !== 'working' && state !== 'connecting' && state !== 'canceling') return false;
          download.State = 'canceling';
          download.cancelRequested = true;
          return true;
        }
        const job = jobs.get(p.Job);
        if (!job) throw new Error('任务已结束，请刷新后重试。');
        job.cancelRequested = true;
        job.State = 'canceled';
        jobs.delete(p.Job);
        return true;
      }
      case 'fileDone': {
        if (download && download.ID === p.Job) {
          const state = progress().State;
          const terminal = state === 'done' || state === 'error' || state === 'canceled';
          if (!terminal) return false;
          download = null;
          return true;
        }
        const job = jobs.get(p.Job);
        if (!job) throw new Error('任务已结束，请刷新后重试。');
        job.cancelRequested = true;
        jobs.delete(p.Job);
        return true;
      }
      case 'downloadStatus':
        return progress();
      default:
        throw new Error('无效操作');
    }
  }

  let errorRecovered = false;

  // The optional shared fixture is injected separately and never ships in the client.
  let configured = false;
  function configureLibrary() {
    if (!window.isletFixtureOptions) return;
    window.isletFixtureOptions({platform: 'windows', denied: !granted, canTransfer: transferGranted});
    configured = true;
  }

  const standaloneStars = new Map();
  function libraryRequest(payload) {
    const req = JSON.parse(payload.Code);
    if (!configured) configureLibrary();
    if (payload.Op === 'localTasks') {
      if (!['tasks', 'control'].includes(req.op)) throw new Error('无效的本机任务操作');
      if (window.isletLocalFixture) return window.isletLocalFixture(req);
      return req.op === 'tasks' ? {tasks: []} : {ok: true};
    }
    canReadRemote();
    if (!granted) throw new Error(deniedMessage);
    if (status === 'offline' || status === 'failed') throw new Error(offlineMessage);
    if (window.isletLibraryFixture) return window.isletLibraryFixture(req);
    // Allow the original single-script smoke tests to run without a second fixture.
    const device = req.label || req.device;
    const stars = standaloneStars.get(device) || new Set();
    switch (req.op) {
      case 'stars': return {paths: [...stars], device, canTransfer: false};
      case 'star':
        if (req.enabled) stars.add(req.path);
        else stars.delete(req.path);
        standaloneStars.set(device, stars);
        return {ok: true};
      case 'resolve': return {item: {device, label: device, path: req.path, online: true}, canTransfer: false};
      case 'tasks': return {tasks: []};
      case 'search': case 'list': case 'saved': case 'recent':
        return {items: [], total: 0, devices: [], canTransfer: false};
      default: return {ok: true};
    }
  }

  function dispatchCommand(cmd, args) {
    args = args || {};
    if (cmd === 'request') {
      const payload = args.payload;
      validatePayload(payload);
      if (payload.Op === 'library' || payload.Op === 'localTasks') return libraryRequest(payload);
      return clone(disk(payload.Op, payload));
    }
    if (cmd === 'queue_downloads') {
      canReadRemote();
      if (!granted) throw new Error(deniedMessage);
      if (Object.keys(args).length !== 1 || !Array.isArray(args.items) || !args.items.length || args.items.length > 100) {
        throw new Error('无效的下载批次');
      }
      for (const item of args.items) {
        validateRemotePath(item.path);
        if (Object.keys(item).sort().join(',') !== 'dir,modified,path,size' ||
            typeof item.dir !== 'boolean' || !Number.isInteger(item.size) || !Number.isInteger(item.modified)) {
          throw new Error('下载参数无效');
        }
      }
      if (cancelNextPickFlag) {
        cancelNextPickFlag = false;
        return null;
      }
      if (!configured) configureLibrary();
      return window.isletQueueFixture ? window.isletQueueFixture(args.items) : true;
    }
    if (cmd === 'save_remote') {
      return clone(saveRemote(args));
    }
    switch (cmd) {
      case 'preferences':
        return { startup: prefs.startup, menu: prefs.menu };
      case 'preference': {
        if (args.key !== 'startup' && args.key !== 'menu') throw new Error('无效的设置项');
        prefs[args.key] = !!args.enabled;
        return { startup: prefs.startup, menu: prefs.menu };
      }
      case 'open_winfsp_repository':
        window.fixture.openedExternalRequests.push('https://github.com/winfsp/winfsp');
        return null;
      case 'take_target': {
        const t = pendingTarget;
        pendingTarget = null;
        return clone(t);
      }
      case 'quit_app':
        window.fixture.quitRequested = true;
        return null;
      default:
        throw new Error('Unexpected Tauri command ' + cmd);
    }
  }

  // ---- Tauri v2 event system (JS-level __TAURI__.event and IPC-level plugin:event) ----
  const eventListeners = new Map(); // event name -> Map<eventId, handlerFn>
  let nextEventId = 1000;

  function emitToJs(event, payload) {
    const map = eventListeners.get(event);
    if (map) {
      for (const [id, fn] of Array.from(map.entries())) {
        try { fn({ event, id, payload }); } catch (_) { /* ignore listener errors */ }
      }
    }
    // Also deliver to raw IPC listeners registered through __TAURI_INTERNALS__.
    for (const sub of internalListeners.values()) {
      if (sub.event === event && callbacks.has(sub.handler)) {
        try {
          callbacks.get(sub.handler)({ event, id: sub.id, payload });
        } catch (_) { /* ignore */ }
      }
    }
  }

  function emitLocalEvent(event, detail) {
    try { window.dispatchEvent(new CustomEvent(event, { detail })); } catch (_) { /* ignore */ }
  }

  const callbacks = new Map();

  function registerInternalListener(args) {
    const eventId = args.eventId || ++nextEventId;
    const handlerKey = args.handler;
    internalListeners.set(eventId, { id: eventId, event: args.event, handler: handlerKey });
    return eventId;
  }

  function unregisterInternalListener(event, eventId) {
    const sub = internalListeners.get(eventId);
    if (sub && sub.event === event) {
      internalListeners.delete(eventId);
      callbacks.delete(sub.handler);
    }
  }

  window.__TAURI__ = window.__TAURI__ || {};
  window.__TAURI__.core = window.__TAURI__.core || {};
  window.__TAURI__.core.invoke = async function invoke(cmd, args = {}) {
    try {
      window.calls.push(clone({ cmd, args: args || {}, op: (args && args.payload && args.payload.Op) || args.op || cmd }));
    } catch (_) {
      window.calls.push({ cmd, args: {}, op: cmd });
    }
    // Simulate async IPC round-trip without unnecessary latency.
    await new Promise(resolve => setTimeout(resolve, 5));
    if (cmd === 'plugin:event|listen') {
      const eventId = registerInternalListener(args);
      return eventId;
    }
    if (cmd === 'plugin:event|unlisten') {
      unregisterInternalListener(args.event, args.eventId);
      return null;
    }
    if (cmd === 'plugin:event|emit') {
      emitToJs(args.event, args.payload);
      return null;
    }
    return dispatchCommand(cmd, args);
  };

  window.__TAURI__.event = {
    async listen(event, handler) {
      if (typeof handler !== 'function') throw new Error('事件回调必须是函数');
      if (!eventListeners.has(event)) eventListeners.set(event, new Map());
      const id = ++nextEventId;
      eventListeners.get(event).set(id, handler);
      return async () => {
        const m = eventListeners.get(event);
        if (m) m.delete(id);
      };
    },
    async unlisten(event, id) {
      const m = eventListeners.get(event);
      if (m) m.delete(id);
    },
    async emit(event, payload) {
      window.calls.push(clone({ cmd: 'plugin:event|emit', args: { event, payload }, op: 'emit:' + event }));
      emitToJs(event, payload);
    },
    async once(event, handler) {
      let un = null;
      const wrap = (e) => {
        if (un) un();
        handler(e);
      };
      un = await window.__TAURI__.event.listen(event, wrap);
      return un;
    }
  };

  window.__TAURI__.window = window.__TAURI__.window || {
    async getCurrentWindow() {
      return {
        label: 'main',
        async startDragging() {},
        async minimize() {},
        async toggleMaximize() {},
        async hide() {},
        async show() {},
        async close() {}
      };
    },
    async startDragging() {}
  };

  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback(callback, once = false) {
      const key = ++counter;
      callbacks.set(key, value => {
        if (once) callbacks.delete(key);
        if (typeof callback === 'function') callback(value);
      });
      return key;
    },
    unregisterCallback(key) { callbacks.delete(key); },
    runCallback(key, payload) {
      const cb = callbacks.get(key);
      if (cb) cb(payload);
    },
    async invoke(cmd, args = {}) {
      return window.__TAURI__.core.invoke(cmd, args || {});
    }
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event, eventId) {
      unregisterInternalListener(event, eventId);
    }
  };

  window.isTauri = true;
  window.calls = [];
  window.fixture = {
    openedExternalRequests: [],
    quitRequested: false,
    mode,
    grant(enabled = true) {
      granted = !!(paired && enabled);
      configureLibrary();
      syncExplorerAfterLinkChange();
    },
    transferGrant(enabled = true) {
      transferGranted = !!enabled;
      configureLibrary();
    },
    isGranted() { return granted; },
    finishDownload() {
      if (!download) return null;
      downloadDuration = 0;
      downloadStart = performance.now() - 2000;
      download.failWith = '';
      return progress();
    },
    failDownload(messageText = '下载中断，请重新下载。') {
      if (!download) return null;
      download.State = 'error';
      download.Message = messageText;
      download.failWith = '';
      download.BytesPerSecond = 0;
      download.RemainingSeconds = -1;
      return progress();
    },
    download() { return progress(); },
    cancelNextSave() { cancelNextSaveFlag = true; },
    cancelNextPick() { cancelNextPickFlag = true; },
    setDownloadDuration(ms) { downloadDuration = Math.max(200, Number(ms) || 6500); },
    recover() {
      errorRecovered = true;
      if (status !== 'paused' || shares.length) status = shares.length ? 'online' : 'paused';
      message = '';
      if (granted || mode !== 'denied') granted = paired;
      syncExplorerAfterLinkChange();
    },
    setStatus(next, msg = '') {
      status = next;
      message = msg || (next === 'offline' ? '连接已断开，正在自动重试。' : next === 'failed' ? '配对失败。请检查中心机地址、配对码有效期和配置目录写权限。' : '');
      syncExplorerAfterLinkChange();
    },
    setExplorer(patch = {}) {
      if ('Enabled' in patch) explorerEnabled = !!patch.Enabled;
      if ('Letter' in patch) explorerLetterPref = patch.Letter;
      if ('Status' in patch) explorerStatus = patch.Status;
      if ('Mounted' in patch) explorerMounted = patch.Mounted;
      if ('Message' in patch) explorerMessage = patch.Message;
      if ('Devices' in patch) explorerDevices = patch.Devices;
    },
    explorer() { return computeExplorerView(); },
    lastOpenedExplorer() { return lastOpenedExplorer; },
    target(page, folder = null) {
      pendingTarget = { page, folder };
      emitToJs('navigate', null);
    },
    navigate(page, folder = null) {
      if (folder) {
        window.dispatchEvent(new CustomEvent('page', { detail: { page, options: { folder } } }));
      } else {
        window.dispatchEvent(new CustomEvent('page', { detail: { page, options: {} } }));
      }
    },
    offerFolder(path) {
      window.dispatchEvent(new CustomEvent('offer-folder', { detail: path }));
    },
    emit: emitToJs,
    state() {
      return {
        paired, granted, status, message, shares: clone(shares),
        explorer: computeExplorerView(), prefs: { ...prefs }
      };
    },
    resetSavedNames() { savedNames.clear(); }
  };
})();
