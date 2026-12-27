import {h, icon, btn, rpc, invoke, toast, dialog, bytes, prettyDate, go} from './core.js';
import {harbor} from './harbor.js';
import {libraryCall, queueDownloads, BATCH_LIMIT} from './file-library.js';

const PAGE_SIZE = 200;
const POLL_DELAY = 150;
const CANCELED = Symbol('canceled');
const PLACE_CONCURRENCY = 3;
const PLACE_TIMEOUT = 12000;
const HOME_SEARCH = '筛选设备或位置，回车全局搜索';
const DIR_SEARCH = '筛选当前目录文件';

let recentPath = '';
let lastDevices = [];
let lastPlaces = [];
let placesFetchedAt = 0;

const collator = new Intl.Collator('zh-CN', {numeric: true, sensitivity: 'base'});
const imageExt = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'heic']);
const textExt = new Set(['txt', 'log', 'md', 'ini', 'cfg', 'conf', 'csv', 'json']);
const videoExt = new Set(['mp4', 'mkv', 'mov', 'avi', 'wmv', 'flv', 'webm']);
const audioExt = new Set(['mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg']);
const zipExt = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz']);
const codeExt = new Set(['js', 'ts', 'json', 'html', 'css', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'h', 'xml', 'yaml', 'yml', 'sh']);

const sleep = (ms) => new Promise((resolve) => {setTimeout(resolve, ms);});
const number = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const messageOf = (error) => error && error.message ? error.message : String(error || '未知错误');
const cleanPath = (path) => String(path || '').split('/').filter(Boolean).join('/');
const joinPath = (base, name) => cleanPath(`${base}/${name || ''}`);
const extensionOf = (name) => {
  const index = String(name).lastIndexOf('.');
  return index > 0 ? String(name).slice(index + 1).toLowerCase() : '';
};

function fileIcon(row) {
  if (row.Dir) return 'folder';
  const ext = extensionOf(row.Name);
  if (imageExt.has(ext)) return 'image';
  if (textExt.has(ext)) return 'text';
  if (videoExt.has(ext)) return 'video';
  if (audioExt.has(ext)) return 'audio';
  if (zipExt.has(ext)) return 'zip';
  if (codeExt.has(ext)) return 'code';
  return 'file';
}

function explain(error, prefix) {
  const message = messageOf(error);
  if (/离线|网络|无法连接|暂时不可用|offline|timeout|超时/i.test(message)) {
    return `${prefix ? prefix + '。' : ''}请检查设备是否在线，稍后刷新重试。`;
  }
  if (/401|403|unauthor|forbidden|permission|denied|auth|授权|权限|拒绝|登录|配对/i.test(message)) {
    return '请在书匣网页为本机开启“客户端浏览授权”，然后刷新。';
  }
  if (/cancel|取消/i.test(message)) return '操作已取消。';
  return `${prefix}：${message}`;
}

function iconButton(name, label, callback, kind = 'icon') {
  const button = btn('', callback, kind, name);
  button.title = label;
  button.setAttribute('aria-label', label);
  return button;
}

// Both the live browser and the index preview files through the same cancellable jobs.
// Native saves and queued downloads outlive this page.
export function createFileAccess() {
  let alive = true;
  const records = new Set();
  const dialogs = new Set();

  function createRecord() {
    const record = {id: null, canceled: false, released: false};
    records.add(record);
    return record;
  }

  function release(record, mode) {
    if (!record || record.released) return;
    record.released = true;
    records.delete(record);
    if (!record.id) return;
    const op = mode === 'done' ? 'fileDone' : 'fileCancel';
    rpc(op, {Job: record.id}).catch(() => {});
  }

  function cancelRecord(record) {
    if (!record || record.released) return;
    record.canceled = true;
    release(record, 'cancel');
  }

  async function runJob(op, fields, record, onPage) {
    let id;
    try {
      id = await rpc(op, fields);
    } catch (error) {
      if (record.canceled) return CANCELED;
      throw error;
    }
    if (id === null || id === undefined || id === '') throw new Error('任务未能启动');
    record.id = id;
    if (record.canceled) {
      rpc('fileCancel', {Job: id}).catch(() => {});
      return CANCELED;
    }

    let offset = 0;
    let last = null;
    for (;;) {
      await sleep(POLL_DELAY);
      if (record.canceled) {
        release(record, 'cancel');
        return CANCELED;
      }

      let result;
      try {
        result = await rpc('filePoll', {Job: id, Offset: offset});
      } catch (error) {
        release(record, 'cancel');
        if (record.canceled) return CANCELED;
        throw error;
      }
      if (record.canceled) {
        release(record, 'cancel');
        return CANCELED;
      }

      last = result || {};
      const state = String(last.State || '').toLowerCase();
      if (state === 'working') continue;
      if (state === 'error') {
        release(record, 'done');
        throw new Error(last.Message || '任务执行失败');
      }
      if (state === 'canceled') {
        release(record, 'cancel');
        throw new Error('操作已取消');
      }
      if (state !== 'done') {
        release(record, 'cancel');
        throw new Error(`未知任务状态：${last.State || '空'}`);
      }

      const rows = Array.isArray(last.Rows) ? last.Rows : null;
      if (!rows || rows.length === 0) {
        release(record, 'done');
        return last;
      }
      try {
        onPage(rows);
      } catch (error) {
        release(record, 'cancel');
        throw error;
      }
      offset += rows.length;
      const count = Number(last.Count);
      const more = Number.isFinite(count) ? offset < count : rows.length >= 300;
      if (!more) {
        release(record, 'done');
        return last;
      }
    }
  }

  async function saveAs(row, path) {
    try {
      const job = await invoke('save_remote', {
        path,
        size: number(row.Size),
        modified: number(row.Modified)
      });
      if (job === null || job === undefined) {
        toast('已取消另存为');
        return;
      }
      window.dispatchEvent(new Event('download-started'));
      toast(`已开始下载 ${row.Name}`, 'info');
    } catch (error) {
      toast(`无法另存为：${messageOf(error)}`, 'error');
    }
  }

  async function preview(row, path) {
    const contentNode = h('div', {class: 'preview-body'},
      h('div', {class: 'row preview-meta'},
        icon(fileIcon(row), 20),
        h('div', {class: 'grow'},
          h('div', {class: 'truncate', title: row.Name}, row.Name),
          h('div', {class: 'muted small'},
            bytes(row.Size),
            row.Modified > 0 ? ` · ${prettyDate(row.Modified)}` : ''
          )
        )
      ),
      h('div', {class: 'empty preview-status'},
        h('span', {class: 'loading-spinner'}),
        h('div', null, '正在读取预览…')
      )
    );
    const footer = h('div', {class: 'actions'},
      btn('另存为…', () => void saveAs(row, path), 'secondary', 'download')
    );
    const previewDialog = dialog(row.Name || '文件预览', contentNode, footer);
    previewDialog.classList.add('is-wide', 'preview-modal');
    if (!previewDialog) return;
    dialogs.add(previewDialog);

    const record = createRecord();
    const close = () => {
      cancelRecord(record);
      dialogs.delete(previewDialog);
    };
    previewDialog.addEventListener('close', close, {once: true});
    footer.append(btn('关闭', () => previewDialog.close(), 'ghost'));

    const status = contentNode.querySelector('.preview-status');
    try {
      const result = await runJob('filePreview', {
        Path: path,
        Size: number(row.Size),
        Modified: number(row.Modified)
      }, record, () => {});
      if (!alive || !previewDialog.open || result === CANCELED) return;

      const mime = String(result?.Mime || '').split(';')[0].trim().toLowerCase();
      if (mime === 'text/plain') {
        const pre = h('pre', {class: 'preview-text'});
        pre.textContent = result.Body == null ? '没有可显示的内容' : String(result.Body);
        status.replaceWith(pre);
      } else if (['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'].includes(mime)) {
        const data = String(result.Body || '').replace(/\s+/g, '');
        if (!data || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
          status.textContent = '预览内容无效。';
          return;
        }
        const image = h('img', {class: 'preview-image', alt: row.Name});
        image.addEventListener('error', () => {
          const note = h('div', {class: 'empty preview-status'}, '图片无法显示。');
          image.replaceWith(note);
        });
        image.src = `data:${mime};base64,${data}`;
        status.replaceWith(image);
      } else {
        status.replaceChildren(
          icon('file', 28),
          h('div', null, '此文件类型不支持预览'),
          h('div', {class: 'muted small'}, '可以另存到本机后查看。')
        );
      }
    } catch (error) {
      if (!alive || !previewDialog.open) return;
      status.replaceChildren(icon('alert', 24), h('div', null, explain(error, '无法生成预览')));
    }
  }

  function dispose() {
    alive = false;
    records.forEach((record) => {
      record.canceled = true;
      cancelRecord(record);
      (record.children || new Set()).forEach((child) => cancelRecord(child));
    });
    records.clear();
    dialogs.forEach((previewDialog) => {
      try { previewDialog.close(); } catch { /* closed */ }
    });
    dialogs.clear();
  }
  return {createRecord, release, cancelRecord, runJob, preview, saveAs, dispose};
}

export function mountFiles(root, opts = {}) {
  let alive = true;
  let bootSeq = 0;
  let listSeq = 0;
  let listRecord = null;
  let currentPath = cleanPath(opts.path ?? recentPath);
  let reveal = opts.reveal || '';
  let visitFolder = !!opts.path && !reveal;
  let directory = null;
  recentPath = currentPath;
  let entries = [];
  let devices = [];
  let places = [];
  let omitted = 0;
  let placesLoading = false;
  let visible = PAGE_SIZE;
  let query = '';
  let homeQuery = '';
  let sortKey = 'name';
  let sortAsc = true;
  let unpaired = false;
  let bootLoading = true;
  let bootError = null;
  let errorKind = '';
  let autoRetryTimer = null;
  let quietRetryInFlight = false;

  const {createRecord, release, cancelRecord, runJob, preview, saveAs, dispose} = createFileAccess();
  const page = h('section', {class: 'files-page'});

  const searchInput = h('input', {
    type: 'search',
    class: 'files-search-input',
    placeholder: currentPath ? DIR_SEARCH : HOME_SEARCH,
    'aria-label': currentPath ? DIR_SEARCH : '搜索设备或共享位置'
  });
  const searchClear = iconButton('close', '清空搜索', () => {
    if (currentPath) {
      query = '';
      searchInput.value = '';
    } else {
      homeQuery = '';
      query = '';
      searchInput.value = '';
    }
    renderContent();
    searchInput.focus();
  }, 'ghost');
  searchClear.classList.add('files-search-clear');
  searchClear.hidden = true;
  const searchBox = h('div', {class: 'files-search'},
    icon('search', 16),
    searchInput,
    searchClear
  );
  const searchAll = btn('搜索所有设备', () => go('search', {query: searchInput.value.trim()}), 'ghost', 'search');
  searchAll.title = '在所有设备上搜索文件（回车）';
  searchAll.hidden = true;

  const refreshBtn = iconButton('refresh', '刷新设备与共享位置', () => void refreshAll(true));
  const explorerBtn = btn('资源管理器', () => void openExplorerFromBar(), 'secondary', 'open');
  explorerBtn.title = '在 Windows 资源管理器中打开设备盘';

  function makeSendButton(label, extraClass = '') {
    const button = btn('', (event) => {
      event.stopPropagation();
      openSendDialog();
    }, 'secondary', 'up');
    button.classList.add('files-send-btn');
    if (extraClass) button.classList.add(...extraClass.split(/\s+/).filter(Boolean));
    button.append(h('span', {class: 'send-btn-label'}, label));
    button.dataset.tip = label;
    const title = '发送文件到电脑或 NAS（接收端离线时由中心暂存）';
    button.title = title;
    button.setAttribute('aria-label', label);
    return button;
  }

  function openSendDialog(payload) {
    if (unpaired) {
      toast('请先配对设备后再发送文件', 'info');
      go('shares');
      return;
    }
    if (typeof opts.send === 'function') {
      const ok = opts.send(payload);
      if (ok !== false) return;
      if (!unpaired) return; // Delivery instance decided; permissions live in the dialog.
    }
    toast('请先在「磁盘共享」完成配对后再发送文件', 'info');
    go('shares');
  }

  const sendHomeBtn = makeSendButton('发送文件', 'files-send-home');

  const toolbar = h('div', {class: 'files-toolbar', role: 'region', 'aria-label': '设备文件工具栏'},
    searchBox,
    searchAll,
    h('div', {class: 'files-toolbar-status small muted', 'aria-live': 'polite'}),
    h('span', {class: 'grow'}),
    h('div', {class: 'actions files-toolbar-actions'}, sendHomeBtn, explorerBtn, refreshBtn)
  );

  const content = h('div', {class: 'files-content'});
  page.append(toolbar, content);
  root.replaceChildren(page);

  const toolbarStatus = toolbar.querySelector('.files-toolbar-status');
  const harborSlot = h('div', {class: 'harbor-slot'});
  content.append(harborSlot);

  function cancelList() {
    if (listRecord) cancelRecord(listRecord);
    listRecord = null;
  }

  function normalizeRows(rows) {
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      Name: String(row?.Name || ''),
      Dir: Boolean(row?.Dir),
      Size: number(row?.Size),
      Modified: number(row?.Modified),
      Capacity: number(row?.Capacity),
      Free: number(row?.Free)
    })).filter(row => row.Name && row.Name !== '.' && row.Name !== '..' && !/[/\\\x00]/.test(row.Name));
  }

  /* Read one directory listing in its own job; never reject shared batch. */
  async function readListOnce(path, parentRecord, timeoutMs) {
    const child = createRecord();
    parentRecord.children = parentRecord.children || new Set();
    parentRecord.children.add(child);
    if (parentRecord.canceled) {
      cancelRecord(child);
      throw new Error('操作已取消');
    }
    let timer = 0;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        cancelRecord(child);
        reject(new Error('读取超时'));
      }, timeoutMs);
    });
    try {
      const rows = [];
      await Promise.race([
        runJob('fileList', {Path: path}, child, (pageRows) => rows.push(...pageRows)),
        timeoutPromise
      ]);
      if (parentRecord.canceled || child.canceled) throw new Error('操作已取消');
      return normalizeRows(rows);
    } finally {
      clearTimeout(timer);
      parentRecord.children?.delete(child);
      release(child, 'done');
    }
  }

  /* Load shared places per online device with bounded concurrency and isolation. */
  async function loadPlaces(batchToken, batchRecord, hosts) {
    const targets = hosts.map((row) => row.Name).filter(Boolean);
    if (!targets.length) {
      if (alive && batchToken === bootSeq) {
        places = [];
        omitted = 0;
        placesLoading = false;
        if (!currentPath) renderContent();
        else updateToolbarState();
      }
      return;
    }

    placesLoading = true;
    if (!currentPath) renderContent();

    const collected = [];
    let failed = 0;
    let cursor = 0;

    const worker = async () => {
      while (cursor < targets.length) {
        if (!alive || batchToken !== bootSeq || batchRecord.canceled) return;
        const name = targets[cursor++];
        try {
          const rows = await readListOnce(name, batchRecord, PLACE_TIMEOUT);
          const sharePlaces = rows.filter((row) => row.Dir);
          for (const row of sharePlaces) {
            collected.push({...row, device: name});
          }
        } catch {
          if (!alive || batchToken !== bootSeq || batchRecord.canceled) return;
          failed += 1;
        }
      }
    };

    const pool = Array.from({length: Math.min(PLACE_CONCURRENCY, targets.length)}, () => worker());
    await Promise.all(pool);
    if (!alive || batchToken !== bootSeq || batchRecord.canceled) return;
    collected.sort((a, b) => collator.compare(a.Name, b.Name) || collator.compare(a.device, b.device));
    places = collected;
    lastPlaces = collected;
    placesFetchedAt = Date.now();
    omitted = failed;
    placesLoading = false;
    release(batchRecord, 'done');
    if (!currentPath) renderContent();
    else updateToolbarState();
  }

  function updateToolbarState() {
    toolbarStatus.textContent = currentPath
      ? (query ? `匹配筛选条件` : `目录共 ${entries.length} 项`)
      : placesLoading
        ? '正在读取各设备的共享位置…'
        : omitted > 0
          ? `${omitted} 台设备的共享位置暂时无法读取`
          : '';
    searchClear.hidden = !(currentPath ? query : homeQuery);
    searchAll.hidden = !searchInput.value.trim();
    refreshBtn.disabled = bootLoading || placesLoading;
    refreshBtn.classList.toggle('is-loading', bootLoading || placesLoading);
  }

  function breadcrumb() {
    const row = h('nav', {class: 'row breadcrumbs', 'aria-label': '当前位置'});
    row.append(h('button', {
      class: 'crumb crumb-home',
      type: 'button',
      onclick: () => navigate('')
    }, icon('home', 14), '设备首页'));
    const parts = currentPath.split('/').filter(Boolean);
    let path = '';
    parts.forEach((part, index) => {
      path = joinPath(path, part);
      const target = path;
      const crumb = h('button', {
        class: 'crumb',
        type: 'button',
        title: part,
        onclick: () => navigate(target)
      }, part);
      if (index === parts.length - 1) crumb.setAttribute('aria-current', 'page');
      row.append(icon('chevron', 13), crumb);
    });
    return row;
  }

  function renderHome() {
    if (harborSlot.parentNode !== content) content.replaceChildren(harborSlot);
    if (bootError) {
      renderHomeError();
      return;
    }
    clearAutoRetry();
    const optsHarbor = {
      devices,
      places,
      loading: placesLoading || bootLoading,
      omitted,
      go: (path) => navigate(path),
      query: homeQuery
    };
    const node = harbor(optsHarbor);
    harborSlot.replaceChildren(node);
    updateToolbarState();
  }

  function classifyError(error) {
    const m = messageOf(error);
    if (/401|403|unauthor|forbidden|permission denied|浏览授权|开启.*授权|选中这台电脑|尚未获得.*授权|授权后.*确认|登录/i.test(m)) return 'auth';
    if (/目录暂时不可用|连接|网络|timeout|超时|offline|不可达/i.test(m)) return 'offline';
    if (/权限|拒绝|denied|auth/i.test(m)) return 'auth';
    return 'offline';
  }

  function clearAutoRetry() {
    if (autoRetryTimer) {
      clearTimeout(autoRetryTimer);
      autoRetryTimer = null;
    }
  }

  function scheduleAutoRetry() {
    clearAutoRetry();
    if (!alive || !bootError) return;
    autoRetryTimer = setTimeout(() => {
      autoRetryTimer = null;
      void autoRecoverTick();
    }, 4000);
  }

  async function autoRecoverTick() {
    if (!alive || !bootError || bootLoading || quietRetryInFlight) return;
    if (!document.hidden) await refreshAll(false, {quiet: true});
    else scheduleAutoRetry();
  }

  function renderHomeError() {
    updateToolbarState();
    scheduleAutoRetry();
    const auth = errorKind === 'auth';
    const detailText = explain(bootError, auth ? '' : '连接详情');
    const node = h('div', {class: 'panel empty home-state-panel', role: 'region', 'aria-live': 'polite', 'aria-label': auth ? '尚未获得浏览授权' : '暂时无法读取设备'},
      icon(auth ? 'lock' : 'alert', 32),
      h('h2', null, auth ? '尚未获得浏览授权' : '暂时无法读取设备文件'),
      auth
        ? h('p', {class: 'state-copy'}, '请在书匣网页为本机开启“客户端浏览授权”，然后刷新。')
        : h('p', {class: 'state-copy'}, '当前无法从中心读取设备列表，可能是网络断开或中心暂时不可达。恢复连接后本页会自动重试。'),
      auth
        ? h('p', {class: 'small muted'}, '完成网页授权后，本页会自动检测并进入设备列表。')
        : h('p', {class: 'small muted truncate state-detail', title: detailText}, detailText),
      h('div', {class: 'actions'},
        btn('重试', () => void refreshAll(true, {quiet: true}), 'primary', 'refresh'),
        btn('前往磁盘共享', () => go('shares'), 'secondary', 'link')
      ),
      h('p', {class: 'auto-retry-hint small muted'},
        h('span', {class: 'status-dot good', 'aria-hidden': 'true'}),
        '每 4 秒自动重试连接，恢复后无需手动刷新'
      )
    );
    if (currentPath) {
      content.replaceChildren(node);
    } else {
      harborSlot.replaceChildren(node);
    }
  }

  // Pin/unpin the current directory in the sidebar's 常用位置 (places) list.
  // Uses library directory paths (not SFTP paths); failure is non-blocking.
  const pinButtonCleanups = [];
  function makePinDirButton() {
    if (typeof opts.quick?.pin !== 'function') return null;
    const btnNode = btn('', () => void togglePin(), 'ghost');
    btnNode.classList.add('files-pin-dir-btn');
    let pinned = false;
    let busy = false;
    let folder = null;

    function paint() {
      btnNode.replaceChildren(
        icon('folder', 14),
        h('span', {class: 'pin-dir-label'}, pinned ? '已固定' : '固定到常用位置')
      );
      btnNode.title = pinned ? '取消固定当前文件夹（从侧栏常用位置移除）' : '固定到侧栏「常用位置」';
      btnNode.setAttribute('aria-label', pinned ? '取消固定当前位置' : '固定到常用位置');
      btnNode.setAttribute('aria-pressed', String(pinned));
      btnNode.classList.toggle('is-pinned', pinned);
      btnNode.disabled = busy;
    }

    async function loadState() {
      if (typeof opts.quick?.places !== 'function') return;
      try {
        const info = await opts.quick.places();
        if (!alive || !info) return;
        if (info.pins && Array.isArray(info.pins) && folder?.device) {
          const match = info.pins.find(p => p.device === folder.device && p.path === folder.path);
          pinned = !!match;
        }
        paint();
      } catch { /* non-blocking */ }
    }

    async function togglePin() {
      if (busy || typeof opts.quick?.pin !== 'function') return;
      busy = true;
      paint();
      try {
        if (!folder) {
          const {item} = await libraryCall({op: 'resolve', label, path: rel});
          if (!item?.device) throw new Error('无法识别设备，请刷新后重试。');
          folder = {
            device: item.device, path: item.path || '',
            label: item.label || label, name: item.name || label
          };
        }
        const next = !pinned;
        await opts.quick.pin({device: folder.device, path: folder.path}, next);
        pinned = next;
        toast(pinned ? '已固定到常用位置' : '已取消固定', 'success');
      } catch (error) {
        toast(explain(error, '更新常用位置失败'), 'error');
      } finally {
        busy = false;
        if (alive) paint();
      }
    }

    const {label, rel} = (() => {
      const [first, ...rest] = currentPath.split('/');
      return {label: first || '', rel: rest.join('/')};
    })();
    btnNode.dataset.path = rel;
    if (label) {
      void libraryCall({op: 'resolve', label, path: rel}).then(({item}) => {
        if (!alive || !item?.device) return;
        folder = {device: item.device, path: item.path || '', label: item.label || label, name: item.name || label};
        btnNode.dataset.device = item.device;
        return loadState();
      }).catch(() => {});
    }
    const onPlacesChanged = () => { if (alive) void loadState(); };
    window.addEventListener('folio-places-changed', onPlacesChanged);
    pinButtonCleanups.push(() => window.removeEventListener('folio-places-changed', onPlacesChanged));
    paint();
    return btnNode;
  }

  function dirNavRow(extra) {
    const children = [
      btn('返回', backUp, 'ghost', 'back'),
      breadcrumb()
    ];
    if (extra) children.push(extra);
    return h('div', {class: 'row dir-nav'}, ...children);
  }

  function renderDirLoading() {
    updateToolbarState();
    content.replaceChildren(
      h('div', {class: 'dir-head'},
        dirNavRow(makePinDirButton())
      ),
      h('div', {class: 'panel empty load-state', 'aria-busy': 'true'},
        h('span', {class: 'loading-spinner'}),
        h('p', {class: 'muted'}, '正在读取目录…'),
        btn('取消', () => {
          listSeq++;
          cancelList();
          navigate('');
        }, 'ghost', 'close')
      )
    );
  }

  function renderMessage(text, title, actionLabel, action) {
    updateToolbarState();
    const contentNode = h('div', {class: 'panel empty'},
      icon('alert', 30),
      h('h2', null, title),
      h('p', {class: 'muted'}, text),
      h('div', {class: 'actions'},
        action ? btn(actionLabel, action, 'primary', 'refresh') : null,
        currentPath ? btn('返回设备首页', () => navigate(''), 'secondary', 'home') : null,
        !currentPath && !unpaired ? btn('前往磁盘共享', () => go('shares'), 'secondary', 'link') : null
      )
    );
    if (currentPath) {
      content.replaceChildren(
        h('div', {class: 'dir-head'}, h('div', {class: 'row dir-nav'}, btn('返回', backUp, 'ghost', 'back'), breadcrumb())),
        contentNode
      );
    } else {
      harborSlot.replaceChildren(contentNode);
    }
  }

  function renderUnpaired() {
    updateToolbarState();
    const unpairedNode = h('div', {class: 'panel empty unpaired-panel'},
      icon('link', 30),
      h('h2', null, '尚未配对设备'),
      h('p', {class: 'muted'}, '配对并授权后，这里会汇总各台设备的在线状态与共享位置。'),
      h('div', {class: 'actions'},
        btn('前往磁盘共享', () => go('shares'), 'primary', 'link'),
        btn('打开共享设置', () => go('settings'), 'secondary', 'settings')
      )
    );
    if (currentPath) content.replaceChildren(unpairedNode);
    else harborSlot.replaceChildren(unpairedNode);
  }

  function backUp() {
    const parts = currentPath.split('/').filter(Boolean);
    parts.pop();
    navigate(parts.join('/'));
  }

  function openDirectory(path) {
    const [label, ...parts] = path.split('/');
    const prefix = parts.join('/');
    const dir = {
      selected: new Set(), changing: new Set(), stars: new Set(),
      ready: null, busy: false, sync() {}
    };
    const relative = row => joinPath(prefix, row.Name);
    const active = () => alive && directory === dir;

    // A single lookup maps the SFTP label to its stable ID and fills all stars.
    // Failing to reach the index must not block live browsing or local downloads.
    function metadata() {
      if (!dir.ready) {
        dir.ready = libraryCall({op: 'stars', label}).then(info => {
          if (!info?.device) throw new Error('无法识别设备，请刷新后重试。');
          dir.stars = new Set(info.paths);
          dir.canTransfer = info.canTransfer === true;
          if (active()) dir.sync();
          return info;
        }).catch(error => {
          dir.ready = null;
          throw error;
        });
      }
      return dir.ready;
    }
    const visit = itemPath => metadata().then(({device}) =>
      libraryCall({op: 'visit', device, path: itemPath})
    ).catch(() => {}); // History is optional when only SFTP is available.

    if (visitFolder && prefix) void visit(prefix);
    else metadata().catch(() => {});
    visitFolder = false;
    dir.open = row => {
      const remote = joinPath(path, row.Name);
      if (row.Dir) return navigate(remote);
      void visit(relative(row));
      void preview(row, remote);
    };
    dir.isStarred = row => dir.stars.has(relative(row));
    dir.toggleStar = async row => {
      if (dir.changing.has(row)) return;
      dir.changing.add(row);
      dir.sync();
      try {
        const {device} = await metadata();
        const itemPath = relative(row);
        const enabled = !dir.stars.has(itemPath);
        await libraryCall({op: 'star', device, path: itemPath, enabled});
        if (enabled) dir.stars.add(itemPath);
        else dir.stars.delete(itemPath);
      } catch (error) {
        if (active()) toast(explain(error, '无法更新收藏'), 'error');
      } finally {
        dir.changing.delete(row);
        if (active()) dir.sync();
      }
    };

    dir.download = async rows => {
      if (dir.busy) return;
      dir.busy = true;
      dir.sync();
      try {
        const accepted = await queueDownloads(rows.map(row => ({
          path: joinPath(path, row.Name), dir: row.Dir, size: row.Dir ? 0 : row.Size, modified: row.Modified
        })));
        if (accepted !== true) return;
        rows.forEach(row => dir.selected.delete(row));
        const notice = toast(`已添加 ${rows.length} 项下载`, 'success');
        notice.append(btn('查看进度', () => go('transfers'), 'ghost'));
      } catch (error) {
        toast(explain(error, '无法开始下载'), 'error');
      } finally {
        dir.busy = false;
        if (active()) dir.sync();
      }
    };

    dir.copy = async rows => {
      if (dir.busy || !rows.length) return;
      dir.busy = true;
      dir.sync();
      try {
        const {device} = await metadata();
        // Re-check permission and device identity immediately before opening the picker.
        const {item, canTransfer} = await libraryCall({op: 'resolve', label, path: relative(rows[0])});
        if (!active()) return;
        dir.canTransfer = canTransfer === true;
        if (!dir.canTransfer) throw new Error('请在书匣网页为本机单独开启“跨设备复制”授权。');
        if (item?.device !== device || item.missing) throw new Error('设备或文件已更改，请刷新后重试。');
        if (!item.online) throw new Error('源设备已离线，重新上线后再试。');
        const selection = rows.map(row => ({
          device, name: item.name, label, path: relative(row), dir: row.Dir,
          size: row.Dir ? 0 : row.Size, modified: new Date(row.Modified * 1000).toISOString(),
          online: true, last: item.last, writable: false, starred: dir.isStarred(row)
        }));
        go('transfers', {selection});
      } catch (error) {
        if (active()) toast(messageOf(error), 'error');
      } finally {
        dir.busy = false;
        if (active()) dir.sync();
      }
    };
    dir.send = async rows => {
      if (dir.busy || !rows.length) return;
      if (typeof opts.send !== 'function') {
        openSendDialog();
        return;
      }
      try {
        const {device} = await metadata();
        if (!active()) return;
        const list = rows.slice(0, BATCH_LIMIT);
        const selection = list.map(row => ({
          device,
          name: row.Name,
          label,
          path: relative(row),
          dir: !!row.Dir,
          size: row.Dir ? 0 : row.Size,
          modified: row.Modified ? new Date(row.Modified * 1000).toISOString() : '',
          online: true,
          last: '',
          writable: false,
          starred: dir.isStarred(row)
        }));
        opts.send({entries: selection});
      } catch (error) {
        if (active()) toast(explain(error, '无法发送到其他设备'), 'error');
      }
    };
    return dir;
  }

  function renderDirectory() {
    const dir = directory;
    const selected = dir.selected;
    updateToolbarState();
    const tbody = h('tbody');
    const more = h('div', {class: 'load-more'});
    const headers = {};
    const count = h('span', {class: 'muted small item-count', 'aria-live': 'polite'});
    const rowControls = new Map();
    let filtered = [];
    let revealedButton = null;
    const selectAll = h('input', {
      type: 'checkbox', 'aria-label': '全选当前列表',
      onchange: () => dir.selectAll(selectAll.checked)
    });
    const download = btn('批量下载', () => void dir.download([...selected]), 'primary', 'download');
    const copy = btn('跨设备复制', () => void dir.copy([...selected]), 'secondary', 'copy');
    const sendSelected = btn('发送到…', () => void dir.send([...selected]), 'secondary', 'up');
    sendSelected.classList.add('files-send-selected');
    sendSelected.dataset.tip = '发送到…';
    sendSelected.setAttribute('aria-label', '发送到…');
    sendSelected.title = '发送到…（将所选共享文件投递到电脑或 NAS）';
    const clear = btn('取消选择', () => dir.selectAll(false), 'ghost');
    const trim = btn(`仅选前 ${BATCH_LIMIT} 项`, () => {
      const kept = filtered.filter(row => selected.has(row)).slice(0, BATCH_LIMIT);
      selected.clear();
      kept.forEach(row => selected.add(row));
      dir.sync();
    }, 'secondary');
    const actions = h('div', {class: 'actions file-batch', 'aria-label': '批量操作'},
      trim, download, copy, sendSelected, clear);
    const hint = h('span', {class: 'dir-local-hint small muted'}, '勾选文件或文件夹可批量下载、跨设备复制或发送');
    dir.selectAll = checked => {
      selected.clear();
      if (checked) filtered.forEach(row => selected.add(row));
      dir.sync();
    };
    dir.sync = () => {
      const n = selected.size;
      const limited = n > BATCH_LIMIT;
      const copyHint = dir.canTransfer === false ? '跨设备复制需单独授权' : '';
      count.textContent = n
        ? `已选 ${n} 项${limited ? '，每次最多 ' + BATCH_LIMIT + ' 项' : ''}`
        : query ? `匹配 ${filtered.length} / ${entries.length} 项` : `共 ${entries.length} 项`;
      count.classList.toggle('is-limited', limited);
      selectAll.disabled = !filtered.length;
      selectAll.checked = n > 0 && n === filtered.length;
      selectAll.indeterminate = n > 0 && n < filtered.length;
      hint.hidden = n > 0;
      actions.hidden = !n;
      trim.hidden = !limited;
      download.disabled = copy.disabled = sendSelected.disabled = dir.busy || limited;
      copy.title = copyHint;
      sendSelected.title = copyHint || '发送到…（选择目标设备与目录，离线设备上线后自动投递）';
      for (const [row, controls] of rowControls) {
        const {tr, check, star, folderDownload, copyOne, sendOne} = controls;
        check.checked = selected.has(row);
        tr.classList.toggle('is-selected', check.checked);
        const on = dir.isStarred(row);
        star.title = (on ? '取消收藏 ' : '收藏 ') + row.Name;
        star.setAttribute('aria-label', star.title);
        star.setAttribute('aria-pressed', String(on));
        star.disabled = dir.changing.has(row);
        copyOne.title = copyHint || '跨设备复制 ' + row.Name;
        copyOne.disabled = dir.busy;
        sendOne.title = '发送到… ' + row.Name;
        sendOne.disabled = dir.busy;
        if (folderDownload) folderDownload.disabled = dir.busy;
      }
    };

    const sortHeader = (key, label, className) => {
      const button = h('button', {class: 'sort-head', type: 'button'}, label);
      button.addEventListener('click', () => {
        if (sortKey === key) sortAsc = !sortAsc;
        else {
          sortKey = key;
          sortAsc = key === 'name';
        }
        visible = PAGE_SIZE;
        renderRows();
      });
      const cell = h('th', {class: className, scope: 'col'}, button);
      headers[key] = {cell, button, label};
      return cell;
    };

    const table = h('table', {class: 'file-table'},
      h('thead', null, h('tr', null,
        h('th', {class: 'col-select', scope: 'col'}, h('label', null, selectAll)),
        sortHeader('name', '名称', 'col-name'),
        sortHeader('time', '修改时间', 'col-time'),
        sortHeader('size', '大小', 'col-size'),
        h('th', {class: 'col-actions', scope: 'col'}, h('span', {class: 'sr-only'}, '操作'))
      )),
      tbody
    );
    const panel = h('div', {class: 'panel file-panel'}, table, more);

    function renderRows() {
      const needle = query.trim().toLocaleLowerCase();
      const rows = (needle ? entries.filter((row) => row.Name.toLocaleLowerCase().includes(needle)) : entries.slice());
      if (needle) {
        for (const row of selected) {
          if (!row.Name.toLocaleLowerCase().includes(needle)) selected.delete(row);
        }
      }
      filtered = rows;
      const direction = sortAsc ? 1 : -1;
      rows.sort((a, b) => {
        if (a.Dir !== b.Dir) return a.Dir ? -1 : 1;
        let result;
        if (sortKey === 'time') result = a.Modified - b.Modified;
        else if (sortKey === 'size') result = a.Size - b.Size;
        else result = collator.compare(a.Name, b.Name);
        return result * direction || collator.compare(a.Name, b.Name);
      });

      if (reveal) {
        const index = rows.findIndex(row => row.Name === reveal);
        if (index < 0) toast('未找到原项目，可能已移动或删除。请刷新索引。');
        else visible = Math.max(visible, index + 1);
      }
      const shown = rows.slice(0, visible);
      Object.entries(headers).forEach(([key, header]) => {
        const active = key === sortKey;
        header.cell.setAttribute('aria-sort', active ? (sortAsc ? 'ascending' : 'descending') : 'none');
        header.button.textContent = `${header.label}${active ? (sortAsc ? ' ↑' : ' ↓') : ''}`;
      });

      const fragment = document.createDocumentFragment();
      rowControls.clear();
      if (!shown.length) {
        fragment.append(h('tr', null, h('td', {class: 'empty small', colSpan: 5},
          h('div', {class: 'table-empty'},
            icon(query ? 'search' : 'folder', 24),
            h('p', null, query ? `没有找到“${query}”` : '此目录为空')
          )
        )));
      }
      shown.forEach((row) => {
        const path = joinPath(currentPath, row.Name);
        const open = () => dir.open(row);
        const tr = h('tr', {class: row.Dir ? 'file-row is-dir' : 'file-row'});
        tr.addEventListener('click', (e) => {
          if (e.target.closest('.col-actions, .col-select')) return;
          open();
        });
        const check = h('input', {
          type: 'checkbox', 'aria-label': '选择 ' + row.Name,
          onchange: () => {
            if (check.checked) selected.add(row);
            else selected.delete(row);
            dir.sync();
          }
        });

        const nameButton = h('button', {
          class: 'file-name',
          type: 'button',
          title: row.Name,
          onclick: (event) => {
            event.stopPropagation();
            open();
          }
        }, icon(fileIcon(row), 18), h('span', {class: 'truncate'}, row.Name));

        if (row.Name === reveal) {
          tr.classList.add('is-revealed');
          tr.addEventListener('focusout', () => tr.classList.remove('is-revealed'), {once: true});
          revealedButton = nameButton;
        }
        const star = iconButton('star', '收藏 ' + row.Name, () => void dir.toggleStar(row));
        star.classList.add('file-star');
        const copyOne = iconButton('copy', '跨设备复制 ' + row.Name, () => void dir.copy([row]));
        const sendOne = iconButton('up', '发送到… ' + row.Name, () => void dir.send([row]), 'icon');
        sendOne.classList.add('file-send-one');
        const folderDownload = row.Dir
          ? iconButton('download', '下载文件夹 ' + row.Name, () => void dir.download([row])) : null;
        const rowActions = h('div', {class: 'row row-actions'},
          star,
          row.Dir ? iconButton('chevron', '打开 ' + row.Name, open) : iconButton('eye', '预览 ' + row.Name, open),
          folderDownload || iconButton('download', '另存为 ' + row.Name, () => void saveAs(row, path)),
          copyOne,
          sendOne
        );
        rowControls.set(row, {tr, check, star, folderDownload, copyOne, sendOne});

        tr.append(
          h('td', {class: 'col-select'}, h('label', null, check)),
          h('td', {class: 'col-name'}, nameButton),
          h('td', {class: 'col-time muted'}, row.Modified > 1 ? prettyDate(row.Modified) : '—'),
          h('td', {class: 'col-size muted'}, row.Dir ? '—' : bytes(row.Size)),
          h('td', {class: 'col-actions'}, rowActions)
        );
        fragment.append(tr);
      });
      tbody.replaceChildren(fragment);

      dir.sync();
      more.replaceChildren();
      if (shown.length < rows.length) {
        more.append(btn(`加载更多（剩余 ${rows.length - shown.length} 项）`, () => {
          visible += PAGE_SIZE;
          renderRows();
        }, 'secondary', 'plus'));
      }
    }

    renderRows();
    content.replaceChildren(
      h('div', {class: 'dir-head'},
        dirNavRow(makePinDirButton()),
        h('div', {class: 'row dir-meta'}, count, hint, actions)
      ),
      panel
    );
    reveal = '';
    if (revealedButton) {
      revealedButton.focus({preventScroll: true});
      revealedButton.scrollIntoView({block: 'center'});
    }
  }

  function renderContent() {
    if (!alive) return;
    if (bootLoading) return;
    if (bootError) {
      renderHomeError();
      return;
    }
    if (unpaired) {
      renderUnpaired();
      return;
    }
    if (!currentPath) {
      renderHome();
      return;
    }
    if (listRecord || !directory) return;
    renderDirectory();
  }

  async function loadCurrent(batchToken) {
    const token = ++listSeq;
    cancelList();
    directory = null;
    const record = createRecord();
    listRecord = record;
    const path = currentPath;
    const rows = [];
    if (!path) { release(record, 'done'); return; }

    renderDirLoading();
    try {
      await runJob('fileList', {Path: path}, record, (pageRows) => rows.push(...pageRows));
      if (!alive || token !== listSeq) return;
      listRecord = null;
      entries = normalizeRows(rows);
      visible = PAGE_SIZE;
      bootError = null;
      if (batchToken !== bootSeq) return;
      directory = openDirectory(path);
      renderDirectory();
    } catch (error) {
      if (!alive || token !== listSeq) return;
      listRecord = null;
      if (classifyError(error) === 'auth') {
        bootError = error;
        errorKind = 'auth';
        renderHomeError();
        return;
      }
      renderMessage(explain(error, '无法读取目录'), '读取失败', '重试', () => navigate(path));
    } finally {
      release(record, 'done');
    }
  }

  async function refreshAll(manual = false, optsQuiet = {}) {
    if (!alive) return;
    const quiet = !!optsQuiet.quiet;
    if (quiet && quietRetryInFlight) return;
    if (quiet) quietRetryInFlight = true;
    const token = ++bootSeq;
    listSeq++;
    cancelList();
    directory = null;
    const batchRecord = createRecord();
    bootLoading = true;
    bootError = null;
    unpaired = false;
    omitted = 0;
    places = [];
    placesLoading = false;

    if (manual && !quiet) {
      searchInput.focus({preventScroll: true});
    }
    if (!quiet) {
      clearAutoRetry();
      if (currentPath) renderDirLoading();
      else harborSlot.replaceChildren(h('div', {class: 'panel empty load-state', 'aria-busy': 'true'},
        h('span', {class: 'loading-spinner'}),
        h('p', {class: 'muted'}, '正在连接设备…')
      ));
    }
    updateToolbarState();

    try {
      const state = await rpc('state');
      if (!alive || token !== bootSeq) return;
      if (!state || state.paired !== true) {
        unpaired = true;
        bootLoading = false;
        devices = [];
        lastDevices = [];
        window.dispatchEvent(new CustomEvent('islet-devices', {detail: []}));
        places = [];
        lastPlaces = [];
        release(batchRecord, 'done');
        renderUnpaired();
        return;
      }

      const rootRows = await readListOnce('', batchRecord, PLACE_TIMEOUT);
      if (!alive || token !== bootSeq || batchRecord.canceled) return;
      const hosts = rootRows.filter((row) => row.Dir);
      devices = hosts;
      lastDevices = hosts;
      window.dispatchEvent(new CustomEvent('islet-devices', {detail: hosts}));
      entries = hosts;
      bootLoading = false;

      if (currentPath) {
        void loadCurrent(token);
      } else {
        renderHome();
      }
      clearAutoRetry();
      void loadPlaces(token, batchRecord, hosts).finally(() => release(batchRecord, 'done'));
    } catch (error) {
      if (!alive || token !== bootSeq || batchRecord.canceled) return;
      bootLoading = false;
      bootError = error;
      errorKind = classifyError(error);
      entries = [];
      devices = [];
      places = [];
      window.dispatchEvent(new CustomEvent('islet-devices', {detail: []}));
      renderHomeError();
      release(batchRecord, 'done');
      if (!quiet) toast(explain(error, '无法读取设备'), 'error');
    } finally {
      if (quiet) quietRetryInFlight = false;
    }
  }

  function navigate(path) {
    const next = cleanPath(path);
    visitFolder = !!next && next !== currentPath;
    directory = null;
    reveal = '';
    currentPath = next;
    recentPath = currentPath;
    root.closest('#view')?.scrollTo({top: 0});
    root.scrollTop = 0;
    if (next) {
      query = '';
      searchInput.value = '';
      searchInput.placeholder = DIR_SEARCH;
      searchInput.setAttribute('aria-label', DIR_SEARCH);
    } else {
      query = homeQuery;
      searchInput.value = homeQuery;
      searchInput.placeholder = HOME_SEARCH;
      searchInput.setAttribute('aria-label', '搜索设备或共享位置');
    }
    if (!next) {
      listSeq++;
      cancelList();
      entries = devices;
      renderHome();
      return;
    }
    entries = [];
    void loadCurrent(bootSeq);
  }

  async function openExplorerFromBar() {
    explorerBtn.disabled = true;
    try {
      const state = await rpc('explorerState');
      if (state && state.Status === 'mounted') {
        await rpc('explorerOpen');
        return;
      }
      if (state && state.Status === 'unsupported') {
        toast('此版本未包含资源管理器挂载功能，可直接在上方浏览和下载文件。', 'info');
        return;
      }
      const tips = {
        missing: '挂载设备盘前需先安装 WinFsp，可前往设置查看。',
        denied: '尚未获得浏览授权，请在网页端授权后前往设置重试。',
        connecting: '设备盘正在连接中，请稍候再打开。',
        busy: '设备盘正在准备中，请稍候再打开。'
      };
      toast(tips[state?.Status] || '设备盘尚未挂载，可在设置中启用设备盘。', 'info');
      go('settings');
    } catch (error) {
      toast(`无法打开资源管理器：${messageOf(error)}`, 'error');
    } finally {
      if (alive) explorerBtn.disabled = false;
    }
  }

  searchInput.addEventListener('input', () => {
    if (currentPath) query = searchInput.value;
    else homeQuery = searchInput.value;
    visible = PAGE_SIZE;
    renderContent();
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      go('search', {query: searchInput.value.trim()});
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      homeQuery = '';
      query = '';
      searchInput.value = '';
      renderContent();
    }
  });

  const onWindowKey = (event) => {
    if (!alive || event.isComposing || document.querySelector('dialog[open]')) return;
    const tag = document.activeElement?.tagName;
    const editing = (tag === 'INPUT' && document.activeElement.type !== 'checkbox') || tag === 'TEXTAREA' || tag === 'SELECT';
    if (!editing && directory && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      directory.selectAll(true);
    } else if (!editing && directory && event.key === 'Escape') {
      directory.selectAll(false);
    } else if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !editing) {
      event.preventDefault();
      searchInput.focus();
    } else if (event.altKey && event.key === 'ArrowUp' && currentPath) {
      event.preventDefault();
      backUp();
    } else if (event.altKey && event.key === 'ArrowLeft' && currentPath) {
      event.preventDefault();
      backUp();
    }
  };
  window.addEventListener('keydown', onWindowKey);

  const onExternalNavigate = (event) => {
    if (typeof event?.detail !== 'string') return;
    navigate(event.detail);
  };
  window.addEventListener('files-navigate', onExternalNavigate);

  const onRecoveredSignal = () => {
    if (!alive || !bootError || quietRetryInFlight) return;
    clearAutoRetry();
    void refreshAll(false, {quiet: true});
  };
  window.addEventListener('files-state-recovered', onRecoveredSignal);

  // Seed cached data immediately while fresh data loads, avoiding an empty flash.
  if (!currentPath && (lastDevices.length || lastPlaces.length)) {
    devices = lastDevices;
    places = lastPlaces;
    renderHome();
  }
  void refreshAll(false);

  return () => {
    alive = false;
    pinButtonCleanups.splice(0).forEach(fn => { try { fn(); } catch {} });
    clearAutoRetry();
    bootSeq++;
    listSeq++;
    cancelList();
    dispose();
    window.removeEventListener('keydown', onWindowKey);
    window.removeEventListener('files-navigate', onExternalNavigate);
    window.removeEventListener('files-state-recovered', onRecoveredSignal);
  };
}
