// Folio shared library view: search / saved / recent / transfers.
// Native ES module + DOM only; works inside React hosts, Tauri and web shells.
// Entry names, paths and messages are always rendered as text nodes, never markup.
import { make, vector, glyph } from './stylekit.js'

const PAGE_SIZE = 60
const SEARCH_DEBOUNCE = 240
const TASK_POLL_MS = 1400
const SCAN_POLL_MS = 2800
const SCAN_RETRY_MS = 1800
const LOCAL_RETRY_MS = 2500
const MAX_COPY_ITEMS = 100

const TABS = [
  { id: 'search', label: '全局搜索', short: '搜索', icon: 'search' },
  { id: 'saved', label: '我的收藏', short: '收藏', icon: 'star' },
  { id: 'recent', label: '最近访问', short: '最近', icon: 'clock' },
  { id: 'transfers', label: '传输中心', short: '传输', icon: 'transfer' },
]

const TYPE_OPTIONS = [
  ['all', '全部类型'],
  ['folder', '文件夹'],
  ['document', '文档'],
  ['image', '图片'],
  ['video', '视频'],
  ['audio', '音频'],
  ['archive', '压缩包'],
  ['other', '其他'],
]

const TASK_STATE_LABEL = {
  queued: '排队中',
  running: '传输中',
  paused: '已暂停',
  done: '已完成',
  failed: '失败',
  canceled: '已取消',
  verifying: '校验中',
  waiting: '等待连接',
  canceling: '取消中',
}
const ACTIVE_TASK_STATES = new Set(['queued', 'running', 'verifying', 'waiting', 'canceling'])
const FINISHED_TASK_STATES = new Set(['done', 'canceled', 'failed'])

// Reuse stylekit glyphs wherever they exist; draw matching stroke icons for the rest.
const EXTRA_ICONS = {
  star: 'M12 3.6l2.55 5.17 5.7.83-4.12 4.02.97 5.68L12 16.62 6.9 19.3l.97-5.68-4.12-4.02 5.7-.83Z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 7v5.2l3.4 2',
  send: 'M21 3 3 10l7 3 3 8 8-18ZM10 13 21 3',
  transfer: 'M4 8h15m-4-4 4 4-4 4M20 16H5m4-4-4 4 4 4',
  chevronLeft: 'm15 6-6 6 6 6',
  doc: 'M6.5 4h8L19 8.5V20H6.5zM14 4v5h5M9.5 12.5h5M9.5 16h5',
  image: 'M4 5h16v14H4zM8.5 10.5a1.3 1.3 0 1 0 0-.1M4 17l4.5-4 3.5 3 3-2.5L20 17',
  video: 'M4 6h16v12H4zM10 9.5l5 2.5-5 2.5z',
  audio: 'M9 18V5l10-2v13M9 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM19 16a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  archive: 'M4 4h16v5H4zM5 9h14v11H5zM10 12.5h4',
  download: 'M12 4v11m-4.5-4L12 15.5 16.5 11M5 19.5h14',
  copy: 'M9 8h11v12H9zM15 8V4H4v12h5',
  locate: 'M12 21s7-5.4 7-11a7 7 0 1 0-14 0c0 5.6 7 11 7 11ZM12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
  trash: 'M4 7h16M9 7V4.5h6V7M6.5 7l.9 13h9.2l.9-13M10 10.5v6M14 10.5v6',
  alert: 'M12 4 2.8 20h18.4ZM12 9.5V14m0 3h.01',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 11v5.5m0-8.5h.01',
  checkCircle: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM8 12.2l2.7 2.7 5.3-5.4',
}
const STYLEKIT_ICONS = new Set([
  'check', 'close', 'next', 'arrow', 'up', 'down', 'folder', 'lock', 'refresh',
  'search', 'pause', 'play', 'shield', 'laptop', 'screen', 'nas', 'drive', 'list',
])

function ico(name, size = 16) {
  if (STYLEKIT_ICONS.has(name)) {
    const g = glyph(name, size)
    g.style.width = `${size}px`
    g.style.height = `${size}px`
    return g
  }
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
    class: 'id-glyph id-lib-ico',
  })
  svg.style.width = `${size}px`
  svg.style.height = `${size}px`
  svg.append(vector('path', { d: EXTRA_ICONS[name] || EXTRA_ICONS.info }))
  return svg
}

function starIcon(filled, size = 16) {
  const svg = ico('star', size)
  if (filled) {
    svg.setAttribute('fill', 'currentColor')
    svg.classList.add('is-filled')
  }
  return svg
}

function node(tag, cls, ...items) {
  const el = make(tag, cls || '')
  el.append(...items.filter((v) => v !== null && v !== undefined && v !== false))
  return el
}

function button(cls, label, onClick, iconName, iconSize = 15) {
  const b = node('button', cls)
  b.type = 'button'
  if (iconName) b.append(ico(iconName, iconSize))
  if (label != null && label !== '') b.append(node('span', 'id-lib-btn-text', label))
  if (onClick) b.addEventListener('click', onClick)
  return b
}

function iconButton(cls, label, onClick, iconName, size = 15) {
  const fullCls = String(cls || '').split(/\s+/).includes('id-lib-icon-btn') ? cls : `id-lib-icon-btn ${cls || ''}`.trim()
  const b = button(fullCls, '', onClick, iconName, size)
  b.title = label
  b.setAttribute('aria-label', label)
  return b
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function errText(err, fallback = '请求失败') {
  const m = err && err.message ? String(err.message) : String(err || '')
  return m.trim() || fallback
}

function cleanRel(path) {
  return String(path || '').split('/').filter(Boolean).join('/')
}

function joinRel(base, name) {
  return cleanRel(`${base || ''}/${name || ''}`)
}

function parentOf(path) {
  const parts = cleanRel(path).split('/').filter(Boolean)
  parts.pop()
  return parts.join('/')
}

function entryKey(e) {
  return `${String(e?.device ?? '')}\n${String(e?.path ?? '')}`
}

function publicEntry(e) {
  const out = {
    device: String(e.device || ''),
    name: e.deviceDisplay || (e.path === '' ? e.name : '') || e.displayName || e.label || e.device || '',
    label: e.deviceLabel || e.label || e.displayName || e.device || '',
    path: String(e.path || ''),
    dir: Boolean(e.dir),
    size: num(e.size),
    modified: String(e.modified || ''),
    online: Boolean(e.online),
    last: String(e.last || ''),
    writable: Boolean(e.writable),
    starred: Boolean(e.starred),
  }
  if (e.visited) out.visited = e.visited
  if (e.missing) out.missing = true
  return out
}

function normalizeEntry(raw) {
  const e = raw && typeof raw === 'object' ? raw : {}
  const path = cleanRel(e.path ?? e.Path ?? '')
  const label = String(e.label ?? e.Label ?? '').trim()
  const nameField = String(e.name ?? e.Name ?? '').trim()
  const name = path ? path.split('/').pop() : nameField
  return {
    device: String(e.device ?? e.Device ?? ''),
    label,
    name,
    path,
    dir: Boolean(e.dir ?? e.Dir ?? false),
    size: num(e.size ?? e.Size),
    modified: String(e.modified ?? e.Modified ?? ''),
    online: Boolean(e.online ?? e.Online ?? false),
    last: String(e.last ?? e.Last ?? ''),
    writable: Boolean(e.writable ?? e.Writable ?? false),
    starred: Boolean(e.starred ?? e.Starred ?? false),
    visited: String(e.visited ?? e.Visited ?? ''),
    missing: Boolean(e.missing ?? e.Missing ?? false),
    displayName: String(e.name ?? e.Name ?? '').trim() || label,
    deviceDisplay: String(e.name ?? e.Name ?? '').trim(),
    deviceLabel: label,
  }
}

// For root device entries label is SFTP root label (e.g. 家庭 NAS), name is device display name.
function rootDisplayLabel(e) {
  if (!e) return '设备'
  return e.label || e.deviceLabel || (e.dir && !e.path ? e.name : '') || e.device || '设备'
}

function deviceTitle(e) {
  if (!e) return '设备'
  return e.displayName || e.name || rootDisplayLabel(e)
}

function refOf(e) {
  return { device: String(e.device), path: String(e.path || '') }
}

function fmtSize(n) {
  const v = num(n)
  if (!v) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = v
  let i = 0
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024
    i += 1
  }
  return `${val >= 100 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`
}

function fmtByteCount(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v <= 0) return '0 B'
  return fmtSize(v)
}

function fmtSpeed(n) {
  return num(n) ? `${fmtSize(n)}/s` : ''
}

function parseDate(v) {
  if (!v) return null
  if (typeof v === 'number' && Number.isFinite(v)) {
    const d = new Date(v > 1e12 ? v : v * 1000)
    return Number.isNaN(d.getTime()) ? null : d
  }
  const d = new Date(String(v))
  return Number.isNaN(d.getTime()) ? null : d
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n)
}

function fmtDate(v) {
  const d = parseDate(v)
  if (!d) return '—'
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function fmtAgo(v) {
  const d = parseDate(v)
  if (!d) return '尚未索引'
  const diff = Date.now() - d.getTime()
  if (diff < 45000) return '刚刚'
  if (diff < 3600e3) return `${Math.max(1, Math.round(diff / 60000))} 分钟前`
  if (diff < 86400e3) return `${Math.round(diff / 3600e3)} 小时前`
  return fmtDate(v)
}

function fmtIndexAge(v) {
  const d = parseDate(v)
  if (!d) return '尚未索引'
  if (Date.now() - d.getTime() < 86400e3) return `${fmtAgo(v)}（${fmtDate(v)}）`
  return fmtDate(v)
}

function entryType(e) {
  if (e.dir) return 'folder'
  const ext = e.name.includes('.') ? e.name.split('.').pop().toLowerCase() : ''
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'heif', 'avif', 'tiff', 'tif', 'ico', 'raw', 'cr2', 'nef', 'dng'].includes(ext)) return 'image'
  if (['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v', 'wmv', 'flv', 'mpg', 'mpeg', 'ts', 'm2ts'].includes(ext)) return 'video'
  if (['mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg', 'wma', 'opus', 'aiff'].includes(ext)) return 'audio'
  if (['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'iso', 'dmg', 'cab'].includes(ext)) return 'archive'
  if (['txt', 'md', 'markdown', 'doc', 'docx', 'pdf', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'rtf', 'pages', 'numbers', 'key', 'json', 'epub', 'log', 'odt', 'ods', 'odp', 'mobi', 'xml', 'yaml', 'yml', 'html', 'htm', 'go', 'py', 'js', 'css', 'c', 'cpp', 'h', 'hpp', 'rs', 'java', 'sh', 'ini'].includes(ext)) return 'document'
  return 'other'
}

function entryIconName(e) {
  if (e.dir) return 'folder'
  const t = entryType(e)
  return t === 'other' || t === 'document' ? 'doc' : t
}

function deviceGlyphName(e) {
  const s = `${e.label || ''} ${e.name || ''}`
  if (/nas|存储|群晖|飞牛|极空间|服务器|server/i.test(s)) return 'nas'
  if (/book|笔记本|mac|laptop/i.test(s)) return 'laptop'
  return 'screen'
}

function normalizeTask(raw, origin) {
  const t = raw && typeof raw === 'object' ? raw : {}
  const id = String(t.id ?? t.ID ?? '')
  let state = String(t.state ?? t.State ?? 'queued').toLowerCase()
  if (state === 'working' || state === 'connecting' || state === 'saving') state = 'running'
  if (state === 'error') state = 'failed'
  const bytes = num(t.bytes ?? t.Bytes)
  const total = num(t.total ?? t.Total)
  const speed = num(t.speed ?? t.Speed ?? t.BytesPerSecond ?? t.rate)
  return {
    key: `${origin}:${id}`,
    id,
    origin,
    delivery: t.delivery === true,
    persistent: t.persistent,
    reselect: t.reselect === true,
    committing: t.committing === true || t.frozen === true,
    route: ({lan:'局域网直传',relay:'中心转发',mixed:'直传与转发'})[t.route] || '',
    name: String(t.name ?? t.Name ?? '未命名任务'),
    source: String(t.source ?? t.Source ?? ''),
    target: String(t.target ?? t.Target ?? ''),
    state,
    bytes,
    total,
    speed,
    message: String(t.message ?? t.Message ?? ''),
    created: String(t.created ?? t.Created ?? ''),
    files: num(t.files ?? t.Files),
    completed: num(t.completed ?? t.Completed),
  }
}

function ensureStylesheet() {
  if (typeof document === 'undefined') return
  if (document.querySelector('link[href*="library.css"], style[data-id-lib-css]')) return
  try {
    const href = new URL('./library.css', import.meta.url).href
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = href
    link.setAttribute('data-id-lib-css', '')
    ;(document.head || document.documentElement).append(link)
  } catch {
    /* host bundles CSS itself */
  }
}

function getTauriInvoke() {
  try {
    const core = globalThis.__TAURI__?.core
    return typeof core?.invoke === 'function' ? core.invoke.bind(core) : null
  } catch {
    return null
  }
}

// Preserve keyboard focus across list refreshes.
function focusDescriptor(container) {
  const active = document.activeElement
  if (!active || !container.contains(active)) return null
  const row = active.closest('[data-entry-key]')
  const task = active.closest('[data-task-key]')
  const action = active.dataset?.focusKey || active.dataset?.action || ''
  const text = action ? '' : (active.textContent || '').trim()
  return { key: row ? row.dataset.entryKey : task ? task.dataset.taskKey : null, action, text, isInput: active.tagName === 'INPUT' || active.tagName === 'SELECT' }
}

function restoreFocus(container, desc) {
  if (!desc || !desc.key) return
  const candidates = [...container.querySelectorAll(`[data-entry-key], [data-task-key]`)].filter((el) =>
    (el.dataset.entryKey || el.dataset.taskKey) === desc.key)
  for (const el of candidates) {
    const btns = el.querySelectorAll('button, input')
    for (const b of btns) {
      const bAct = b.dataset?.focusKey || b.dataset?.action || ''
      if (desc.action ? bAct === desc.action : (b.textContent || '').trim() === desc.text) {
        try { b.focus({ preventScroll: true }) } catch { /* ignore */ }
        return
      }
    }
  }
}

export function mountLibrary(host, opts = {}) {
  if (!host || typeof host.replaceChildren !== 'function') throw new Error('mountLibrary: 无效挂载节点')
  ensureStylesheet()
  opts = opts && typeof opts === 'object' ? opts : {}

  let alive = true
  let tab = TABS.some((t) => t.id === opts.tab) ? opts.tab : 'search'
  const initialFolder = opts.folder && typeof opts.folder === 'object' && opts.folder.device != null
    ? { device: String(opts.folder.device), path: cleanRel(opts.folder.path) }
    : null
  if (initialFolder) tab = 'search'
  let viewSeq = 0
  let taskSeq = 0
  let debounceTimer = 0
  let scanTimer = 0
  let taskTimer = 0
  let badgeTimer = 0
  let localRetryTimer = 0
  let taskInFlight = false
  let lastTasksSignature = ''
  let selectionAuthSeq = 0
  let activePickerClose = null // () => void for active copy picker
  let copyAuthProbeSeq = 0
  let localRetrySeq = 0

  const state = {
    folder: initialFolder,
    folderDevice: initialFolder
      ? { device: initialFolder.device, label: String(opts.folder.label || opts.folder.device), online: opts.folder.online !== false, writable: false, last: opts.folder.last || '' }
      : null,
    crumb: initialFolder
      ? buildCrumbChain(initialFolder.path, opts.folder.label || String(opts.folder.device), opts.folder.online !== false)
      : [],
    query: typeof opts.query === 'string' ? opts.query : '',
    type: 'all',
    device: '',
    offset: 0,
    items: [],
    total: 0,
    devices: [],
    scanning: false,
    scanError: '',
    scanAttempts: 0,
    partial: false,
    canTransfer: typeof opts.canTransfer === 'boolean' ? opts.canTransfer : true,
    loading: false,
    error: '',
    selected: new Map(),
    selectionChecking: false,
    tasksCross: [],
    tasksLocal: [],
    tasksError: '',
    localTasksError: '',
    tasksLoading: false,
    tasksLoaded: false,
    localSupported: typeof opts.local === 'function' || Boolean(getTauriInvoke()),
    taskFilter: 'all',
  }

  const knownDevices = new Map()

  function buildCrumbChain(relPath, deviceLabel, online) {
    const crumbs = [{ name: deviceLabel || '设备', path: '', writable: false, online }]
    let acc = ''
    for (const part of cleanRel(relPath).split('/').filter(Boolean)) {
      acc = joinRel(acc, part)
      crumbs.push({ name: part, path: acc, writable: false, online })
    }
    return crumbs
  }

  function rememberDevices(list) {
    for (const raw of list || []) {
      const e = raw.deviceLabel !== undefined && raw.displayName !== undefined ? raw : normalizeEntry(raw)
      if (!e.device) continue
      const prev = knownDevices.get(e.device)
      const label = (e.path === '' ? e.label || e.deviceLabel : '') || prev?.label || e.deviceLabel || e.device
      const name = (e.path === '' && e.displayName) ? e.displayName : (prev?.name || '')
      knownDevices.set(e.device, {
        device: e.device,
        label,
        name,
        online: e.online,
        writable: e.writable,
        last: e.last || prev?.last || '',
      })
    }
  }

  const callApi = (req) => {
    if (typeof opts.call !== 'function') return Promise.reject(new Error('未配置文件索引接口（opts.call）'))
    return Promise.resolve().then(() => opts.call(req))
  }

  async function callLocal(req) {
    if (typeof opts.local === 'function') {
      const res = await opts.local(req)
      return res && res.data && !res.tasks && !Array.isArray(res) ? res.data : res
    }
    const invoke = getTauriInvoke()
    if (invoke) {
      const res = await invoke('localTasks', { Code: JSON.stringify(req) })
      return res && res.data && !res.tasks && !Array.isArray(res) ? res.data : res
    }
    throw new Error('本机任务接口不可用')
  }

  // ---- Static shell -------------------------------------------------------
  const root = node('div', 'id-lib')
  root.dataset.tab = tab

  const liveRegion = node('div', 'id-lib-sr')
  liveRegion.setAttribute('aria-live', 'polite')
  liveRegion.setAttribute('role', 'status')

  const toastHost = node('div', 'id-lib-toasts')
  toastHost.setAttribute('aria-live', 'polite')
  const toastTimers = new Set()

  function toast(message, kind = 'info') {
    if (!alive || !message) return
    const el = node('div', `id-lib-toast is-${kind}`, ico(kind === 'error' ? 'alert' : kind === 'success' ? 'checkCircle' : 'info', 16), node('span', '', message))
    toastHost.append(el)
    while (toastHost.children.length > 3) toastHost.firstElementChild.remove()
    liveRegion.textContent = message
    const t = setTimeout(() => {
      toastTimers.delete(t)
      el.remove()
    }, kind === 'error' ? 5200 : 3200)
    toastTimers.add(t)
    el.addEventListener('click', () => {
      clearTimeout(t)
      toastTimers.delete(t)
      el.remove()
    })
  }

  const rail = node('aside', 'id-lib-rail')
  rail.setAttribute('aria-label', '资料库导航')
  rail.append(node('div', 'id-lib-brand',
    node('span', 'id-lib-brand-icon', ico('folder', 19)),
    node('div', 'id-lib-brand-text',
      node('strong', 'id-lib-brand-title', '资料库'),
      node('span', 'id-lib-brand-sub', '跨设备索引与传输'),
    ),
  ))

  const tablist = node('div', 'id-lib-tabs')
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', '资料库视图')
  tablist.setAttribute('aria-orientation', 'vertical')
  const tabButtons = new Map()
  for (const t of TABS) {
    const b = button('id-lib-tab', '', () => setTab(t.id, true))
    b.id = `id-lib-tab-${t.id}`
    b.setAttribute('role', 'tab')
    b.dataset.tabTarget = t.id
    const iconWrap = node('span', 'id-lib-tab-ico', t.id === 'saved' ? starIcon(false, 16) : ico(t.icon, 16))
    const labelSpan = node('span', 'id-lib-tab-label',
      node('span', 'id-lib-tab-full', t.label),
      node('span', 'id-lib-tab-short', t.short),
    )
    const badge = node('span', 'id-lib-tab-badge', '')
    badge.hidden = true
    b.append(iconWrap, labelSpan, badge)
    tabButtons.set(t.id, b)
    tablist.append(b)
  }
  tablist.addEventListener('keydown', (e) => {
    const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']
    if (!keys.includes(e.key)) return
    e.preventDefault()
    const idx = TABS.findIndex((t) => t.id === tab)
    let next = idx
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = (idx + 1) % TABS.length
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = (idx - 1 + TABS.length) % TABS.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = TABS.length - 1
    const targetId = TABS[next].id
    setTab(targetId, true)
    tabButtons.get(targetId)?.focus({ preventScroll: true })
  })
  rail.append(tablist)
  const railSummary = node('div', 'id-lib-rail-summary')
  rail.append(railSummary)

  const main = node('div', 'id-lib-main')
  const titleEl = node('h1', 'id-lib-title', '')
  const subtitleEl = node('div', 'id-lib-subtitle')
  const headActions = node('div', 'id-lib-head-actions')
  const header = node('header', 'id-lib-header',
    node('div', 'id-lib-head-copy', titleEl, subtitleEl),
    headActions,
  )

  const searchInput = node('input', 'id-lib-search-input')
  searchInput.type = 'search'
  searchInput.placeholder = '搜索全部设备中的文件名…'
  searchInput.setAttribute('aria-label', '搜索文件名')
  searchInput.autocomplete = 'off'
  searchInput.value = state.query
  const searchClear = iconButton('id-lib-search-clear', '清空搜索词', () => {
    searchInput.value = ''
    state.query = ''
    state.offset = 0
    searchClear.hidden = true
    if (state.folder) closeFolder()
    else scheduleSearch(0)
  }, 'close', 14)
  searchClear.hidden = !state.query
  const searchBox = node('div', 'id-lib-search', ico('search', 15), searchInput, searchClear)

  searchInput.addEventListener('input', () => {
    searchClear.hidden = !searchInput.value
    scheduleSearch(SEARCH_DEBOUNCE)
  })
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      clearTimeout(debounceTimer)
      debounceTimer = 0
      state.query = searchInput.value
      state.offset = 0
      state.folder = null
      state.crumb = []
      if (tab !== 'search') setTab('search', true)
      else {
        renderAll()
        void loadView()
      }
    } else if (e.key === 'Escape' && searchInput.value) {
      e.stopPropagation()
      searchInput.value = ''
      searchClear.hidden = true
      state.query = ''
      state.offset = 0
      scheduleSearch(0)
    }
  })

  const typeSelect = node('select', 'id-lib-select id-lib-type-select')
  typeSelect.setAttribute('aria-label', '按类型筛选')
  for (const [val, label] of TYPE_OPTIONS) {
    const o = node('option', '', label)
    o.value = val
    typeSelect.append(o)
  }
  typeSelect.value = state.type
  typeSelect.addEventListener('change', () => {
    state.type = typeSelect.value
    state.offset = 0
    state.folder = null
    state.crumb = []
    if (tab !== 'search') setTab('search', true)
    else {
      renderAll()
      void loadView()
    }
  })

  const deviceSelect = node('select', 'id-lib-select id-lib-device-select')
  deviceSelect.setAttribute('aria-label', '按设备筛选')
  const deviceFilterWrap = node('label', 'id-lib-filter', ico('screen', 14), deviceSelect)
  deviceFilterWrap.title = '按设备筛选'
  deviceSelect.addEventListener('change', () => {
    state.device = deviceSelect.value
    state.offset = 0
    state.folder = null
    state.crumb = []
    if (tab !== 'search') setTab('search', true)
    else {
      renderAll()
      void loadView()
    }
  })

  const toolbar = node('div', 'id-lib-toolbar', searchBox, typeSelect, deviceFilterWrap)
  const breadcrumbBar = node('div', 'id-lib-breadcrumbs')
  breadcrumbBar.hidden = true
  const batchBar = node('div', 'id-lib-batch')
  batchBar.hidden = true
  const banner = node('div', 'id-lib-banner')
  banner.hidden = true
  banner.setAttribute('role', 'alert')

  const scroll = node('div', 'id-lib-scroll')
  const panel = node('div', 'id-lib-panel')
  panel.id = `id-lib-panel-${tab}`
  panel.setAttribute('role', 'tabpanel')
  panel.setAttribute('aria-labelledby', `id-lib-tab-${tab}`)
  scroll.append(panel)

  const pager = node('div', 'id-lib-pager')
  pager.hidden = true

  main.append(header, toolbar, breadcrumbBar, batchBar, banner, scroll, pager)
  const shell = node('div', 'id-lib-shell', rail, main)
  root.append(shell, toastHost, liveRegion)
  host.replaceChildren(root)
  scroll.addEventListener('scroll', () => {
    root.classList.toggle('is-scrolled', scroll.scrollTop > 8)
  }, { passive: true })

  // ---- Modal helper -------------------------------------------------------
  const openDialogs = new Set()
  function openModal(cls, labelText, buildContent, onClose) {
    const dlg = document.createElement('dialog')
    dlg.className = `id-lib-dialog ${cls || ''}`.trim()
    dlg.setAttribute('aria-label', labelText)
    const returnFocus = document.activeElement
    let closed = false
    const finishCleanup = () => {
      if (closed) return
      closed = true
      openDialogs.delete(dlg)
      if (typeof onClose === 'function') {
        try { onClose(closeReason) } catch { /* ignore */ }
      }
      if (dlg.isConnected) dlg.remove()
      if (returnFocus && typeof returnFocus.focus === 'function' && returnFocus.isConnected) {
        try { returnFocus.focus({ preventScroll: true }) } catch { /* ignore */ }
      }
    }
    const close = (reason) => {
      if (closed) return
      closeReason = reason
      try {
        if (dlg.open) dlg.close()
      } catch { /* ignore */ }
      finishCleanup()
    }
    let closeReason
    dlg._idClose = close
    dlg.addEventListener('close', finishCleanup, { once: true })
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault()
      close()
    })
    dlg.addEventListener('click', (e) => {
      if (e.target !== dlg) return
      const r = dlg.getBoundingClientRect()
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close()
    })
    buildContent(dlg, close)
    ;(document.body || document.documentElement).append(dlg)
    openDialogs.add(dlg)
    try {
      dlg.showModal()
    } catch {
      dlg.setAttribute('open', '')
    }
    return { dlg, close }
  }

  function confirmModal(titleText, bodyText, okLabel, danger = false) {
    return new Promise((resolve) => {
      let settled = false
      const done = (v) => {
        if (settled) return
        settled = true
        resolve(v)
      }
      const { dlg } = openModal('id-lib-confirm', titleText, (box, closeFn) => {
        const head = node('div', 'id-lib-dialog-head',
          node('h2', 'id-lib-dialog-title', titleText),
          iconButton('id-lib-icon-btn', '关闭', closeFn, 'close', 16),
        )
        const body = node('div', 'id-lib-dialog-body', node('p', 'id-lib-confirm-text', bodyText))
        const cancelB = button('id-lib-btn', '取消', closeFn)
        const okB = button(`id-lib-btn ${danger ? 'is-danger' : 'is-primary'}`, okLabel, () => {
          done(true)
          closeFn()
        })
        box.append(head, body, node('div', 'id-lib-dialog-foot', cancelB, okB))
      }, () => done(false))
      setTimeout(() => {
        if (dlg.isConnected) dlg.querySelector('.is-primary, .is-danger')?.focus({ preventScroll: true })
      }, 0)
    })
  }

  // ---- Chrome -------------------------------------------------------------
  function isSearching() {
    return Boolean(state.query.trim() || state.type !== 'all' || state.device)
  }

  function updateTabChrome() {
    root.dataset.tab = tab
    for (const t of TABS) {
      const b = tabButtons.get(t.id)
      const active = t.id === tab
      b.classList.toggle('is-active', active)
      b.setAttribute('aria-selected', String(active))
      b.tabIndex = active ? 0 : -1
    }
    panel.id = `id-lib-panel-${tab}`
    panel.setAttribute('aria-labelledby', `id-lib-tab-${tab}`)

    const activeCount = state.tasksCross.filter((t) => ACTIVE_TASK_STATES.has(t.state)).length +
      state.tasksLocal.filter((t) => ACTIVE_TASK_STATES.has(t.state)).length
    const transferTab = tabButtons.get('transfers')
    const badge = transferTab.querySelector('.id-lib-tab-badge')
    badge.hidden = activeCount === 0
    badge.textContent = activeCount > 99 ? '99+' : String(activeCount)
    transferTab.title = state.localTasksError
      ? '本机下载状态更新失败（自动重试中）'
      : state.tasksError
        ? '跨设备任务状态更新失败'
        : ''
    transferTab.classList.toggle('has-active', activeCount > 0)

    toolbar.hidden = tab !== 'search'
    typeSelect.value = state.type
    typeSelect.hidden = Boolean(state.folder)
    deviceFilterWrap.hidden = Boolean(state.folder)
  }

  function updateDeviceSelect() {
    const prev = deviceSelect.value || state.device
    deviceSelect.replaceChildren()
    const allOpt = node('option', '', '全部设备')
    allOpt.value = ''
    deviceSelect.append(allOpt)
    const list = [...knownDevices.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'))
    for (const d of list) {
      const o = node('option', '', d.online ? d.label : `${d.label}（离线）`)
      o.value = d.device
      deviceSelect.append(o)
    }
    if ([...deviceSelect.options].some((o) => o.value === prev)) deviceSelect.value = prev
    else deviceSelect.value = ''
  }

  function renderRailSummary() {
    const devs = state.devices.length ? state.devices : [...knownDevices.values()]
    const online = devs.filter((d) => d.online).length
    railSummary.replaceChildren(
      node('span', `id-lib-dot ${devs.some((d) => d.online) ? 'is-online' : 'is-muted'}`),
      node('span', '', devs.length ? `${online} / ${devs.length} 台在线` : '跨设备索引'),
    )
  }

  function showBanner(message, retryFn) {
    banner.replaceChildren()
    if (!message) {
      banner.hidden = true
      return
    }
    banner.hidden = false
    banner.append(ico('alert', 15), node('span', 'id-lib-banner-text', message))
    if (retryFn) {
      const rb = button('id-lib-btn is-small', '重试', () => { void retryFn() }, 'refresh', 13)
      rb.dataset.action = 'banner-retry'
      banner.append(rb)
    }
    banner.append(iconButton('id-lib-icon-btn is-small', '关闭提示', () => {
      banner.hidden = true
      banner.replaceChildren()
    }, 'close', 14))
  }

  function indexButton(device = '', online = true) {
    const control = button('id-lib-btn is-small', '更新索引', () => void refreshIndex(device), 'refresh', 14)
    control.dataset.action = 'refresh-index'
    control.title = !online ? '设备离线，保留上次索引'
      : device ? '扫描这台设备的全部共享目录' : '扫描所有设备的共享目录，离线设备保留上次索引'
    control.disabled = !online
    return control
  }

  function folderActions(online) {
    if (!state.folder) return
    const ref={...state.folder}
    const action = (kind,label,enable,symbol) => {
      const b = button('id-lib-btn is-small',label, async () => {
        b.disabled=true
        try { await control.change(kind,ref,enable) }
        catch(e) { if(alive) toast(e?.message || '暂时无法更新位置','error') }
        finally { b.disabled=false }
      },symbol,14)
      b.dataset.action = kind==='pin'?'pin-folder':'inbox-folder'
      headActions.append(b)
    }
    let control
    window.dispatchEvent(new CustomEvent('folio-folder-actions',{detail:{accept:c=>{control=c}}}))
    if (!control?.data) return
    const {pins,inboxes,self,admin,canTransfer}=control.data
    const same=p=>p.device===ref.device && p.path===ref.path
    const fixed=pins.some(same)
    if(online || fixed) action('pin',fixed?'取消固定':'固定到侧栏',!fixed,fixed?'check':'folder')
    if((admin||self===ref.device) && canTransfer) {
      const inbox=inboxes.some(same)
      if(inbox || online && state.folderDevice?.writable)
        action('inbox',inbox?'移除收件箱':'设为收件箱',!inbox,'drive')
    }
  }
  function refreshPlaces(){
    if(alive && tab==='search' && state.folder)renderHeader()
  }
  function renderHeader() {
    headActions.replaceChildren()
    let title = TABS.find((t) => t.id === tab)?.label || '资料库'
    const meta = []

    if (tab === 'search' && state.folder) {
      const cur = state.crumb[state.crumb.length - 1]
      const dev = state.folderDevice || knownDevices.get(state.folder.device)
      title = cur?.name || rootDisplayLabel(dev) || state.folder.device || '索引目录'
      const online = cur ? cur.online : dev ? dev.online : true
      meta.push(online ? '设备在线' : '设备离线 · 可看目录，不可读文件或写入')
      if (dev?.last) meta.push(`索引于 ${fmtAgo(dev.last)}`)

      const backB = button('id-lib-btn is-small', '返回上级', () => {
        const idx = state.crumb.length
        if (idx > 1) {
          const prev = state.crumb[idx - 2]
          openFolder(state.folder.device, prev.path, state.crumb.slice(0, -1))
        } else {
          closeFolder()
        }
      }, 'chevronLeft', 14)
      headActions.append(backB)
      folderActions(online)
      headActions.append(indexButton(state.folder.device, online))
    } else if (tab === 'search' && !state.folder && !isSearching()) {
      meta.push(`${state.devices.length || knownDevices.size} 台设备`, '按需更新')
      if (state.partial) meta.push('部分目录尚未索引')
      headActions.append(indexButton())
    } else if (tab === 'search') {
      if (state.query.trim()) meta.push(`“${state.query.trim()}”`)
      if (state.error) {
        meta.push('加载失败')
      } else if (state.loading && !state.items.length) {
        meta.push('加载中…')
      } else {
        meta.push(`${state.total} 项结果`)
        if (state.scanning) meta.push(state.scanError ? '扫描状态更新中' : '正在更新索引')
      }
      if (state.partial) meta.push('部分目录尚未索引')
      headActions.append(indexButton(state.device || ''))
    } else if (tab === 'saved') {
      if (!state.error) meta.push(`${state.total} 项收藏`)
      if (state.loading) meta.push('加载中…')
    } else if (tab === 'recent') {
      if (!state.error) meta.push(`${state.total} 条记录`)
      if (!state.error && (state.items.length || state.total > 0)) {
        const clearB = button('id-lib-btn is-small is-danger-text', '清空记录', () => void clearRecent(), 'trash', 14)
        clearB.dataset.action = 'clear-recent'
        headActions.append(clearB)
      }
    } else if (tab === 'transfers') {
      const all = combinedTasks()
      const active = all.filter((t) => ACTIVE_TASK_STATES.has(t.state)).length
      meta.push(active ? `${active} 个进行中` : `${all.length} 个任务`)
      if (state.localTasksError) meta.push('本机进度非实时')
      if (typeof opts.send === 'function') {
        const send = button('id-lib-btn is-primary is-small', '发送文件', () => opts.send(), 'send', 15)
        send.dataset.action = 'send-files'
        send.title = '发送文件或文件夹，接收设备离线时自动排队'
        headActions.append(send)
      }
      const refreshB = button('id-lib-btn is-small', '刷新', () => void pollTasks(true), 'refresh', 14)
      refreshB.dataset.action = 'tasks-refresh'
      headActions.append(refreshB)
      const doneLike = all.filter((t) => t.state === 'done' || t.state === 'canceled')
      if (doneLike.length) {
        const db = button('id-lib-btn is-small', '清理已完成', () => void dismissTasks(doneLike), 'check', 14)
        db.dataset.action = 'dismiss-done'
        headActions.append(db)
      }
      const failed = all.filter((t) => t.state === 'failed')
      if (failed.length) {
        const fb = button('id-lib-btn is-small', '清理失败任务', () => void dismissTasks(failed), null)
        fb.dataset.action = 'dismiss-failed'
        headActions.append(fb)
      }
    }

    titleEl.textContent = title
    subtitleEl.replaceChildren(document.createTextNode(meta.join(' · ')))
    if (state.scanning && tab === 'search' && !state.error) {
      const pillText = state.scanError ? '扫描重试中' : '扫描中'
      subtitleEl.append(node('span', 'id-lib-scanning-pill', node('i', 'id-lib-spinner'), pillText))
    }
  }

  function renderBreadcrumbs() {
    breadcrumbBar.replaceChildren()
    if (tab !== 'search' || !state.folder) {
      breadcrumbBar.hidden = true
      return
    }
    breadcrumbBar.hidden = false
    const nav = node('nav', 'id-lib-crumb-list')
    nav.setAttribute('aria-label', '当前目录路径')

    nav.append(button('id-lib-crumb', '全部设备', () => closeFolder(), 'drive', 14))

    const dev = state.folderDevice || knownDevices.get(state.folder.device)
    const devLabel = state.crumb[0]?.name || rootDisplayLabel(dev)
    nav.append(ico('next', 12))
    const devCrumb = button('id-lib-crumb' + (state.crumb.length <= 1 ? ' is-current' : ''), devLabel, () => openFolder(state.folder.device, '', state.crumb.slice(0, 1)))
    if (state.crumb.length <= 1) devCrumb.setAttribute('aria-current', 'page')
    nav.append(devCrumb)

    state.crumb.slice(1).forEach((part, i) => {
      nav.append(ico('next', 12))
      const crumbIdx = i + 1
      const isLast = crumbIdx === state.crumb.length - 1
      const b = button('id-lib-crumb' + (isLast ? ' is-current' : ''), part.name, () => {
        openFolder(state.folder.device, part.path, state.crumb.slice(0, crumbIdx + 1))
      })
      if (isLast) b.setAttribute('aria-current', 'page')
      nav.append(b)
    })
    breadcrumbBar.append(nav)

    const curOnline = state.crumb.length ? state.crumb[state.crumb.length - 1].online : dev ? dev.online : true
    if (!curOnline) {
      breadcrumbBar.append(node('span', 'id-lib-pill is-muted', ico('lock', 12), '离线只读索引'))
    }
  }

  function applyCanTransfer(value) {
    if (typeof value !== 'boolean') return
    const prev = state.canTransfer
    state.canTransfer = value
    if (value !== true) {
      selectionAuthSeq += 1
      if (state.selectionChecking) {
        state.selectionChecking = false
        toast('跨设备复制未获授权，未打开复制目标选择', 'info')
      }
      // Revoke open copy picker immediately when server reports no transfer permission.
      const hadPicker = Boolean(activePickerClose)
      if (activePickerClose) {
        const closeFn = activePickerClose
        activePickerClose = null
        closeFn('revoked')
      }
      if (hadPicker) {
        showBanner('跨设备复制权限未开启或已被收回，已退出复制目标选择。', null)
      } else if (prev && state.selected.size > 0) {
        state.selected.clear()
        showBanner('跨设备复制权限未开启或已被收回，已清空所选项目。', null)
      }
    }
  }

  // Probe server-side canTransfer permission without opening any dialog.
  async function verifyCanTransferForEntries(entries) {
    const seq = ++copyAuthProbeSeq
    const online = entries.filter((e) => e.online)
    // Prefer a describe call on an online entry: returns {item, canTransfer}.
    if (online.length) {
      try {
        const target = online[0]
        const res = await callApi({ op: 'describe', device: target.device, path: target.path || '' })
        if (seq !== copyAuthProbeSeq) return { status: 'stale' }
        if (res && typeof res.canTransfer === 'boolean') return { status: 'ok', canTransfer: res.canTransfer === true }
      } catch {
        // Fall through to search probe (e.g. describe restricted on some nodes).
      }
    }
    try {
      const res = await callApi({ op: 'search', q: 'a', type: 'all', offset: 0 })
      if (seq !== copyAuthProbeSeq) return { status: 'stale' }
      return { status: 'ok', canTransfer: Boolean(res?.canTransfer) }
    } catch (err) {
      if (seq !== copyAuthProbeSeq) return { status: 'stale' }
      return { status: 'error', error: err }
    }
  }

  let grantConfirmPromise = null
  // Re-confirm canTransfer with the server via describe before revoking UI state.
  // Only an explicit canTransfer:false answer means the grant is really revoked;
  // network errors or non-permission failures must keep picker and selection intact.
  function confirmTransferGrant(entry) {
    if (!grantConfirmPromise) {
      grantConfirmPromise = (async () => {
        try {
          const device = String(entry?.device || '') || [...knownDevices.keys()][0] || ''
          const path = String(entry?.path || '')
          let res = null
          if (device) {
            try { res = await callApi({ op: 'describe', device, path }) } catch { res = null }
          }
          if (res && typeof res.canTransfer === 'boolean') {
            return { status: 'ok', canTransfer: res.canTransfer === true }
          }
          const s = await callApi({ op: 'search', q: 'a', type: 'all', offset: 0 })
          return { status: 'ok', canTransfer: Boolean(s?.canTransfer) }
        } catch (err) {
          return { status: 'error', error: err }
        }
      })().finally(() => { grantConfirmPromise = null })
    }
    return grantConfirmPromise
  }

  async function requestOpenCopyPicker(entries, { auto = false } = {}) {
    if (!alive) return
    if (state.canTransfer !== true) applyCanTransfer(state.canTransfer)
    // Always verify with server before auto-opening from opts.selection so readonly or failed calls never flash a dialog.
    const authSeq = ++selectionAuthSeq
    state.selectionChecking = true
    renderBatchBar()
    const probe = await verifyCanTransferForEntries(entries)
    if (!alive || authSeq !== selectionAuthSeq) return
    state.selectionChecking = false
    if (probe.status === 'stale') {
      renderBatchBar()
      return
    }
    if (probe.status === 'error') {
      renderBatchBar()
      const msg = `确认复制授权失败：${errText(probe.error)}`
      if (auto || entries.length) {
        showBanner(msg, () => requestOpenCopyPicker(entries, { auto }))
        if (!auto) toast(msg, 'error')
      }
      return
    }
    applyCanTransfer(probe.canTransfer)
    if (probe.canTransfer !== true) {
      renderBatchBar()
      showBanner('当前未开启「跨设备复制」授权，无法复制文件。请在中心网页为当前设备开启该权限后重试。', null)
      if (!auto) toast('当前账号或设备暂无跨设备复制授权', 'info')
      return
    }
    renderBatchBar()
    openCopyPicker(entries)
  }

  function hasDownloadSupport() {
    return typeof opts.download === 'function' || Boolean(getTauriInvoke())
  }

  function renderBatchBar() {
    batchBar.replaceChildren()
    const count = state.selected.size
    if (!count || tab === 'transfers') {
      batchBar.hidden = true
      return
    }
    batchBar.hidden = false
    const entries = [...state.selected.values()]
    const allOnline = entries.every((e) => e.online)
    const canCopy = allOnline && state.canTransfer === true && !state.selectionChecking

    batchBar.append(node('span', 'id-lib-batch-count', `已选 ${count} 项`))
    const allowSend = typeof opts.send === 'function' && entries.every(e => e.path)
    if (allowSend) {
      const send = button('id-lib-btn is-small is-primary', '发送到…', () => opts.send({ entries: entries.map(publicEntry) }), 'send', 14)
      send.dataset.action = 'batch-send'
      send.disabled = !state.canTransfer || state.selectionChecking
      send.title = '选择接收位置，离线设备上线后自动投递'
      batchBar.append(send)
    }
    const copyBtn = button(allowSend ? 'id-lib-btn is-small' : 'id-lib-btn is-primary is-small', state.selectionChecking ? '确认授权中…' : '跨设备复制', () => {
      void requestOpenCopyPicker(entries, { auto: false })
    }, 'copy', 14)
    copyBtn.dataset.action = 'batch-copy'
    copyBtn.disabled = !canCopy
    copyBtn.title = !allOnline
      ? '离线设备不可传输'
      : !state.canTransfer
        ? '跨设备复制需授权：请在中心网页为当前设备/账号开启「跨设备复制」授权'
        : '复制到指定设备目录'
    batchBar.append(copyBtn)
    if (state.selectionChecking) {
      batchBar.append(node('span', 'id-lib-copy-hint', '正在向服务器确认跨设备复制授权…'))
    } else if (!state.canTransfer) {
      batchBar.append(node('span', 'id-lib-copy-hint', '跨设备复制未授权：请在中心网页为当前设备开启「跨设备复制」权限。'))
    }

    if (hasDownloadSupport()) {
      const dlBtn = button('id-lib-btn is-small', '下载到本机', () => void downloadEntries(entries), 'download', 14)
      dlBtn.dataset.action = 'batch-download'
      dlBtn.disabled = !allOnline
      dlBtn.title = allOnline ? '保存所选文件或文件夹到本机' : '离线设备文件不可下载'
      batchBar.append(dlBtn)
    }
    batchBar.append(button('id-lib-btn is-ghost is-small', '取消选择', () => {
      state.selected.clear()
      renderViewContent()
      renderBatchBar()
    }))
  }

  function renderPager() {
    pager.replaceChildren()
    const homeMode = tab === 'search' && !state.folder && !isSearching()
    const show = tab !== 'transfers' && !homeMode && state.total > PAGE_SIZE
    pager.hidden = !show
    if (!show) return
    const pages = Math.max(1, Math.ceil(state.total / PAGE_SIZE))
    const curPage = Math.floor(state.offset / PAGE_SIZE) + 1
    pager.append(node('span', 'id-lib-pager-info', `共 ${state.total} 项 · 第 ${curPage} / ${pages} 页`))
    const prevB = button('id-lib-btn is-small', '上一页', () => {
      state.offset = Math.max(0, state.offset - PAGE_SIZE)
      state.selected.clear()
      void loadView()
    }, 'chevronLeft', 14)
    prevB.disabled = state.offset <= 0 || state.loading
    prevB.dataset.action = 'page-prev'
    const nextB = button('id-lib-btn is-small', '下一页', () => {
      if (state.offset + PAGE_SIZE >= state.total) return
      state.offset += PAGE_SIZE
      state.selected.clear()
      void loadView()
    }, 'next', 14)
    nextB.disabled = state.offset + PAGE_SIZE >= state.total || state.loading
    nextB.dataset.action = 'page-next'
    pager.append(prevB, nextB)
  }

  // ---- Content ------------------------------------------------------------
  function renderErrorOrEmpty(iconName, titleText, subText, retryFn) {
    const box = node('div', 'id-lib-state')
    box.append(node('div', 'id-lib-state-ico', ico(iconName, 28)), node('h2', 'id-lib-state-title', titleText))
    if (subText) box.append(node('p', 'id-lib-state-desc', subText))
    if (retryFn) {
      const r = button('id-lib-btn is-primary is-small', '重试', retryFn, 'refresh', 14)
      r.dataset.action = 'retry-view'
      box.append(r)
    }
    return box
  }

  function entryMetaLine(e) {
    const bits = e.online ? [] : ['离线']
    const parent = parentOf(e.path)
    if (parent) bits.push(`/${parent}`)
    if (e.dir) {
      bits.push(e.writable ? '可写目录' : '文件夹')
    } else {
      const tLabel = { folder: '', document: '文档', image: '图片', video: '视频', audio: '音频', archive: '压缩包', other: '文件' }[entryType(e)]
      if (tLabel) bits.push(tLabel)
    }
    return bits.join(' · ')
  }

  function buildEntryRow(e) {
    const key = entryKey(e)
    const checked = state.selected.has(key)
    const row = node('div', `id-lib-row${checked ? ' is-checked' : ''}${!e.online ? ' is-offline' : ''}`)
    row.dataset.entryKey = key
    row.setAttribute('role', 'listitem')

    const cb = node('input', 'id-lib-check')
    cb.type = 'checkbox'
    cb.checked = checked
    cb.setAttribute('aria-label', `选择 ${e.name || e.path || e.device}`)
    cb.disabled = !e.online
    if (!e.online) cb.title = '设备离线，不可传输'
    cb.addEventListener('change', () => {
      if (cb.checked) state.selected.set(key, e)
      else state.selected.delete(key)
      row.classList.toggle('is-checked', cb.checked)
      updateHeaderCheckbox()
      renderBatchBar()
    })

    const iconWrap = node('span', `id-lib-file-ico is-${e.dir ? 'dir' : entryType(e)}`, ico(entryIconName(e), 20))
    const mainBtn = button('id-lib-name-btn', '', () => activateEntry(e))
    mainBtn.dataset.focusKey = 'open'
    mainBtn.title = e.dir
      ? `${rootDisplayLabel({ label: e.label || e.deviceLabel, device: e.device })} / ${e.path || ''}`
      : (e.online ? `${e.name}（点击打开）` : `${e.name}（设备离线，仅可查看索引）`)
    mainBtn.append(iconWrap, node('span', 'id-lib-name-col',
      node('span', 'id-lib-name-text', e.name || e.device || '未命名'),
      node('span', 'id-lib-row-sub', entryMetaLine(e)),
    ))
    if (e.missing) mainBtn.append(node('span', 'id-lib-tag', '已变动'))

    const devCell = node('div', 'id-lib-cell-dev',
      node('span', `id-lib-dot ${e.online ? 'is-online' : 'is-offline'}`),
      node('span', 'id-lib-dev-name', e.label || knownDevices.get(e.device)?.label || e.device || '—'),
    )
    devCell.title = e.online ? '设备在线' : `离线 · 上次索引 ${fmtIndexAge(e.last)}`

    const sizeCell = node('div', 'id-lib-cell-size', e.dir ? '—' : fmtSize(e.size))
    const timeVal = tab === 'recent' ? (e.visited || e.modified) : e.modified
    const timeCell = node('div', 'id-lib-cell-time', fmtDate(timeVal))
    if (timeVal) timeCell.title = fmtDate(timeVal)

    const starBtn = iconButton('id-lib-icon-btn id-lib-star' + (e.starred ? ' is-on' : ''), e.starred ? '取消收藏' : '加入收藏', async (ev) => {
      ev.stopPropagation()
      await toggleStar(e)
    })
    starBtn.replaceChildren(starIcon(e.starred, 16))
    starBtn.setAttribute('aria-pressed', String(e.starred))
    const starPending = starBusy.has(entryKey(e))
    if (starPending) {
      starBtn.disabled = true
      starBtn.title = '正在保存收藏状态…'
      starBtn.classList.add('is-pending')
    }
    starBtn.dataset.action = 'star'
    starBtn.dataset.focusKey = 'star'

    const actions = node('div', 'id-lib-row-actions', starBtn)

    if (!e.online && e.path && typeof opts.send === 'function' && state.canTransfer) {
      const send = iconButton('id-lib-icon-btn', '发送到其他设备，来源上线后自动投递', (ev) => {
        ev.stopPropagation()
        opts.send({ entries: [publicEntry(e)] })
      }, 'send', 15)
      send.dataset.action = 'send-queued'
      actions.append(send)
    }
    if (!e.dir && hasDownloadSupport()) {
      const dl = iconButton('id-lib-icon-btn id-lib-row-dl', e.online ? '下载此文件' : '设备离线，无法下载', (ev) => {
        ev.stopPropagation()
        void downloadEntries([e])
      }, 'download', 15)
      dl.disabled = !e.online
      dl.dataset.action = 'download-one'
      dl.dataset.focusKey = 'download'
      actions.append(dl)
    }
    if (typeof opts.reveal === 'function') {
      const rv = iconButton('id-lib-icon-btn id-lib-row-reveal', '在原设备中定位', (ev) => {
        ev.stopPropagation()
        try {
          const p = opts.reveal(publicEntry(e))
          if (p && typeof p.catch === 'function') p.catch((err) => toast(errText(err, '定位失败'), 'error'))
        } catch (err) {
          toast(errText(err, '定位失败'), 'error')
        }
      }, 'locate', 15)
      rv.dataset.action = 'reveal'
      rv.dataset.focusKey = 'reveal'
      rv.disabled = !e.online
      if (!e.online) rv.title = '设备离线，无法在原设备页定位'
      actions.append(rv)
    }

    row.append(node('div', 'id-lib-cell-check', cb), mainBtn, devCell, sizeCell, timeCell, actions)
    row.addEventListener('keydown', (e2) => {
      if (e2.target !== mainBtn) return
      if (e2.key === 'ArrowDown' || e2.key === 'ArrowUp') {
        e2.preventDefault()
        const rows = [...panel.querySelectorAll('.id-lib-row .id-lib-name-btn')]
        const idx = rows.indexOf(mainBtn)
        const next = rows[idx + (e2.key === 'ArrowDown' ? 1 : -1)]
        if (next) next.focus({ preventScroll: true })
      } else if (e2.key === ' ') {
        e2.preventDefault()
        if (!cb.disabled) {
          cb.checked = !cb.checked
          cb.dispatchEvent(new Event('change'))
        }
      }
    })
    return row
  }

  function updateHeaderCheckbox() {
    const headCb = panel.querySelector('.id-lib-head-check')
    if (!headCb) return
    const selectable = state.items.filter((e) => e.online)
    const selCount = selectable.filter((e) => state.selected.has(entryKey(e))).length
    headCb.checked = selectable.length > 0 && selCount === selectable.length
    headCb.indeterminate = selCount > 0 && selCount < selectable.length
  }

  function buildListHeader() {
    const head = node('div', 'id-lib-list-head')
    const cb = node('input', 'id-lib-check id-lib-head-check')
    cb.type = 'checkbox'
    cb.setAttribute('aria-label', '全选当前页在线项目')
    cb.addEventListener('change', () => {
      for (const e of state.items) {
        if (!e.online) continue
        const k = entryKey(e)
        if (cb.checked) state.selected.set(k, e)
        else state.selected.delete(k)
      }
      renderViewContent()
      renderBatchBar()
    })
    head.append(
      node('div', 'id-lib-cell-check', cb),
      node('span', 'id-lib-head-name', '名称'),
      node('span', 'id-lib-head-dev', '设备'),
      node('span', 'id-lib-head-size', '大小'),
      node('span', 'id-lib-head-time', tab === 'recent' ? '最近访问' : '修改时间'),
      node('span', 'id-lib-head-act'),
    )
    return head
  }

  function renderDeviceHome(container) {
    let devs = state.devices.map(normalizeEntry)
    if (!devs.length && state.items.length) {
      const seen = new Set()
      devs = state.items.filter((it) => it.device && !it.path).filter((it) => {
        if (seen.has(it.device)) return false
        seen.add(it.device)
        return true
      })
    }
    container.append(node('div', 'id-lib-section-head',
      node('h2', 'id-lib-section-title', '设备索引'),
      node('span', 'id-lib-section-meta', `${devs.filter((d) => d.online).length} 台在线 / 共 ${devs.length} 台`),
    ))

    if (!devs.length && !state.loading) {
      container.append(renderErrorOrEmpty('drive', '暂无设备索引', '设备接入后将在此显示索引与离线快照。', () => void loadView()))
      return
    }

    const list = node('div', 'id-lib-device-list')
    list.setAttribute('role', 'list')
    list.setAttribute('aria-label', '设备索引列表')
    for (const d of devs) {
      const rootLabel = rootDisplayLabel(d)
      const titleText = deviceTitle(d)
      const row = button('id-lib-device-row' + (d.online ? '' : ' is-offline'), '', () => {
        state.folderDevice = { ...d, label: rootLabel }
        openFolder(d.device, '', [{ name: rootLabel, path: '', writable: d.writable, online: d.online }])
      })
      row.setAttribute('role', 'listitem')
      row.dataset.deviceId = d.device
      row.dataset.action = 'open-device'
      const sub = `${d.online ? '' : '离线 · '}上次索引：${fmtIndexAge(d.last)}`
      if (titleText && titleText !== rootLabel) row.title = `设备显示名：${titleText}`

      row.append(
        node('span', 'id-lib-device-ico', ico(deviceGlyphName(d), 20)),
        node('div', 'id-lib-device-text',
          node('div', 'id-lib-device-title', rootLabel),
          node('div', 'id-lib-device-sub', sub),
        ),
        node('div', 'id-lib-device-side',
          node('span', `id-lib-pill ${d.online ? 'is-good' : 'is-muted'}`,
            node('span', `id-lib-dot ${d.online ? 'is-online' : 'is-offline'}`),
            d.online ? '在线' : '离线'),
          node('span', 'id-lib-device-writable', d.writable ? '可写' : '只读'),
          ico('next', 15),
        ),
      )
      list.append(row)
    }
    container.append(list)
  }

  function renderSkeleton(container, count = 6) {
    const sk = node('div', 'id-lib-skeleton-list')
    for (let i = 0; i < count; i++) sk.append(node('div', 'id-lib-skeleton-row'))
    container.append(sk)
  }

  function clearStaleResults({ clearSelection = true } = {}) {
    state.items = []
    state.total = 0
    state.devices = []
    state.partial = false
    if (clearSelection) state.selected.clear()
  }

  function renderViewContent() {
    const fd = focusDescriptor(panel)
    panel.replaceChildren()
    panel.setAttribute('aria-busy', String(Boolean(state.loading)))

    if (tab === 'transfers') {
      renderTransfers(panel)
      restoreFocus(panel, fd)
      return
    }

    if (state.error) {
      const box = renderErrorOrEmpty('alert', '加载失败', state.error, () => {
        state.error = ''
        void loadView()
      })
      box.dataset.state = 'load-error'
      panel.append(box)
      return
    }

    const homeMode = tab === 'search' && !state.folder && !isSearching()
    if (homeMode) {
      renderDeviceHome(panel)
      if (state.loading && !state.devices.length) renderSkeleton(panel, 4)
      restoreFocus(panel, fd)
      return
    }

    if (!state.items.length) {
      if (state.loading) {
        renderSkeleton(panel, 7)
      } else {
        const isFilter = tab === 'search' && isSearching()
        const titleText = tab === 'saved'
          ? '暂无收藏'
          : tab === 'recent'
            ? '暂无最近访问记录'
            : state.folder
              ? '此目录暂无索引内容'
              : isFilter ? '未找到匹配项目' : '暂无索引内容'
        const desc = tab === 'saved'
          ? '点击列表右侧的星标，收藏常用文件和文件夹。'
          : tab === 'recent'
            ? '打开过的文件会记录在这里。'
            : state.folder && state.folderDevice?.online === false ? '设备离线，暂时只能查看上次保留的目录。'
              : isFilter ? '搜索只查已有索引。找不到新文件时，可以先打开所在目录，或点击“更新索引”。'
                : '打开目录会更新这一层，点击“更新索引”可扫描共享目录。'
        panel.append(renderErrorOrEmpty(tab === 'saved' ? 'star' : tab === 'recent' ? 'clock' : 'search', titleText, desc, null))
      }
      restoreFocus(panel, fd)
      return
    }

    const listWrap = node('div', 'id-lib-list')
    listWrap.setAttribute('role', 'list')
    listWrap.setAttribute('aria-label', tab === 'saved' ? '收藏列表' : tab === 'recent' ? '最近访问列表' : '文件列表')
    listWrap.append(buildListHeader())
    const rows = node('div', 'id-lib-rows')
    for (const e of state.items) rows.append(buildEntryRow(e))
    listWrap.append(rows)
    panel.append(listWrap)
    updateHeaderCheckbox()
    restoreFocus(panel, fd)
  }

  function renderAll() {
    if (!alive) return
    updateTabChrome()
    updateDeviceSelect()
    renderRailSummary()
    renderHeader()
    renderBreadcrumbs()
    renderBatchBar()
    renderViewContent()
    renderPager()
  }

  // ---- Entry actions ------------------------------------------------------
  function activateEntry(e) {
    if (e.dir) {
      callApi({ op: 'visit', device: e.device, path: e.path }).catch(() => {})
      const dev = state.folderDevice?.device === e.device ? state.folderDevice : knownDevices.get(e.device)
      const devLabel = state.folder?.device === e.device && state.crumb[0]
        ? state.crumb[0].name
        : rootDisplayLabel(dev || e)
      const crumbs = buildCrumbChain(e.path, devLabel, e.online)
      crumbs[crumbs.length - 1].writable = e.writable
      if (!e.path && state.folderDevice?.device === e.device) {
        state.folderDevice = { ...state.folderDevice, online: e.online }
      } else {
        state.folderDevice = dev ? { ...dev, online: e.online } : { device: e.device, label: devLabel, online: e.online, writable: e.writable, last: e.last || '' }
      }
      openFolder(e.device, e.path, crumbs)
      return
    }
    if (!e.online) {
      toast('设备离线：离线索引仅供浏览目录，无法读取文件内容', 'info')
      return
    }
    callApi({ op: 'visit', device: e.device, path: e.path }).catch(() => {})
    if (typeof opts.open === 'function') {
      try {
        const p = opts.open(publicEntry(e))
        if (p && typeof p.catch === 'function') p.catch((err) => toast(errText(err, '打开失败'), 'error'))
      } catch (err) {
        toast(errText(err, '打开失败'), 'error')
      }
    } else if (hasDownloadSupport()) {
      void downloadEntries([e])
    } else {
      toast('当前端未配置文件打开方式', 'info')
    }
  }

  const starBusy = new Set()
  const starEpoch = new Map()

  async function toggleStar(e) {
    const key = entryKey(e)
    if (starBusy.has(key)) return
    starBusy.add(key)
    const epoch = (starEpoch.get(key) || 0) + 1
    starEpoch.set(key, epoch)
    const baseVal = Boolean(e.starred)
    const nextVal = !baseVal
    e.starred = nextVal
    for (const item of state.items) {
      if (entryKey(item) === key) item.starred = nextVal
    }
    renderViewContent()
    const releaseStar = () => {
      if (starEpoch.get(key) === epoch) starBusy.delete(key)
    }
    try {
      await callApi({ op: 'star', device: e.device, path: e.path, enabled: nextVal })
      if (!alive) return
      if (starEpoch.get(key) === epoch) starBusy.delete(key)
      if (tab === 'saved') {
        if (!nextVal) await loadView(true)
        else {
          for (const item of state.items) {
            if (entryKey(item) === key) item.starred = true
          }
          renderViewContent()
        }
      } else renderViewContent()
    } catch (err) {
      releaseStar()
      if (!alive) return
      // A newer request already superseded this rollback.
      if (starEpoch.get(key) !== epoch) return
      let confirmed = baseVal
      let confirmedKnown = false
      try {
        // Ask the server what is actually starred instead of blind local negation.
        if (tab === 'saved' || !baseVal) {
          const saved = await callApi({ op: 'saved', offset: 0 })
          if (alive && starEpoch.get(key) === epoch && Array.isArray(saved?.items)) {
            confirmed = saved.items.some((it) => it.device === e.device && String(it.path || '') === String(e.path || ''))
            confirmedKnown = true
          }
        } else {
          const res = await callApi({ op: 'describe', device: e.device, path: e.path || '' })
          const item = res?.item || res
          if (alive && starEpoch.get(key) === epoch && item && typeof item.starred === 'boolean') {
            confirmed = item.starred
            confirmedKnown = true
          }
        }
      } catch {
        confirmedKnown = false
      }
      if (!alive || starEpoch.get(key) !== epoch) return
      if (!confirmedKnown) confirmed = baseVal
      for (const item of state.items) {
        if (entryKey(item) === key) item.starred = confirmed
      }
      e.starred = confirmed
      renderViewContent()
      showBanner(`收藏操作失败：${errText(err)}`, () => toggleStar(e))
    }
  }

  async function clearRecent() {
    const ok = await confirmModal('清空最近访问记录', '将清除资料库中的全部最近访问历史，不影响收藏和设备上的文件。', '清空', true)
    if (!ok || !alive) return
    try {
      await callApi({ op: 'clearRecent' })
      if (!alive) return
      state.selected.clear()
      toast('已清空最近访问记录', 'success')
      await loadView()
    } catch (err) {
      if (alive) showBanner(`清空失败：${errText(err)}`, () => clearRecent())
    }
  }

  async function downloadEntries(entries) {
    const online = entries.filter((e) => e.online)
    if (!online.length) {
      toast('离线设备文件不可下载，请等待设备上线', 'error')
      return
    }
    try {
      if (typeof opts.download === 'function') {
        const res = await opts.download(online.map(publicEntry))
        if (!alive || res === false || res === null || res === undefined) return
        toast('已提交下载任务', 'success')
        void pollTasks(true)
        return
      }
      const invoke = getTauriInvoke()
      if (invoke) {
        const items = online.map((e) => {
          const rootLabel = e.label || e.deviceLabel || knownDevices.get(e.device)?.label || e.device
          const mtime = parseDate(e.modified)
          return {
            path: e.path ? `${rootLabel}/${e.path}` : rootLabel,
            dir: Boolean(e.dir),
            size: num(e.size),
            modified: mtime ? Math.floor(mtime.getTime() / 1000) : 0,
          }
        })
        const res = await invoke('queue_downloads', { items })
        if (!alive || res === false || res === null || res === undefined) return
        toast('已加入本机下载队列', 'success')
        void pollTasks(true)
        return
      }
      toast('当前端不支持直接下载', 'error')
    } catch (err) {
      if (!alive) return
      showBanner(`下载失败：${errText(err)}`, () => downloadEntries(online))
    }
  }

  // ---- Copy target picker -------------------------------------------------
  function openCopyPicker(entries) {
    if (!alive || state.canTransfer !== true) {
      void requestOpenCopyPicker(entries, { auto: false })
      return
    }
    if (activePickerClose) activePickerClose('replace')
    const onlineEntries = entries.filter((e) => e.online)
    if (!onlineEntries.length) {
      toast('所选项目均在离线设备上，无法复制', 'error')
      return
    }
    const refs = onlineEntries.map(refOf)
    const batches = []
    for (let i = 0; i < refs.length; i += MAX_COPY_ITEMS) batches.push(refs.slice(i, i + MAX_COPY_ITEMS))

    const p = {
      alive: true,
      seq: 0,
      device: '',
      path: '',
      items: [],
      devices: [],
      loading: false,
      error: '',
      currentWritable: false,
      currentOnline: true,
      target: null,
      submitting: false,
      submitRun: 0,
      submitError: '',
      doneBatches: 0,
      total: 0,
      offset: 0,
      loadingMore: false,
    }

    const isRunActive = (run) => p.alive && p.submitting && p.submitRun === run
    const canChangeTarget = () => p.alive && !p.submitting && p.doneBatches === 0
    const canNavigate = () => p.alive && !p.submitting
    const batchItemCount = (fromBatch) => {
      let sum = 0
      for (let i = fromBatch; i < batches.length; i++) sum += batches[i].length
      return sum
    }

    const listBox = node('div', 'id-lib-picker-list')
    listBox.setAttribute('role', 'list')
    listBox.setAttribute('aria-label', '可选目标目录')
    const moreBox = node('div', 'id-lib-picker-more')
    moreBox.hidden = true
    const moreBtn = button('id-lib-btn is-small id-lib-picker-more-btn', '加载更多文件夹', () => void loadMorePicker(), 'down', 14)
    moreBtn.dataset.action = 'picker-load-more'
    moreBox.append(moreBtn)
    const crumbBox = node('div', 'id-lib-picker-crumb')
    const deviceSel = node('select', 'id-lib-select id-lib-picker-device')
    deviceSel.setAttribute('aria-label', '目标设备')
    const targetBar = node('div', 'id-lib-picker-target')
    const statusBox = node('div', 'id-lib-picker-status')
    const useCurrentBtn = button('id-lib-btn is-small id-lib-use-current', '使用当前目录', () => {
      if (!canChangeTarget() || !p.device || !p.currentWritable || !p.currentOnline) return
      const dev = p.devices.find((d) => d.device === p.device)
      const devName = dev ? rootDisplayLabel(normalizeEntry(dev)) : p.device
      p.target = { device: p.device, path: p.path, labelText: p.path ? `${devName} / ${p.path}` : devName }
      p.submitError = ''
      renderPicker()
    }, 'folder', 14)
    useCurrentBtn.dataset.action = 'use-current'

    const confirmBtn = button('id-lib-btn is-primary', '确认复制', () => void submitCopy(), 'copy', 15)
    confirmBtn.dataset.action = 'confirm-copy'
    const pickerFoot = node('div', 'id-lib-picker-foot')
    let modal

    function populateDevices(preferId) {
      deviceSel.replaceChildren()
      const sorted = [...p.devices].sort((a, b) => {
        const score = (x) => (!x.online ? 0 : x.writable ? 2 : 1)
        return score(b) - score(a) || String(a.label || a.device).localeCompare(String(b.label || b.device), 'zh-CN')
      })
      for (const d of sorted) {
        const label = `${rootDisplayLabel(d)}${d.online ? (d.writable ? '' : '（只读）') : '（离线）'}`
        const o = node('option', '', label)
        o.value = d.device
        o.disabled = !d.online
        deviceSel.append(o)
      }
      if (preferId && [...deviceSel.options].some((o) => o.value === preferId && !o.disabled)) {
        deviceSel.value = preferId
      } else if (![...deviceSel.options].some((o) => o.value === p.device && !o.disabled)) {
        deviceSel.value = deviceSel.value || ''
      }
    }

    function renderPicker() {
      crumbBox.replaceChildren()
      const dev = p.devices.find((d) => d.device === p.device)
      const devName = dev ? rootDisplayLabel(dev) : (p.device || '选择设备')
      const rootCrumb = button('id-lib-crumb' + (!p.path ? ' is-current' : ''), devName, () => {
        if (canNavigate() && p.path) void loadPickerDir(p.device, '')
      })
      rootCrumb.disabled = p.submitting
      crumbBox.append(rootCrumb)
      let acc = ''
      cleanRel(p.path).split('/').filter(Boolean).forEach((part, i, arr) => {
        acc = joinRel(acc, part)
        const targetPath = acc
        const isLast = i === arr.length - 1
        crumbBox.append(ico('next', 12))
        const b = button('id-lib-crumb' + (isLast ? ' is-current' : ''), part, () => {
          if (!isLast && canNavigate()) void loadPickerDir(p.device, targetPath)
        })
        if (isLast) b.setAttribute('aria-current', 'page')
        b.disabled = p.submitting
        crumbBox.append(b)
      })
      if (dev && !dev.online) crumbBox.append(node('span', 'id-lib-pill is-muted', '目标设备离线'))

      listBox.replaceChildren()
      if (p.loading) {
        for (let i = 0; i < 4; i++) listBox.append(node('div', 'id-lib-skeleton-row is-compact'))
      } else if (p.error) {
        const errBox = renderErrorOrEmpty('alert', '目录加载失败', p.error, () => { if (canNavigate()) void loadPickerDir(p.device, p.path) })
        const retryB = errBox.querySelector('[data-action="retry-view"]')
        if (retryB) retryB.disabled = p.submitting
        listBox.append(errBox)
      } else if (!p.items.length && !p.loadingMore) {
        listBox.append(node('div', 'id-lib-picker-empty', '此目录下没有子文件夹'))
      } else {
        for (const item of p.items) {
          if (!item.dir) continue
          const invalidSelf = refs.some((r) =>
            r.device === item.device && r.path !== '' && (item.path === r.path || item.path.startsWith(`${r.path}/`)))
          const canWrite = Boolean(item.writable) && Boolean(item.online) && !invalidSelf
          const isPicked = Boolean(p.target && p.target.device === item.device && p.target.path === item.path)
          const row = node('div', `id-lib-picker-row${isPicked ? ' is-picked' : ''}`)
          row.dataset.pickerPath = item.path
          const drill = button('id-lib-picker-drill', '', () => { if (canNavigate()) void loadPickerDir(p.device, item.path) })
          drill.disabled = p.submitting
          drill.title = `进入 ${item.name}`
          drill.append(ico('folder', 16), node('span', 'id-lib-picker-name', item.name))
          if (!canWrite) drill.append(ico('lock', 13))

          const right = node('div', 'id-lib-picker-row-side')
          if (canWrite) {
            const pickB = button('id-lib-btn is-small' + (isPicked ? ' is-primary' : ''), isPicked ? '已选为目标' : '选择此目录', () => {
              if (!canChangeTarget()) return
              p.target = {
                device: item.device,
                path: item.path,
                labelText: p.path ? `${devName} / ${item.path}` : `${devName} / ${item.name}`,
              }
              p.submitError = ''
              renderPicker()
            })
            pickB.disabled = !canChangeTarget()
            pickB.dataset.action = 'pick-folder'
            pickB.dataset.path = item.path
            right.append(pickB)
          } else {
            right.append(node('span', 'id-lib-ro-tag', invalidSelf ? '源目录内' : item.online ? '只读' : '离线'))
          }
          const enterB = iconButton('id-lib-icon-btn is-small', `进入 ${item.name}`, () => { if (canNavigate()) void loadPickerDir(p.device, item.path) }, 'next', 14)
          enterB.disabled = p.submitting
          right.append(enterB)
          row.append(drill, right)
          listBox.append(row)
        }
      }

      const targetText = p.target ? `目标：${p.target.labelText}` : '请选择下方任意可写目录或“使用当前目录”'
      targetBar.replaceChildren(ico(p.target ? 'checkCircle' : 'folder', 15), node('span', '', targetText))
      if (p.doneBatches > 0) {
        const lockNote = node('span', 'id-lib-picker-lock-note',
          `（目标已锁定 · 已提交 ${batchItemCount(0) - batchItemCount(p.doneBatches)} 项，剩余 ${batchItemCount(p.doneBatches)} 项）`)
        targetBar.append(lockNote)
      }
      targetBar.classList.toggle('has-target', Boolean(p.target))

      useCurrentBtn.disabled = !canChangeTarget() || !(p.currentWritable && p.currentOnline && p.device && !p.loading)
      useCurrentBtn.title = !canChangeTarget()
        ? (p.submitting ? '正在提交复制，暂不可更换目标' : '已有批次提交成功，目标已锁定')
        : p.currentWritable ? '将当前浏览目录设为目标' : '当前目录不可写或尚未加载完成'
      deviceSel.disabled = !canChangeTarget()

      confirmBtn.disabled = p.submitting || !p.target
      confirmBtn.querySelector('.id-lib-btn-text').textContent = p.submitting
        ? '正在提交…'
        : p.doneBatches > 0 ? `重试剩余 ${batches.length - p.doneBatches} 批（${batchItemCount(p.doneBatches)} 项）` : p.submitError ? '重试复制' : '确认复制'

      const hasMore = !p.error && !p.loading && p.total > p.items.length && p.items.length > 0
      moreBox.hidden = !hasMore
      moreBtn.disabled = p.submitting || Boolean(p.loadingMore)
      moreBtn.querySelector('.id-lib-btn-text').textContent = p.loadingMore ? '正在加载…' : `加载更多文件夹（已加载 ${p.items.length} / ${p.total}）`

      statusBox.replaceChildren()
      if (p.submitError) {
        statusBox.append(ico('alert', 14), node('span', '', p.submitError))
        statusBox.hidden = false
      } else statusBox.hidden = true

      pickerFoot.replaceChildren(targetBar)
    }

    async function checkCurrentWritable(seq, deviceId, relPath) {
      p.currentWritable = false
      try {
        const r = await callApi({ op: 'describe', device: deviceId, path: relPath })
        if (!p.alive || seq !== p.seq || !canChangeTarget()) return
        const info = normalizeEntry(r?.item || r || {})
        p.currentWritable = Boolean(info.writable) && info.online !== false && Boolean(info.dir || !relPath)
        p.currentOnline = info.online !== false
        if (canChangeTarget() && p.target && p.target.device === deviceId && p.target.path === relPath && !p.currentWritable) {
          p.target = null
        }
      } catch {
        if (!p.alive || seq !== p.seq || !canChangeTarget()) return
        p.currentWritable = false
        p.currentOnline = false
      }
    }

    async function loadPickerDir(deviceId, path) {
      if (!canNavigate()) return
      if (!deviceId) {
        p.error = '暂无在线目标设备'
        p.items = []
        p.currentWritable = false
        renderPicker()
        return
      }
      const seq = ++p.seq
      p.loading = true
      p.loadingMore = false
      p.error = ''
      p.offset = 0
      p.total = 0
      p.device = deviceId
      p.path = cleanRel(path)
      p.currentWritable = false
      renderPicker()
      try {
        const res = await callApi({ op: 'list', device: p.device, path: p.path, offset: 0, folders: true })
        if (!canNavigate() || seq !== p.seq) return
        p.items = (Array.isArray(res?.items) ? res.items : []).map(normalizeEntry)
        p.offset = p.items.length
        p.total = Number.isFinite(Number(res?.total)) ? Number(res.total) : p.items.length
        const devRoots = Array.isArray(res?.devices) ? res.devices.map(normalizeEntry) : []
        if (devRoots.length) {
          p.devices = devRoots
          populateDevices(p.device)
        }
        p.loading = false
        renderPicker()
        void checkCurrentWritable(seq, p.device, p.path).then(() => {
          if (p.alive && seq === p.seq) renderPicker()
        })
      } catch (err) {
        if (!canNavigate() || seq !== p.seq) return
        p.loading = false
        p.error = errText(err, '无法读取目录')
        renderPicker()
      }
    }

    async function loadMorePicker() {
      if (!canNavigate() || p.loadingMore || p.loading || p.offset >= p.total || !p.device) return
      const seq = p.seq
      p.loadingMore = true
      renderPicker()
      try {
        const res = await callApi({ op: 'list', device: p.device, path: p.path, offset: p.offset, folders: true })
        if (!canNavigate() || seq !== p.seq) return
        const nextItems = (Array.isArray(res?.items) ? res.items : []).map(normalizeEntry)
        const seen = new Set(p.items.map((it) => entryKey(it)))
        for (const it of nextItems) {
          if (!seen.has(entryKey(it))) p.items.push(it)
        }
        p.offset += nextItems.length
        if (Number.isFinite(Number(res?.total))) p.total = Number(res.total)
        else if (nextItems.length === 0) p.total = p.items.length
        p.loadingMore = false
        renderPicker()
      } catch (err) {
        if (!canNavigate() || seq !== p.seq) return
        p.loadingMore = false
        p.submitError = `加载更多目录失败：${errText(err)}`
        renderPicker()
      }
    }

    deviceSel.addEventListener('change', () => {
      if (canNavigate() && canChangeTarget()) void loadPickerDir(deviceSel.value, '')
    })

    async function submitCopy() {
      if (!p.target || p.submitting || !p.alive) return
      if (state.canTransfer !== true) {
        p.submitError = '跨设备复制授权未开启或已被收回，无法提交复制任务。'
        renderPicker()
        return
      }
      // Capture an immutable target and batch snapshot for describe AND all copy batches.
      // UI mutations after this point (or double-clicks / retries) never change this run's target.
      const run = ++p.submitRun
      const targetSnapshot = Object.freeze({
        device: String(p.target.device),
        path: String(p.target.path || ''),
      })
      if (p.doneBatches === 0) {
        p.target = { ...targetSnapshot, labelText: p.target.labelText || targetSnapshot.path || targetSnapshot.device }
      }
      p.submitting = true
      p.submitError = ''
      renderPicker()
      let desc
      try {
        // Re-verify target writability with the server before submitting.
        desc = await callApi({ op: 'describe', device: targetSnapshot.device, path: targetSnapshot.path })
      } catch (descErr) {
        if (!isRunActive(run)) return
        p.submitting = false
        p.submitError = p.doneBatches > 0
          ? `确认目标目录失败（已提交 ${batchItemCount(0) - batchItemCount(p.doneBatches)} 项，剩余 ${batchItemCount(p.doneBatches)} 项未提交）：${errText(descErr, '网络错误')}（目标已锁定，可重试剩余批次）`
          : `确认目标目录失败：${errText(descErr, '网络错误')}（已保留目标目录，可直接重试或更换目标）`
        renderPicker()
        return
      }
      if (!isRunActive(run)) return
      try {
        const info = normalizeEntry(desc?.item || desc || {})
        if (!info.writable || info.online === false) {
          throw new Error('所选目标目录不可写或设备已离线，请重新选择目标目录')
        }
        for (let i = p.doneBatches; i < batches.length; i++) {
          // Never dispatch a not-yet-sent batch after close/cancel/cleanup or a superseded run.
          if (!isRunActive(run)) return
          await callApi({
            op: 'copy',
            items: batches[i].map((r) => ({ device: r.device, path: r.path })),
            to: targetSnapshot.device,
            target: targetSnapshot.path,
          })
          // Even if the user closed the dialog while this batch was in flight, count what
          // was sent only for this run; no further batch may be sent once !isRunActive.
          if (!isRunActive(run)) return
          p.doneBatches = i + 1
        }
        if (!isRunActive(run)) return
        activePickerClose = null
        modal.close()
        toast(`已提交 ${onlineEntries.length} 个项目的复制任务`, 'success')
        state.selected.clear()
        setTab('transfers', true)
      } catch (err) {
        if (!isRunActive(run)) return
        const msg = errText(err, '提交失败')
        // Distinguish real grant revocation from ordinary directory/path permission errors:
        // confirm canTransfer with the center via describe instead of matching Chinese text.
        const authProbe = await confirmTransferGrant({ device: targetSnapshot.device, path: '' })
        if (!isRunActive(run)) return
        if (authProbe.status === 'ok' && authProbe.canTransfer === false) {
          p.submitting = false
          modal.close('revoked')
          applyCanTransfer(false)
          toast(`复制失败：${msg}`, 'error')
          return
        }
        if (typeof desc?.canTransfer === 'boolean') applyCanTransfer(desc.canTransfer)
        p.submitting = false
        if (p.doneBatches > 0) {
          p.submitError = `部分批次未提交（已提交 ${batchItemCount(0) - batchItemCount(p.doneBatches)} 项，剩余 ${batchItemCount(p.doneBatches)} 项未提交）：${msg}（目标已锁定，不会重复发送已提交项，可重试剩余批次）`
        } else {
          p.submitError = `复制未启动：${msg}（已保留目标目录，可直接重试或更换目标）`
        }
        renderPicker()
      }
    }

    const summaryNote = onlineEntries.length < entries.length
      ? `${entries.length - onlineEntries.length} 个离线项目已排除，仅复制在线项目（不覆盖同名文件）。`
      : `将把 ${onlineEntries.length} 个项目复制到目标目录（不覆盖同名文件）。`

    modal = openModal('id-lib-picker-dialog', '跨设备复制目标选择', (box, closeFn) => {
      box._idModalRef = modal
      const head = node('div', 'id-lib-dialog-head',
        node('div', 'id-lib-dialog-head-copy',
          node('h2', 'id-lib-dialog-title', '复制到…'),
          node('div', 'id-lib-dialog-sub', summaryNote),
        ),
        iconButton('id-lib-icon-btn', '关闭', closeFn, 'close', 17),
      )
      const toolbarRow = node('div', 'id-lib-picker-bar',
        node('label', 'id-lib-picker-dev-wrap', node('span', '', '目标设备'), deviceSel),
        useCurrentBtn,
      )
      const cancelB = button('id-lib-btn', '取消', closeFn)
      cancelB.dataset.action = 'cancel-copy-picker'
      const body = node('div', 'id-lib-dialog-body id-lib-picker-body', toolbarRow, crumbBox, node('div', 'id-lib-picker-list-wrap', listBox, moreBox))
      const footWrap = node('div', 'id-lib-dialog-foot id-lib-picker-actions', node('div', 'id-lib-picker-status-wrap', statusBox), node('div', 'id-lib-picker-foot-btns', cancelB, confirmBtn))
      box.append(head, body, pickerFoot, footWrap)
    }, (reason) => {
      p.alive = false
      p.submitting = false
      p.submitRun += 1
      p.seq += 1
      if (activePickerClose === closePicker) activePickerClose = null
      if (alive) renderBatchBar()
      if (reason === 'revoked') {
        toast('跨设备复制权限已关闭，已退出目标目录选择', 'info')
      }
    })

    function closePicker(reason) {
      modal.close(reason)
    }
    activePickerClose = closePicker
    listBox.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      const drills = [...listBox.querySelectorAll('.id-lib-picker-drill')]
      const active = document.activeElement
      const idx = drills.findIndex((d) => d === active || d.contains(active))
      if (idx < 0) return
      e.preventDefault()
      const next = drills[idx + (e.key === 'ArrowDown' ? 1 : -1)]
      if (next) next.focus({ preventScroll: true })
    })

    ;(async () => {
      p.loading = true
      renderPicker()
      try {
        const res = await callApi({ op: 'list', device: '', path: '', offset: 0, folders: true })
        if (!p.alive) return
        const items = (Array.isArray(res?.items) ? res.items : []).map(normalizeEntry)
        const devEntries = Array.isArray(res?.devices) && res.devices.length ? res.devices.map(normalizeEntry) : []
        // Prefer explicit device roots (path === ''), fall back to root folders in items.
        const roots = devEntries.filter((e) => e.device && !e.path)
        p.devices = roots.length ? roots : (items.filter((e) => e.device && (!e.path || items.length <= 20)))
        if (!p.devices.length) {
          p.devices = devEntries.length ? devEntries : [...knownDevices.values()].map((d) => ({
            device: d.device, label: d.label, name: d.name, path: '', dir: true, online: d.online, writable: d.writable,
          }))
        }
        const first = p.devices.find((d) => d.online && d.writable) || p.devices.find((d) => d.online)
        populateDevices(first?.device || '')
        p.device = deviceSel.value || first?.device || ''
        p.loading = false
        renderPicker()
        if (p.device) await loadPickerDir(p.device, '')
      } catch (err) {
        if (!p.alive) return
        p.devices = [...knownDevices.values()].map((d) => ({
          device: d.device, label: d.label, name: d.name, path: '', dir: true, online: d.online, writable: d.writable,
        }))
        populateDevices('')
        p.device = deviceSel.value || ''
        p.loading = false
        if (p.device) await loadPickerDir(p.device, '')
        else {
          p.error = errText(err, '未找到可用设备')
          renderPicker()
        }
      }
    })()
  }

  // ---- Tasks --------------------------------------------------------------
  function combinedTasks() {
    return [...state.tasksCross, ...state.tasksLocal].sort((a, b) => {
      const ta = parseDate(a.created)?.getTime() || 0
      const tb = parseDate(b.created)?.getTime() || 0
      return tb - ta
    })
  }

  function tasksSignature() {
    return combinedTasks().map((t) =>
      [t.key, t.state, t.bytes, t.total, Math.round(t.speed / 1024), t.message, t.files, t.completed, t.source, t.target,
        t.route, t.persistent, t.delivery, t.reselect, t.committing,
        t.origin === 'local' && !t.delivery && state.localTasksError ? 'stale' : ''].join('|'),
    ).join(';') + '#' + state.taskFilter + '#' + state.tasksError + '#' + state.localTasksError
  }

  function clearLocalRetry() {
    clearTimeout(localRetryTimer)
    localRetryTimer = 0
  }

  function scheduleLocalRetry() {
    clearLocalRetry()
    if (!alive || !state.localTasksError) return
    const seq = ++localRetrySeq
    localRetryTimer = setTimeout(() => {
      localRetryTimer = 0
      if (!alive || seq !== localRetrySeq) return
      void pollTasks(true)
    }, LOCAL_RETRY_MS)
  }

  function retryLocalTasksNow() {
    clearLocalRetry()
    return pollTasks(true)
  }

  async function pollTasks(force = false) {
    if (!alive) return
    if (taskInFlight && !force) return
    taskInFlight = true
    state.tasksLoading = true
    const seq = ++taskSeq
    if (!state.tasksLoaded && tab === 'transfers') renderTransfers(panel)
    try {
      const crossPromise = callApi({ op: 'tasks' }).catch((err) => ({ _err: err }))
      const localPromise = state.localSupported
        ? callLocal({ op: 'tasks' }).catch((err) => ({ _err: err, _local: true }))
        : Promise.resolve({ tasks: [] })
      const [crossRes, localRes] = await Promise.all([crossPromise, localPromise])
      if (!alive || seq !== taskSeq) return
      state.tasksLoading = false
      state.tasksLoaded = true
      if (crossRes && !crossRes._err) {
        const arr = Array.isArray(crossRes) ? crossRes : (crossRes.tasks || crossRes.Tasks || [])
        state.tasksCross = arr.map((t) => normalizeTask(t, 'cross'))
        state.tasksError = ''
      } else {
        state.tasksError = errText(crossRes?._err, '传输任务查询失败')
      }
      if (localRes && !localRes._err) {
        const arr = Array.isArray(localRes) ? localRes : (localRes.tasks || localRes.Tasks || [])
        const previous = localRes.downloadError ? state.tasksLocal.filter(t => !t.delivery) : []
        state.tasksLocal = [...arr.map((t) => normalizeTask(t, 'local')), ...previous]
        state.localTasksError = localRes.downloadError || ''
        if (state.localTasksError) scheduleLocalRetry()
        else clearLocalRetry()
      } else {
        state.tasksLocal = state.tasksLocal.filter(t => !t.delivery)
        state.localTasksError = errText(localRes?._err, '本机任务查询失败')
        scheduleLocalRetry()
      }
      const sig = tasksSignature()
      updateTabChrome()
      renderHeader()
      if (tab === 'transfers' && (sig !== lastTasksSignature || force)) {
        lastTasksSignature = sig
        renderTransfers(panel)
      } else if (tab !== 'transfers') {
        clearTimeout(badgeTimer)
        const hasActive = [...state.tasksCross, ...state.tasksLocal].some((t) => ACTIVE_TASK_STATES.has(t.state))
        if (hasActive) {
          badgeTimer = setTimeout(() => {
            badgeTimer = 0
            if (alive && tab !== 'transfers') void pollTasks(true)
          }, 4000)
        }
      }
    } catch (err) {
      if (!alive || seq !== taskSeq) return
      state.tasksLoading = false
      state.tasksError = errText(err, '传输任务查询失败')
      if (tab === 'transfers') renderTransfers(panel)
    } finally {
      if (seq === taskSeq) taskInFlight = false
    }
  }

  async function taskControl(task, action) {
    if (task.committing) return
    try {
      if (task.origin === 'local') {
        await callLocal({ op: 'control', id: task.id, action })
      }
      else await callApi({ op: 'control', id: task.id, action })
      if (!alive) return
      await pollTasks(true)
    } catch (err) {
      if (!alive) return
      showBanner(`操作失败：${errText(err)}`, () => taskControl(task, action))
      toast(errText(err, '操作失败'), 'error')
    }
  }

  async function dismissTasks(list) {
    const results = await Promise.allSettled(list.map((t) =>
      t.origin === 'local'
        ? callLocal({ op: 'control', id: t.id, action: 'dismiss' })
        : callApi({ op: 'control', id: t.id, action: 'dismiss' })))
    if (!alive) return
    const failed = results.filter((r) => r.status === 'rejected').length
    if (failed) toast(`${failed} 个任务未能清理`, 'error')
    await pollTasks(true)
  }

  function renderTransfers(container) {
    const prevScroll = scroll.scrollTop
    container.replaceChildren()

    if (!state.tasksLoaded && state.tasksLoading) {
      renderSkeleton(container, 4)
      return
    }
    if (state.tasksError && !state.tasksCross.length && !state.tasksLocal.length && !state.localTasksError) {
      container.append(renderErrorOrEmpty('alert', '无法获取传输任务', state.tasksError, () => void pollTasks(true)))
      return
    }

    const all = combinedTasks()
    const filterBar = node('div', 'id-lib-task-filters')
    filterBar.setAttribute('role', 'group')
    filterBar.setAttribute('aria-label', '按来源筛选任务')
    const category = t => t.delivery ? 'delivery' : t.origin
    const filters = [['all', '全部', all.length]]
    if (opts.send || all.some(t => t.delivery))
      filters.push(['delivery', '文件投递', all.filter(t => t.delivery).length])
    filters.push(['cross', '跨设备复制', all.filter(t => category(t) === 'cross').length],
                 ['local', '本机下载', all.filter(t => category(t) === 'local').length])
    for (const [key, label, count] of filters) {
      const b = button('id-lib-chip' + (state.taskFilter === key ? ' is-active' : ''), `${label} ${count}`, () => {
        state.taskFilter = key
        lastTasksSignature = tasksSignature()
        renderTransfers(container)
        renderHeader()
      })
      b.dataset.filter = key
      filterBar.append(b)
    }
    container.append(filterBar)

    if (state.tasksError) {
      const warn = node('div', 'id-lib-inline-warn', node('span', '', `跨设备任务刷新失败：${state.tasksError}`))
      warn.dataset.kind = 'cross'
      const rb = button('id-lib-btn is-small', '重试', () => void pollTasks(true), 'refresh', 13)
      rb.dataset.action = 'retry-cross-tasks'
      warn.append(rb)
      container.append(warn)
    }
    if (state.localTasksError) {
      const warn = node('div', 'id-lib-inline-warn', node('span', '',
        `本机下载状态更新失败：${state.localTasksError}（本机进度已非实时，正在自动重试）`))
      warn.dataset.kind = 'local'
      const rb = button('id-lib-btn is-small', '重试', () => void retryLocalTasksNow(), 'refresh', 13)
      rb.dataset.action = 'retry-local-tasks'
      warn.append(rb)
      container.append(warn)
    }

    const filtered = all.filter((t) => state.taskFilter === 'all' || category(t) === state.taskFilter)
    if (!filtered.length) {
      container.append(renderErrorOrEmpty('transfer', '暂无传输任务', opts.send ? '选择「发送文件」即可投递。接收设备离线时，中心会等待它上线。' : '多选文件或文件夹后，可下载到本机或跨设备复制。', null))
      return
    }

    const list = node('div', 'id-lib-task-list')
    list.setAttribute('role', 'list')
    for (const t of filtered) list.append(buildTaskCard(t))
    container.append(list)
    scroll.scrollTop = prevScroll
  }

  function buildTaskCard(t) {
    const staleLocal = t.origin === 'local' && !t.delivery && Boolean(state.localTasksError)
    const phase = !t.delivery ? null : t.origin === 'local'
      ? { running: '上传中', waiting: '等待网络', verifying: '提交中' }
      : { queued: '已排队', running: '投递中', waiting: '等待连接', done: '已送达' }
    const stateLabel = phase?.[t.state] || TASK_STATE_LABEL[t.state] || t.state
    const label = staleLocal ? `状态未更新` : stateLabel
    const pct = t.total > 0 ? Math.min(100, Math.max(0, Math.round((t.bytes / t.total) * 100))) : (t.state === 'done' ? 100 : 0)
    const tone = staleLocal ? 'is-muted' : t.state === 'failed' ? 'is-bad' : t.state === 'done' ? 'is-good' : ACTIVE_TASK_STATES.has(t.state) ? 'is-accent' : 'is-muted'

    const card = node('div', `id-lib-task state-${t.state}${staleLocal ? ' is-stale' : ''}`)
    card.dataset.taskKey = t.key
    card.dataset.taskId = t.id
    if (t.delivery) card.dataset.delivery = t.origin
    card.setAttribute('role', 'listitem')

    const stateTag = node('span', `id-lib-pill ${tone}`, label)
    stateTag.dataset.state = t.state
    const headRow = node('div', 'id-lib-task-top',
      node('div', 'id-lib-task-title-wrap', node('strong', 'id-lib-task-name', t.name), node('span', 'id-lib-tag', t.delivery ? (t.origin === 'local' ? '本机发送' : '中心投递') : t.origin === 'local' ? '本机下载' : '跨设备')),
      stateTag,
    )
    const routeText = [t.source, t.target].filter(Boolean).join(' → ')
    const route = node('div', 'id-lib-task-route', routeText || (t.origin === 'local' ? '保存到本机' : '跨设备复制'))

    const bar = node('div', 'id-lib-progress', node('i', 'id-lib-progress-fill'))
    bar.firstElementChild.style.width = `${t.state === 'done' ? 100 : pct}%`
    bar.setAttribute('role', 'progressbar')
    bar.setAttribute('aria-valuemin', '0')
    bar.setAttribute('aria-valuemax', '100')
    bar.setAttribute('aria-valuenow', String(pct))
    bar.setAttribute('aria-label', `${t.name} 传输进度`)

    const speed = !staleLocal && t.state === 'running' && t.speed ? fmtSpeed(t.speed) : ''
    const bytesText = t.total > 0 ? `${fmtByteCount(t.bytes)} / ${fmtSize(t.total)}` : t.bytes > 0 ? fmtSize(t.bytes) : ''
    const filesText = t.files > 0 ? ` · ${t.completed || 0}/${t.files} 项` : ''
    const stats = node('div', 'id-lib-task-stats',
      node('span', '', `${pct}%${bytesText ? ` · ${bytesText}` : ''}${filesText}`),
      speed ? node('span', 'id-lib-task-speed', speed) : null,
    )

    const children = [headRow, route, bar, stats]
    const transferNotes=[]
    if(t.route) transferNotes.push(t.route)
    if(t.delivery && t.origin==='local' && typeof t.persistent==='boolean' && !t.reselect && !FINISHED_TASK_STATES.has(t.state))
      transferNotes.push(t.persistent?'已保存在本机 · 重启后可恢复':'仅本次会话 · 请保持应用或网页打开')
    if (transferNotes.length) children.push(node('div','id-lib-task-msg',transferNotes.join(' · ')))
    if (staleLocal) {
      const msg = node('div', 'id-lib-task-msg is-stale-msg', `状态未更新（上次：${stateLabel}）`)
      msg.dataset.stale = 'local'
      children.push(msg)
    } else if (t.message && !t.committing) {
      children.push(node('div', `id-lib-task-msg${t.state === 'failed' ? ' is-error' : ''}`, t.message))
    }

    const actions = node('div', 'id-lib-task-actions')
    if (staleLocal) {
      const rb = button('id-lib-btn is-small', '刷新状态', () => void retryLocalTasksNow(), 'refresh', 13)
      rb.dataset.action = 'retry-local-tasks'
      actions.append(rb)
    } else if (t.committing) {
      actions.append(node('span', 'id-lib-task-msg', '正在提交，请稍候'))
    } else if (['running', 'queued', 'waiting', 'verifying'].includes(t.state)) {
      actions.append(button('id-lib-btn is-small', '暂停', () => void taskControl(t, 'pause'), 'pause', 13))
    }
    const canControl = !staleLocal && !t.committing
    if (canControl && t.state === 'paused') {
      actions.append(button('id-lib-btn is-small is-primary', '继续', () => void taskControl(t, 'resume'), 'play', 13))
    }
    if (canControl && !t.reselect && t.state === 'failed') {
      actions.append(button('id-lib-btn is-small is-primary', '重试', () => void taskControl(t, 'retry'), 'refresh', 13))
    }
    if (canControl && ['running', 'queued', 'waiting', 'paused', 'verifying'].includes(t.state)) {
      actions.append(button('id-lib-btn is-small is-ghost is-danger-text', '取消', () => void taskControl(t, 'cancel'), 'close', 13))
    }
    if (canControl && FINISHED_TASK_STATES.has(t.state)) {
      actions.append(button('id-lib-btn is-small is-ghost', '移除', () => void taskControl(t, 'dismiss'), 'trash', 13))
    }
    if (actions.childNodes.length) children.push(actions)

    card.append(...children)
    return card
  }

  // ---- Index refresh & loading --------------------------------------------
  async function refreshIndex(deviceId) {
    try {
      await callApi(deviceId ? { op: 'index', device: deviceId } : { op: 'index' })
      if (!alive) return
      toast('已开始更新索引', 'success')
      const t = setTimeout(() => {
        toastTimers.delete(t)
        if (alive) void loadView(true)
      }, 600)
      toastTimers.add(t)
    } catch (err) {
      if (alive) showBanner(`刷新索引失败：${errText(err)}`, () => refreshIndex(deviceId))
    }
  }

  function buildListRequest() {
    if (tab === 'saved') return { op: 'saved', offset: state.offset }
    if (tab === 'recent') return { op: 'recent', offset: state.offset }
    if (state.folder) {
      return { op: 'list', device: state.folder.device, path: state.folder.path, offset: state.offset }
    }
    const q = state.query.trim()
    if (!q && state.type === 'all' && !state.device) {
      return { op: 'list', device: '', path: '', offset: 0 }
    }
    const req = { op: 'search', q, type: state.type, offset: state.offset }
    if (state.device) req.device = state.device
    return req
  }

  function scheduleSearch(delay) {
    clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = 0
      if (!alive) return
      state.query = searchInput.value
      state.offset = 0
      state.folder = null
      state.crumb = []
      if (tab !== 'search') {
        setTab('search', true)
        return
      }
      renderAll()
      void loadView()
    }, delay)
  }

  function clearScanTimer() {
    if (scanTimer) {
      clearTimeout(scanTimer)
      scanTimer = 0
    }
  }

  function scheduleScanPoll() {
    clearScanTimer()
    if (!alive || !state.scanning || tab !== 'search') return
    state.scanError = ''
    state.scanAttempts = 0
    const seq = viewSeq
    scanTimer = setTimeout(() => {
      scanTimer = 0
      if (!alive || seq !== viewSeq || !state.scanning) return
      void loadView(true)
    }, SCAN_POLL_MS)
  }

  function scheduleScanRetry() {
    clearScanTimer()
    if (!alive || tab !== 'search' || !state.scanning) return
    const delay = Math.min(15000, Math.round(SCAN_RETRY_MS * Math.pow(1.6, Math.max(0, state.scanAttempts - 1))))
    const seq = viewSeq
    scanTimer = setTimeout(() => {
      scanTimer = 0
      if (!alive || seq !== viewSeq || !state.scanning) return
      void loadView(true)
    }, delay)
  }

  async function loadView(quiet = false) {
    if (!alive) return
    clearScanTimer()
    const seq = ++viewSeq
    const wasScanning = state.scanning
    if (!quiet) {
      state.loading = true
      state.error = ''
      showBanner('', null)
    }
    renderHeader()
    renderPager()
    renderViewContent()
    try {
      const req = buildListRequest()
      const res = await callApi(req)
      if (!alive || seq !== viewSeq) return
      state.loading = false
      state.error = ''
      state.scanError = ''
      state.scanAttempts = 0
      showBanner('', null)
      state.items = (Array.isArray(res?.items) ? res.items : []).map(normalizeEntry)
      state.total = Number.isFinite(Number(res?.total)) ? Number(res.total) : state.items.length
      if (Array.isArray(res?.devices)) {
        state.devices = res.devices.map(normalizeEntry)
      }
      rememberDevices(state.devices)
      rememberDevices(state.items)
      state.scanning = Boolean(res?.scanning)
      state.partial = Boolean(res?.partial)
      if (typeof res?.canTransfer === 'boolean') applyCanTransfer(res.canTransfer)
      else applyCanTransfer(false)

      if (req.op === 'list' && state.folder) {
        const d = state.devices.find((x) => x.device === state.folder.device) || knownDevices.get(state.folder.device)
        const online = d ? d.online : (state.folderDevice ? state.folderDevice.online : true)
        if (state.crumb[0]) {
          const resolvedLabel = (d && rootDisplayLabel(d)) || state.crumb[0].name
          state.crumb[0] = { ...state.crumb[0], name: resolvedLabel, online }
        }
        for (let i = 1; i < state.crumb.length; i++) state.crumb[i].online = online
        state.folderDevice = {
          ...(state.folderDevice || { device: state.folder.device }),
          label: state.crumb[0]?.name || state.folderDevice?.label || state.folder.device,
          writable:res?.folderWritable === true,
          online,
          last: d?.last || state.folderDevice?.last || '',
        }
      }
      renderAll()
      scheduleScanPoll()
    } catch (err) {
      if (!alive || seq !== viewSeq) return
      state.loading = false
      state.error = errText(err, '加载失败')
      if (quiet && wasScanning) {
        // A background scan poll failed transiently: keep scanning flag, drop stale
        // rows/selection so they are never shown as current, and auto-retry.
        clearStaleResults()
        state.scanAttempts += 1
        state.scanError = state.error
        showBanner(`索引扫描刷新暂时失败（将自动重试）：${state.error}`, () => {
          state.scanAttempts = 0
          state.error = ''
          void loadView(true)
        })
        scheduleScanRetry()
      } else {
        clearStaleResults()
        state.scanning = false
        state.scanError = ''
        state.scanAttempts = 0
        showBanner(`请求失败：${state.error}`, () => loadView())
      }
      renderAll()
    }
  }

  function openFolder(deviceId, path, crumb) {
    state.folder = { device: String(deviceId), path: cleanRel(path) }
    state.crumb = crumb && crumb.length
      ? crumb.map((c) => ({ ...c }))
      : buildCrumbChain(path, knownDevices.get(deviceId)?.label || deviceId, true)
    state.folderDevice = {
      device: deviceId,
      label: state.crumb[0].name,
      online: state.crumb[0].online,
      writable: state.crumb[0].writable || false,
      last: state.folderDevice?.device === deviceId ? state.folderDevice.last : (knownDevices.get(deviceId)?.last || ''),
    }
    state.type = 'all'
    state.device = ''
    state.offset = 0
    state.selected.clear()
    typeSelect.value = 'all'
    deviceSelect.value = ''
    if (tab !== 'search') {
      setTab('search', true)
    } else {
      viewSeq += 1
      renderAll()
    }
    void loadView()
  }

  function closeFolder() {
    state.folder = null
    state.crumb = []
    state.folderDevice = null
    state.offset = 0
    state.selected.clear()
    viewSeq += 1
    renderAll()
    void loadView()
  }

  function setTab(nextTab, userInitiated) {
    if (!TABS.some((t) => t.id === nextTab)) return
    const changed = tab !== nextTab
    tab = nextTab
    clearTimeout(debounceTimer)
    debounceTimer = 0
    clearScanTimer()
    state.scanError = ''
    state.scanAttempts = 0
    clearTimeout(taskTimer)
    taskTimer = 0
    viewSeq += 1
    state.error = ''
    state.selected.clear()
    showBanner('', null)
    state.offset = 0

    if (tab !== 'search') {
      state.folder = null
      state.crumb = []
      state.folderDevice = null
    } else {
      searchInput.value = state.query
      searchClear.hidden = !state.query
    }

    if (userInitiated && typeof opts.navigate === 'function') {
      try { opts.navigate(tab) } catch { /* ignore */ }
    }

    renderAll()
    if (tab === 'transfers') {
      lastTasksSignature = ''
      void pollTasks(true)
      startTaskTimer()
    } else {
      if (state.localTasksError) scheduleLocalRetry()
      void loadView(!changed)
    }
  }

  function startTaskTimer() {
    clearTimeout(taskTimer)
    taskTimer = 0
    if (!alive || tab !== 'transfers') return
    taskTimer = setTimeout(() => {
      taskTimer = 0
      void pollTasks().finally(() => {
        if (alive && tab === 'transfers') startTaskTimer()
      })
    }, TASK_POLL_MS)
  }

  function updateDeliveries() {
    if (alive && tab === 'transfers') void pollTasks()
  }
  window.addEventListener('folio-places-changed', refreshPlaces)
  window.addEventListener('folio-tasks-changed', updateDeliveries)
  renderAll()
  if (tab === 'transfers') {
    void pollTasks(true)
    startTaskTimer()
  } else {
    void loadView()
  }

  if (Array.isArray(opts.selection) && opts.selection.length) {
    const selEntries = opts.selection.map(normalizeEntry)
    for (const e of selEntries) {
      if (e.online) state.selected.set(entryKey(e), e)
    }
    renderBatchBar()
    void requestOpenCopyPicker(selEntries, { auto: true })
  }

  return function cleanup() {
    window.removeEventListener('folio-places-changed', refreshPlaces)
    window.removeEventListener('folio-tasks-changed', updateDeliveries)
    if (!alive) return
    alive = false
    viewSeq += 1
    taskSeq += 1
    selectionAuthSeq += 1
    copyAuthProbeSeq += 1
    activePickerClose = null
    clearTimeout(debounceTimer)
    clearTimeout(taskTimer)
    clearTimeout(badgeTimer)
    clearScanTimer()
    clearLocalRetry()
    localRetrySeq += 1
    starBusy.clear()
    for (const t of toastTimers) clearTimeout(t)
    toastTimers.clear()
    if (root.isConnected) root.remove()
    for (const dlg of [...openDialogs]) {
      if (typeof dlg._idClose === 'function') dlg._idClose()
    }
    openDialogs.clear()
  }
}
