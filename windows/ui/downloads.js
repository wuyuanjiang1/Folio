import { h, icon, btn, rpc, toast, confirm, bytes } from './core.js';

/* 下载托盘：独立轮询 downloadStatus，无任务时隐藏，任务结束后保留至用户关闭。 */

const STATE_LABEL = {
  connecting: '连接中',
  working: '下载中',
  canceling: '正在取消',
  saving: '正在保存',
  done: '已完成',
  error: '下载失败',
  canceled: '已取消',
};
const ACTIVE_STATES = new Set(['connecting', 'working', 'canceling', 'saving']);
const TERMINAL_STATES = new Set(['done', 'error', 'canceled']);

const ACTIVE_MS = 400;
const IDLE_MS = 3000;
const HOT_MS = 6000;

const EXT_ICON = new Map();
const EXT_GROUPS = {
  image: ['png', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'bmp', 'avif', 'heic', 'heif', 'svg', 'ico', 'tif', 'tiff'],
  video: ['mp4', 'mkv', 'mov', 'avi', 'wmv', 'flv', 'webm', 'm4v', 'mpg', 'mpeg', 'rmvb', '3gp'],
  audio: ['mp3', 'flac', 'wav', 'aac', 'ogg', 'm4a', 'wma', 'opus', 'ape', 'aiff'],
  zip: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'iso'],
  text: ['txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'rtf', 'nfo', 'srt', 'ass', 'vtt'],
  code: [
    'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'jsonc', 'xml', 'yaml', 'yml', 'toml', 'ini',
    'conf', 'cfg', 'env', 'html', 'htm', 'css', 'scss', 'less', 'py', 'java', 'kt', 'c', 'h',
    'cpp', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'sh', 'bash', 'ps1', 'bat', 'cmd', 'sql', 'vue',
    'svelte', 'lua', 'pl', 'swift', 'dart',
  ],
};
for (const [kind, list] of Object.entries(EXT_GROUPS)) for (const ext of list) EXT_ICON.set(ext, kind);

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function signed(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return n < lo ? lo : n > hi ? hi : n;
}

function fmtEta(sec) {
  const t = Math.max(0, Math.round(sec));
  const hh = Math.floor(t / 3600);
  const mm = Math.floor((t % 3600) / 60);
  const ss = t % 60;
  const pad = (n) => (n < 10 ? '0' + n : String(n));
  if (hh > 0) return `${hh} 小时 ${pad(mm)} 分 ${pad(ss)} 秒`;
  if (mm > 0) return `${mm} 分 ${pad(ss)} 秒`;
  return `${ss} 秒`;
}

function cleanMsg(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

function displayName(s) {
  const raw = String(s ?? '').trim().replace(/[\\/]+$/, '');
  const base = raw.split(/[\\/]+/).filter(Boolean).pop();
  return base || raw || '未命名文件';
}

function iconKindFor(name) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return 'file';
  return EXT_ICON.get(name.slice(dot + 1).toLowerCase()) || 'file';
}

function errorText(e, fallback) {
  const m = e && e.message ? String(e.message) : '';
  return m || fallback;
}

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function show(el, on) {
  if (on) {
    if (el.hidden) el.hidden = false;
    if (el.style.display === 'none') el.style.display = '';
  } else {
    if (!el.hidden) el.hidden = true;
    if (el.style.display !== 'none') el.style.display = 'none';
  }
}

function toggle(el, cls, on) {
  const want = !!on;
  if (el.classList.contains(cls) !== want) el.classList.toggle(cls, want);
}

function setDisabled(el, on) {
  const want = !!on;
  if (el.disabled !== want) el.disabled = want;
}

function normalize(raw) {
  let src = raw;
  if (Array.isArray(src)) src = src.length ? src[src.length - 1] : null;
  if (!src || typeof src !== 'object') return null;
  const id = src.ID ?? src.id ?? src.Job ?? src.job;
  if (id === undefined || id === null || id === '') return null;
  const rawState = String(src.State ?? src.state ?? '').trim().toLowerCase();
  const state = STATE_LABEL[rawState] ? rawState : (rawState || 'connecting');
  return {
    id: String(id),
    name: String(src.Name ?? src.name ?? ''),
    state,
    message: String(src.Message ?? src.message ?? ''),
    bytes: num(src.Bytes ?? src.bytes),
    total: num(src.Total ?? src.total),
    rate: num(src.BytesPerSecond ?? src.bytesPerSecond),
    remaining: signed(src.RemainingSeconds ?? src.remainingSeconds, -1),
    stalled: Boolean(src.Stalled ?? src.stalled),
  };
}

export function mountDownloads(root) {
  if (!root) return () => {};

  const iconEl = h('span', { class: 'dl-icon', 'aria-hidden': 'true' }, icon('file', 20));
  const nameEl = h('span', { class: 'dl-name truncate' });
  const tagEl = h('span', { class: 'dl-tag pill warn small' });
  const stateEl = h('span', { class: 'dl-state', 'aria-live': 'polite' });
  const msgEl = h('span', { class: 'dl-msg truncate small' });
  const fillEl = h('div', { class: 'dl-bar-fill' });
  const barEl = h(
    'div',
    { class: 'dl-bar', role: 'progressbar', 'aria-label': '下载进度', 'aria-valuemin': '0', 'aria-valuemax': '100' },
    fillEl
  );
  const percentEl = h('span', { class: 'dl-percent' });
  const bytesEl = h('span', { class: 'dl-bytes' });
  const rateEl = h('span', { class: 'dl-rate' });
  const etaEl = h('span', { class: 'dl-eta' });

  const cancelBtn = btn('取消', () => { void cancelFlow(); }, 'ghost');
  cancelBtn.classList.add('dl-action', 'dl-cancel');
  cancelBtn.title = '取消此下载';

  const closeBtn = btn('关闭', () => { void closeFlow(); }, 'ghost');
  closeBtn.classList.add('dl-action', 'dl-close');
  closeBtn.title = '从下载列表移除';

  const dock = h(
    'section',
    { class: 'dl-dock', role: 'region', 'aria-label': '下载任务' },
    h(
      'div',
      { class: 'dl-row' },
      iconEl,
      h(
        'div',
        { class: 'dl-info' },
        h('div', { class: 'dl-title' }, nameEl, tagEl),
        h('div', { class: 'dl-sub' }, stateEl, msgEl)
      ),
      h('div', { class: 'dl-track' }, barEl, h('div', { class: 'dl-stats' }, percentEl, bytesEl, rateEl, etaEl)),
      h('div', { class: 'dl-actions' }, cancelBtn, closeBtn)
    )
  );

  let destroyed = false;
  let busy = false;
  let again = false;
  let timer = null;
  let hotUntil = 0;
  let current = null;
  let pendingCancelId = null;
  let dismissedId = null;
  let cancelBusy = false;
  let closeBusy = false;
  let confirming = false;
  let iconKind = 'file';
  let lastFill = '';

  show(tagEl, false);
  show(msgEl, false);
  show(percentEl, false);
  show(bytesEl, false);
  show(rateEl, false);
  show(etaEl, false);
  show(cancelBtn, false);
  show(closeBtn, false);

  root.hidden = true;
  root.classList.add('dl-host');
  root.appendChild(dock);

  function render() {
    const t = current;
    if (!t) {
      if (!root.hidden) root.hidden = true;
      return;
    }
    if (root.hidden) root.hidden = false;

    const state = t.state;
    const terminal = TERMINAL_STATES.has(state);
    const active = ACTIVE_STATES.has(state);
    const stalled = !terminal && t.stalled && state === 'working';
    const pending = pendingCancelId !== null && pendingCancelId === t.id && !terminal;

    const name = displayName(t.name);
    setText(nameEl, name);
    if (nameEl.title !== name) nameEl.title = name;

    const kind = iconKindFor(name);
    if (kind !== iconKind) {
      iconKind = kind;
      iconEl.replaceChildren(icon(kind, 20));
    }

    let label = STATE_LABEL[state] || state || '准备中';
    if (pending) label = '正在取消';
    setText(stateEl, label);
    if (stateEl.dataset.state !== state) stateEl.dataset.state = state;
    toggle(stateEl, 'is-muted', state === 'connecting' || state === 'canceling' || pending);
    toggle(stateEl, 'is-warn', stalled && !pending);
    toggle(stateEl, 'is-ok', state === 'done');
    toggle(stateEl, 'is-error', state === 'error');

    const tagText = stalled && !pending ? '等待网络' : '';
    setText(tagEl, tagText);
    show(tagEl, tagText !== '');

    const msg = cleanMsg(t.message);
    setText(msgEl, msg);
    if (msgEl.title !== msg) msgEl.title = msg;
    show(msgEl, msg !== '');
    toggle(msgEl, 'is-error', state === 'error');

    const knownTotal = t.total > 0;
    let pct = 0;
    if (state === 'done') pct = 100;
    else if (knownTotal) pct = clamp((t.bytes / t.total) * 100, 0, 100);
    const indeterminate = !knownTotal && !terminal;

    const fillWidth = indeterminate ? '' : pct.toFixed(1) + '%';
    if (lastFill !== fillWidth) {
      lastFill = fillWidth;
      fillEl.style.width = fillWidth;
    }
    toggle(barEl, 'is-indeterminate', indeterminate);
    toggle(barEl, 'is-stalled', stalled && !pending);
    if (barEl.dataset.state !== state) barEl.dataset.state = state;
    if (indeterminate) {
      if (barEl.hasAttribute('aria-valuenow')) barEl.removeAttribute('aria-valuenow');
    } else {
      const now = String(Math.round(pct));
      if (barEl.getAttribute('aria-valuenow') !== now) barEl.setAttribute('aria-valuenow', now);
    }

    const pctText = indeterminate ? '' : state === 'done' ? '100%' : `${Math.floor(pct)}%`;
    const bytesText = knownTotal ? `${bytes(t.bytes)} / ${bytes(t.total)}` : bytes(t.bytes);
    let rateText = '';
    let etaText = '';
    if (active) {
      rateText = !stalled && t.rate > 0 ? `${bytes(t.rate)}/s` : '—';
      etaText = !stalled && t.remaining > 0 ? `剩余 ${fmtEta(t.remaining)}` : '—';
    }

    setText(percentEl, pctText);
    show(percentEl, pctText !== '');
    setText(bytesEl, bytesText);
    show(bytesEl, bytesText !== '');
    setText(rateEl, rateText);
    show(rateEl, rateText !== '');
    setText(etaEl, etaText);
    show(etaEl, etaText !== '');

    show(cancelBtn, !terminal);
    setDisabled(cancelBtn, cancelBusy || confirming || pending || state === 'canceling');
    toggle(cancelBtn, 'is-busy', pending || state === 'canceling' || cancelBusy);
    show(closeBtn, terminal);
    setDisabled(closeBtn, closeBusy);

    if (dock.dataset.state !== state) dock.dataset.state = state;
    toggle(dock, 'is-active', active && !terminal);
    toggle(dock, 'is-terminal', terminal);
    toggle(dock, 'is-done', state === 'done');
    toggle(dock, 'is-error', state === 'error');
    toggle(dock, 'is-canceled', state === 'canceled');
    toggle(dock, 'is-stalled', stalled && !pending);
    toggle(dock, 'is-canceling', pending || state === 'canceling');
  }

  function applyTask(raw) {
    const t = normalize(raw);
    if (!t) {
      dismissedId = null;
      pendingCancelId = null;
      if (current) current = null;
      render();
      return;
    }
    if (dismissedId !== null) {
      if (t.id !== dismissedId) dismissedId = null;
      else if (TERMINAL_STATES.has(t.state)) {
        if (current) current = null;
        render();
        return;
      } else dismissedId = null;
    }
    if (pendingCancelId !== null && (pendingCancelId !== t.id || TERMINAL_STATES.has(t.state))) {
      pendingCancelId = null;
    }
    current = t;
    render();
  }

  function schedule(ms) {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (destroyed) return;
    timer = setTimeout(tick, ms);
  }

  async function tick() {
    timer = null;
    if (destroyed) return;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    let raw = null;
    let failed = false;
    try {
      raw = await rpc('downloadStatus');
    } catch {
      failed = true;
    }
    busy = false;
    if (destroyed) return;
    const rerun = again;
    again = false;
    if (!failed) applyTask(raw);
    const active = (current && ACTIVE_STATES.has(current.state)) || Date.now() < hotUntil;
    if (rerun) schedule(0);
    else schedule(active ? ACTIVE_MS : IDLE_MS);
  }

  function refreshNow() {
    if (destroyed) return;
    if (busy) {
      again = true;
      return;
    }
    schedule(0);
  }

  function onStarted() {
    if (destroyed) return;
    hotUntil = Date.now() + HOT_MS;
    refreshNow();
  }

  async function cancelFlow() {
    const t = current;
    if (destroyed || !t || cancelBusy || confirming) return;
    if (!ACTIVE_STATES.has(t.state)) return;
    if (pendingCancelId !== null && pendingCancelId === t.id) return;

    const nm = displayName(t.name);
    confirming = true;
    render();
    let ok = false;
    try {
      ok = await confirm('取消下载', `将取消“${nm}”的下载，未完成的部分不会保留。`, '取消下载', true);
    } catch {
      ok = false;
    }
    confirming = false;
    if (destroyed) return;
    if (!ok) {
      render();
      return;
    }

    const id = t.id;
    cancelBusy = true;
    render();
    let accepted = false;
    try {
      const res = await rpc('fileCancel', { Job: t.id });
      accepted = res !== false;
    } catch (e) {
      if (!destroyed) toast(errorText(e, '取消下载失败'), 'error');
    }
    cancelBusy = false;
    if (destroyed) return;
    if (accepted) {
      pendingCancelId = id;
      hotUntil = Date.now() + HOT_MS;
      toast('正在取消下载', 'info');
    }
    render();
    refreshNow();
  }

  async function closeFlow() {
    const t = current;
    if (destroyed || !t || closeBusy || !TERMINAL_STATES.has(t.state)) return;
    closeBusy = true;
    render();
    try {
      await rpc('fileDone', { Job: t.id });
      if (destroyed) return;
      dismissedId = t.id;
      if (current && current.id === t.id) current = null;
      pendingCancelId = null;
      render();
      refreshNow();
    } catch (e) {
      if (!destroyed) toast(errorText(e, '关闭任务失败'), 'error');
    } finally {
      closeBusy = false;
      if (!destroyed) render();
    }
  }

  window.addEventListener('download-started', onStarted);
  refreshNow();

  return function cleanup() {
    if (destroyed) return;
    destroyed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    window.removeEventListener('download-started', onStarted);
    try {
      dock.remove();
    } catch {
      /* ignore */
    }
    root.hidden = true;
    root.classList.remove('dl-host');
    current = null;
    pendingCancelId = null;
    busy = false;
    again = false;
  };
}
