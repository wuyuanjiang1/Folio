// Folio shared send dialog (send.js + send.css).
// DOM + explicit options only: no host globals, text-node rendering only, no direct Tauri access.
// Native right-click candidates arrive exclusively through opts.initial (Picked[]).
import { make, glyph, vector } from './stylekit.js'

const PAGE_SIZE = 60
const MAX_ROOTS = 100
const MAX_PER_ROOT = 2500
const MAX_DEPTH = 32
const MAX_PATH_BYTES = 1024
const POLICY_TEXT = '待发送文件可在本机暂存 7 天。送达后清除暂存，同名文件不会被覆盖。'
const PREAUTH_TEXT = '请在管理中心为本机开启客户端浏览和跨设备复制'
const NO_WRITE_TEXT = '当前目录只读。请进入可写的子目录，或在接收端添加可写共享目录。'

const EXTRA_ICONS = {
  doc: 'M6.5 4h8L19 8.5V20H6.5zM14 4v5h5M9.5 12.5h5M9.5 16h5',
  plus: 'M12 5v14M5 12h14',
  download: 'M12 4v11m-4.5-4L12 15.5 16.5 11M5 19.5h14',
  trash: 'M4 7h16M9 7V4.5h6V7M6.5 7l.9 13h9.2l.9-13M10 10.5v6M14 10.5v6',
  alert: 'M12 4 2.8 20h18.4ZM12 9.5V14m0 3h.01',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 11v5.5m0-8.5h.01',
  checkCircle: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM8 12.2l2.7 2.7 5.3-5.4',
  chevronLeft: 'm15 6-6 6 6 6',
  inbox: 'M3.5 13.5h4.5l1.6 2.5h5l1.6-2.5h4.3M5 4.5h14l2 9v6H3v-6z',
}
const STYLEKIT_ICONS = new Set(['close', 'next', 'folder', 'lock', 'refresh', 'transfer', 'check', 'nas', 'drive', 'shield', 'clock'])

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
    class: 'id-glyph',
  })
  svg.style.width = `${size}px`
  svg.style.height = `${size}px`
  svg.append(vector('path', { d: EXTRA_ICONS[name] || EXTRA_ICONS.info }))
  return svg
}

function el(tag, cls = '', ...children) {
  const node = make(tag, cls)
  for (const c of children) {
    if (c == null || c === false) continue
    node.append(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c)
  }
  return node
}

function btn(cls, label, onClick, iconName, iconSize = 14) {
  const b = el('button', cls)
  b.type = 'button'
  if (iconName) b.append(ico(iconName, iconSize))
  if (label != null && label !== '') b.append(el('span', '', label))
  if (onClick) b.addEventListener('click', onClick)
  return b
}

function fmtBytes(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  const text = i === 0 ? String(Math.round(v)) : v < 10 ? v.toFixed(1) : String(Math.round(v))
  return `${text} ${units[i]}`
}

function cleanRel(p) {
  return String(p == null ? '' : p).split('/').filter(Boolean).join('/')
}

function utf8Len(s) {
  try {
    return new TextEncoder().encode(s).length
  } catch {
    return s.length * 2
  }
}

const SYSTEM_NAMES = new Set([
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  '$recycle.bin',
  'system volume information',
  '__macosx',
])

// Strict relative Picked path check: never allow absolute paths, backslashes,
// traversal segments or drive prefixes. Returns normalized path or null.
function checkRelPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0') || rawPath.includes('\\')) return null
  if (rawPath.startsWith('/') || rawPath.endsWith('/') || /^[a-zA-Z]:/.test(rawPath)) return null
  const parts = rawPath.split('/')
  if (!parts.length || parts.length > MAX_DEPTH) return null
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return null
  }
  if (utf8Len(rawPath) > MAX_PATH_BYTES) return null
  return parts.join('/')
}

function hasHiddenOrSystemPart(relPath) {
  const parts = relPath.split('/')
  for (const seg of parts) {
    if (seg.startsWith('.')) return true
    if (SYSTEM_NAMES.has(seg.toLowerCase())) return true
  }
  return false
}

function reasonOf(err, fallback) {
  const msg = typeof err === 'string' ? err.trim() : err?.message?.trim() || ''
  return msg || fallback
}

// DataTransfer is readable only during the synchronous drop event. Keep
// File/Entry objects, never the live event, across the asynchronous scan.
function droppedItems(transfer) {
  const entries = []
  const files = []
  for (const item of Array.from(transfer?.items || [])) {
    if (item.kind && item.kind !== 'file') continue
    let entry
    try { entry = item.webkitGetAsEntry?.() } catch { /* use File below */ }
    if (entry) entries.push(entry)
    else {
      const f = item.getAsFile?.()
      if (f) files.push(f)
    }
  }
  if (!entries.length && !files.length) files.push(...Array.from(transfer?.files || []))
  return {entries, files}
}

// Each selected directory is a unit. A reader failure must never turn a
// partial traversal into an apparently complete or empty folder.
async function collectEntry(entry, relPath, out, stats, signal) {
  if (signal.stopped) return
  if (out.length >= MAX_PER_ROOT) throw 'budgetCount'
  if (relPath.split('/').length > MAX_DEPTH) throw 'tooDeep'
  if (!checkRelPath(relPath)) throw 'invalid'
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
    if (!signal.stopped) out.push({path: relPath, size: file.size, dir: false, file})
    return
  }
  if (!entry.isDirectory) throw 'unreadable'
  out.push({path: relPath, dir: true, size: 0})
  const reader = entry.createReader()
  while (!signal.stopped) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
    if (!Array.isArray(batch)) throw 'unreadable'
    if (!batch.length) break
    for (const child of batch) {
      if (signal.stopped) return
      const name = String(child?.name || '')
      if (!name || /[/\\]/.test(name) || name === '.' || name === '..') throw 'invalid'
      if (hasHiddenOrSystemPart(name)) { stats.hidden++; continue }
      await collectEntry(child, relPath + '/' + name, out, stats, signal)
    }
  }
}

async function extractDropFiles({entries, files}, signal) {
  const items = []
  const stats = {hidden: 0, tooDeep: 0, unreadable: 0, invalid: 0, budgetCount: 0, rootLimit: 0}
  const roots = new Set()
  for (const entry of entries) {
    if (signal.stopped) break
    const name = String(entry.name || '')
    if (!name || /[/\\]/.test(name) || name === '.' || name === '..') { stats.invalid++; continue }
    if (hasHiddenOrSystemPart(name)) { stats.hidden++; continue }
    if (roots.size >= MAX_ROOTS) { stats.rootLimit++; continue }
    if (roots.has(name.toLowerCase())) { stats.invalid++; continue }
    const group = []
    try {
      await collectEntry(entry, name, group, stats, signal)
      roots.add(name.toLowerCase())
      items.push(...group)
    } catch (error) {
      const reason = ['invalid', 'tooDeep', 'budgetCount'].includes(error) ? error : 'unreadable'
      stats[reason]++
    }
  }
  for (const f of files) items.push({path: String(f.webkitRelativePath || f.name || ''), size: f.size, dir: false, file: f})
  return {items, stats}
}

function mergeCandidates(rawList, currentFiles) {
  const current = new Set(currentFiles.map(p => p.path.split('/')[0].toLowerCase()))
  const groups = new Map()
  const stats = {hidden: 0, invalid: 0, tooDeep: 0, dup: 0, dupExamples: [], rootLimit: 0, budgetCount: 0, unreadable: 0}
  const items = []
  function duplicate(root) {
    stats.dup++
    if (stats.dupExamples.length < 2 && !stats.dupExamples.includes(root)) stats.dupExamples.push(root)
  }
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    const rel = typeof raw?.path === 'string' ? raw.path : ''
    const root = rel.split('/', 1)[0]
    if (!root || root === '.' || root === '..' || root.includes('\\')) { stats.invalid++; continue }
    if (hasHiddenOrSystemPart(rel)) { stats.hidden++; continue }
    const key = root.toLowerCase()
    if (current.has(key)) { duplicate(root); continue }
    if (!groups.has(key)) {
      if (groups.size + current.size >= MAX_ROOTS) { stats.rootLimit++; continue }
      groups.set(key, {name: root, paths: new Map(), records: [], rejected: false})
    }
    const g = groups.get(key)
    if (g.rejected) continue
    if (g.name !== root) { duplicate(root); continue }
    const parts = rel.split('/')
    const dir = Boolean(raw.dir)
    const size = dir ? 0 : raw.size ?? raw.file?.size
    if (parts.length > MAX_DEPTH) { stats.tooDeep++; g.rejected = true; continue }
    if (!checkRelPath(rel) || !Number.isSafeInteger(size) || size < 0 ||
        !dir && !raw.token && typeof raw.file?.slice !== 'function') {
      stats.invalid++
      g.rejected = true
      continue
    }
    let name = ''
    for (const seg of parts) {
      name = name ? name + '/' + seg : seg
      const folded = name.toLowerCase()
      const old = g.paths.get(folded)
      const isDir = name !== rel || dir
      if (old && (old.name !== name || old.dir !== isDir || old.explicit && name === rel)) {
        duplicate(name)
        if (parts.length > 1) g.rejected = true
        name = ''
        break
      }
      g.paths.set(folded, {name, dir: isDir, explicit: old?.explicit || name === rel})
      if (g.paths.size > MAX_PER_ROOT) { stats.budgetCount++; g.rejected = true; break }
    }
    if (g.rejected || !name) continue
    const item = {path: rel, size, dir}
    if (raw.file && typeof raw.file.slice === 'function') item.file = raw.file
    if (typeof raw.token === 'string' && raw.token) item.token = raw.token
    g.records.push(item)
  }
  for (const g of groups.values()) {
    if (!g.rejected) items.push(...g.records)
  }
  return {items, stats}
}

function formatSkipNote(s, allSkipped = false) {
  const parts = []
  if (s.hidden) parts.push(`${s.hidden} 个隐藏或系统项目`)
  if (s.invalid) parts.push(`${s.invalid} 个无效或超长路径项目`)
  if (s.tooDeep) parts.push(`${s.tooDeep} 个超出 ${MAX_DEPTH} 层深度的项目`)
  if (s.budgetCount) parts.push(`${s.budgetCount} 个超过 ${MAX_PER_ROOT} 项的文件夹（整份未添加）`)
  if (s.rootLimit) parts.push(`${s.rootLimit} 个超出单次 ${MAX_ROOTS} 个顶层项目上限的项目`)
  if (s.unreadable) parts.push(`${s.unreadable} 个无法完整读取的项目（整份未添加）`)
  if (allSkipped && parts.length && !s.dup) {
    return `所选内容均已跳过（含 ${parts.join('、')}），未添加任何项目。`
  }
  const notes = []
  if (parts.length) notes.push(`已跳过 ${parts.join('、')}`)
  if (s.dup) {
    const ex = s.dupExamples && s.dupExamples.length ? `（如 ${s.dupExamples.join('、')}）` : ''
    notes.push(`跳过 ${s.dup} 个同名项目${ex}：清单中已存在相同路径，未覆盖也未静默重复添加`)
  }
  if (!notes.length) return ''
  return notes.join('；') + '。'
}

let activeSendClose = null

export function openSend(opts = {}) {

  // Clean up an earlier send dialog before creating a new one.
  if (activeSendClose) {
    const prev = activeSendClose
    activeSendClose = null
    try { prev('replaced') } catch { /* ignore */ }
  }
  if (typeof document !== 'undefined') {
    for (const old of Array.from(document.querySelectorAll('dialog.id-send-dialog'))) {
      try {
        if (typeof old._idSendClose === 'function') old._idSendClose('replaced')
        else old.remove()
      } catch {
        old.remove()
      }
    }
  }

  const {
    call,
    sender,
    notify,
    onSent,
    initial,
    entries: rawEntries,
    to,
    target: initialTarget,
    onClose,
    places: placesFn,
    pickOnly: rawPickOnly,
    onPick,
  } = opts || {}

  const remoteEntries = Array.isArray(rawEntries) && rawEntries.length > 0
    ? rawEntries.map((e) => ({ ...e }))
    : null
  const entriesMode = Boolean(remoteEntries)
  const pickOnly = rawPickOnly === 'pin' || rawPickOnly === 'inbox' ? rawPickOnly : null
  const pickOnlyPin = pickOnly === 'pin'
  const pickOnlyInbox = pickOnly === 'inbox'
  const hasQuickPlaces = typeof placesFn === 'function'
  const pickTitle = pickOnlyPin ? '选择常用位置' : pickOnlyInbox ? '选择收件箱目录' : ''
  const pickSubtitle = pickOnlyPin
    ? '选择一个目录添加为常用位置，只读目录也可添加。'
    : '选择一个可写目录作为收件箱。非管理员只能设置本设备的收件箱。'

  let closed = false
  let cleanedUp = false
  let closeReason = ''
  let submitting = false
  let handingOff = false
  let readingDrops = 0
  let submitted = false
  let submitFailed = false
  let submitError = ''
  let submitRun = 0
  let canTransfer = true
  let centerOffline = false
  let revoked = false
  let noticeText = ''
  let quickChecking = false
  let quickPendingKey = ''
  let placePickSeq = 0
  let placesSeq = 0
  let placesLoading = false
  let placesError = ''
  let placesInfoLoaded = false
  let placesAdmin = false
  let placesSelf = ''
  let placesPins = []
  let placesInboxes = []
  let placesPromise = null
  let quickRenderSig = ''
  const lastFocus = document.activeElement

  let pickedFiles = []
  const target = {
    device: '',
    path: '',
    label: '',
    online: true,
    confirmed: false,
    pendingInitial: false,
  }

  const view = {
    device: '',
    path: '',
    offset: 0,
    items: [],
    total: 0,
    writable: false,
    online: true,
    loading: false,
    error: '',
    partial: false,
    describeOk: false,
    isDir: true,
    reqSeq: 0,
  }
  const deviceMap = new Map() // device id -> { device, label, online, writable }
  let pinRootsCache = []

  const dlg = document.createElement('dialog')
  dlg.className = 'id-send-dialog' + (pickOnly ? ' is-pick-only' : '')
  if (pickOnly) dlg.dataset.pickOnly = pickOnly
  dlg.setAttribute('aria-label', pickOnly ? pickTitle : '发送文件')
  dlg.setAttribute('data-id-send-dialog', '')

  // ---- Static skeleton ----------------------------------------------------
  const closeBtn = btn('id-send-icon-btn id-send-close', '', () => closeDialog('close-button'), 'close', 17)
  closeBtn.setAttribute('aria-label', '关闭发送窗口')
  closeBtn.title = '关闭 (Esc)'

  const subtitle = el('p', 'id-send-subtitle', pickOnly
    ? pickSubtitle
    : entriesMode ? '直接从设备发送，无需先下载到本机。' : '接收设备上线时自动投递。可在传输中心查看进度。')
  const head = el(
    'div',
    'id-send-head',
    el('span', 'id-send-head-icon', ico('transfer', 19)),
    el('div', 'id-send-head-copy', el('h2', 'id-send-title', pickOnly ? pickTitle : entriesMode ? '发送所选项目' : '发送文件'), subtitle),
    closeBtn,
  )

  const body = el('div', 'id-send-body')
  dlg.append(head, body)

  // Target section.
  const deviceSelect = el('select', 'id-send-device-select')
  deviceSelect.setAttribute('aria-label', '目标设备')
  const refreshBtn = btn('id-send-icon-btn', '', () => {
    if (!canBrowse()) return
    void loadView(view.device, view.path, view.offset)
  }, 'refresh', 14)
  refreshBtn.setAttribute('aria-label', '刷新目标目录')
  refreshBtn.title = '刷新目标目录'

  const authBanner = el('div', 'id-send-banner is-warn')
  authBanner.hidden = true
  authBanner.setAttribute('role', 'status')

  const crumbs = el('nav', 'id-send-crumbs')
  crumbs.setAttribute('aria-label', '目标目录路径')

  const dirStatusText = el('span', 'id-send-dir-status-text', '请选择目标设备')
  const pickCurrentBtn = btn('id-send-btn is-small', '选择当前目录', () => pickCurrentDir())
  pickCurrentBtn.setAttribute('data-action', 'pick-current')
  const dirStatusBar = el('div', 'id-send-dir-statusbar', dirStatusText, pickCurrentBtn)

  const dirList = el('div', 'id-send-dir-list')
  dirList.setAttribute('role', 'list')
  dirList.setAttribute('aria-label', '可选目标文件夹')

  const pagerInfo = el('span', 'id-send-pager-info', '')
  const prevBtn = btn('id-send-btn is-tiny', '上一页', () => changePage(-1), 'chevronLeft', 12)
  prevBtn.setAttribute('data-action', 'prev-page')
  const nextB = btn('id-send-btn is-tiny', '下一页', () => changePage(1))
  nextB.setAttribute('data-action', 'next-page')
  nextB.append(ico('next', 12))
  const pager = el('div', 'id-send-pager', pagerInfo, prevBtn, nextB)
  pager.hidden = true

  const dirBox = el('div', 'id-send-dir-box', dirStatusBar, dirList, pager)
  const targetSummary = el('div', 'id-send-picked-target')
  targetSummary.setAttribute('role', 'status')

  const quickLabelText = el('span', 'id-send-quick-label-text', '')
  const quickRetryBtn = btn('id-send-btn is-tiny', '重试', () => { void loadPlaces(true) }, 'refresh', 11)
  quickRetryBtn.setAttribute('data-action', 'retry-places')
  const quickChips = el('div', 'id-send-quick-chips')
  quickChips.setAttribute('role', 'group')
  const quickStrip = el('div', 'id-send-quick', el('div', 'id-send-quick-bar', quickLabelText, quickRetryBtn), quickChips)
  quickStrip.setAttribute('data-id-send-quick', '')
  quickStrip.hidden = true

  const targetSection = el(
    'section',
    'id-send-section id-send-target-section',
    el('div', 'id-send-section-bar', el('h3', 'id-send-section-title', '目标位置'), el('span', 'id-send-section-hint', '可选择离线设备')),
    quickStrip,
    el('div', 'id-send-device-row', el('label', 'id-send-field-label', '目标设备'), deviceSelect, refreshBtn),
    crumbs,
    authBanner,
    dirBox,
    targetSummary,
  )
  if (pickOnly) {
    targetSection.querySelector('.id-send-section-title').textContent = pickOnlyPin ? '选择常用位置' : '选择收件箱位置'
    targetSection.querySelector('.id-send-section-hint').textContent = pickOnlyPin ? '只读目录也可添加' : '需为可写目录'
  }

  // Source section.
  const countText = el('span', 'id-send-count')
  const addFilesBtn = btn('id-send-btn is-small', '选择文件', () => fileInput.click(), 'plus', 13)
  addFilesBtn.setAttribute('data-action', 'add-files')
  const addDirBtn = btn('id-send-btn is-small', '添加文件夹', () => dirInput.click(), 'folder', 13)
  addDirBtn.setAttribute('data-action', 'add-dir')
  const clearBtn = btn('id-send-btn is-small is-ghost', '清空', () => clearAllFiles(), 'trash', 12)
  clearBtn.setAttribute('data-action', 'clear-files')
  const sourceActions = el('div', 'id-send-source-actions', addFilesBtn, addDirBtn, clearBtn)
  const sourceBar = el('div', 'id-send-section-bar', el('div', 'id-send-source-title-wrap', el('h3', 'id-send-section-title', '发送内容'), countText), sourceActions)

  const dropZone = el(
    'div',
    'id-send-drop',
    ico('download', 15),
    el('span', 'id-send-drop-text', '拖入文件或文件夹到此处'),
    el('span', 'id-send-drop-sub', '支持多选、嵌套与空目录'),
  )
  dropZone.setAttribute('data-id-send-drop', '')

  const remoteHint = el('div', 'id-send-remote-hint', ico('shield', 14), el('span', '', '来源和接收设备都在线后开始传输。'))
  remoteHint.hidden = !entriesMode
  dropZone.hidden = entriesMode

  const fileList = el('div', 'id-send-files')
  fileList.setAttribute('role', 'list')
  fileList.setAttribute('aria-label', '待发送项目')

  const skipNote = el('div', 'id-send-skip-note')
  skipNote.setAttribute('role', 'status')
  skipNote.hidden = true

  const sourceSection = el(
    'section',
    'id-send-section id-send-source-section',
    sourceBar,
    dropZone,
    remoteHint,
    fileList,
    skipNote,
  )
  if (pickOnly) sourceSection.hidden = true

  const errorBox = el('div', 'id-send-error')
  errorBox.setAttribute('role', 'alert')
  errorBox.hidden = true
  body.append(targetSection, sourceSection, errorBox)

  const browserPolicy = globalThis.crypto?.subtle
    ? '待发送文件可暂存在此浏览器，最长 7 天。'
    : '待发送文件可暂存在此浏览器，最长 7 天。当前浏览器无法加密暂存，请只在可信设备上使用。'
  const policyText = pickOnly
    ? (pickOnlyPin ? '仅添加目录位置，不会上传或移动任何文件。' : '仅设置目录为收件箱，不会在此窗口上传文件。')
    : (opts.browser ? browserPolicy + '同名文件不会被覆盖。退出登录或会话到期会停止未完成的投递。' :
      entriesMode ? '最多等待 7 天。投递时会复核权限，同名文件不会被覆盖。' : POLICY_TEXT)
  const policyNote = el('div', 'id-send-policy', ico('shield', 13), el('span', 'id-send-policy-text', policyText))
  const routeText = el('span', 'id-send-route-text', '')
  const cancelBtn = btn('id-send-btn', '取消', () => closeDialog('cancel'))
  cancelBtn.setAttribute('data-action', 'cancel')
  const confirmBtn = btn('id-send-btn is-primary id-send-primary', '确认发送', () => { void submitSend() })
  confirmBtn.setAttribute('data-action', 'confirm-send')
  if (pickOnly) confirmBtn.dataset.pickConfirm = 'true'
  const foot = el(
    'div',
    'id-send-foot',
    policyNote,
    el('div', 'id-send-foot-main', routeText, el('div', 'id-send-foot-btns', cancelBtn, confirmBtn)),
  )
  dlg.append(foot)

  const fileInput = el('input', 'id-send-input-files')
  fileInput.type = 'file'
  fileInput.multiple = true
  fileInput.hidden = true
  fileInput.setAttribute('aria-hidden', 'true')
  fileInput.tabIndex = -1
  fileInput.addEventListener('change', () => {
    const list = fileInput.files ? Array.from(fileInput.files) : []
    fileInput.value = ''
    if (!list.length) return
    addLocalFiles(list.map((f) => ({ path: String(f.webkitRelativePath || f.name || ''), size: f.size, dir: false, file: f })))
  })

  const dirInput = el('input', 'id-send-input-dir')
  dirInput.type = 'file'
  dirInput.multiple = true
  dirInput.hidden = true
  dirInput.setAttribute('webkitdirectory', '')
  dirInput.setAttribute('directory', '')
  dirInput.setAttribute('aria-hidden', 'true')
  dirInput.tabIndex = -1
  dirInput.addEventListener('change', () => {
    const list = dirInput.files ? Array.from(dirInput.files) : []
    dirInput.value = ''
    if (!list.length) {
      setNotice('所选文件夹未读取到文件；如需添加仅含空目录的文件夹，请直接拖放到窗口中。')
      return
    }
    addLocalFiles(list.map((f) => ({ path: String(f.webkitRelativePath || f.name || ''), size: f.size, dir: false, file: f })))
  })
  dlg.append(fileInput, dirInput)

  function canBrowse() {
    return !closed && !submitting && !submitted && !revoked
      && (pickOnlyPin || canTransfer !== false)
  }
  function canEditFiles() {
    return !closed && !submitting && !submitted && !entriesMode && !pickOnly
  }

  function addLocalFiles(rawItems, extraStats) {
    if (!canEditFiles()) return
    // Local clipboard items arrive as {path, size, file: File}; tolerate a missing
    // size field by falling back to the Blob's byte length.
    const normalized = (Array.isArray(rawItems) ? rawItems : []).map((raw) => {
      if (raw && !raw.dir && raw.size == null && raw.file && Number.isFinite(raw.file.size)) {
        return { ...raw, size: raw.file.size }
      }
      return raw
    })
    const res = mergeCandidates(normalized, pickedFiles)
    // Return native tokens for items that were rejected/skipped by merge (not handed to sender).
    const keptTokens = new Set([...pickedFiles, ...res.items].map(p => p.token).filter(Boolean))
    const rejectedWithTokens = []
    for (const raw of Array.isArray(rawItems) ? rawItems : []) {
      if (!raw || typeof raw.token !== 'string' || !raw.token) continue
      if (!keptTokens.has(raw.token)) rejectedWithTokens.push(raw)
    }
    if (rejectedWithTokens.length) releasePicked(rejectedWithTokens)
    if (res.items.length) pickedFiles = pickedFiles.concat(res.items)
    const s = res.stats
    if (extraStats) {
      for (const key of ['hidden','tooDeep','unreadable','invalid','budgetCount','rootLimit']) {
        s[key] += extraStats[key] || 0
      }
    }
    const skippedCount = s.hidden + s.invalid + s.tooDeep + s.rootLimit + s.budgetCount + s.unreadable
    const note = formatSkipNote(s, rawItems.length > 0 && res.items.length === 0 && skippedCount === rawItems.length)
    if (note) {
      // Keep recent skip feedback from a previous add in the same flow instead of erasing it.
      const merged = noticeText && !noticeText.includes(note) ? `${noticeText} ${note}` : (noticeText.includes(note) ? noticeText : note)
      setNotice(merged.length > 280 ? note : merged)
    } else if (!res.items.length) {
      setNotice('')
    }
    submitError = ''
    renderAll()
  }

  function setNotice(text) {
    noticeText = text || ''
    skipNote.textContent = noticeText
    skipNote.hidden = !noticeText
  }

  const releasedRefs = new Set()
  function releasePicked(list) {
    if (!sender || typeof sender.release !== 'function' || !list || !list.length) return
    // Never release the same token twice; pass Picked[] per contract.
    const fresh = []
    for (const p of list) {
      const key = p.token ? `t:${p.token}` : p
      if (p.token) {
        if (releasedRefs.has(key)) continue
        releasedRefs.add(key)
      }
      fresh.push(p)
    }
    if (fresh.length) {
      try { sender.release(fresh.map((p) => ({ ...p }))) } catch { /* ignore */ }
    }
  }

  function removeRoot(root) {
    if (!canEditFiles()) return
    const removed = pickedFiles.filter((p) => p.path === root || p.path.startsWith(`${root}/`))
    pickedFiles = pickedFiles.filter((p) => !(p.path === root || p.path.startsWith(`${root}/`)))
    // Return native tokens of explicitly removed items immediately.
    if (removed.some((p) => p.token)) releasePicked(removed)
    submitError = ''
    renderAll()
  }

  function clearAllFiles() {
    if (!canEditFiles() || !pickedFiles.length) return
    if (pickedFiles.some((p) => p.token)) releasePicked(pickedFiles)
    pickedFiles = []
    setNotice('')
    submitError = ''
    renderAll()
  }

  function renderFiles() {
    fileList.replaceChildren()

    if (entriesMode) {
      countText.textContent = `${remoteEntries.length} 个共享项目`
      if (!remoteEntries.length) {
        fileList.append(el('div', 'id-send-files-empty', '没有可发送的共享项目'))
        return
      }
      for (const e of remoteEntries) {
        const p = String(e.path || '')
        const base = (p ? p.split('/').filter(Boolean).pop() : '') || String(e.name || e.device || '项目')
        const devName = String(e.name || e.label || e.device || '')
        const subLabel = p ? `${devName} / ${p}` : devName
        const row = el('div', 'id-send-file-row' + (e.dir ? ' is-dir' : ''))
        row.setAttribute('role', 'listitem')
        row.dataset.entryPath = p
        row.dataset.device = String(e.device || '')
        row.title = `${devName} / ${p}`
        row.append(
          ico(e.dir ? 'folder' : 'doc', 16),
          el('div', 'id-send-file-text', el('div', 'id-send-file-name', base), el('div', 'id-send-file-sub', subLabel)),
          el('span', 'id-send-file-size', e.dir ? (e.online === false ? '文件夹 · 离线' : '文件夹') : fmtBytes(e.size)),
        )
        fileList.append(row)
      }
      return
    }

    const groups = new Map()
    for (const p of pickedFiles) {
      const root = p.path.split('/')[0]
      if (!groups.has(root)) groups.set(root, [])
      groups.get(root).push(p)
    }
    countText.textContent = groups.size ? `${groups.size} 项 · ${fmtBytes(pickedFiles.reduce((n,f) => n + (f.size || 0), 0))}` : ''
    if (!groups.size) {
      fileList.append(el('div', 'id-send-files-empty', '尚未添加本机文件，可点击「选择文件」「添加文件夹」或直接拖放'))
      return
    }

    for (const [root, list] of groups.entries()) {
      const first = list[0]
      const isDir = Boolean(first.dir) || list.length > 1 || root !== first.path
      let filesCount = 0
      let totalBytes = 0
      for (const p of list) {
        if (!p.dir) {
          filesCount++
          totalBytes += Number(p.size) || 0
        }
      }
      const sub = isDir
        ? `文件夹 · ${list.length} 项${filesCount ? `（${filesCount} 个文件） · ${fmtBytes(totalBytes)}` : ''}`
        : '单个文件'
      const row = el(
        'div',
        'id-send-file-row' + (isDir ? ' is-dir' : ''),
        ico(isDir ? 'folder' : 'doc', 16),
        el('div', 'id-send-file-text', el('div', 'id-send-file-name', root), el('div', 'id-send-file-sub', sub)),
        el('span', 'id-send-file-size', isDir ? fmtBytes(totalBytes) : fmtBytes(first.size)),
      )
      row.setAttribute('role', 'listitem')
      row.dataset.root = root
      row.title = isDir ? `${root}（共 ${list.length} 个条目）` : root
      const rm = btn('id-send-icon-btn is-compact id-send-remove', '', () => removeRoot(root), 'close', 14)
      rm.setAttribute('data-action', 'remove-root')
      rm.dataset.root = root
      rm.setAttribute('aria-label', `移除 ${root}`)
      rm.title = `移除 ${root}`
      rm.disabled = !canEditFiles()
      row.append(rm)
      fileList.append(row)
    }
  }

  // ---- Target browsing & sendList ----------------------------------------


  function rootDeviceLabel(entry) {
    if (!entry) return ''
    // Per contract Entry: name = 设备显示名, label = 共享/浏览器标签.
    return String(entry.name || entry.label || entry.device || '').trim()
  }

  function currentDevLabel() {
    const info = deviceMap.get(view.device)
    return info?.label || placesNameForDevice(view.device) || view.device
  }

  function placesNameForDevice(deviceId) {
    for (const list of [placesPins, placesInboxes]) {
      const hit = (list || []).find((p) => p && String(p.device || '') === deviceId && (p.name || p.label))
      if (hit) return String(hit.name || hit.label)
    }
    return ''
  }

  function inboxSelfAllowed(deviceId) {
    if (!pickOnlyInbox) return true
    if (!placesInfoLoaded || placesAdmin) return true
    return Boolean(placesSelf) && String(deviceId || '') === String(placesSelf)
  }

  function currentDirSelectable() {
    if (!canBrowse() || !view.device || view.loading || view.error) return false
    if (!pickOnlyPin && (!view.writable || canTransfer === false)) return false
    if (pickOnlyPin && (!view.describeOk || view.isDir === false)) return false
    if (pickOnlyInbox && !inboxSelfAllowed(view.device)) return false
    return true
  }

  function populateDeviceSelect(preferred) {
    const prev = preferred !== undefined ? preferred : (view.device || '')
    deviceSelect.replaceChildren()
    const placeholder = el('option', '', deviceMap.size ? '所有设备' : '暂无可用设备')
    placeholder.value = ''
    deviceSelect.append(placeholder)
    for (const [id, info] of deviceMap.entries()) {
      const opt = el('option', '', `${info.label}${info.online === false ? '（离线）' : ''}`)
      opt.value = id
      deviceSelect.append(opt)
    }
    if (prev && ![...deviceSelect.options].some((o) => o.value === prev)) {
      const opt = el('option', '', prev)
      opt.value = prev
      deviceSelect.append(opt)
    }
    deviceSelect.value = prev && [...deviceSelect.options].some((o) => o.value === prev) ? prev : ''
  }

  function renderTargetChrome() {
    const browsingLocked = !canBrowse()
    deviceSelect.disabled = browsingLocked || (deviceMap.size === 0 && !view.device && !(pickOnlyPin && pinRootsCache.length))
    if (deviceSelect.value !== view.device) deviceSelect.value = view.device || ''
    refreshBtn.disabled = browsingLocked || view.loading

    crumbs.replaceChildren()
    if (pickOnlyPin) {
      const allBtn = btn('id-send-crumb' + (!view.device ? ' is-current' : ''), '全部位置', () => { if (canBrowse()) void loadView('', '', 0) })
      allBtn.setAttribute('data-action', 'crumb-all')
      crumbs.append(allBtn)
    } else {
      const allBtn = btn('id-send-crumb', '全部设备', () => { if (canBrowse()) void loadView('', '', 0) })
      allBtn.setAttribute('data-action', 'crumb-all')
      crumbs.append(allBtn)
    }
    if (view.device) {
      crumbs.append(ico('next', 11))
      const devCrumb = btn('id-send-crumb' + (!view.path ? ' is-current' : ''), currentDevLabel(), () => {
        if (canBrowse()) void loadView(view.device, '', 0)
      })
      devCrumb.setAttribute('data-action', 'crumb-device')
      crumbs.append(devCrumb)
      let acc = ''
      const parts = view.path ? view.path.split('/').filter(Boolean) : []
      parts.forEach((part, i) => {
        acc = acc ? `${acc}/${part}` : part
        const p = acc
        crumbs.append(ico('next', 11))
        const partBtn = btn('id-send-crumb' + (i === parts.length - 1 ? ' is-current' : ''), part, () => {
          if (canBrowse()) void loadView(view.device, p, 0)
        })
        partBtn.setAttribute('data-action', 'crumb-path')
        crumbs.append(partBtn)
      })
    }
    if (view.device && view.online === false) crumbs.append(el('span', 'id-send-offline-pill', '离线'))

    if (!view.device) {
      dirStatusText.textContent = pickOnlyPin ? '选择位置，进入后可选当前目录' : '打开设备，选择可写目录'
    } else if (pickOnlyPin) {
      if (!view.describeOk && !view.loading) {
        dirStatusText.textContent = '正在确认当前目录…'
      } else {
        const tags = [view.online === false ? '离线设备 · 按索引显示' : '在线设备', view.writable ? '可写目录' : '只读目录（可添加）']
        dirStatusText.textContent = tags.join(' · ')
      }
    } else {
      const tags = [centerOffline ? '最近收件位置' : view.online === false ? '离线设备 · 按最后索引选择' : '在线设备', view.writable ? '当前目录可写' : '当前目录只读']
      dirStatusText.textContent = tags.join(' · ')
    }
    pickCurrentBtn.disabled = !currentDirSelectable()
    pickCurrentBtn.textContent = view.device && view.path ? '选择当前目录' : (view.device ? '选择根目录' : '选择当前目录')
    pickCurrentBtn.title = currentDirSelectable()
      ? '将当前浏览位置设为已选位置'
      : pickOnlyPin
        ? '请等待当前目录读取完成'
        : pickOnlyInbox && !inboxSelfAllowed(view.device)
          ? '非管理员只能将本设备的目录设为收件箱'
          : !view.writable ? '当前目录不可写（只读目录不可选）' : '请先选择目标设备'

    authBanner.replaceChildren()
    if (!pickOnlyPin && (canTransfer === false || revoked)) {
      authBanner.append(ico('lock', 14), el('span', '', `未开启跨设备传输授权。${PREAUTH_TEXT}。授权开启后请重新打开本窗口。`))
      authBanner.hidden = false
    } else if (pickOnlyInbox && placesInfoLoaded && !placesAdmin && view.device && !inboxSelfAllowed(view.device)) {
      authBanner.append(ico('lock', 14), el('span', '', '非管理员只能为本人设备设置收件箱，请选择自身设备下的目录。'))
      authBanner.hidden = false
    } else if (centerOffline) {
      authBanner.append(ico('info', 14), el('span', '', '中心离线，仅显示最近确认的收件位置。重连后将复核权限并自动发送。'))
      authBanner.hidden = false
    } else if (!pickOnlyPin && view.device && !view.loading && !view.writable && !view.error) {
      authBanner.append(ico('info', 14), el('span', '', NO_WRITE_TEXT))
      authBanner.hidden = false
    } else {
      authBanner.hidden = true
    }

    targetSummary.replaceChildren()
    if (target.confirmed) {
      targetSummary.classList.add('has-target')
      const prefix = pickOnly ? '已选位置：' : '投递到：'
      targetSummary.append(
        ico('checkCircle', 15),
        el('span', 'id-send-picked-target-text', `${prefix}${target.label}`),
      )
      if (target.online === false) targetSummary.append(el('span', 'id-send-offline-tag', centerOffline ? '等待中心上线' : '离线 · 上线后自动发送'))
    } else {
      targetSummary.classList.remove('has-target')
      const emptyHint = pickOnlyPin ? '尚未选择位置，可浏览目录或点上方快捷入口' : pickOnlyInbox ? '尚未选择收件箱，请选择可写目录' : '尚未选择目标位置，请选择可写目录'
      targetSummary.append(ico('folder', 15), el('span', 'id-send-picked-target-text', emptyHint))
    }
    renderQuickStrip()
  }

  function renderDirList() {
    dirList.replaceChildren()
    if (view.loading && !view.items.length) {
      for (let i = 0; i < 4; i++) dirList.append(el('div', 'id-send-dir-skeleton'))
      pager.hidden = true
      return
    }
    if (view.error) {
      const retry = btn('id-send-btn is-small', '重试加载', () => {
        if (canBrowse()) void loadView(view.device, view.path, view.offset)
      }, 'refresh', 13)
      retry.setAttribute('data-action', 'retry-dir')
      retry.disabled = !canBrowse()
      dirList.append(el('div', 'id-send-dir-state', el('div', 'id-send-dir-error-text', view.error), retry))
      pager.hidden = true
      return
    }
    if (!view.items.length) {
      let emptyText = view.device ? '此目录下没有子文件夹' : '未发现可用的目标设备'
      if (pickOnlyInbox && view.device && !inboxSelfAllowed(view.device)) emptyText = '非管理员只能设置本设备的收件箱'
      dirList.append(el('div', 'id-send-dir-state', emptyText))
      pager.hidden = true
      return
    }

    for (const item of view.items) {
      const isDeviceRootRow = !view.device
      const itemPath = String(item.path || '')
      const itemDevice = String(item.device || view.device || '')
      const name = isDeviceRootRow
        ? (String(item.title || '').trim() || rootDeviceLabel(item) || String(item.name || '') || itemDevice)
        : (itemPath ? itemPath.split('/').filter(Boolean).pop() : '') || String(item.name || itemPath)
      const online = item.online !== false
      const writable = Boolean(item.writable)
      const canPickRow = !isDeviceRootRow
        && (pickOnlyPin ? (item.dir !== false) : (writable && (!pickOnlyInbox || inboxSelfAllowed(itemDevice || view.device))))
      const isPicked = !isDeviceRootRow && target.confirmed && target.device === (itemDevice || view.device) && target.path === itemPath

      const row = el('div', `id-send-dir-row${isPicked ? ' is-picked' : ''}${online ? '' : ' is-offline'}`)
      row.setAttribute('role', 'listitem')
      row.dataset.path = itemPath
      row.dataset.device = isDeviceRootRow ? itemDevice : view.device

      const main = btn(
        'id-send-dir-main',
        '',
        () => {
          if (!canBrowse()) return
          if (isDeviceRootRow) void loadView(itemDevice, '', 0)
          else void loadView(view.device, itemPath, 0)
        },
        isDeviceRootRow ? 'drive' : 'folder',
        15,
      )
      main.setAttribute('data-action', isDeviceRootRow ? 'enter-device' : 'enter-dir')
      main.dataset.path = itemPath
      main.title = isDeviceRootRow ? `进入 ${name}` : `打开 ${itemPath}`
      main.disabled = !canBrowse()
      main.append(el('span', 'id-send-dir-name', name))
      if (!online) main.append(el('span', 'id-send-dir-meta', '离线'))

      const side = el('div', 'id-send-dir-side')
      if (isDeviceRootRow) {
        if (pickOnlyPin) {
          side.append(el('span', 'id-send-ro-tag is-muted', item.writable ? '可写' : '只读'))
        } else {
          side.append(el('span', 'id-send-ro-tag is-muted', writable ? '含可写目录' : '查看目录'))
        }
        side.append(ico('next', 13))
      } else if (canPickRow) {
        if (pickOnlyPin && !writable) side.append(el('span', 'id-send-ro-tag', online ? '只读' : '离线只读'))
        const pickB = btn('id-send-btn is-tiny' + (isPicked ? ' is-picked' : ''), isPicked ? '已选' : '选择', (e) => {
          e.stopPropagation()
          if (pickOnlyPin) void choosePickedTarget({ device: itemDevice || view.device, path: itemPath, deviceName: currentDevLabel(), folderTitle: name, online, writable }, { navigate: false })
          else confirmTargetChoice(itemDevice || view.device, itemPath, name, online)
        })
        pickB.setAttribute('data-action', 'pick-dir')
        pickB.dataset.path = itemPath
        pickB.dataset.device = itemDevice || view.device
        pickB.setAttribute('aria-label', `选择目录 ${name}`)
        pickB.disabled = !canBrowse()
        side.append(pickB)
      } else {
        side.append(el('span', 'id-send-ro-tag', online ? (pickOnlyPin ? '文件夹' : '只读') : (pickOnlyPin ? '离线' : '离线只读')))
        side.append(ico('next', 13))
      }
      row.append(main, side)
      dirList.append(row)
    }

    const totalPages = Math.max(1, Math.ceil(Math.max(view.total, view.items.length) / PAGE_SIZE))
    const curPage = Math.floor(view.offset / PAGE_SIZE) + 1
    pager.hidden = view.total <= PAGE_SIZE
    pagerInfo.textContent = `共 ${view.total} 个 · 第 ${curPage}/${totalPages} 页`
    prevBtn.disabled = !canBrowse() || view.loading || view.offset <= 0
    nextB.disabled = !canBrowse() || view.loading || view.offset + PAGE_SIZE >= view.total

    if (view.partial) dirList.append(el('div', 'id-send-partial-note', '目录索引尚未完整，部分子目录可能暂未列出'))
  }

  function revokeTransfer(message) {
    if (closed || cleanedUp) return
    canTransfer = false
    revoked = true
    submitError = message || ''
    const msg = `跨设备传输权限未开启或已被收回。${PREAUTH_TEXT}`
    // Revocation stops all interface calls immediately by closing the dialog.
    closeDialog('revoked')
    if (typeof notify === 'function') {
      try { notify(msg, 'info') } catch { /* ignore */ }
    }
  }

  async function loadInitial(toId, toPath) {
    view.loading = true
    const navSeqAtStart = view.reqSeq
    renderAll()
    let rootErr = ''
    if (pickOnlyPin) {
      try {
        const roots = await fetchPinRoots()
        if (closed || view.reqSeq !== navSeqAtStart) return
        pinRootsCache = roots
        for (const e of roots) {
          const id = String(e.device || '')
          if (!id) continue
          if (!deviceMap.has(id)) {
            deviceMap.set(id, { device: id, label: rootDeviceLabel(e) || id, online: e.online !== false, writable: Boolean(e.writable) })
          }
        }
        for (const p of [...placesPins, ...placesInboxes]) {
          const id = String(p?.device || '')
          if (id && !deviceMap.has(id)) {
            deviceMap.set(id, { device: id, label: String(p.name || p.title || id), online: p.online !== false, writable: Boolean(p.writable) })
          }
        }
        populateDeviceSelect(view.device || '')
      } catch (err) {
        if (closed || view.reqSeq !== navSeqAtStart) return
        rootErr = reasonOf(err, '无法读取设备列表')
      }
      if (closed || view.reqSeq !== navSeqAtStart) return
    } else {
      try {
        const roots = []
        let offset = 0
        let total = Infinity
        for (let page = 0; page < 50 && offset < total; page++) {
          const res = await call({ op: 'sendList', device: '', path: '', offset })
          if (closed) return
          centerOffline = res?.cached === true
          if (res && typeof res.canTransfer === 'boolean') {
            canTransfer = res.canTransfer
            if (!canTransfer) break
          }
          const list = Array.isArray(res?.items) ? res.items : []
          for (const e of list) roots.push(e)
          total = Number.isFinite(Number(res?.total)) ? Number(res.total) : roots.length
          if (!list.length) break
          offset += list.length
        }
        for (const e of roots) {
          const id = String(e.device || '')
          if (!id) continue
          deviceMap.set(id, { device: id, label: rootDeviceLabel(e) || id, online: e.online !== false, writable: Boolean(e.writable) })
        }
        populateDeviceSelect('')
      } catch (err) {
        if (closed) return
        rootErr = reasonOf(err, '无法读取目标设备列表')
      }
    }
    if (closed) return
    if (!pickOnlyPin && canTransfer === false) {
      revokeTransfer()
      return
    }

    if (toId && view.reqSeq === navSeqAtStart) {
      await loadView(String(toId), cleanRel(toPath || ''), 0, { verifyInitialTarget: true })
    } else {
      view.loading = view.reqSeq !== navSeqAtStart
      if (view.loading) return
      view.device = ''
      view.path = ''
      if (rootErr) {
        view.error = rootErr
        view.items = []
        view.total = 0
      } else {
        view.items = [...deviceMap.values()].map((d) => ({
          device: d.device, name: d.label, label: d.label, path: '', dir: true, online: d.online, writable: d.writable,
        }))
        view.total = view.items.length
        view.writable = false
        view.online = true
        view.describeOk = false
        view.isDir = true
      }
    }
    renderAll()
  }

  async function fetchPinRoots() {
    const first = await call({ op: 'list', device: '', path: '', offset: 0, folders: true })
    if (closed) return []
    const devices = Array.isArray(first?.devices) ? first.devices.filter((e) => e && e.device) : []
    const rawItems = Array.isArray(first?.items) ? first.items : []
    const roots = devices.length ? devices : rawItems.filter((e) => e && e.device && (!e.path || first?.device === '' && e.path === ''))
    if (roots.length) return roots
    // Fall back to folder entries seen in the root listing when a host omits devices.
    const seen = new Map()
    for (const it of rawItems) {
      const id = String(it?.device || '')
      if (!id || seen.has(id)) continue
      seen.set(id, { device: id, name: it.name || id, label: it.label || it.name || id, path: '', dir: true, online: it.online !== false, writable: Boolean(it.writable) })
    }
    return [...seen.values()]
  }

  async function loadView(deviceId, path, offset = 0, optsLoad = {}) {
    if (!canBrowse()) return
    if (!optsLoad.keepQuick) cancelPendingQuick()
    const seq = ++view.reqSeq
    view.device = String(deviceId || '')
    view.path = cleanRel(path || '')
    view.offset = Math.max(0, Number(offset) || 0)
    view.loading = true
    view.error = ''
    view.describeOk = false
    view.isDir = true
    const knownDev = view.device ? deviceMap.get(view.device) : null
    if (knownDev) view.online = knownDev.online !== false
    else if (view.device && deviceMap.size && !deviceMap.has(view.device) && !placesNameForDevice(view.device)) {
      // Allow typed/restored target devices outside the indexed roots.
    }
    renderAll()

    let res
    try {
      if (pickOnlyPin) {
        if (!view.device) {
          const rootList = pinRootsCache.length ? pinRootsCache : await fetchPinRoots()
          if (closed || seq !== view.reqSeq) return
          pinRootsCache = rootList
          for (const e of rootList) {
            const id = String(e.device || '')
            if (!id) continue
            if (!deviceMap.has(id)) {
              deviceMap.set(id, { device: id, label: rootDeviceLabel(e) || id, online: e.online !== false, writable: Boolean(e.writable) })
            }
          }
          view.loading = false
          view.items = rootList.map((e) => ({
            device: String(e.device || ''), name: e.name || rootDeviceLabel(e), label: e.label || e.name, title: e.title || e.name,
            path: '', dir: true, online: e.online !== false, writable: Boolean(e.writable),
          }))
          view.total = view.items.length
          view.writable = false
          view.online = true
          view.partial = false
          populateDeviceSelect('')
          renderAll()
          return
        }
        res = await call({ op: 'list', folders: true, device: view.device, path: view.path, offset: view.offset })
      } else {
        res = await call({ op: 'sendList', device: view.device, path: view.path, offset: view.offset })
      }
    } catch (err) {
      if (closed || seq !== view.reqSeq) return
      view.loading = false
      view.error = reasonOf(err, '无法读取目标目录')
      view.items = []
      view.total = 0
      renderAll()
      return
    }
    if (closed || seq !== view.reqSeq) return
    if (!pickOnlyPin && res && typeof res.canTransfer === 'boolean' && !res.canTransfer) {
      revokeTransfer()
      return
    }

    view.loading = false
    centerOffline = res?.cached === true
    const rawItems = Array.isArray(res?.items) ? res.items : []
    view.items = view.device ? rawItems.filter((it) => it && it.dir !== false) : rawItems.filter(Boolean)
    view.total = Number.isFinite(Number(res?.total)) ? Number(res.total) : view.items.length
    view.writable = Boolean(res?.writable)
    view.online = res?.online !== undefined ? res.online !== false : view.online
    view.partial = Boolean(res?.partial)
    if (res?.deviceLabel) deviceMap.set(view.device, { ...(deviceMap.get(view.device) || { device: view.device }), label: String(res.deviceLabel), online: view.online })

    // Keep deviceMap enriched with the latest device entry if present.
    if (view.device) {
      const existing = deviceMap.get(view.device)
      if (existing) {
        existing.online = view.online
        if (res?.deviceLabel) existing.label = String(res.deviceLabel)
      }
      populateDeviceSelect(view.device)
      deviceSelect.value = view.device
    }
    renderAll()

    // libraryCall 的 list 回复不带当前目录自身的 writable 标志，用 describe 获取当前所在目录。
    if (pickOnlyPin && view.device) {
      const listMatches = (res?.device === undefined || String(res.device) === view.device)
        && (res?.path === undefined || cleanRel(res.path) === view.path)
      if (!listMatches) {
        view.loading = false
        renderAll()
        return
      }
      const devAtStart = view.device
      const pathAtStart = view.path
      let desc
      try {
        desc = await call({ op: 'describe', device: devAtStart, path: pathAtStart })
      } catch (err) {
        if (closed || seq !== view.reqSeq) return
        view.writable = false
        view.describeOk = false
        view.error = `无法确认当前目录信息：${reasonOf(err, '目录读取失败')}`
        view.items = []
        view.total = 0
        renderAll()
        return
      }
      if (closed || seq !== view.reqSeq) return
      const info = desc?.item && typeof desc.item === 'object' ? desc.item : (desc && typeof desc === 'object' && (desc.device !== undefined || desc.writable !== undefined || desc.dir !== undefined) ? desc : null)
      const itemDevice = info && info.device !== undefined && info.device !== '' ? String(info.device) : devAtStart
      const itemPath = info && info.path !== undefined ? cleanRel(info.path) : pathAtStart
      if (!info || itemDevice !== devAtStart || itemPath !== pathAtStart) {
        view.writable = false
        view.describeOk = false
        view.error = '当前目录信息不匹配或已失效，请刷新后重试。'
        view.items = []
        view.total = 0
        renderAll()
        return
      }
      view.writable = Boolean(info.writable)
      view.isDir = info.dir !== false
      view.online = info.online !== undefined ? info.online !== false : view.online
      view.describeOk = true
      if (view.device && !deviceMap.has(view.device)) {
        deviceMap.set(view.device, { device: view.device, label: String(info.label || info.name || view.device), online: view.online, writable: view.writable })
        populateDeviceSelect(view.device)
      }
    }

    const matchesRequested = (res?.device === undefined || String(res.device) === view.device)
      && (res?.path === undefined || cleanRel(res.path) === view.path)

    // Also consume a pending initial target if user navigated manually before loadInitial finished.
    if (view.device && matchesRequested && (optsLoad.verifyInitialTarget || target.pendingInitial && target.device === view.device && target.path === view.path)) {
      target.pendingInitial = false
      const canConfirmInitial = pickOnlyPin ? view.describeOk && view.isDir !== false : (view.writable && canTransfer !== false && (!pickOnlyInbox || inboxSelfAllowed(view.device)))
      if (canConfirmInitial) {
        const devName = deviceMap.get(view.device)?.label || view.device
        target.device = view.device
        target.path = view.path
        target.label = `${devName} / ${view.path || '根目录'}`
        target.online = view.online !== false
        target.confirmed = true
        submitError = ''
      } else if (optsLoad.verifyInitialTarget) {
        setNotice(pickOnlyPin
          ? `初始目录无法读取，请另选一个目录（${view.path || '根目录'}）。`
          : `初始目标目录不可写或未开放写入授权，请另选一个可写位置（${view.path || '根目录'}）。`)
      }
    }
    renderAll()
  }

  function confirmTargetChoice(deviceId, relPath, itemName, online, internal = false) {
    if (!canBrowse()) return
    if (!internal) cancelPendingQuick()
    const cleanPath = cleanRel(relPath)
    if (!deviceId) return
    if (pickOnlyInbox && !inboxSelfAllowed(deviceId)) {
      submitError = '非管理员只能将本设备的目录设为收件箱。'
      renderAll()
      return
    }
    const devLabel = deviceMap.get(deviceId)?.label || (deviceId === view.device ? currentDevLabel() : deviceId)
    target.device = deviceId
    target.path = cleanPath
    target.label = `${devLabel} / ${cleanPath || '根目录'}`
    target.online = online !== false
    target.confirmed = true
    target.pendingInitial = false
    submitError = ''
    void itemName
    renderAll()
  }

  function cancelPendingQuick() {
    placePickSeq += 1
    quickChecking = false
    quickPendingKey = ''
  }

  function applyTargetSelection(deviceId, cleanPath, online) {
    const devLabel = deviceMap.get(deviceId)?.label || (deviceId === view.device ? currentDevLabel() : deviceId)
    target.device = deviceId
    target.path = cleanPath
    target.label = `${devLabel} / ${cleanPath || '根目录'}`
    target.online = online !== false
    target.confirmed = true
    target.pendingInitial = false
    submitError = ''
  }

  function pickCurrentDir() {
    if (!currentDirSelectable()) return
    cancelPendingQuick()
    applyTargetSelection(view.device, view.path, view.online !== false)
    renderAll()
  }

  function changePage(delta) {
    if (!canBrowse() || view.loading) return
    const nextOffset = view.offset + delta * PAGE_SIZE
    if (nextOffset < 0 || (delta > 0 && nextOffset >= view.total)) return
    void loadView(view.device, view.path, nextOffset)
  }

  deviceSelect.addEventListener('change', () => {
    if (!canBrowse()) return
    void loadView(deviceSelect.value, '', 0)
  })

  quickChips.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    const chips = Array.from(quickChips.querySelectorAll('button.id-send-quick-chip:not(:disabled)'))
    const idx = chips.indexOf(document.activeElement)
    if (idx < 0 || chips.length < 2) return
    e.preventDefault()
    const next = chips[(idx + (e.key === 'ArrowRight' ? 1 : -1) + chips.length) % chips.length]
    next?.focus({ preventScroll: true })
  })

  // ---- Quick places (inboxes / pins) & pickOnly ----------------------------

  function placeKey(p) {
    return `${String(p?.device || '')}|${cleanRel(p?.path || '')}`
  }

  function placeTitle(p) {
    const title = String(p?.title || '').trim()
    if (title) return title
    const clean = cleanRel(p?.path || '')
    if (clean) return clean.split('/').pop()
    return '根目录'
  }

  function placeDeviceLabel(p) {
    const id = String(p?.device || '')
    return String(p?.name || '').trim()
      || (deviceMap.get(id)?.label || '')
      || placesNameForDevice(id)
      || id
  }

  function isCurrentTargetPlace(p) {
    return Boolean(target.confirmed) && target.device === String(p?.device || '') && target.path === cleanRel(p?.path || '')
  }

  function renderQuickStrip() {
    if (!hasQuickPlaces) {
      quickStrip.hidden = true
      return
    }
    const isInboxStrip = !pickOnlyPin
    const items = isInboxStrip ? placesInboxes : placesPins
    const showStrip = items.length > 0 || placesLoading || Boolean(placesError)
    quickStrip.hidden = !showStrip
    quickLabelText.textContent = isInboxStrip ? '设备收件箱' : '常用位置'
    quickRetryBtn.hidden = !placesError || placesLoading
    quickRetryBtn.disabled = placesLoading || closed
    if (!showStrip) {
      quickChips.replaceChildren()
      quickRenderSig = ''
      return
    }
    const sig = JSON.stringify([
      quickStrip.hidden, quickLabelText.textContent, isInboxStrip,
      placesLoading, placesError, placesInfoLoaded, placesAdmin, placesSelf,
      quickChecking, quickPendingKey,
      items.map((p) => [p?.device, p?.path, p?.title, p?.name, p?.label, p?.online, p?.writable]),
      target.confirmed, target.device, target.path,
      canBrowse(),
    ])
    if (sig === quickRenderSig) return
    quickRenderSig = sig

    const activeChipKey = document.activeElement && quickChips.contains(document.activeElement)
      ? document.activeElement.dataset.placeKey
      : ''
    quickChips.replaceChildren()
    if (placesLoading && !items.length) {
      quickChips.append(el('span', 'id-send-quick-status', '正在读取快捷位置…'))
      return
    }
    if (!items.length) {
      quickChips.append(el('span', 'id-send-quick-status', placesError || (isInboxStrip ? '暂无已设置的收件箱，可浏览目录选择' : '暂无常用位置，可浏览目录选择')))
      return
    }
    for (const place of items.slice(0, 24)) {
      const dev = String(place?.device || '')
      const relPath = cleanRel(place?.path || '')
      if (!dev) continue
      const key = `${dev}|${relPath}`
      const title = placeTitle(place)
      const devLabel = placeDeviceLabel(place)
      const offline = place?.online === false
      const active = isCurrentTargetPlace(place)
      const pendingThis = quickChecking && quickPendingKey === key
      const chipLabel = relPath ? `${devLabel} · ${title}` : devLabel
      const chip = btn(
        'id-send-quick-chip' + (active ? ' is-active' : '') + (offline ? ' is-offline' : '') + (pendingThis ? ' is-checking' : ''),
        pendingThis ? `${title}（校验中…）` : chipLabel,
        () => { void onQuickChipClick(place) },
        isInboxStrip ? 'inbox' : 'folder',
        13,
      )
      chip.dataset.action = isInboxStrip ? 'quick-inbox' : 'quick-pin'
      chip.dataset.device = dev
      chip.dataset.path = relPath
      chip.dataset.placeKey = key
      chip.setAttribute('aria-pressed', active ? 'true' : 'false')
      const meta = [
        `设备：${devLabel}`,
        `目录：${relPath || '根目录'}`,
        place?.label && place.label !== devLabel ? `共享名称：${place.label}` : '',
        offline ? '离线' : '',
        !isInboxStrip ? (place?.writable ? '可写' : '只读') : '',
      ].filter(Boolean).join('，')
      chip.title = isInboxStrip
        ? `${meta}。点击后在当前窗口设为投递目标并校验，仍需点击确认发送。`
        : `${meta}。点击后选择此位置。`
      chip.setAttribute('aria-label', chip.title)
      chip.disabled = !canBrowse()
      quickChips.append(chip)
    }
    if (placesError) {
      quickChips.append(el('span', 'id-send-quick-status is-error', `快捷位置读取失败：${placesError}`))
    }
    if (activeChipKey) {
      const again = Array.from(quickChips.querySelectorAll('button.id-send-quick-chip')).find((c) => c.dataset.placeKey === activeChipKey)
      if (again && !again.disabled) {
        try { again.focus({ preventScroll: true }) } catch { /* ignore */ }
      }
    }
  }

  async function loadPlaces(force = false) {
    if (!hasQuickPlaces || closed) return
    if (placesPromise && !force) return placesPromise
    const seq = ++placesSeq
    placesLoading = true
    placesError = ''
    renderQuickStrip()
    placesPromise = (async () => {
      try {
        const data = await placesFn()
        if (closed || seq !== placesSeq) return
        placesInfoLoaded = true
        placesAdmin = Boolean(data?.admin)
        placesSelf = typeof data?.self === 'string' ? data.self : ''
        placesInboxes = Array.isArray(data?.inboxes) ? data.inboxes.filter((p) => p && p.device) : []
        placesPins = Array.isArray(data?.pins) ? data.pins.filter((p) => p && p.device) : []
        placesLoading = false
        if (pickOnlyInbox && target.confirmed && !placesAdmin && target.device !== String(placesSelf || '')) {
          target.confirmed = false
          target.label = ''
          submitError = '非管理员只能为本人设备设置收件箱，请重新选择本设备目录。'
        }
        // Do not blow away dir-list DOM / keyboard focus when places resolves late.
        renderQuickStrip()
        if (pickOnlyInbox) renderAll()
      } catch (err) {
        if (closed || seq !== placesSeq) return
        placesLoading = false
        placesError = reasonOf(err, '暂时无法读取')
        renderQuickStrip()
      } finally {
        if (seq === placesSeq) placesPromise = null
      }
    })()
    return placesPromise
  }

  async function onQuickChipClick(place) {
    if (!canBrowse()) return
    const device = String(place?.device || '')
    const relPath = cleanRel(place?.path || '')
    if (!device) return
    submitError = ''
    if (!pickOnly) {
      await applyQuickInboxTarget(device, relPath, place)
      return
    }
    await choosePickedTarget({ ...place, device, path: relPath }, { fromQuick: true })
  }

  async function applyQuickInboxTarget(device, relPath, place) {
    if (!canBrowse()) return
    const seq = ++placePickSeq
    quickChecking = true
    quickPendingKey = `${device}|${relPath}`
    submitError = ''
    renderAll()
    let res
    try {
      res = await call({ op: 'sendList', device, path: relPath, offset: 0 }, { confirm: false, name: place?.name || device })
    } catch (err) {
      if (closed || seq !== placePickSeq) return
      quickChecking = false
      quickPendingKey = ''
      submitError = `收件箱快捷目标校验失败：${reasonOf(err, '无法读取目标目录')}（未更改当前目标）`
      renderAll()
      return
    }
    if (closed || seq !== placePickSeq) return
    quickChecking = false
    quickPendingKey = ''
    if (res && typeof res.canTransfer === 'boolean' && !res.canTransfer) {
      revokeTransfer()
      return
    }
    const matches = (res?.device === undefined || String(res.device) === device)
      && (res?.path === undefined || cleanRel(res.path) === relPath)
    if (!res || res.writable !== true || !matches) {
      submitError = `快捷目标「${placeDeviceLabel(place)} / ${relPath || '根目录'}」当前不可写或已变更，未设为投递目标。请换用其他位置或手动浏览可写目录。`
      renderAll()
      return
    }
    // Reuse the existing target chooser so the summary, route text and explicit
    // final 确认发送 button behave identically to manual directory selection.
    confirmTargetChoice(device, relPath, placeTitle(place), place?.online !== false && res.online !== false, true)
    if (canBrowse() && (view.device !== device || view.path !== relPath)) {
      void loadView(device, relPath, 0, { keepQuick: true })
    }
  }

  // Validate and select a directory for pickOnly modes (pin allows read-only,
  // inbox requires writable and non-admin self restriction).
  async function choosePickedTarget(place, { fromQuick = false } = {}) {
    if (!canBrowse() || quickChecking) return
    const device = String(place?.device || '')
    const relPath = cleanRel(place?.path || '')
    if (!device) return
    if (pickOnlyInbox && !inboxSelfAllowed(device)) {
      submitError = '非管理员只能为本人设备设置收件箱。'
      renderAll()
      return
    }
    const seq = ++placePickSeq
    if (fromQuick || pickOnly) {
      quickChecking = true
      quickPendingKey = `${device}|${relPath}`
      renderAll()
    }
    let desc
    try {
      if (pickOnlyPin) {
        desc = await call({ op: 'describe', device, path: relPath })
      } else {
        desc = await call({ op: 'sendList', device, path: relPath, offset: 0 }, { confirm: false, name: place?.name || device })
      }
    } catch (err) {
      if (closed || seq !== placePickSeq) return
      quickChecking = false
      quickPendingKey = ''
      submitError = `所选目录校验失败：${reasonOf(err, '无法读取目录')}，未选择该位置。`
      renderAll()
      return
    }
    if (closed || seq !== placePickSeq) return
    quickChecking = false
    quickPendingKey = ''
    if (!pickOnlyPin && desc && typeof desc.canTransfer === 'boolean' && !desc.canTransfer) {
      revokeTransfer()
      return
    }
    if (pickOnlyPin) {
      const info = desc?.item && typeof desc.item === 'object' ? desc.item : null
      const infoDevice = info && info.device !== undefined && info.device !== '' ? String(info.device) : device
      const infoPath = info && info.path !== undefined ? cleanRel(info.path) : relPath
      if (!info || info.dir === false || infoDevice !== device || infoPath !== relPath) {
        submitError = '所选位置不是有效目录或已被移动，请重新选择。'
        renderAll()
        return
      }
      const devLabel = String(info?.name || place?.deviceName || deviceMap.get(device)?.label || device).trim()
      if (devLabel) {
        deviceMap.set(device, { device, label: devLabel, online: info.online !== false, writable: Boolean(info.writable) })
        populateDeviceSelect(view.device || '')
      }
      confirmTargetChoice(device, relPath, place?.folderTitle || placeTitle(info), info.online !== false, true)
      if (view.device !== device || view.path !== relPath) {
        void loadView(device, relPath, 0, { keepQuick: true })
      }
      return
    }
    const matches = (desc?.device === undefined || String(desc.device) === device)
      && (desc?.path === undefined || cleanRel(desc.path) === relPath)
    if (!desc || desc.writable !== true || !matches) {
      submitError = '收件箱目录必须可写且当前可用，请另选一个可写目录。'
      renderAll()
      return
    }
    confirmTargetChoice(device, relPath, placeTitle(place), place?.online !== false, true)
    if (view.device !== device || view.path !== relPath) {
      void loadView(device, relPath, 0, { keepQuick: true })
    }
  }

  async function submitPickOnly() {
    if (closed || submitting || submitted || quickChecking) return
    if (!target.confirmed || !target.device) {
      submitError = pickOnlyPin ? '请先选择要添加的目录' : '请先选择收件箱目录'
      renderAll()
      return
    }
    if (typeof onPick !== 'function') {
      submitError = '缺少 onPick 回调，无法保存所选位置'
      renderAll()
      return
    }
    const snapTo = String(target.device)
    const snapTarget = String(target.path || '')
    const run = ++submitRun
    const isActive = () => !closed && run === submitRun
    submitting = true
    submitFailed = false
    submitError = ''
    renderAll()

    if (pickOnlyInbox && hasQuickPlaces && !placesInfoLoaded) {
      await loadPlaces(true)
      if (!isActive()) return
      if (!placesInfoLoaded) {
        submitting = false
        submitFailed = true
        submitError = '无法确认当前设备权限（收件箱信息读取失败），请重试或检查网络。'
        renderAll()
        return
      }
    }
    if (pickOnlyInbox && placesInfoLoaded && !placesAdmin && (!placesSelf || snapTo !== String(placesSelf))) {
      submitting = false
      submitError = '非管理员只能为本人设备设置收件箱，请重新选择本设备目录。'
      target.confirmed = false
      target.label = ''
      renderAll()
      return
    }

    // Revalidate the exact target right before handing it to onPick.
    let info = null
    let online = true
    let writable = false
    try {
      if (typeof call !== 'function') throw new Error('目录校验接口不可用')
      if (pickOnlyPin) {
        const res = await call({ op: 'describe', device: snapTo, path: snapTarget })
        if (!isActive()) return
        const item = res?.item && typeof res.item === 'object' ? res.item : null
        const idOk = !item?.device || String(item.device) === snapTo
        const pathOk = !item || item.path === undefined || cleanRel(item.path) === snapTarget
        if (!item || item.dir === false || !idOk || !pathOk) throw new Error('目录不存在、已移动或不是文件夹')
        info = item
        online = item.online !== false
        writable = Boolean(item.writable)
      } else {
        const res = await call({ op: 'sendList', device: snapTo, path: snapTarget, offset: 0 }, { confirm: true, name: deviceMap.get(snapTo)?.label || snapTo })
        if (!isActive()) return
        if (res && typeof res.canTransfer === 'boolean' && !res.canTransfer) {
          submitting = false
          revokeTransfer()
          return
        }
        const idOk = res?.device === undefined || res?.device === '' || String(res.device) === snapTo
        const pathOk = res?.path === undefined || cleanRel(res.path) === snapTarget
        if (!res || res.writable !== true || !idOk || !pathOk) {
          throw new Error('目录已不可写或目录信息发生变化')
        }
        online = res.online !== undefined ? res.online !== false : (placeOnlineHint(snapTo, snapTarget))
        writable = true
      }
    } catch (err) {
      if (!isActive()) return
      submitting = false
      submitFailed = true
      target.confirmed = false
      target.label = ''
      submitError = `确认目录失败：${reasonOf(err, '目录状态已变化')}。请重新选择目录。`
      renderAll()
      return
    }
    if (!isActive()) return

    const devName = String(info?.name || '').trim()
      || deviceMap.get(snapTo)?.label
      || placesNameForDevice(snapTo)
      || snapTo
    const explorerLabel = String(info?.label || '').trim() || deviceMap.get(snapTo)?.label || devName
    const dirTitle = snapTarget ? snapTarget.split('/').pop() : devName
    const place = {
      device: snapTo,
      path: snapTarget,
      name: devName,
      label: explorerLabel,
      title: dirTitle || devName,
      online,
      writable,
    }
    try {
      await onPick(place)
    } catch (err) {
      if (!isActive()) return
      submitting = false
      submitFailed = true
      submitError = `${pickOnlyPin ? '添加常用位置' : '设置收件箱'}失败：${reasonOf(err, '操作被拒绝，请稍后重试')}`
      renderAll()
      return
    }
    if (!isActive()) return
    submitting = false
    submitted = true
    closeDialog('picked')
  }

  function placeOnlineHint(deviceId, relPath) {
    const hit = placesInboxes.find((p) => String(p.device) === deviceId && cleanRel(p.path || '') === relPath)
    return hit ? hit.online !== false : true
  }

  // ---- Render -------------------------------------------------------------
  function renderAll() {
    renderTargetChrome()
    renderDirList()

    const editLocked = !canEditFiles()
    addFilesBtn.disabled = editLocked
    addDirBtn.disabled = editLocked
    clearBtn.disabled = editLocked || pickedFiles.length === 0
    sourceActions.hidden = entriesMode
    dropZone.hidden = entriesMode
    remoteHint.hidden = !entriesMode
    renderFiles()

    const hasSource = entriesMode ? remoteEntries.length > 0 : pickedFiles.length > 0
    if (pickOnly) {
      const ready = !quickChecking && !closed && !submitting && !submitted && target.confirmed
      confirmBtn.disabled = !ready
      const idleLabel = pickOnlyPin ? '添加常用位置' : '设为收件箱'
      confirmBtn.textContent = quickChecking ? '正在校验…' : submitting ? (pickOnlyPin ? '正在添加…' : '正在设置…') : submitFailed ? (pickOnlyPin ? '重试添加' : '重试设置') : idleLabel
      confirmBtn.title = !target.confirmed ? '请先选择目录' : ''
      routeText.textContent = target.confirmed
        ? (pickOnlyPin ? `常用位置：${target.label}` : `收件箱设为：${target.label}`)
        : (quickChecking ? '正在校验所选目录…' : '尚未选择目录')
    } else {
      const ready = !readingDrops && !quickChecking && !closed && !submitting && !submitted && !revoked && canTransfer !== false && hasSource && target.confirmed
      confirmBtn.disabled = !ready
      confirmBtn.textContent = quickChecking ? '正在校验目标…' : readingDrops ? '正在读取…' : submitting ? '正在提交…' : submitFailed ? '重试发送' : centerOffline ? '加入本机队列' : '确认发送'
      confirmBtn.title = quickChecking
        ? '正在校验收件箱快捷目标'
        : !target.confirmed
          ? '请先选择可写的目标位置'
          : !hasSource
            ? entriesMode ? '没有可发送的共享项目' : '请先添加要发送的文件或文件夹'
            : canTransfer === false ? `未开启跨设备传输授权，${PREAUTH_TEXT}` : ''

      routeText.textContent = target.confirmed
        ? `发送至 ${target.label}`
        : entriesMode ? `${remoteEntries.length} 个共享项目` : (pickedFiles.length ? `已添加 ${pickedFiles.length} 项` : '')
    }

    errorBox.replaceChildren()
    if (submitError) {
      errorBox.append(ico('alert', 14), el('span', '', submitError))
      errorBox.hidden = false
    } else {
      errorBox.hidden = true
    }
  }

  // ---- Submit -------------------------------------------------------------
  async function submitSend() {
    if (pickOnly) return submitPickOnly()
    if (closed || submitting || submitted || readingDrops) return // double-click / re-entry guard
    if (quickChecking) return
    if (revoked || canTransfer === false) {
      submitError = `未开启跨设备传输权限，无法提交。${PREAUTH_TEXT}`
      renderAll()
      return
    }
    const hasSource = entriesMode ? remoteEntries.length > 0 : pickedFiles.length > 0
    if (!hasSource) {
      submitError = entriesMode ? '没有可发送的共享项目' : '请先添加要发送的文件或文件夹'
      renderAll()
      return
    }
    if (!target.confirmed || !target.device) {
      submitError = '请先选择可写的目标目录'
      renderAll()
      return
    }
    if (!sender || typeof sender.enqueue !== 'function') {
      submitError = '发送组件尚未就绪，请稍后重试'
      renderAll()
      return
    }

    const snapTo = String(target.device)
    const snapTarget = String(target.path || '')
    const devLabel = deviceMap.get(snapTo)?.label || target.label.split(' / ')[0] || snapTo
    const snapLabel = `${devLabel} / ${snapTarget || '根目录'}`
    const snapFiles = entriesMode ? null : pickedFiles.map((p) => ({ ...p }))
    const snapEntries = entriesMode ? remoteEntries.map((e) => ({ ...e })) : null
    const run = ++submitRun
    const isActive = () => !closed && run === submitRun

    submitting = true
    submitError = ''
    renderAll()

    // Recheck canTransfer + writable of exact target before enqueue (target='' root is valid).
    let checkRes
    try {
      if (typeof call !== 'function') throw new Error('目标校验接口不可用')
      checkRes = await call({ op: 'sendList', device: snapTo, path: snapTarget, offset: 0 }, {
        confirm: true, name: deviceMap.get(snapTo)?.label || snapTo,
      })
    } catch (err) {
      if (!isActive()) return
      submitting = false
      submitFailed = true
      submitError = `确认目标目录失败：${reasonOf(err, '网络异常，请重试')}`
      renderAll()
      return
    }
    if (!isActive()) return

    if (checkRes && typeof checkRes.canTransfer === 'boolean' && !checkRes.canTransfer) {
      submitting = false
      revokeTransfer()
      return
    }
    if (!checkRes || checkRes.writable !== true
      || (checkRes.device !== undefined && checkRes.device !== '' && String(checkRes.device) !== snapTo)
      || (checkRes.path !== undefined && cleanRel(checkRes.path) !== snapTarget)) {
      submitting = false
      submitFailed = true
      target.confirmed = false
      target.label = ''
      view.writable = Boolean(checkRes?.writable)
      submitError = '目标目录已不可写或目录信息发生变化，请重新选择可写目录后再发送（已保留所选内容）。'
      renderAll()
      return
    }

    handingOff = true
    try {
      const request = { to: snapTo, target: snapTarget, label: snapLabel }
      for (const key of ['destinationTag', 'generation']) {
        if (typeof checkRes[key] === 'string' && /^[a-f0-9]{64}$/.test(checkRes[key])) request[key] = checkRes[key]
      }
      await sender.enqueue(entriesMode ? { ...request, entries: snapEntries } : { ...request, files: snapFiles })
    } catch (err) {
      handingOff = false
      if (!isActive()) { if (snapFiles) releasePicked(snapFiles); return }
      submitting = false
      submitFailed = true
      submitError = `提交发送失败：${reasonOf(err, '提交被拒绝，请重试')}`
      renderAll()
      return
    }

    if (!isActive()) return
    // Accepted: close first, then hand navigation to host. Native tokens are owned by sender now.
    submitting = false
    submitted = true
    closeDialog('sent')
    try {
      if (typeof onSent === 'function') onSent()
    } catch {
      /* host navigation callback must not break close */
    }
  }

  // ---- Close & cleanup ----------------------------------------------------
  function cleanup() {
    if (cleanedUp) return
    cleanedUp = true
    closed = true
    submitRun += 1
    placePickSeq += 1
    placesSeq += 1
    view.reqSeq += 1
    if (activeSendClose === closeDialog) activeSendClose = null
    window.removeEventListener('dragover', onWindowDragOver, true)
    window.removeEventListener('drop', onWindowDrop, true)

    // Release native file tokens only when sender has NOT accepted ownership.
    // If closed mid-submit (submitting && !submitted), sender.enqueue may still resolve
    // and own the files, so never release them here.
    if (!submitted && !handingOff && !entriesMode) {
      releasePicked(pickedFiles)
    }
    pickedFiles = []

    try {
      if (dlg.open) dlg.close()
    } catch { /* ignore */ }
    if (dlg.isConnected) dlg.remove()
    if (lastFocus && lastFocus.isConnected && typeof lastFocus.focus === 'function') {
      try { lastFocus.focus({ preventScroll: true }) } catch { /* ignore */ }
    }
    try {
      if (typeof onClose === 'function') onClose()
    } catch { /* ignore */ }
    void notify
  }

  function closeDialog(reason) {
    if (cleanedUp) return
    closeReason = reason || 'close'
    closed = true
    cleanup()
  }

  dlg._idSendClose = closeDialog
  dlg.addEventListener('close', () => { if (!cleanedUp) cleanup() })
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault()
    closeDialog('esc')
  })
  dlg.addEventListener('click', (e) => {
    if (e.target !== dlg) return
    const r = dlg.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeDialog('backdrop')
  })

  // Drag & drop support on the whole dialog, with highlight on the drop strip.
  let dragDepth = 0
  dlg.addEventListener('dragenter', (e) => {
    if (entriesMode || !canEditFiles()) return
    e.preventDefault()
    dragDepth++
    dropZone.classList.add('is-dragover')
    dlg.classList.add('is-file-over')
  })
  dlg.addEventListener('dragover', (e) => {
    e.preventDefault()
    if (!entriesMode && canEditFiles() && e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  })
  dlg.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1)
    if (!dragDepth) {
      dropZone.classList.remove('is-dragover')
      dlg.classList.remove('is-file-over')
    }
  })

  let dropQueue = Promise.resolve()
  dlg.addEventListener('drop', (e) => {
    e.preventDefault()
    dragDepth = 0
    dropZone.classList.remove('is-dragover')
    dlg.classList.remove('is-file-over')
    if (entriesMode) {
      setNotice('请在「发送文件」窗口单独添加本机文件。')
      return
    }
    if (!canEditFiles()) return
    const drop = droppedItems(e.dataTransfer)
    readingDrops++
    renderAll()
    // Serialize concurrent drops so limit checks include the preceding group.
    dropQueue = dropQueue.then(async () => {
      try {
        if (!canEditFiles()) return
        const signal = {get stopped() { return !canEditFiles() }}
        const {items, stats} = await extractDropFiles(drop, signal)
        if (!canEditFiles()) return
        if (items.length || Object.values(stats).some(Boolean)) addLocalFiles(items, stats)
        else setNotice('未从拖入内容中读取到可发送的文件。')
      } catch {
        if (canEditFiles()) setNotice('拖入内容读取失败，请改用「选择文件」或「添加文件夹」重试。')
      } finally {
        readingDrops--
        if (!closed) renderAll()
      }
    })
  })

  function onWindowDragOver(e) {
    if (!dlg.isConnected || closed) return
    if (e.target !== dlg && !dlg.contains(e.target)) e.preventDefault()
  }
  function onWindowDrop(e) {
    if (!dlg.isConnected || closed) return
    if (e.target !== dlg && !dlg.contains(e.target)) e.preventDefault()
  }
  window.addEventListener('dragover', onWindowDragOver, true)
  window.addEventListener('drop', onWindowDrop, true)

  ;(document.body || document.documentElement).append(dlg)
  try {
    dlg.showModal()
  } catch {
    dlg.setAttribute('open', '')
  }
  activeSendClose = closeDialog

  // Initial native candidates (right-click Picked[]).
  if (entriesMode && Array.isArray(initial) && initial.length) {
    // Contract forbids mixing local/native items with shared entries; return unused tokens.
    releasePicked(initial)
  }
  if (Array.isArray(initial) && initial.length && !entriesMode) {
    addLocalFiles(initial)
    if (!pickedFiles.length && skipNote.hidden) {
      setNotice('初始待发送内容均不可投递或属于隐藏/系统文件，已全部跳过。')
    }
  }

  // Pre-register initial target so a user navigation never has it overwritten later.
  if (to != null && String(to) !== '') {
    target.pendingInitial = true
    target.device = String(to)
    target.path = cleanRel(initialTarget != null ? String(initialTarget) : '')
  }

  renderAll()
  try {
    deviceSelect.focus({ preventScroll: true })
  } catch { /* ignore */ }

  const initTo = to != null ? String(to) : ''
  if (initTo) target.pendingInitial = true
  void loadInitial(initTo, initialTarget != null ? String(initialTarget) : '')
  // Fetch places concurrently; entering send never blocks on it.
  if (hasQuickPlaces) void loadPlaces()

  void closeReason
  return closeDialog
}
