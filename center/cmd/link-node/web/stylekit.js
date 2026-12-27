// Shared across the desktop clients and both Go web views. No network or native calls.
const modes = {
  light: ['浅色', '浅灰侧栏与白色工作区'],
  dark: ['深色', '深灰背景与柔和蓝色'],
  auto: ['跟随系统', '随系统明暗设置自动切换'],
}
const appearance = window.matchMedia('(prefers-color-scheme: dark)')
let initialized = false
const key = 'islet-theme'
const valid = (v) => typeof v === 'string' && Object.hasOwn(modes, v)

function render(mode) {
  const el = document.documentElement
  const theme = mode === 'auto' ? (appearance.matches ? 'dark' : 'light') : mode
  // Apply the whole palette in one frame. Mixing light button fills with
  // dark-mode labels during a hover transition makes actions unreadable.
  if (el.dataset.theme && el.dataset.theme !== theme) {
    el.dataset.changingTheme = ''
    requestAnimationFrame(() => requestAnimationFrame(() => delete el.dataset.changingTheme))
  }
  el.dataset.theme = theme
  el.dataset.mode = mode
  const tint = document.querySelector('meta[name="theme-color"]')
  if (tint) tint.content = theme === 'dark' ? '#171a20' : '#ffffff'
  window.dispatchEvent(new CustomEvent('islet-theme', { detail: { mode, theme } }))
}

export function setStyle(mode) {
  if (!valid(mode)) return
  try {
    localStorage.setItem(key, mode)
  } catch {
    /* private webview */
  }
  render(mode)
}
export function initStyle() {
  if (initialized) return
  initialized = true
  let mode = 'light'
  try {
    const prev = localStorage.getItem(key)
    if (valid(prev)) mode = prev
  } catch {
    /* use the default in private browsing */
  }
  render(mode)
  appearance.addEventListener('change', () => {
    if (document.documentElement.dataset.mode === 'auto') render('auto')
  })
  window.addEventListener('storage', (e) => {
    if (e.key === key && valid(e.newValue)) render(e.newValue)
  })
}
export function make(tag, cls = '', text) {
  const element = document.createElement(tag)
  if (cls) element.className = cls
  if (text != null) element.textContent = text
  return element
}
export function vector(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}
const paths = {
  paint:
    'M12 2a10 10 0 1 0 0 20c2 0 2.5-1.5 1.6-3.1C12.5 17 13.3 16 15 16h2.5C20.5 16 22 14.2 22 11.4 22 6 17.4 2 12 2ZM6 12.4a.7.7 0 1 0 1.4 0 .7.7 0 0 0-1.4 0M8 8a.7.7 0 1 0 1.4 0 .7.7 0 0 0-1.4 0M12.4 6.5a.7.7 0 1 0 1.4 0 .7.7 0 0 0-1.4 0M16.5 9a.7.7 0 1 0 1.4 0 .7.7 0 0 0-1.4 0',
  check: 'm5 12 4 4 10-10',
  close: 'm6 6 12 12M6 18 18 6',
  next: 'm9 6 6 6-6 6',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  up: 'm5 12 7-7 7 7M12 5v14',
  down: 'm5 12 7 7 7-7M12 19V5',
  panel: 'M4 4h16q1 0 1 1v14q0 1-1 1H4q-1 0-1-1V5q0-1 1-1ZM15 4v16',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.25M3 12h.25M3 18h.25',
  grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  laptop: 'M4 16V5q0-1 1-1h14q1 0 1 1v11M2 17h20l-1.2 2.2q-.4.8-1.5.8H4.7q-1.1 0-1.5-.8Z',
  screen: 'M4 4h16q1 0 1 1v10q0 1-1 1H4q-1 0-1-1V5q0-1 1-1ZM12 16v4m-4 0h8',
  nas: 'M4 3h16q1 0 1 1v5q0 1-1 1H4q-1 0-1-1V4q0-1 1-1ZM4 14h16q1 0 1 1v5q0 1-1 1H4q-1 0-1-1v-5q0-1 1-1ZM7 6.5h.2M7 17.5h.2',
  drive:
    'M2.5 13.5 5 5q.35-1 1.4-1h11.2q1.05 0 1.4 1l2.5 8.5M4 12h16q2 0 2 2v4q0 2-2 2H4q-2 0-2-2v-4q0-2 2-2Zm2 4h.2m3 0h.2',
  folder: 'M3 6q0-2 2-2h4l2.5 3H19q2 0 2 2v9q0 2-2 2H5q-2 0-2-2ZM3 10h18',
  lock: 'M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2ZM8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
  refresh: 'M3 4v6h6m12 10v-6h-6M4 9a8 8 0 0 1 15-2M5 17a8 8 0 0 0 15-2',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0Zm-2 5 5 5',
  star: 'm12 3 2.75 5.65L21 9.6l-4.5 4.36 1.1 6.21-5.6-2.95-5.6 2.95 1.1-6.21L3 9.6l6.25-.95Z',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3.5 2',
  transfer: 'M3 8h17l-4-4m4 4-4 4m5 4H4l4 4m-4-4 4-4',
  pause: 'M8 5v14m8-14v14',
  play: 'M6 4v16l13-8z',
  shield: 'M12 2q4 3 9 3v6q0 7-9 11-9-4-9-11V5q5 0 9-3Zm-4 10 3 3 5-6',
  power: 'M12 3v9M6 5.5a9 9 0 1 0 12 0',
}
export function glyph(name, size = 18) {
  const svg = vector('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.75,
    'stroke-linejoin': 'round',
    'stroke-linecap': 'round',
    'aria-hidden': 'true',
    class: 'id-glyph',
  })
  svg.append(vector('path', { d: paths[name] }))
  return svg
}
// The trusted SVG is inlined by tools/sync-design.py. Unique IDs let a
// dialog and a sidebar render gradients in the same document.
const folioArtwork = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"256\" height=\"256\" viewBox=\"0 0 256 256\"><defs><linearGradient id=\"folio-bg\" x1=\"0.04\" y1=\"0.04\" x2=\"0.72\" y2=\"1\"><stop offset=\"0\" stop-color=\"#16a68d\"/><stop offset=\"0.5\" stop-color=\"#008772\"/><stop offset=\"1\" stop-color=\"#006350\"/></linearGradient><linearGradient id=\"folio-gold\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#fff1bc\"/><stop offset=\"1\" stop-color=\"#ffca69\"/></linearGradient><linearGradient id=\"folio-paper\" x1=\"0.45\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#ffffff\"/><stop offset=\"0.5\" stop-color=\"#ecfff8\"/><stop offset=\"1\" stop-color=\"#c6fff3\"/></linearGradient><linearGradient id=\"folio-fold\" x1=\"0.25\" y1=\"0.25\" x2=\"0.5\" y2=\"1\"><stop offset=\"0\" stop-color=\"#9df6db\"/><stop offset=\"1\" stop-color=\"#5ad7b5\"/></linearGradient></defs><rect x=\"3\" y=\"3\" width=\"250\" height=\"250\" rx=\"56\" fill=\"url(#folio-bg)\"/><rect x=\"5\" y=\"5\" width=\"246\" height=\"246\" rx=\"54\" fill=\"none\" stroke=\"#ffffff\" stroke-opacity=\".25\" stroke-width=\"2\"/><rect x=\"3\" y=\"3\" width=\"250\" height=\"250\" rx=\"56\" fill=\"none\" stroke=\"#07132b\" stroke-opacity=\".12\" stroke-width=\"2\"/><path fill=\"url(#folio-gold)\" d=\"M58 87Q58 70 74 66L158 39Q171 35 171 50V148L58 193Z\" /><path fill=\"url(#folio-fold)\" d=\"M58 115Q58 96 74 91L183 59Q197 55 197 70V160L58 196Z\" /><path fill=\"url(#folio-paper)\" d=\"M58 196V127Q58 107 77 107H209L190 147H130Q115 147 115 162V164H177L158 201H77Q58 201 58 180Z\" /><path fill=\"#f4b33b\" d=\"M58 147Q58 142 58 133V85Q58 76 65 72V148Z\" opacity=\".42\"/></svg>"
let markCounter = 0
export function brandMark() {
  const xml = folioArtwork.replaceAll('folio-', 'folio-' + ++markCounter + '-')
  const node = new DOMParser().parseFromString(xml, 'image/svg+xml').documentElement
  const svg = document.importNode(node, true)
  svg.setAttribute('width', '32')
  svg.setAttribute('height', '32')
  svg.setAttribute('class', 'id-brand-mark')
  svg.setAttribute('aria-hidden', 'true')
  return svg
}
export function styleSwitch() {
  const launch = make('button', 'id-switch')
  launch.type = 'button'
  launch.setAttribute('aria-label', '切换外观')
  launch.setAttribute('aria-haspopup', 'dialog')
  launch.title = '切换外观'
  launch.append(glyph('paint', 18), make('span', 'id-switch-label', '外观'))
  launch.onclick = () => {
    const modal = make('dialog', 'id-options')
    modal.setAttribute('aria-label', '外观模式')
    const head = make('div', 'id-options-head')
    const close = make('button', 'id-options-x')
    close.type = 'button'
    close.setAttribute('aria-label', '关闭外观选择')
    close.append(glyph('close', 19))
    close.onclick = () => modal.close()
    head.append(make('b', '', '外观模式'), close)
    modal.append(head)
    for (const [key, [title, desc]] of Object.entries(modes)) {
      const b = make('button', 'id-option id-' + key)
      b.type = 'button'
      b.setAttribute('aria-label', title)
      b.setAttribute('aria-pressed', String(document.documentElement.dataset.mode === key))
      const thumb = make('span', 'id-option-preview')
      thumb.append(make('i'), make('i'), make('i'))
      const copy = make('span', 'id-option-text')
      copy.append(make('b', '', title), make('small', '', desc))
      b.append(thumb, copy, glyph('check', 20))
      b.onclick = () => {
        setStyle(key)
        modal.close()
      }
      modal.append(b)
    }
    modal.addEventListener('click', (e) => {
      const r = modal.getBoundingClientRect()
      if (
        e.target === modal &&
        (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
      )
        modal.close()
    })
    modal.addEventListener(
      'close',
      () => {
        modal.remove()
        launch.focus({ preventScroll: true })
      },
      { once: true },
    )
    document.body.append(modal)
    modal.showModal()
    modal.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true })
  }
  return launch
}

export function blueprint(type) {
  const svg = vector('svg', {
    class: 'id-blueprint',
    viewBox: '0 0 260 170',
    fill: 'none',
    'aria-hidden': 'true',
  })
  const add = (tag, attrs) => svg.append(vector(tag, attrs))
  const line = (d, o = 1, w = 1.1, f = 'none', s = 'currentColor') =>
    add('path', {
      d,
      fill: f,
      stroke: s,
      opacity: o,
      'stroke-width': w,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
    })
  const p = 'var(--id-blue-paper)',
    tint = 'var(--id-blue-mid)',
    deep = 'var(--id-blue-deep)'
  for (let i = 0; i < 11; i++) {
    const x = i * 40 - 70
    line('M' + x + ' 0l282 170M' + (x + 70) + ' 0l-282 170', 0.09, 0.65)
  }
  for (const [x, y] of [
    [16, 16],
    [244, 16],
    [16, 154],
    [244, 154],
  ])
    line('M' + (x - 3) + ' ' + y + 'h6m-3-3v6', 0.53, 0.8)
  const guide = (x, y, a, b) =>
    add('path', {
      d: 'M' + x + ' ' + y + 'l' + a + ' ' + b,
      stroke: 'currentColor',
      'stroke-width': 0.75,
      'stroke-dasharray': '3 4',
      opacity: '.5',
    })
  guide(44, 115, 78, 47)
  guide(53, 90, 0, 36)
  guide(210, 63, 0, 65)
  guide(194, 18, -136, 81)
  if (type === 'nas') {
    line('M61 113l71 43 73-43-71-42Z', 0.22, 0.9, deep)
    line('M65 51l70-36 63 35-68 38Z', 1, 1.4, p)
    line('M65 51l65 37v59l-65-38Z', 1, 1.3, tint)
    line('M130 88l68-38v59l-68 38Z', 1, 1.4, p)
    for (let i = 0; i < 4; i++) {
      const x = 72 + i * 13,
        y = 63 + i * 7.5
      line('M' + x + ' ' + y + 'l9 5v41l-9-5Z', 1, 0.95, p)
      line('M' + (x + 4.5) + ' ' + (y + 8) + 'v22m0 5v1', 0.88, 1.5)
    }
    for (let i = 0; i < 8; i++) line('M' + (158 + i * 4) + ' ' + (91 - i * 2.25) + 'v25', 0.6, 0.9)
    line('M70 51l60 34 63-35M130 87v57', 0.6, 0.85)
    line('M87 45l46-24 43 24M78 51l17-9M162 52l14-7', 0.48, 0.7)
    line('M137 91v40M140 89v4M140 96v4', 0.8, 1.05)
  } else {
    if (type === 'screen') {
      line('M101 137l42-24 37 21-44 25Z', 0.39, 1, tint)
      line('M119 99v32l-14 8 25 14 17-10v-30Z', 1, 1.1, tint)
    }
    const t = type === 'laptop' ? 14 : 0
    line('M70 ' + (27 + t) + 'l6-4 120 43v69l-6 4-120-44Z', 1, 1.25, tint)
    line('M70 ' + (27 + t) + 'l120 ' + (43 - t) + 'v69L70 95Z', 1, 1.25, p)
    line('M75 ' + (34 + t) + 'l110 ' + (40 - t) + 'v56L75 88Z', 1, 1.15, tint)
    line('M91 89l21-16 17 23 21-6 21 30M148 78l9 3', 0.9, 1.15, p)
    if (type === 'laptop') {
      line('M70 95l120 44-54 23-119-47Z', 1, 1.25, p)
      line('M17 115v4l119 47 54-23v-4', 1, 1.2)
      for (let i = 0; i < 4; i++) line('M' + (70 - i * 5) + ' ' + (101 + i * 2) + 'l93 35', 0.69, 1)
      line('M70 128l15-6 25 10-15 6Z', 0.85, 0.85, tint)
    }
  }
  return svg
}
