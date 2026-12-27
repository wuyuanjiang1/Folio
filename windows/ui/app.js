import {h, icon, btn, rpc, invoke, toast, go} from './core.js';
import {initStyle, styleSwitch, brandMark} from './stylekit.js';
import {mountFiles, createFileAccess} from './files.js';
import {mountLibrary} from './library.js';
import {libraryCall, localCall, libraryOptions} from './file-library.js';
import {createDelivery} from './delivery.js';
import {forgetDestinations} from './send-places.js';
import {mountShares} from './shares.js';
import {mountSettings} from './settings.js';
import {mountDownloads} from './downloads.js';

initStyle();

const PAGES = {
  files: {label: '设备文件', icon: 'drive', mount: mountFiles},
  search: {label: '全局搜索', icon: 'search', mount: mountLibraryPage},
  saved: {label: '我的收藏', icon: 'star', mount: mountLibraryPage},
  recent: {label: '最近访问', icon: 'clock', mount: mountLibraryPage},
  transfers: {label: '传输中心', icon: 'transfer', mount: mountLibraryPage},
  shares: {label: '磁盘共享', icon: 'shield', mount: mountShares},
  settings: {label: '设置', icon: 'settings', mount: mountSettings}
};
const POLL_MS = 4000;
const CALL_TIMEOUT = 3500;

const sidebar = document.getElementById('sidebar');
const workspace = document.getElementById('workspace');
const view = document.getElementById('view');
const downloadsRoot = document.getElementById('downloads');


let alive = true;
let currentPage = null;
let lastOptions = {};
let pageCleanup = null;
let downloadsCleanup = null;
let navEpoch = 0;
let pollJob = null;
let pollTimer = 0;
let unlistenNavigate = null;
let navigateBusy = false;
let navigateAgain = false;
let lastState = null;
let lastExplorer = null;
let mountedLetter = '';
let openingDrive = false;
let workerDown = false;
let onlineDevices = [];
let delivery = null;
let deliveryIdentity = '';
let unmountQuick = null;
let quickMountedFor = null;
let quickHost = null;
let pairingPromptOpen = false;
let menuDrainRunning = false;
let menuDrainAgain = false;
let menuDrainTimer = 0;

const PAIRING_WELCOME_MS = 12000;

const navButtons = {};
const railDeviceList = h('div', {class: 'rail-device-list'});

const statusDot = h('span', {class: 'status-dot', 'aria-hidden': 'true'});
const statusLabel = h('span', {class: 'status-label small truncate'}, '未配对');
const deviceMeta = h('div', {class: 'device-meta small muted truncate'}, '尚无共享');

const openLabel = h('span', {class: 'open-drive-label truncate'}, '打开盘');
const openBtn = btn('打开盘', openDrive, 'secondary', 'open');
openBtn.classList.add('open-drive');
openBtn.replaceChildren(icon('open', 15), openLabel);

const workerText = h('span', {class: 'worker-bar-text grow truncate'}, '后台服务无响应');
const workerRetry = btn('重试', retryWorker, 'secondary', 'refresh');
const workerBar = h('div', {class: 'worker-bar', role: 'alert', hidden: true},
  icon('alert', 16),
  workerText,
  h('div', {class: 'worker-bar-actions'}, workerRetry)
);

const switchButton = styleSwitch();
const logoMark = brandMark();

function within(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    Promise.resolve(promise).then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); }
    );
  });
}

function call(op) {
  return Promise.resolve().then(() => within(rpc(op), CALL_TIMEOUT));
}

function shareCount(state) {
  const shares = state && state.shares;
  if (Array.isArray(shares)) return shares.length;
  if (typeof shares === 'number' && isFinite(shares)) return Math.max(0, shares);
  if (shares && typeof shares.length === 'number') return Math.max(0, shares.length);
  return 0;
}

function deviceTail(state) {
  const value = state && state.deviceNumber;
  if (value === null || value === undefined || value === '') return '';
  return String(value).slice(-6);
}

function statusView(state) {
  const status = state && state.status;
  const paired = !!(state && state.paired);
  if (status === 'connecting') return {key: 'connecting', text: '正在连接', kind: 'warn'};
  if (!paired) return {key: 'unpaired', text: '未配对', kind: ''};
  if (status === 'paused' && !shareCount(state)) return {key: 'paired', text: '已配对', kind: 'good'};
  if (status === 'paused') return {key: 'paused', text: '共享已暂停', kind: 'warn'};
  if (status === 'failed') return {key: 'failed', text: '连接失败', kind: 'warn'};
  if (status === 'offline') return {key: 'offline', text: '未连接', kind: ''};
  if (status === 'online') {
    return shareCount(state) > 0
      ? {key: 'sharing', text: '共享中', kind: 'good'}
      : {key: 'paired', text: '已配对', kind: 'good'};
  }
  return {key: 'paired', text: '已配对', kind: 'good'};
}

function statusPillNode(info) {
  return h('span', {class: 'pill' + (info.kind ? ' ' + info.kind : ''), dataset: {status: info.key}},
    statusDot, statusLabel
  );
}

// Identity of a pairing: device number plus center address (and an explicit id
// when the backend provides one). A different value after pairing is a new
// identity and must not reuse an uploader bound to the previous pairing.
function pairingIdentity(state) {
  if (!state || !state.paired) return '';
  if (state.deliveryKey) return state.deliveryKey;
  const explicit = state.deviceId ?? state.DeviceID ?? state.id ?? state.linkId ?? '';
  return [
    String(state.deviceNumber ?? state.DeviceNumber ?? ''),
    String(state.address ?? state.Address ?? ''),
    String(explicit || ''),
  ].join('|');
}

// Bind the delivery module's lifecycle to an unchanging pairing epoch. The
// wrappers refuse to run after rotation/disposal so neither sender nor library
// can reach the previous pairing's RPC or localTasks callbacks.
function bindDeliverySession(identity) {
  let aliveSession = true;
  const check = () => {
    if (!aliveSession || !delivery || deliveryIdentity !== identity) {
      throw new Error('配对状态已变更，请重试。');
    }
  };
  const listenEvent = (name, cb) => {
    const events = typeof window !== 'undefined' && window.__TAURI__ && window.__TAURI__.event;
    if (!events || typeof events.listen !== 'function') return Promise.reject(new Error('事件接口不可用'));
    return events.listen(name, cb);
  };
  const bound = createDelivery({
    pairingKey: identity,
    call: (req) => {
      check();
      return libraryCall(req);
    },
    invoke: (name, args) => {
      if (name !== 'release_send_files' && name !== 'forget_send_files') check();
      return invoke(name, args);
    },
    local: (req) => {
      check();
      return localCall(req);
    },
    listen: listenEvent,
    notify: (msg, kind) => toast(msg, kind),
    onSent: () => {
      if (!aliveSession || deliveryIdentity !== identity) return;
      go('transfers');
    },
    onFolder: (folder) => {
      if (!aliveSession || deliveryIdentity !== identity) return;
      openDeliveryFolder(folder);
    }
  });
  return {
    instance: bound,
    close() {
      aliveSession = false;
    }
  };
}

function unmountQuickSidebar() {
  quickMountedFor = null;
  if (!unmountQuick) return;
  const fn = unmountQuick;
  unmountQuick = null;
  try { fn(); } catch { /* ignore */ }
}

function mountQuickSidebar() {
  if (!quickHost || !delivery || !lastState?.paired) {
    unmountQuickSidebar();
    return;
  }
  if (unmountQuick && quickMountedFor === delivery) return;
  unmountQuickSidebar();
  const mount = delivery.instance && delivery.instance.mountQuick;
  if (typeof mount !== 'function') return;
  try {
    const unmount = mount.call(delivery.instance, quickHost);
    unmountQuick = typeof unmount === 'function' ? unmount : null;
    quickMountedFor = delivery;
  } catch { /* optional sidebar enhancement */ }
}

function disposeDelivery({forget = false} = {}) {
  unmountQuickSidebar();
  deliveryIdentity = '';
  const current = delivery;
  delivery = null;
  if (current) {
    try { current.close(); } catch { /* ignore */ }
    try {
      if (forget) current.instance.dispose({forget: true});
      else current.instance.dispose();
    } catch { /* ignore */ }
  }
}

function syncDelivery(state) {
  const identity = pairingIdentity(state);
  if (!identity) {
    // Explicit unpair / sign-out forgets persisted unsent tasks; an indeterminate
    // startup state only disposes in-memory handles.
    const explicitUnpair = state?.paired === false;
    if (explicitUnpair) forgetDestinations();
    disposeDelivery({forget: explicitUnpair});
    return;
  }
  if (delivery && deliveryIdentity === identity) {
    mountQuickSidebar();
    return;
  }
  // Pairing identity rotated to a different pairing: never carry old tasks over.
  disposeDelivery({forget: true});
  try {
    const session = bindDeliverySession(identity);
    delivery = session;
    deliveryIdentity = identity;
    mountQuickSidebar();
  } catch (error) {
    toast((error && error.message) || '发送组件初始化失败', 'error');
  }
}

// Narrow wrapper handed to page mounts (e.g. mountFiles). Unlike the
// destructured instance methods, this resolves the live session per call and
// never keeps a stale instance after unpair/re-pair.
function deliveryBridge() {
  return (options) => {
    if (!alive || !delivery || !lastState?.paired) return false;
    delivery.instance.send(options);
    return true;
  };
}

// Folder targets from pins or notification clicks open the shared library's
// search tab at the indexed directory (never a local filesystem path).
function openDeliveryFolder(folder) {
  if (!alive || !folder || typeof folder !== 'object' || !folder.device) return;
  const clean = {
    device: String(folder.device),
    path: typeof folder.path === 'string' ? folder.path : '',
    name: String(folder.name || folder.device),
    label: String(folder.label || folder.name || folder.device),
    title: String(folder.title || ''),
    online: folder.online !== false,
    writable: !!folder.writable,
    dir: true
  };
  navigate('search', {folder: clean});
}

function deliveryQuickApi() {
  return {
    async places() {
      if (!delivery || !lastState?.paired || typeof delivery.instance.places !== 'function') return null;
      return delivery.instance.places();
    },
    async pin(place, enabled = true) {
      if (!delivery || !lastState?.paired || typeof delivery.instance.pin !== 'function') {
        throw new Error('请先完成配对后再使用常用位置');
      }
      return delivery.instance.pin(place, enabled);
    }
  };
}

function openPairingGuide(onPaired) {
  if (!alive) return;
  if (pairingPromptOpen) {
    go('shares');
    return;
  }
  pairingPromptOpen = true;
  const since = Date.now();
  let stopped = false;
  const body = h('div', {class: 'pair-guide'},
    h('p', {class: 'pair-guide-lead'}, '发送文件前，需要先在本机配对书匣设备。'),
    h('p', {class: 'small muted'}, '即将前往「磁盘共享」，输入配对码完成配对。配对成功后会自动为你打开发送确认窗口，不会自动发送。'),
    h('p', {class: 'small muted pair-guide-waiting', 'aria-live': 'polite'}, '等待配对完成…（也可关闭此提示手动前往）')
  );
  const goPairBtn = btn('前往配对', () => {
    finish();
    go('shares');
  }, 'primary', 'link');
  const laterBtn = btn('稍后再说', () => finish(), 'ghost');
  const box = h('dialog', {class: 'modal pair-guide-modal', 'aria-modal': 'true'},
    h('div', {class: 'dialog-head'}, h('h2', {class: 'dialog-title'}, '尚未配对'), btn('关闭', () => finish(), 'icon', 'close')),
    h('div', {class: 'dialog-body'}, body),
    h('div', {class: 'dialog-foot'}, h('div', {class: 'row dialog-actions'}, laterBtn, goPairBtn))
  );
  const timer = setInterval(async () => {
    if (stopped || !alive || Date.now() - since > PAIRING_WELCOME_MS) {
      clearInterval(timer);
      if (!stopped) finish();
      return;
    }
    try {
      const state = await rpc('state');
      if (stopped || !alive) return;
      if (state?.paired) {
        syncDelivery(state);
        finish();
        onPaired?.();
      }
    } catch { /* transient worker error: keep waiting */ }
  }, 1200);

  function finish() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    pairingPromptOpen = false;
    try { if (box.open) box.close(); } catch { /* ignore */ }
    box.remove();
  }
  box.addEventListener('close', finish, {once: true});
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      finish();
    }
  });
  document.body.append(box);
  try { box.showModal(); } catch { box.setAttribute('open', ''); }
}

function isSendMenuTarget(target) {
  if (!target || typeof target !== 'object') return false;
  if (target.page === 'send' || target.section === 'send') return true;
  return !!(target.options?.page === 'send' || target.options?.section === 'send');
}

function drainNativeSendCandidates() {
  // Unpaired: release any native tokens already staged by the OS context menu so
  // no stale file is sent after a later pairing, and guide the user to pair.
  invoke('take_send_files')
    .then((candidate) => {
      const files = Array.isArray(candidate?.files) ? candidate.files : [];
      const tokens = files.map(f => f?.token).filter(Boolean);
      if (tokens.length) return invoke('release_send_files', {tokens}).catch(() => {});
      return null;
    })
    .catch(() => {});
}

async function consumeSendMenu() {
  if (!alive) return;
  if (!delivery || !lastState?.paired) {
    clearTimeout(menuDrainTimer);
    menuDrainAgain = false;
    drainNativeSendCandidates();
    openPairingGuide(() => {
      // Re-check fresh state: tokens were drained while unpaired, so opening an
      // empty confirmation dialog after pairing is safer than never responding.
      void rpc('state').then((state) => {
        if (!alive || !state?.paired) return;
        applyState(state);
        if (delivery) return delivery.instance.send({});
      }).catch(() => {});
    });
    return;
  }
  if (menuDrainRunning) {
    menuDrainAgain = true;
    return;
  }
  menuDrainRunning = true;
  try {
    const active = delivery;
    await active.instance.fromMenu();
  } finally {
    menuDrainRunning = false;
  }
  // Re-check for a follow-up target while fromMenu was awaiting the bridge.
  if (menuDrainAgain) {
    menuDrainAgain = false;
    clearTimeout(menuDrainTimer);
    menuDrainTimer = setTimeout(() => {
      if (alive && delivery && lastState?.paired) void consumeSendMenu();
    }, 300);
  }
}

function applyState(state) {
  const prevOnline = lastState && lastState.paired && (lastState.status === 'online' || lastState.status === 'paused');
  lastState = state && typeof state === 'object' ? state : {};
  syncDelivery(lastState);
  const info = statusView(lastState);
  statusLabel.textContent = info.text;
  statusDot.className = 'status-dot' + (info.kind === 'good' ? ' good' : info.kind === 'warn' ? ' warn' : '');
  statusLabel.dataset.status = info.key;
  statusLabel.className = 'status-label small truncate' + (info.kind ? ' is-' + info.kind : '');

  const count = shareCount(lastState);
  const tail = deviceTail(lastState);
  const metaText = count > 0
    ? '已共享 ' + count + ' 项' + (tail ? ' · ' + tail : '')
    : (tail ? '设备尾号 ' + tail : '本机未开放共享');
  deviceMeta.textContent = metaText;

  const nowOnline = lastState.paired && (lastState.status === 'online' || lastState.status === 'paused');
  if (nowOnline && prevOnline !== nowOnline && currentPage === 'files') {
    window.dispatchEvent(new Event('files-state-recovered'));
  }
}

function applyExplorer(state) {
  lastExplorer = state && typeof state === 'object' ? state : null;
  const raw = lastExplorer && lastExplorer.Status === 'mounted' && typeof lastExplorer.Mounted === 'string'
    ? lastExplorer.Mounted.trim()
    : '';
  const match = /^([A-Za-z]):?[\\/]?$/.exec(raw);
  mountedLetter = match ? match[1].toUpperCase() : '';
  if (mountedLetter) {
    const text = '打开 ' + mountedLetter + ' 盘';
    openLabel.textContent = text;
    openBtn.title = text;
    openBtn.setAttribute('aria-label', text);
    openBtn.dataset.drive = mountedLetter;
  } else {
    openBtn.title = '打开设备盘';
    openBtn.setAttribute('aria-label', '打开设备盘');
    openBtn.removeAttribute('data-drive');
  }
  syncOpenWrap();
}

function syncOpenWrap() {
  document.querySelectorAll('.open-drive-wrap').forEach((wrap) => {
    wrap.hidden = !mountedLetter;
  });
}

function setWorkerDown(down) {
  if (down) {
    workerBar.hidden = false;
    if (!workerDown) {
      workerDown = true;
      toast('后台服务无响应', 'error');
    }
    return;
  }
  workerBar.hidden = true;
  workerDown = false;
}

function refresh() {
  if (!alive) return Promise.resolve();
  if (pollJob) return pollJob;
  pollJob = (async () => {
    const results = await Promise.allSettled([call('state'), call('explorerState')]);
    if (!alive) return;
    if (results[0].status === 'fulfilled') {
      applyState(results[0].value);
      setWorkerDown(false);
    } else {
      setWorkerDown(true);
    }
    applyExplorer(results[1].status === 'fulfilled' ? results[1].value : null);
  })().finally(() => { pollJob = null; });
  return pollJob;
}

async function retryWorker() {
  workerRetry.disabled = true;
  try { await refresh(); } finally { if (alive) workerRetry.disabled = false; }
}

async function openDrive() {
  if (!mountedLetter || openingDrive) return;
  openingDrive = true;
  openBtn.disabled = true;
  try {
    await rpc('explorerOpen');
  } catch (error) {
    if (alive) toast((error && error.message) || '无法打开设备盘', 'error');
  } finally {
    openingDrive = false;
    if (alive) {
      openBtn.disabled = false;
      void refresh();
    }
  }
}

function navigate(page, options) {
  try {
    const result = go(page, options || {});
    if (result && typeof result.catch === 'function') {
      result.catch(error => toast((error && error.message) || '无法切换页面', 'error'));
    }
  } catch (error) {
    toast((error && error.message) || '无法切换页面', 'error');
  }
}

function renderRailDevices() {
  if (!onlineDevices.length) {
    railDeviceList.replaceChildren(h('div', {class: 'rail-devices-empty'}, '暂无在线设备'));
    return;
  }
  railDeviceList.replaceChildren(...onlineDevices.slice(0, 12).map((device) => {
    const name = String(device.Name || '');
    return h('button', {
      class: 'rail-device',
      type: 'button',
      title: '打开设备：' + name,
      onclick: () => navigate('files', {path: name})
    },
      h('span', {class: 'rail-device-dot', 'aria-hidden': 'true'}),
      h('span', {class: 'truncate'}, name)
    );
  }));
}

function buildBrand() {
  logoMark.classList.add('brand-mark');
  document.title = 'Folio 书匣';
  return h('div', {class: 'brand', title: 'Folio 书匣'},
    logoMark,
    h('span', {class: 'brand-copy'},
      h('span', {class: 'brand-name'}, 'Folio'),
      h('span', {class: 'brand-sub'}, '书匣')
    )
  );
}

function buildNav() {
  const nav = h('nav', {class: 'side-nav', 'aria-label': '主导航'});
  for (const page of Object.keys(PAGES)) {
    const def = PAGES[page];
    const labelText = def.label;
    const button = h('button', {
      class: 'nav-item',
      type: 'button',
      title: def.label,
      onclick: () => navigate(page)
    }, icon(def.icon, 18), h('span', {class: 'nav-label'}, labelText));
    navButtons[page] = button;
    nav.append(button);
  }
  return nav;
}

function buildShell() {
    renderRailDevices();
    const railDevices = h('section', {class: 'rail-devices', 'aria-label': '在线设备'},
      h('div', {class: 'rail-devices-head'}, h('span', null, '在线设备')),
      railDeviceList
    );
    const openWrap = h('div', {class: 'open-drive-wrap', hidden: !mountedLetter}, openBtn);
    const footSwitch = h('div', {class: 'style-switch-slot'}, switchButton);
    quickHost = h('div', {class: 'rail-quick-host'});
    const railScroll = h('div', {class: 'rail-scroll'}, quickHost, railDevices);
    sidebar.append(
      buildBrand(),
      buildNav(),
      railScroll,
      h('div', {class: 'sidebar-foot'},
        h('div', {class: 'sidebar-divider', role: 'separator'}),
        h('div', {class: 'device-status'},
          h('div', {class: 'row'}, statusPillNode(statusView(lastState))),
          deviceMeta
        ),
        openWrap,
        footSwitch
      )
    );

  applyState(lastState || {});
  if (lastExplorer) applyExplorer(lastExplorer);
  updateNav();
}

function updateNav() {
  for (const page of Object.keys(navButtons)) {
    const button = navButtons[page];
    if (!button) continue;
    const active = page === currentPage;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function mountLibraryPage(host, {query, folder, selection}) {
  const access = createFileAccess();
  let mounted = true;
  const activeDelivery = delivery && lastState?.paired ? delivery : null;
  const cleanup = mountLibrary(host, {
    ...libraryOptions(access, activeDelivery
      ? {send: activeDelivery.instance.send, local: activeDelivery.instance.local}
      : {}),
    tab: currentPage, query, folder, selection,
    navigate(tab) {
      if (!mounted || PAGES[tab]?.mount !== mountLibraryPage) return;
      currentPage = tab;
      updateNav();
    }
  });
  return () => {
    mounted = false;
    access.dispose();
    cleanup?.();
  };
}

function showMountError(page, options, error) {
  const message = (error && error.message) || '未知错误';
  view.replaceChildren(
    h('div', {class: 'panel mount-error', role: 'alert'},
      h('div', {class: 'row'},
        icon('alert', 18),
        h('div', {class: 'grow'},
          h('div', {class: 'mount-error-title'}, '页面加载失败'),
          h('div', {class: 'small muted truncate', title: message}, message)
        ),
        btn('重试', () => mountPage(page, options), 'secondary', 'refresh')
      )
    )
  );
}

function mountPage(page, options) {
  const def = PAGES[page];
  if (!def) return;
  navEpoch++;
  void refresh();
  if (pageCleanup) {
    try { pageCleanup(); } catch { /* ignore cleanup error */ }
  }
  pageCleanup = null;
  currentPage = page;
  lastOptions = options && typeof options === 'object' ? options : {};
  view.replaceChildren();
  view.scrollTop = 0;
  updateNav();
  try {
    const cleanup = def.mount === mountFiles
      ? mountFiles(view, {...lastOptions, send: deliveryBridge(), quick: deliveryQuickApi()})
      : def.mount(view, lastOptions);
    if (typeof cleanup === 'function') pageCleanup = cleanup;
  } catch (error) {
    showMountError(page, lastOptions, error);
  }
}

function offerFolder(folder) {
  if (typeof folder !== 'string' || !folder) return;
  window.dispatchEvent(new CustomEvent('offer-folder', {detail: folder}));
}

function handlePage(detail) {
  if (detail && (detail.page === 'send' || detail.section === 'send'
      || detail.options?.page === 'send' || detail.options?.section === 'send')) {
    void consumeSendMenu();
    return;
  }
  const page = detail && PAGES[detail.page] ? detail.page : null;
  if (!page) return;
  navEpoch++;
  const options = detail.options && typeof detail.options === 'object' ? detail.options : {};
  if (page === currentPage) {
    if (PAGES[page].mount === mountLibraryPage) return mountPage(page, options);
    if (page === 'shares') offerFolder(options.folder);
    if (page === 'files' && typeof options.path === 'string') {
      window.dispatchEvent(new CustomEvent('files-navigate', {detail: options.path}));
    }
    return;
  }
  mountPage(page, options);
}

function onPage(event) {
  handlePage(event && event.detail ? event.detail : {});
}

function applyTarget(target) {
  if (isSendMenuTarget(target)) {
    if (currentPage === null) mountPage(lastState?.paired ? 'files' : 'shares', {});
    void consumeSendMenu();
    return;
  }
  let page = null;
  let options = {};
  if (target && typeof target === 'object' && PAGES[target.page]) {
    page = target.page;
    if (typeof target.folder === 'string' && target.folder) options = {folder: target.folder};
  } else {
    page = lastState && lastState.paired ? 'files' : 'shares';
  }
  if (page === currentPage) {
    if (page === 'shares') offerFolder(options.folder);
    return;
  }
  mountPage(page, options);
}

async function onNavigate() {
  if (navigateBusy) {
    navigateAgain = true;
    return;
  }
  navigateBusy = true;
  const epoch = navEpoch;
  try {
    const target = await invoke('take_target');
    if (!alive || epoch !== navEpoch) return;
    if (target) applyTarget(target);
  } catch (error) {
    if (alive && epoch === navEpoch) {
      toast((error && error.message) || '无法读取导航请求', 'error');
    }
  } finally {
    navigateBusy = false;
    if (navigateAgain && alive) {
      navigateAgain = false;
      void onNavigate();
    }
  }
}

const onDevices = (event) => {
  const rows = Array.isArray(event?.detail) ? event.detail : [];
  onlineDevices = rows.filter((row) => row && row.Name);
  renderRailDevices();
};

const onGlobalKeys = (event) => {
  if (!alive || event.ctrlKey || event.metaKey) return;
  if (event.altKey && !event.shiftKey && ['1', '2', '3'].includes(event.key)) {
    event.preventDefault();
    navigate(['files', 'shares', 'settings'][Number(event.key) - 1]);
  }
};

function dispose() {
  if (!alive) return;
  alive = false;
  clearInterval(pollTimer);
  clearTimeout(menuDrainTimer);
  window.removeEventListener('page', onPage);
  window.removeEventListener('islet-devices', onDevices);
  window.removeEventListener('keydown', onGlobalKeys);
  if (unlistenNavigate) {
    try { Promise.resolve(unlistenNavigate()).catch(() => {}); } catch { /* ignore */ }
    unlistenNavigate = null;
  }
  if (pageCleanup) { try { pageCleanup(); } catch { /* ignore */ } }
  if (downloadsCleanup) { try { downloadsCleanup(); } catch { /* ignore */ } }
  pageCleanup = null;
  downloadsCleanup = null;
  // Page close/refresh preserves persisted unsent tasks (instance.dispose()).
  disposeDelivery();
  if (quickHost) { quickHost.remove(); quickHost = null; }
}

async function boot() {
  buildShell();
  workspace.insertBefore(workerBar, view);
  window.addEventListener('page', onPage);
  window.addEventListener('local-state', e => applyState(e.detail));
  window.addEventListener('islet-devices', onDevices);
  window.addEventListener('keydown', onGlobalKeys);
  window.addEventListener('pagehide', dispose);

  try {
    const cleanup = mountDownloads(downloadsRoot);
    if (typeof cleanup === 'function') downloadsCleanup = cleanup;
  } catch (error) {
    toast((error && error.message) || '下载面板加载失败', 'error');
  }

  const startEpoch = navEpoch;
  const firstRefresh = refresh();
  pollTimer = setInterval(refresh, POLL_MS);

  let listenError = null;
  let targetError = null;
  let target = null;
  try {
    const events = window.__TAURI__ && window.__TAURI__.event;
    if (!events || typeof events.listen !== 'function') throw new Error('事件接口不可用');
    unlistenNavigate = await events.listen('navigate', onNavigate);
  } catch (error) {
    listenError = error;
  }
  if (!listenError) {
    try { target = await invoke('take_target'); } catch (error) { targetError = error; }
  }

  await firstRefresh;
  if (!alive) return;

  if (currentPage === null && navEpoch === startEpoch) applyTarget(target);
  // Non-Tauri preview / URL deep-link support for section/page='send'.
  const params = new URLSearchParams(window.location.search || '');
  if (currentPage === null || params.get('page') === 'send' || params.get('section') === 'send') {
    if (params.get('page') === 'send' || params.get('section') === 'send') {
      if (currentPage === null) mountPage(lastState?.paired ? 'files' : 'shares', {});
      void consumeSendMenu();
    }
  }
  if (listenError) {
    // Non-Tauri preview (e.g. offline harness): still show a working page without noise.
    mountPage('files', {});
  } else if (targetError && currentPage === null) {
    toast('无法读取导航请求', 'error');
    mountPage('files', {});
  }
}

boot();
