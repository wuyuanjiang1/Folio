const SVG_NS = 'http://www.w3.org/2000/svg';

const ICONS = {
  folder: [
    'M3.5 6.8A1.8 1.8 0 0 1 5.3 5h3.1l1.8 2h8.5a1.8 1.8 0 0 1 1.8 1.8v8.4a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8z'
  ],
  folderPlus: [
    'M3.5 6.8A1.8 1.8 0 0 1 5.3 5h3.1l1.8 2h8.5a1.8 1.8 0 0 1 1.8 1.8v8.4a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8z',
    'M12 10.8v5M9.5 13.3h5'
  ],
  file: [
    'M6.5 5A1.5 1.5 0 0 1 8 3.5h5.8L18.5 8.2V19a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 19z',
    'M13.8 3.5v4.7h4.7'
  ],
  image: [
    'M4 6A2 2 0 0 1 6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z',
    'M8.8 7.6a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 1 0 0-2.6z',
    'M4.5 17.2l4.4-4.3 3.4 3.2 2.7-2.5 4.5 4.2'
  ],
  text: [
    'M6 5h12M6 9.5h12M6 14h12M6 18.5h7.5'
  ],
  video: [
    'M4.5 7A2 2 0 0 1 6.5 5h11a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2z',
    'M10 9.2l5 2.8-5 2.8z'
  ],
  audio: [
    'M9 17.5V6l8-2v11.5',
    'M6.6 15.3a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 1 0 0-4.4z',
    'M14.6 13.3a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 1 0 0-4.4z'
  ],
  zip: [
    'M7 4.5h10A1.5 1.5 0 0 1 18.5 6v13a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V6A1.5 1.5 0 0 1 7 4.5z',
    'M10.6 4.5v2.2M13.4 6.7v2.2M10.6 8.9v2.2M13.4 11.1v2.2M10.6 13.3v2.2',
    'M12 16.2v1.6'
  ],
  code: [
    'M9 7.8L4.8 12 9 16.2M15 7.8L19.2 12 15 16.2M13.2 5.5l-2.4 13'
  ],
  download: [
    'M12 4v10.6M7.8 10.4L12 14.6l4.2-4.2M5 19.5h14'
  ],
  eye: [
    'M2.8 12C5.8 7.6 8.9 6 12 6s6.2 1.6 9.2 6c-3 4.4-6.1 6-9.2 6s-6.2-1.6-9.2-6z',
    'M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5z'
  ],
  chevron: [
    'M9.5 5.5L16 12l-6.5 6.5'
  ],
  back: [
    'M19 12H5M11 6l-6 6 6 6'
  ],
  up: [
    'M12 19V5M6 11l6-6 6 6'
  ],
  refresh: [
    'M4.8 12A7.6 7.6 0 0 1 18.6 7.8',
    'M18.6 3.4v4.4h-4.4',
    'M19.2 12A7.6 7.6 0 0 1 5.4 16.2',
    'M5.4 20.6V16.2h4.4'
  ],
  search: [
    'M11 4.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 1 0 0-13z',
    'M15.8 15.8L20 20'
  ],
  star: [
    'M12 3l2.95 5.95 6.55.95-4.75 4.64 1.12 6.46L12 17.93 6.13 21l1.12-6.46-4.75-4.64 6.55-.95z'
  ],
  transfer: [
    'M3.5 8h16l-4.2-4.2M20.5 16h-16l4.2 4.2'
  ],
  drive: [
    'M3.8 11.2l2-5.4A2 2 0 0 1 7.7 4.5h8.6a2 2 0 0 1 1.9 1.3l2 5.4v4.6a2 2 0 0 1-2 2H5.8a2 2 0 0 1-2-2z',
    'M3.9 11.2h16.2',
    'M7.2 14.8h.01M10.2 14.8h.01'
  ],
  usb: [
    'M7.5 8.5A1.5 1.5 0 0 1 9 7h6a1.5 1.5 0 0 1 1.5 1.5V19a1.5 1.5 0 0 1-1.5 1.5H9A1.5 1.5 0 0 1 7.5 19z',
    'M9.5 7V4h5v3',
    'M11 10.8h2M11 13.8h2'
  ],
  computer: [
    'M5 6.5A1.5 1.5 0 0 1 6.5 5h11A1.5 1.5 0 0 1 19 6.5V15H5z',
    'M3 15.2h18a.8.8 0 0 1 .8.8v1.1a2 2 0 0 1-2 2H4.2a2 2 0 0 1-2-2V16a.8.8 0 0 1 .8-.8z'
  ],
  server: [
    'M5.2 4.5h13.6A1.2 1.2 0 0 1 20 5.7v3.6a1.2 1.2 0 0 1-1.2 1.2H5.2A1.2 1.2 0 0 1 4 9.3V5.7a1.2 1.2 0 0 1 1.2-1.2z',
    'M5.2 13.5h13.6a1.2 1.2 0 0 1 1.2 1.2v3.6a1.2 1.2 0 0 1-1.2 1.2H5.2A1.2 1.2 0 0 1 4 18.3v-3.6a1.2 1.2 0 0 1 1.2-1.2z',
    'M7.5 7.5h.01M7.5 16.5h.01',
    'M11 7.5h5.5M11 16.5h5.5'
  ],
  shield: [
    'M12 3.5l7.5 2.7v5.2c0 4.5-3 7-7.5 9.1-4.5-2.1-7.5-4.6-7.5-9.1V6.2z',
    'M8.8 11.8l2.2 2.2 4.2-4.2'
  ],
  check: [
    'M5 12.5l4.5 4.5L19 7.5'
  ],
  close: [
    'M6 6l12 12M18 6L6 18'
  ],
  plus: [
    'M12 5v14M5 12h14'
  ],
  settings: [
    'M12 5a7 7 0 1 0 0 14 7 7 0 1 0 0-14z',
    'M12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 1 0 0-5.6z',
    'M19 12h2M3 12h2M12 5V3M12 19v2',
    'M16.95 7.05l1.4-1.4M7.05 7.05l-1.4-1.4M16.95 16.95l1.4 1.4M7.05 16.95l-1.4 1.4'
  ],
  link: [
    'M9 7.5H7.5a4.5 4.5 0 0 0 0 9H9',
    'M15 7.5h1.5a4.5 4.5 0 0 1 0 9H15',
    'M8.5 12h7'
  ],
  pause: [
    'M9 5v14M15 5v14'
  ],
  play: [
    'M8.5 5.5l10.5 6.5-10.5 6.5z'
  ],
  open: [
    'M3.5 8.4V6.8A1.8 1.8 0 0 1 5.3 5h3.1l1.8 2h6.3a1.8 1.8 0 0 1 1.8 1.8v1.6',
    'M3.6 10.4h16.7a1 1 0 0 1 .96 1.3l-1.7 6.2a2 2 0 0 1-1.93 1.5H5.4a1.8 1.8 0 0 1-1.8-1.8z'
  ],
  alert: [
    'M12 4.2l8.7 14.8a1 1 0 0 1-.87 1.5H4.17a1 1 0 0 1-.87-1.5z',
    'M12 9.5v4.5',
    'M12 17h.01'
  ],
  trash: [
    'M4.5 6.5h15',
    'M9.5 6.5V4.8a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1.7',
    'M6.6 6.5l.85 12.2A1.8 1.8 0 0 0 9.25 20.5h5.5a1.8 1.8 0 0 0 1.8-1.8l.85-12.2',
    'M10 10.5v6M14 10.5v6'
  ],
  copy: [
    'M9.5 8H18.5A1.5 1.5 0 0 1 20 9.5v9A1.5 1.5 0 0 1 18.5 20h-9A1.5 1.5 0 0 1 8 18.5v-9A1.5 1.5 0 0 1 9.5 8z',
    'M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8'
  ],
  globe: [
    'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17z',
    'M3.7 12h16.6',
    'M12 3.5c2.4 2.3 3.6 5.1 3.6 8.5S14.4 18.2 12 20.5c-2.4-2.3-3.6-5.1-3.6-8.5S9.6 5.8 12 3.5z'
  ],
  grid: [
    'M4.5 5.5A1 1 0 0 1 5.5 4.5h4A1 1 0 0 1 10.5 5.5v4A1 1 0 0 1 9.5 10.5h-4A1 1 0 0 1 4.5 9.5z',
    'M13.5 5.5A1 1 0 0 1 14.5 4.5h4A1 1 0 0 1 19.5 5.5v4A1 1 0 0 1 18.5 10.5h-4A1 1 0 0 1 13.5 9.5z',
    'M4.5 14.5A1 1 0 0 1 5.5 13.5h4A1 1 0 0 1 10.5 14.5v4A1 1 0 0 1 9.5 19.5h-4A1 1 0 0 1 4.5 18.5z',
    'M13.5 14.5A1 1 0 0 1 14.5 13.5h4A1 1 0 0 1 19.5 14.5v4A1 1 0 0 1 18.5 19.5h-4A1 1 0 0 1 13.5 18.5z'
  ],
  list: [
    'M8.5 6h11.5M8.5 12h11.5M8.5 18h11.5',
    'M4.5 6h.01M4.5 12h.01M4.5 18h.01'
  ],
  more: [
    'M6 12h.01M12 12h.01M18 12h.01'
  ],
  clock: [
    'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17z',
    'M12 7.5V12l3.2 2'
  ],
  home: [
    'M3.5 11L12 4l8.5 7',
    'M5.5 9.6V19A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V9.6',
    'M9.8 20.5v-5.2a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1v5.2'
  ],
  info: [
    'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17z',
    'M12 11v5.5',
    'M12 7.6h.01'
  ],
  arrowRight: [
    'M4.5 12h15M13.5 6l6 6-6 6'
  ],
  chevronDown: [
    'M5.5 9.5L12 16l6.5-6.5'
  ],
  network: [
    'M12 3.8a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 1 0 0-4.6z',
    'M6 15.2a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 1 0 0-4.6z',
    'M18 15.2a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 1 0 0-4.6z',
    'M10.7 8.3L7.3 15M13.3 8.3l3.4 6.7M8.3 17.5h7.4'
  ],
  lock: [
    'M6 10.5h12a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 19v-7A1.5 1.5 0 0 1 6 10.5z',
    'M8 10.5V8a4 4 0 0 1 8 0v2.5',
    'M12 14.5v2.2'
  ],
  checkCircle: [
    'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17z',
    'M8.2 12.2l2.5 2.5 5.1-5.2'
  ],
  external: [
    'M13.5 4.5h6v6',
    'M19.5 4.5L11 13',
    'M10 5H6.5A2 2 0 0 0 4.5 7v10.5a2 2 0 0 0 2 2H17a2 2 0 0 0 2-2V14'
  ],
  minus: [
    'M5 12h14'
  ],
  exit: [
    'M9.5 4H5.5A1.5 1.5 0 0 0 4 5.5v13A1.5 1.5 0 0 0 5.5 20h4',
    'M9.5 12H20',
    'M16 8l4 4-4 4'
  ],
  monitor: [
    'M4.5 5A1.5 1.5 0 0 1 6 3.5h12A1.5 1.5 0 0 1 19.5 5v9a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 14z',
    'M9 20h6',
    'M12 15.5V20'
  ]
};

const isNode = (v) => typeof Node !== 'undefined' && v instanceof Node;

function toClass(v) {
  if (Array.isArray(v)) return v.filter(Boolean).join(' ');
  if (v && typeof v === 'object') return Object.keys(v).filter((k) => v[k]).join(' ');
  return v == null ? '' : String(v);
}

function append(el, child) {
  if (child === null || child === undefined || child === false || child === true) return;
  if (Array.isArray(child)) {
    for (const c of child) append(el, c);
    return;
  }
  if (isNode(child)) {
    el.appendChild(child);
    return;
  }
  el.appendChild(document.createTextNode(String(child)));
}

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props !== null && props !== undefined && (typeof props !== 'object' || Array.isArray(props) || isNode(props))) {
    children.unshift(props);
    props = null;
  } else if (props === undefined) {
    props = null;
  }

  let hasValue = false;
  let pendingValue;

  if (props) {
    for (const key of Object.keys(props)) {
      const v = props[key];
      if (v === undefined || v === null) continue;

      if (key === 'class' || key === 'className') {
        const cls = toClass(v);
        if (cls) el.setAttribute('class', cls);
        continue;
      }

      if (key === 'style') {
        if (typeof v === 'string') {
          el.style.cssText = v;
        } else if (typeof v === 'object') {
          for (const sk of Object.keys(v)) {
            const sv = v[sk];
            if (sv === undefined || sv === null) continue;
            if (sk.startsWith('--')) el.style.setProperty(sk, String(sv));
            else el.style[sk] = String(sv);
          }
        }
        continue;
      }

      if (key === 'dataset' && typeof v === 'object') {
        for (const dk of Object.keys(v)) {
          const dv = v[dk];
          if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
        }
        continue;
      }

      if (key === 'value') {
        pendingValue = v;
        hasValue = true;
        continue;
      }

      if (key.length > 2 && key.startsWith('on')) {
        if (typeof v === 'function') el.addEventListener(key.slice(2).toLowerCase(), v);
        continue;
      }

      if (key.startsWith('aria-') || key.startsWith('data-')) {
        el.setAttribute(key, String(v));
        continue;
      }

      if (typeof v === 'boolean') {
        if (key in el) {
          try { el[key] = v; } catch {}
        }
        if (v) el.setAttribute(key, '');
        else el.removeAttribute(key);
        continue;
      }

      if (key in el) {
        try {
          el[key] = v;
          continue;
        } catch {}
      }
      el.setAttribute(key, String(v));
    }
  }

  for (const child of children) append(el, child);

  if (hasValue) {
    try {
      if (el.tagName === 'SELECT' && Array.isArray(pendingValue)) {
        const wanted = new Set(pendingValue.map(String));
        for (const opt of el.options) opt.selected = wanted.has(opt.value);
      } else {
        el.value = pendingValue == null ? '' : String(pendingValue);
      }
    } catch {}
  }

  return el;
}

export function icon(name, size = 18) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'ico');

  const paths = ICONS[name] || ICONS.file;
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

export function btn(label, callback, kind = 'secondary', iconName = '') {
  const k = kind || 'secondary';
  const b = h('button', { type: 'button', class: k });
  if (typeof callback === 'function') b.addEventListener('click', callback);
  if (iconName) b.appendChild(icon(iconName, k === 'icon' ? 18 : 16));
  if (label !== undefined && label !== null && String(label) !== '') {
    if (k === 'icon') {
      b.title = String(label);
      b.setAttribute('aria-label', String(label));
      if (!iconName) b.appendChild(h('span', null, String(label)));
    } else {
      b.appendChild(h('span', null, String(label)));
    }
  }
  return b;
}

function normalizeError(err) {
  if (err instanceof Error) return err;
  if (typeof err === 'string') return new Error(err || '操作失败');
  if (err && typeof err === 'object') {
    if (typeof err.message === 'string' && err.message) return new Error(err.message);
    try {
      const text = JSON.stringify(err);
      if (text && text !== '{}') return new Error(text);
    } catch {}
  }
  return new Error(err === undefined || err === null || err === '' ? '操作失败' : String(err));
}

export async function invoke(cmd, args = {}) {
  if (typeof window === 'undefined' || !window.__TAURI__ || !window.__TAURI__.core) {
    throw new Error('原生桥不可用');
  }
  const core = window.__TAURI__.core;
  if (typeof core.invoke !== 'function') throw new Error('原生桥不可用');
  try {
    return await core.invoke(cmd, args ?? {});
  } catch (err) {
    throw normalizeError(err);
  }
}

export async function rpc(Op, fields = {}) {
  return invoke('request', { payload: { ...fields, Op } });
}

export function toast(message, kind = 'info') {
  let host = document.getElementById('toasts');
  if (!host) {
    host = h('div', { id: 'toasts', class: 'toasts', 'aria-live': 'polite' });
    (document.body || document.documentElement).appendChild(host);
  }

  const k = kind === 'error' ? 'error' : kind === 'success' ? 'success' : 'info';
  const glyph = k === 'error' ? 'alert' : k === 'success' ? 'checkCircle' : 'info';
  const node = h('div', { class: `toast ${k}`, role: k === 'error' ? 'alert' : 'status' },
    icon(glyph, 16),
    h('span', { class: 'toast-msg' }, String(message ?? ''))
  );

  while (host.children.length >= 4) host.firstElementChild.remove();
  host.appendChild(node);

  let removed = false;
  const dismiss = () => {
    if (removed) return;
    removed = true;
    node.classList.add('out');
    setTimeout(() => node.remove(), 200);
  };
  const timer = setTimeout(dismiss, k === 'error' ? 4500 : 3000);
  node.addEventListener('click', () => {
    clearTimeout(timer);
    dismiss();
  }, { once: true });

  return node;
}

function closeDialog(box) {
  if (!box) return;
  try {
    if (box.open) box.close();
  } catch {}
  if (box.isConnected && box.hasAttribute('open')) {
    box.removeAttribute('open');
    box.dispatchEvent(new Event('close'));
  }
}

export function dialog(title, bodyNode, footerNode = null) {
  let box;

  const closeBox = () => closeDialog(box);
  const closeBtn = btn('关闭', closeBox, 'icon', 'close');
  closeBtn.classList.add('dialog-close');

  const titleEl = h('h2', { class: 'dialog-title' });
  append(titleEl, title == null ? '' : title);

  const head = h('div', { class: 'dialog-head' }, titleEl, closeBtn);
  const body = h('div', { class: 'dialog-body' });
  append(body, bodyNode);

  const foot = h('div', { class: 'dialog-foot' });
  if (footerNode === null || footerNode === undefined) foot.hidden = true;
  else append(foot, footerNode);

  box = h('dialog', { class: 'modal', 'aria-modal': 'true' }, head, body, foot);

  box.addEventListener('close', () => box.remove(), { once: true });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeBox();
    }
  });
  box.addEventListener('click', (e) => {
    if (e.target !== box) return;
    const r = box.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      closeBox();
    }
  });

  (document.body || document.documentElement).appendChild(box);

  if (typeof box.showModal === 'function') {
    try { box.showModal(); } catch { box.setAttribute('open', ''); }
  } else {
    box.setAttribute('open', '');
  }

  return box;
}

export function confirm(title, description, okLabel = '确定', danger = false) {
  return new Promise((resolve) => {
    let settled = false;
    let box;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      closeDialog(box);
    };

    const cancelBtn = btn('取消', () => finish(false));
    const okBtn = btn(String(okLabel || '确定'), () => finish(true), danger ? 'danger' : 'primary');
    const actions = h('div', {
      class: 'row dialog-actions',
      style: 'justify-content:flex-end'
    }, cancelBtn, okBtn);

    const body = isNode(description)
      ? description
      : h('p', { class: 'dialog-desc muted' }, description == null ? '' : String(description));

    box = dialog(title, body, actions);
    box.addEventListener('close', () => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, { once: true });

    try { (danger ? cancelBtn : okBtn).focus(); } catch {}
  });
}

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];

export function bytes(n) {
  let v = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(v) || v < 0) return '—';

  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }

  if (i === 0) return `${Math.round(v)} B`;

  let text = v >= 100 ? v.toFixed(0) : v.toFixed(1);
  if (Number(text) >= 1024 && i < UNITS.length - 1) {
    i += 1;
    v /= 1024;
    text = v >= 100 ? v.toFixed(0) : v.toFixed(1);
  }
  if (text.includes('.') && text.endsWith('0')) text = text.slice(0, -2);
  return `${text} ${UNITS[i]}`;
}

export function prettyDate(sec) {
  if (sec === null || sec === undefined || sec === '') return '—';
  const n = sec instanceof Date ? sec.getTime() / 1000 : Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '—';

  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime()) || d.getFullYear() === 1970) return '—';

  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function go(page, options = {}) {
  window.dispatchEvent(new CustomEvent('page', { detail: { page, options } }));
}
