// Manual-only clipboard inbox / outbox dialog (contract v5.4).
// No automatic clipboard reads, no persistence, no HTML injection, no external URLs.
// Text and images are kept only in memory for the lifetime of the modal.
import { make, glyph, vector } from './stylekit.js'

const MAX_TEXT_BYTES = 64 * 1024
const MAX_IMAGE_BYTES = 700 * 1024
const MAX_DIM = 8192
const MAX_PIXELS = 16 * 1024 * 1024
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg'])
const REFRESH_MS = 25000

const EXTRA_PATHS = {
  copy: 'M9 9h10q1 0 1 1v10q0 1-1 1H9q-1 0-1-1V10q0-1 1-1ZM6 15H5q-1 0-1-1V5q0-1 1-1h9q1 0 1 1v1',
  paste: 'M9 4h6v3H9zM9 5H6q-1 0-1 1v14q0 1 1 1h12q1 0 1-1V6q0-1-1-1h-3M8 11h8M8 15h5',
  image: 'M4 5h16q1 0 1 1v12q0 1-1 1H4q-1 0-1-1V6q0-1 1-1Zm1 12 5-5 3 3 2-2 4 4M16.5 8.5h.01',
  save: 'M12 4v11m-4-4 4 4 4-4M5 19h14',
  trash: 'M4 7h16M9 7V4.5h6V7M6.5 7l.9 13h9.2l.9-13M10 10.5v6M14 10.5v6',
}

function ico(name, size = 15) {
  if (!EXTRA_PATHS[name]) return glyph(name, size)
  const svg = vector('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.75,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    class: 'id-glyph',
  })
  svg.append(vector('path', { d: EXTRA_PATHS[name] }))
  return svg
}

function el(tag, cls, ...children) {
  const node = make(tag, cls || '')
  for (const child of children) {
    if (child == null || child === false) continue
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  return node
}

function button(cls, label, action, iconName, handler) {
  const b = el('button', cls)
  b.type = 'button'
  if (action) b.dataset.action = action
  if (iconName) b.append(ico(iconName, 14))
  if (label) b.append(el('span', '', label))
  if (handler) b.addEventListener('click', handler)
  return b
}

function bytesToBase64(bytes) {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(binary)
}

function base64ToBytes(body) {
  const clean = String(body || '').replace(/\s+/g, '')
  const binary = atob(clean)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function blobBase64(blob) {
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()))
}

function utf8Bytes(text) {
  return new TextEncoder().encode(text)
}

function formatBytes(n) {
  const value = Number(n)
  if (!Number.isFinite(value) || value < 0) return '0 B'
  if (value < 1024) return `${value} B`
  return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KB`
}

function safeFileName(rawName, fallback) {
  let name = String(rawName || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim()
  name = name.replace(/^\.+/, '').trim()
  const lower = name.toLowerCase()
  if (!name || name === '.' || name === '..' || lower === 'thumbs.db' || lower === 'desktop.ini') name = fallback
  return name.length > 120 ? name.slice(-120) : name
}

function stamp() {
  const d = new Date()
  const p = (v) => String(v).padStart(2, '0')
  return `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function typeLabel(type) {
  if (type === 'text') return '文字'
  if (type === 'image/png') return 'PNG 图片'
  if (type === 'image/jpeg') return 'JPEG 图片'
  return '内容'
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('invalid image'))
    img.src = src
  })
}

function imageBlob(source, fallbackType) {
  const type = source?.type === 'image/jpeg' || source?.type === 'image/png' ? source.type : fallbackType
  return new Blob([source], { type })
}

let activeClose = null

export function openClipboard(opts = {}) {
  if (activeClose) {
    const prev = activeClose
    activeClose = null
    try { prev() } catch { /* previous instance already gone */ }
  }

  const call = typeof opts.call === 'function' ? opts.call : null
  const sendFiles = typeof opts.send === 'function' ? opts.send : null
  const notify = typeof opts.notify === 'function' ? opts.notify : null
  const onClose = typeof opts.onClose === 'function' ? opts.onClose : null
  const lastFocus = document.activeElement

  let closed = false
  let notifiedClose = false
  let tab = 'compose'
  let listSeq = 0
  let listLoading = false
  let putting = false
  let selectedTo = ''
  let stagedImage = null // { type, size, bytes, base64, name }
  let items = []
  let selfId = ''
  let noticeTimer = null
  let targetList = []
  let listLoaded = false

  const knownBodies = new Map() // id -> { id, type, body, bytes, text?, objectUrl? } in-memory only
  const cardMap = new Map() // id -> card element (reused across refreshes to keep focus/detail)
  const idEpoch = new Map() // bumped whenever an item is dropped, removed or expired
  const pendingGets = new Map() // id -> { epoch, promise }
  const ownedObjectUrls = new Set()

  function createObjectUrl(blob, fallbackType = 'image/png') {
    const url = URL.createObjectURL(imageBlob(blob, fallbackType))
    ownedObjectUrls.add(url)
    return url
  }

  function revokeObjectUrl(url) {
    if (!url || !ownedObjectUrls.has(url)) return
    ownedObjectUrls.delete(url)
    try { URL.revokeObjectURL(url) } catch { /* ignore */ }
  }

  function dropEntryBody(id) {
    const entry = knownBodies.get(id)
    if (entry?.objectUrl) revokeObjectUrl(entry.objectUrl)
    knownBodies.delete(id)
  }

  function invalidateItem(id) {
    idEpoch.set(id, (idEpoch.get(id) || 0) + 1)
    dropEntryBody(id)
  }

  function expiryTimeOf(it) {
    if (!it || typeof it.expires !== 'string' || !it.expires) return null
    const t = Date.parse(it.expires)
    return Number.isFinite(t) ? t : null
  }

  // Legacy fixtures without a valid expires field never expire locally.
  function isItemExpired(it, now = Date.now()) {
    const t = expiryTimeOf(it)
    return t !== null && now >= t
  }

  function currentItem(id) {
    return items.find((row) => row.id === id) || null
  }

  function isItemUsable(id, expectedEpoch) {
    if (closed) return false
    if ((idEpoch.get(id) || 0) !== expectedEpoch) return false
    const cur = currentItem(id)
    return !!cur && !isItemExpired(cur)
  }

  function applyExpiredStateToCard(card) {
    if (card.dataset.expired === 'true') return
    card.dataset.expired = 'true'
    const detail = card.querySelector('.id-clip-item-detail')
    if (detail) {
      if (detail.contains(document.activeElement)) {
        card.querySelector('[data-action="item-view"]')?.focus({ preventScroll: true })
      }
      detail.replaceChildren()
      detail.hidden = true
    }
    card.dataset.open = 'false'
    const viewLabel = card.querySelector('[data-action="item-view"] span')
    if (viewLabel) viewLabel.textContent = '已过期'
  }

  function sweepExpired() {
    if (closed) return
    let changed = false
    for (const row of items) {
      if (!isItemExpired(row)) continue
      const card = cardMap.get(row.id)
      const hadBody = knownBodies.has(row.id)
      const alreadyExpiredCard = card?.dataset.expired === 'true'
      if (hadBody || !alreadyExpiredCard || pendingGets.has(row.id)) {
        invalidateItem(row.id)
        changed = true
      }
      if (card) {
        applyExpiredStateToCard(card)
        card._clipUpdate?.(row)
      }
    }
    // Drop cached bodies whose header vanished from the latest list.
    for (const id of Array.from(knownBodies.keys())) {
      if (!currentItem(id)) {
        invalidateItem(id)
        changed = true
      }
    }
    return changed
  }

  const dlg = el('dialog', 'id-clip-dialog')
  dlg.setAttribute('aria-label', '剪贴板')
  dlg.dataset.tab = tab

  // Header
  const selfBadge = el('span', 'id-clip-self-code')
  selfBadge.hidden = true
  const closeBtn = button('id-clip-icon-btn id-clip-close', '', 'close', 'close', () => close())
  closeBtn.title = '关闭 (Esc)'
  closeBtn.setAttribute('aria-label', '关闭剪贴板')
  const head = el(
    'div',
    'id-clip-head',
    el('span', 'id-clip-head-icon', ico('paste', 18)),
    el(
      'div',
      'id-clip-head-copy',
      el('h2', 'id-clip-title', '剪贴板'),
      el('p', 'id-clip-subtitle', '手动粘贴与复制 · 15 分钟内有效，不自动读取剪贴板'),
      selfBadge,
    ),

    closeBtn,
  )

  // Tabs
  const composeTabBtn = button('id-clip-tab is-active', '发送', 'tab-compose', null, () => switchTab('compose'))
  composeTabBtn.setAttribute('role', 'tab')
  composeTabBtn.setAttribute('aria-selected', 'true')
  const inboxTabBtn = button('id-clip-tab', '收件箱', 'tab-inbox', null, () => switchTab('inbox'))
  inboxTabBtn.setAttribute('role', 'tab')
  inboxTabBtn.setAttribute('aria-selected', 'false')
  const tablist = el('div', 'id-clip-tabs', composeTabBtn, inboxTabBtn)
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', '剪贴板视图')

  // Compose pane
  const targetSelect = el('select', 'id-clip-target-select')
  targetSelect.dataset.action = 'target-select'
  targetSelect.setAttribute('aria-label', '接收目标')
  const targetRefresh = button('id-clip-icon-btn', '', 'refresh-targets', 'refresh', () => void loadList())
  targetRefresh.setAttribute('aria-label', '刷新接收目标')
  targetRefresh.title = '刷新接收目标'
  targetSelect.addEventListener('change', () => {
    selectedTo = targetSelect.value || ''
    updateTargetGuide()
  })
  const targetGuide = el('div', 'id-clip-target-guide')
  targetGuide.hidden = true

  const targetBar = el(
    'div',
    'id-clip-target-row',
    el('span', 'id-clip-field-label', '发送到'),
    targetSelect,
    targetRefresh,
  )

  const textarea = el('textarea', 'id-clip-textarea')
  textarea.dataset.action = 'compose-input'
  textarea.placeholder = '手动输入文字，或在此按 Ctrl+V 粘贴文字、图片和文件…'
  textarea.setAttribute('aria-label', '手动输入粘贴区')
  textarea.setAttribute('autocomplete', 'off')
  textarea.setAttribute('spellcheck', 'false')
  textarea.rows = 4

  const previewBox = el('div', 'id-clip-preview')
  previewBox.hidden = true
  const previewImg = el('img', 'id-clip-preview-img')
  previewImg.alt = '待发送图片预览'
  const previewMeta = el('div', 'id-clip-preview-meta')
  const previewInfo = el('div', 'id-clip-preview-info')
  const copyImgBtn = button('id-clip-btn is-small', '复制图片', 'copy-preview-image', 'copy', () => void copyStagedImage())
  const clearImgBtn = button('id-clip-btn is-small is-ghost', '移除', 'clear-preview-image', null, () => setStagedImage(null))
  previewInfo.append(previewMeta)
  previewBox.append(
    el('div', 'id-clip-preview-main', previewImg, previewInfo),
    el('div', 'id-clip-preview-actions', copyImgBtn, clearImgBtn),
  )

  const pasteBtn = button('id-clip-btn', '粘贴', 'paste', 'paste', () => void pasteFromButton())
  const copyDraftBtn = button('id-clip-btn', '复制', 'copy-draft', 'copy', () => void copyDraft())
  const pickFileBtn = button('id-clip-btn', '发送文件', 'pick-file', 'folder', () => fileInput.click())
  const putBtn = button('id-clip-btn is-primary', '发送文字', 'put', 'arrow', () => void submitDraft())
  const draftMeta = el('span', 'id-clip-draft-meta', '0 B')

  const composeActions = el('div', 'id-clip-compose-actions', pasteBtn, copyDraftBtn, pickFileBtn, putBtn)
  const composeMetaRow = el('div', 'id-clip-compose-meta-row', draftMeta, el('span', 'id-clip-limit-hint', '文字 ≤64 KB · 图片 ≤700 KB'))

  const fileInput = el('input', 'id-clip-file-input')
  fileInput.type = 'file'
  fileInput.multiple = true
  fileInput.hidden = true
  fileInput.tabIndex = -1
  fileInput.setAttribute('aria-hidden', 'true')
  fileInput.addEventListener('change', () => {
    const files = fileInput.files ? Array.from(fileInput.files) : []
    fileInput.value = ''
    if (files.length) handoffFiles(files)
  })

  const composePane = el(
    'section',
    'id-clip-pane id-clip-compose-pane',
    targetBar,
    targetGuide,
    textarea,
    previewBox,
    composeMetaRow,
    composeActions,
    fileInput,
    el('p', 'id-clip-privacy-note', '图片可直接预览和复制；普通文件或超过 700 KB 的图片会关闭此窗口并转交「发送文件」确认。'),
  )
  composePane.dataset.pane = 'compose'
  composePane.setAttribute('role', 'tabpanel')

  // Inbox pane
  const inboxRefreshBtn = button('id-clip-btn is-small', '刷新', 'refresh-inbox', 'refresh', () => void loadList())
  const inboxBar = el(
    'div',
    'id-clip-inbox-bar',
    el('span', 'id-clip-inbox-hint', '只显示发给本机的内容，需点击后查看或复制。'),
    inboxRefreshBtn,
  )
  const inboxStatus = el('div', 'id-clip-inbox-status', '正在加载…')
  inboxStatus.hidden = true
  inboxStatus.setAttribute('role', 'status')
  const listBox = el('div', 'id-clip-list')
  listBox.setAttribute('role', 'list')
  listBox.setAttribute('aria-label', '收到的剪贴板内容')

  const inboxPane = el('section', 'id-clip-pane id-clip-inbox-pane', inboxBar, inboxStatus, listBox)
  inboxPane.dataset.pane = 'inbox'
  inboxPane.setAttribute('role', 'tabpanel')
  inboxPane.hidden = true

  const statusLine = el('div', 'id-clip-status', '')
  statusLine.setAttribute('role', 'status')
  statusLine.setAttribute('aria-live', 'polite')
  statusLine.hidden = true

  const body = el('div', 'id-clip-body', composePane, inboxPane)
  dlg.append(head, tablist, body, statusLine)

  textarea.addEventListener('input', () => {
    updateDraftState()
  })

  function setStatus(text, kind = '') {
    if (closed) return
    statusLine.textContent = text || ''
    statusLine.dataset.kind = kind
    statusLine.hidden = !text
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = null
    if (text) {
      noticeTimer = setTimeout(() => {
        statusLine.hidden = true
        statusLine.textContent = ''
      }, 4500)
    }
  }

  function safeNotify(text, kind) {
    try { notify?.(text, kind) } catch { /* host toast must not break UI */ }
  }

  function switchTab(next) {
    if (closed) return
    tab = next === 'inbox' ? 'inbox' : 'compose'
    dlg.dataset.tab = tab
    const isCompose = tab === 'compose'
    composePane.hidden = !isCompose
    inboxPane.hidden = isCompose
    composeTabBtn.classList.toggle('is-active', isCompose)
    inboxTabBtn.classList.toggle('is-active', !isCompose)
    composeTabBtn.setAttribute('aria-selected', String(isCompose))
    inboxTabBtn.setAttribute('aria-selected', String(!isCompose))
    if (isCompose) textarea.focus({ preventScroll: true })
    else void loadList()
  }

  function updateDraftState() {
    const bytes = utf8Bytes(textarea.value).length
    draftMeta.textContent = textarea.value ? `${formatBytes(bytes)}` : ''
    putBtn.querySelector('span').textContent = stagedImage ? '发送图片' : '发送文字'
  }

  function updateSelfBadge(self) {
    // Web sessions have a long '@<hex>' alias; show its 6-char suffix so users can
    // tell multiple browser tabs/sessions apart. Device IDs are not shown as aliases.
    if (typeof self === 'string' && self.startsWith('@') && self.length > 7) {
      selfBadge.textContent = `本页代号 ${self.slice(1, 7)}`
      selfBadge.title = '发给本页的接收端可用此代号区分当前网页会话'
      selfBadge.hidden = false
    } else {
      selfBadge.textContent = ''
      selfBadge.hidden = true
    }
  }

  function updateTargetGuide() {
    if (!listLoaded) {
      targetGuide.hidden = true
      return
    }
    const hasTargets = targetList.length > 0
    const hasSelection = !!selectedTo && Array.from(targetSelect.options).some((o) => o.value === selectedTo)
    if (hasSelection) {
      targetGuide.hidden = true
      return
    }
    targetGuide.hidden = false
    targetGuide.replaceChildren()
    targetGuide.dataset.reason = hasTargets ? 'unselected' : 'empty'
    if (!hasTargets) {
      targetGuide.append(
        el('b', '', '暂无可接收目标'),
        document.createTextNode('桌面端需开启「跨设备复制」后才能收发；中心网页或 Linux 目标按当前登录会话临时绑定，打开剪贴板后可接收 15 分钟。请让对方也打开剪贴板或确认设备在线后点「刷新」。'),
      )
      return
    }
    targetGuide.append(document.createTextNode('为避免误发，请先在上方「发送到」明确选择一个接收设备。'))
  }

  function updateTargets(targets) {
    const list = (Array.isArray(targets) ? targets : []).filter(
      (t) => t && typeof t.device === 'string' && t.device && t.device !== selfId,
    )
    targetList = list
    targetSelect.replaceChildren()
    const placeholder = el('option', '', list.length ? '请选择接收设备' : '暂无可用接收目标')
    placeholder.value = ''
    targetSelect.append(placeholder)
    for (const t of list) {
      const label = String(t.name || t.device) + (t.online ? '' : '（离线）')
      const opt = el('option', '', label)
      opt.value = t.device
      targetSelect.append(opt)
    }
    // Never auto-pick a target: the user must explicitly choose before sending.
    const values = list.map((t) => t.device)
    if (selectedTo && !values.includes(selectedTo)) selectedTo = ''
    targetSelect.value = selectedTo || ''
    updateTargetGuide()
  }

  async function loadList() {
    if (closed || !call) return
    const seq = ++listSeq
    listLoading = true
    try {
      const res = await call({ op: 'clipList' })
      if (closed || seq !== listSeq) return
      selfId = typeof res?.self === 'string' ? res.self : ''
      updateSelfBadge(selfId)
      listLoaded = true
      updateTargets(Array.isArray(res?.targets) ? res.targets : [])
      const nextItems = Array.isArray(res?.items) ? res.items.filter((it) => it && typeof it.id === 'string') : []
      const nextIds = new Set(nextItems.slice(0, 20).map((it) => it.id))
      for (const old of items) {
        if (!nextIds.has(old.id)) invalidateItem(old.id)
      }
      items = nextItems.slice(0, 20)
      const liveIds = new Set(items.map((it) => it.id))
      for (const key of Array.from(knownBodies.keys())) {
        if (!liveIds.has(key)) dropEntryBody(key)
      }
      sweepExpired()
      inboxTabBtn.querySelector('span').textContent = items.length ? `收件箱 (${items.length})` : '收件箱'
      renderInbox()
    } catch {
      if (!closed && seq === listSeq) {
        inboxStatus.textContent = '收件箱暂时无法加载，请点击刷新重试'
        inboxStatus.dataset.kind = 'error'
        inboxStatus.hidden = tab !== 'inbox'
      }
    } finally {
      listLoading = false
    }
  }

  function expiryText(it) {
    const exp = Date.parse(it.expires || '')
    if (!Number.isFinite(exp)) return ''
    const ms = exp - Date.now()
    if (ms <= 0) return '已过期'
    const mins = Math.ceil(ms / 60000)
    return mins <= 1 ? '即将过期' : `剩余 ${mins} 分钟`
  }

  function createdText(it) {
    const created = Date.parse(it.created || '')
    if (!Number.isFinite(created)) return ''
    const d = new Date(created)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }

  function renderInbox() {
    if (!items.length) {
      for (const card of Array.from(cardMap.values())) card.remove()
      cardMap.clear()
      inboxStatus.textContent = '收件箱暂无内容'
      inboxStatus.dataset.kind = ''
      inboxStatus.hidden = false
      return
    }
    inboxStatus.hidden = true
    // Reordering with insertBefore can make Chromium drop focus from moved nodes;
    // remember the active control (and text selection) and restore it afterwards.
    const activeBefore = listBox.contains(document.activeElement) ? document.activeElement : null
    const selBefore = activeBefore && typeof activeBefore.selectionStart === 'number'
      ? [activeBefore.selectionStart, activeBefore.selectionEnd]
      : null
    const nextIds = new Set(items.map((it) => it.id))
    for (const [id, card] of Array.from(cardMap.entries())) {
      if (!nextIds.has(id)) {
        card.remove()
        cardMap.delete(id)
      }
    }
    // Reconcile by item id: reuse existing card nodes in place so an open detail
    // and document.activeElement on action buttons survive periodic refreshes.
    items.forEach((it, index) => {
      let card = cardMap.get(it.id)
      if (card && card.dataset.type !== it.type) {
        if (document.activeElement && card.contains(document.activeElement)) card = null
        else {
          card.remove()
          cardMap.delete(it.id)
          card = null
        }
      }
      if (!card) {
        card = buildItemCard(it)
        cardMap.set(it.id, card)
      } else {
        card._clipUpdate(it)
      }
      if (listBox.children[index] !== card) {
        listBox.insertBefore(card, listBox.children[index] || null)
      }
      if (isItemExpired(it)) applyExpiredStateToCard(card)
    })
    if (activeBefore && activeBefore.isConnected && !activeBefore.disabled && document.activeElement !== activeBefore) {
      try {
        activeBefore.focus({ preventScroll: true })
        if (selBefore && typeof activeBefore.setSelectionRange === 'function') {
          activeBefore.setSelectionRange(selBefore[0], selBefore[1])
        }
      } catch { /* ignore focus errors on detached controls */ }
    }
  }

  async function ensureBody(it) {
    const id = it.id
    const cur = currentItem(id)
    if (closed || !cur || isItemExpired(cur)) throw new Error('expired-or-missing')
    const epoch = idEpoch.get(id) || 0
    const cached = knownBodies.get(id)
    if (cached) {
      if (!isItemUsable(id, epoch)) throw new Error('expired-or-missing')
      return cached
    }
    const inflight = pendingGets.get(id)
    if (inflight && inflight.epoch === epoch) return inflight.promise
    const promise = (async () => {
      const res = await call({ op: 'clipGet', id })
      // Do not cache, materialize or return bodies if modal closed, item dropped/expired meanwhile.
      if (!isItemUsable(id, epoch)) throw new Error('stale')
      const latest = currentItem(id)
      const type = res?.type === 'image/jpeg' || res?.type === 'image/png' || res?.type === 'text' ? res.type : (latest?.type || it.type)
      const bytes = base64ToBytes(res?.body)
      const entry = { id, type, body: String(res?.body || ''), bytes }
      if (type === 'text') entry.text = new TextDecoder('utf-8').decode(bytes)
      knownBodies.set(id, entry)
      return entry
    })()
    const record = { epoch, promise }
    pendingGets.set(id, record)
    try {
      return await promise
    } finally {
      if (pendingGets.get(id) === record) pendingGets.delete(id)
    }
  }

  function buildItemCard(it) {
    const state = { it }
    const card = el('div', 'id-clip-item')
    card.dataset.id = it.id
    card.dataset.type = it.type
    card.dataset.expired = 'false'
    card.setAttribute('role', 'listitem')

    const sender = el('span', 'id-clip-item-sender')
    const badge = el('span', 'id-clip-item-type', typeLabel(it.type))
    const sizeSpan = el('span', 'id-clip-item-size')
    const timeSpan = el('span', 'id-clip-item-time')

    const metaTop = el('div', 'id-clip-item-top', sender, badge)
    const metaBottom = el('div', 'id-clip-item-bottom', sizeSpan, timeSpan)
    const headWrap = el('div', 'id-clip-item-head', metaTop, metaBottom)

    const detail = el('div', 'id-clip-item-detail')
    detail.hidden = true
    card.dataset.open = 'false'

    function fillDetail(entry) {
      if (!isItemUsable(entry.id, idEpoch.get(entry.id) || 0)) throw new Error('stale')
      detail.replaceChildren()
      if (entry.type === 'text') {
        const ta = el('textarea', 'id-clip-item-text')
        ta.readOnly = true
        ta.value = entry.text || ''
        ta.setAttribute('aria-label', '收到的文字内容')
        ta.rows = 3
        detail.append(ta)
      } else {
        if (!entry.objectUrl) entry.objectUrl = createObjectUrl(new Blob([entry.bytes], { type: entry.type }), entry.type)
        const img = el('img', 'id-clip-item-img')
        img.alt = '收到的图片'
        img.src = entry.objectUrl
        const saveBtn = button('id-clip-btn is-small', '保存图片', 'save-image', 'save', () => {
          if (!saveEntryImage(entry)) {
            dropEntryBody(entry.id)
            applyExpiredStateToCard(card)
            setStatus('内容已过期或已删除，无法保存', 'error')
          }
        })
        detail.append(img, el('div', 'id-clip-item-detail-actions', saveBtn))
      }
    }

    async function toggleDetail(forceOpen) {
      if (closed || !card.isConnected) return
      const open = forceOpen != null ? forceOpen : detail.hidden
      if (!open) {
        detail.hidden = true
        card.dataset.open = 'false'
        viewBtn.querySelector('span').textContent = '查看'
        return
      }
      const cur = currentItem(it.id)
      if (!cur || isItemExpired(cur)) {
        applyExpiredStateToCard(card)
        updateMeta(cur || it)
        setStatus('内容已过期或已删除，无法查看', 'error')
        return
      }
      if (detail.childNodes.length === 0) {
        viewBtn.disabled = true
        try {
          const entry = await ensureBody(state.it)
          if (!card.isConnected || !isItemUsable(entry.id, idEpoch.get(entry.id) || 0)) {
            if (!closed) setStatus('内容已过期或已删除，无法查看', 'error')
            return
          }
          fillDetail(entry)
        } catch {
          if (!closed) setStatus('内容已过期或无法读取', 'error')
          return
        } finally {
          viewBtn.disabled = isItemExpired(currentItem(it.id))
        }
      }
      detail.hidden = false
      card.dataset.open = 'true'
      viewBtn.querySelector('span').textContent = '收起'
    }

    const copyBtn = button('id-clip-btn is-small', state.it.type === 'text' ? '复制' : '复制图片', 'item-copy', 'copy', async () => {
      const epoch = idEpoch.get(it.id) || 0
      copyBtn.disabled = true
      try {
        const entry = await ensureBody(state.it)
        if (!isItemUsable(it.id, epoch)) {
          if (!closed) setStatus('内容已过期或已删除，无法复制', 'error')
          return
        }
        await copyEntry(entry, () => toggleDetail(true), () => isItemUsable(it.id, epoch))
      } catch {
        if (!closed) setStatus('内容已过期或无法复制', 'error')
      } finally {
        copyBtn.disabled = closed || !isItemUsable(it.id, idEpoch.get(it.id) || 0)
      }
    })
    const viewBtn = button('id-clip-btn is-small', '查看', 'item-view', null, () => void toggleDetail())
    const dropBtn = button('id-clip-btn is-small is-ghost', '删除', 'item-drop', 'trash', async () => {
      dropBtn.disabled = true
      // Invalidate immediately so in-flight clipGet / copy cannot write back or copy.
      invalidateItem(it.id)
      try {
        await call({ op: 'clipDrop', id: it.id })
        if (closed) return
        items = items.filter((row) => row.id !== it.id)
        inboxTabBtn.querySelector('span').textContent = items.length ? `收件箱 (${items.length})` : '收件箱'
        renderInbox()
        setStatus('已删除')
      } catch {
        if (!closed) setStatus('删除失败，请刷新后重试', 'error')
      }
    })
    card.append(headWrap, detail) // actions appended below in DOM order before detail
    const actionRow = el('div', 'id-clip-item-actions')
    actionRow.append(copyBtn, viewBtn)
    let quickSave = null
    if (state.it.type !== 'text') {
      quickSave = button('id-clip-btn is-small is-ghost', '保存', 'item-save', 'save', async () => {
        quickSave.disabled = true
        try {
          const entry = await ensureBody(state.it)
          if (saveEntryImage(entry)) return
          if (!closed) {
            dropEntryBody(entry.id)
            applyExpiredStateToCard(card)
            setStatus('内容已过期或已删除，无法保存', 'error')
          }
        } catch {
          if (!closed) setStatus('内容已过期，无法保存', 'error')
        } finally {
          quickSave.disabled = closed || !isItemUsable(it.id, idEpoch.get(it.id) || 0)
        }
      })
      actionRow.append(quickSave)
    }
    actionRow.append(dropBtn)
    card.insertBefore(actionRow, detail)

    function updateMeta(next) {
      state.it = next || state.it
      const row = state.it
      sender.textContent = String(row.name || '未知设备')
      sizeSpan.textContent = formatBytes(row.size)
      timeSpan.textContent = [createdText(row), expiryText(row)].filter(Boolean).join(' · ')
      const expired = isItemExpired(currentItem(it.id) || row)
      copyBtn.disabled = expired || closed
      viewBtn.disabled = expired || closed
      if (quickSave) quickSave.disabled = expired || closed
      if (expired) timeSpan.textContent = [createdText(row), '已过期'].filter(Boolean).join(' · ')
    }
    updateMeta(it)
    card._clipUpdate = updateMeta
    return card
  }

  function saveEntryImage(entry) {
    if (closed || !entry || (entry.type !== 'image/png' && entry.type !== 'image/jpeg')) return false
    if (!isItemUsable(entry.id, idEpoch.get(entry.id) || 0)) return false
    const ext = entry.type === 'image/jpeg' ? 'jpg' : 'png'
    const a = el('a', 'id-clip-download')
    // Use a one-shot Blob URL so the download also works when CSP forbids data: navigation.
    const url = createObjectUrl(new Blob([entry.bytes], { type: entry.type }), entry.type)
    a.href = url
    a.download = `folio-image-${stamp()}.${ext}`
    a.rel = 'noopener'
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => revokeObjectUrl(url), 15000)
    setStatus('已保存图片')
    return true
  }

  async function writeTextClipboard(text) {
    if (!text) return false
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch { /* fall through to selection + execCommand */ }
    }
    return false
  }

  function selectTextarea(ta) {
    ta.focus({ preventScroll: true })
    ta.select()
    try { ta.setSelectionRange(0, ta.value.length) } catch { /* ignore */ }
  }

  async function copyEntry(entry, openFallback, guard = () => !closed) {
    if (!guard()) return false
    if (entry.type === 'text') {
      const text = entry.text || ''
      if (await writeTextClipboard(text)) {
        if (!guard()) return false
        setStatus('已复制到剪贴板')
        return true
      }
      if (!guard()) return false
      // Plain HTTP fallback: select text and try execCommand, else leave selected for Ctrl+C.
      let ta = null
      if (openFallback) {
        await openFallback()
        if (!guard()) return false
        ta = Array.from(listBox.querySelectorAll('.id-clip-item-text')).find((node) => node.value === text) || null
      }
      if (!guard()) return false
      if (!ta) {
        for (const old of Array.from(dlg.querySelectorAll('.id-clip-copy-helper-wrap'))) old.remove()
        ta = el('textarea', 'id-clip-copy-helper')
        ta.value = text
        ta.rows = 3
        ta.setAttribute('aria-label', '待复制文字')
        const helperWrap = el('div', 'id-clip-copy-helper-wrap', ta)
        statusLine.before(helperWrap)
      }
      if (!guard()) {
        ta.value = ''
        ta.closest('.id-clip-copy-helper-wrap')?.remove()
        return false
      }
      selectTextarea(ta)
      let copied = false
      try { copied = document.execCommand('copy') } catch { copied = false }
      if (copied) {
        setStatus('已复制到剪贴板')
      } else {
        setStatus('已选中文字，请按 Ctrl+C 复制')
      }
      return copied
    }
    return await copyImageBlob(new Blob([entry.bytes], { type: entry.type }), entry.type, openFallback, guard)
  }

  async function copyImageBlob(blob, type, openFallback, guard = () => !closed) {
    if (!guard()) return false
    if (navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem !== 'undefined') {
      const candidates = [blob]
      if (type !== 'image/png') {
        try {
          const pngBlob = await convertToPng(blob)
          if (pngBlob) candidates.unshift(pngBlob)
        } catch { /* use original */ }
      }
      for (const candidate of candidates) {
        if (!guard()) return false
        try {
          await navigator.clipboard.write([new ClipboardItem({ [candidate.type]: candidate })])
          if (!guard()) return false
          setStatus('图片已复制到剪贴板')
          return true
        } catch { /* try next */ }
      }
    }
    if (!guard()) return false
    // Fallback for plain HTTP: open preview if needed, select the image for Ctrl+C.
    const hasBlobImg = () => Array.from(dlg.querySelectorAll('img')).some((i) => i.src.startsWith('blob:') && i.getClientRects().length > 0)
    if (openFallback && !hasBlobImg()) {
      await openFallback()
      if (!guard()) return false
    }
    const visibleImgs = Array.from(dlg.querySelectorAll('img')).filter((i) => i.getClientRects().length > 0)
    const targetImg = visibleImgs.find((i) => i.src.startsWith('blob:')) || null
    if (!guard()) return false
    if (targetImg) {
      try {
        const range = document.createRange()
        range.selectNode(targetImg)
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        if (document.execCommand('copy')) {
          setStatus('图片已复制到剪贴板')
          return true
        }
      } catch { /* manual copy hint */ }
      setStatus('已选中图片，可按 Ctrl+C 复制，或点「保存图片」保存', 'info')
      return false
    }
    setStatus('当前环境不支持直接复制图片，请保存图片后使用', 'error')
    return false
  }

  async function convertToPng(blob) {
    const url = createObjectUrl(blob, 'image/png')
    let img
    try {
      img = await loadImageElement(url)
    } finally {
      revokeObjectUrl(url)
    }
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    if (!canvas.width || !canvas.height || canvas.width > MAX_DIM || canvas.height > MAX_DIM) return null
    if (canvas.width * canvas.height > MAX_PIXELS) return null
    canvas.getContext('2d').drawImage(img, 0, 0)
    return await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'))
  }

  function setStagedImage(image) {
    const previous = stagedImage
    stagedImage = image
    if (previous?.objectUrl) revokeObjectUrl(previous.objectUrl)
    if (!image) {
      previewImg.removeAttribute('src')
      previewBox.hidden = true
      previewMeta.textContent = ''
    } else {
      if (!image.objectUrl) {
        image.objectUrl = createObjectUrl(new Blob([image.bytes], { type: image.type }), image.type)
      }
      previewImg.src = image.objectUrl
      previewMeta.textContent = `${image.type === 'image/jpeg' ? 'JPEG' : 'PNG'} · ${formatBytes(image.size)}`
      previewBox.hidden = false
    }
    updateDraftState()
  }

  async function handleImageBlob(blob, fileName) {
    if (!blob || closed) return
    let type = blob.type
    let working = blob
    if (!IMAGE_TYPES.has(type) && type.startsWith('image/')) {
      try { working = (await convertToPng(blob)) || blob; type = working.type } catch { type = blob.type }
    }
    if (!IMAGE_TYPES.has(type) || working.size > MAX_IMAGE_BYTES) {
      const fallback = type === 'image/jpeg' ? `image-${stamp()}.jpg` : `image-${stamp()}.png`
      const f = working instanceof File && IMAGE_TYPES.has(working.type)
        ? working
        : new File([working], safeFileName(fileName || fallback, fallback), { type: type || 'application/octet-stream' })
      handoffFiles([f])
      return
    }
    const bytes = new Uint8Array(await working.arrayBuffer())
    if (closed) return
    const probeUrl = createObjectUrl(new Blob([bytes], { type }), type)
    try {
      const infoImg = await loadImageElement(probeUrl)
      if (infoImg.naturalWidth > MAX_DIM || infoImg.naturalHeight > MAX_DIM ||
          infoImg.naturalWidth * infoImg.naturalHeight > MAX_PIXELS) {
        revokeObjectUrl(probeUrl)
        handoffFiles([new File([working], safeFileName(fileName || `image-${stamp()}.png`, `image-${stamp()}.png`), { type })])
        return
      }
    } catch {
      revokeObjectUrl(probeUrl)
      setStatus('无法识别该图片，请重试', 'error')
      return
    }
    revokeObjectUrl(probeUrl)
    if (closed) return
    setStagedImage({
      type,
      size: bytes.length,
      bytes,
      base64: bytesToBase64(bytes),
      name: safeFileName(fileName || `image-${stamp()}.${type === 'image/jpeg' ? 'jpg' : 'png'}`, `image-${stamp()}.png`),
    })
    if (tab !== 'compose') switchTab('compose')
    setStatus('图片已粘贴到预览区，可预览、复制或发送')
  }

  function insertTextAtCursor(text) {
    if (!text) return
    const bytes = utf8Bytes(text)
    if (bytes.length > MAX_TEXT_BYTES) {
      // Oversized text cannot be sent via clipPut; keep it out of the draft and explain.
      setStatus('文字超过 64 KB 上限，请分段粘贴后发送', 'error')
      return
    }
    const start = textarea.selectionStart ?? textarea.value.length
    const end = textarea.selectionEnd ?? textarea.value.length
    textarea.setRangeText(text, start, end, 'end')
    updateDraftState()
    if (tab !== 'compose') switchTab('compose')
    setStatus('文字已粘贴到输入区')
  }

  function handoffFiles(fileList) {
    if (closed) return
    const files = Array.from(fileList || []).filter((f) => f && typeof f.size === 'number')
    if (!files.length) return
    const initial = files.map((f, index) => ({
      path: safeFileName(f.name, `file-${stamp()}-${index + 1}`),
      size: f.size,
      file: f,
    }))
    // Close clipboard completely (and run onClose) BEFORE opening the send dialog.
    close()
    if (!sendFiles) {
      safeNotify('当前环境不支持文件发送', 'error')
      return
    }
    try {
      sendFiles({ initial })
    } catch {
      safeNotify('无法打开发送窗口', 'error')
    }
  }

  async function handleClipboardTransfer(dt) {
    if (!dt || closed) return
    const files = []
    const itemsList = Array.from(dt.items || [])
    for (const item of itemsList) {
      if (item.kind === 'file') {
        const f = item.getAsFile?.() || null
        if (f) files.push(f)
      }
    }
    if (!files.length && dt.files?.length) files.push(...Array.from(dt.files))

    if (files.length) {
      const directSend = []
      for (const f of files) {
        const isImage = (f.type || '').startsWith('image/')
        if (!isImage || f.size > MAX_IMAGE_BYTES) {
          directSend.push(f)
        } else {
          await handleImageBlob(f, f.name)
        }
      }
      if (directSend.length) handoffFiles(directSend)
      return
    }
    const text = dt.getData('text/plain') || dt.getData('text') || ''
    if (text) insertTextAtCursor(text)
  }

  async function pasteFromButton() {
    if (closed) return
    if (navigator.clipboard && typeof navigator.clipboard.read === 'function') {
      try {
        const clipboardItems = await navigator.clipboard.read()
        if (closed) return
        for (const ci of Array.from(clipboardItems || [])) {
          const types = Array.from(ci.types || [])
          const imgType = types.find((t) => IMAGE_TYPES.has(t)) || types.find((t) => t.startsWith('image/'))
          if (imgType) {
            const blob = await ci.getType(imgType)
            await handleImageBlob(blob, '')
            return
          }
        }
        for (const ci of Array.from(clipboardItems || [])) {
          const types = Array.from(ci.types || [])
          if (types.includes('text/plain')) {
            const blob = await ci.getType('text/plain')
            insertTextAtCursor(await blob.text())
            return
          }
        }
        setStatus('剪贴板中没有可接收的文字或图片')
        return
      } catch {
        // Fall back to manual Ctrl+V hint below (never prompt in a loop).
      }
    } else if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
      try {
        const text = await navigator.clipboard.readText()
        if (closed) return
        if (text) {
          insertTextAtCursor(text)
          return
        }
      } catch { /* fall through to Ctrl+V hint */ }
    }
    textarea.focus({ preventScroll: true })
    setStatus('请在此按 Ctrl+V 粘贴（当前环境不支持直接读取剪贴板）')
  }

  async function copyDraft() {
    const text = textarea.value
    if (!text) {
      setStatus('输入区没有文字可复制')
      return
    }
    if (await writeTextClipboard(text)) {
      setStatus('已复制到剪贴板')
      return
    }
    selectTextarea(textarea)
    let copied = false
    try { copied = document.execCommand('copy') } catch { copied = false }
    setStatus(copied ? '已复制到剪贴板' : '已选中文字，请按 Ctrl+C 复制')
  }

  async function copyStagedImage() {
    if (!stagedImage) return
    await copyImageBlob(new Blob([stagedImage.bytes], { type: stagedImage.type }), stagedImage.type)
  }

  async function submitDraft() {
    if (closed || putting) return
    if (!call) {
      setStatus('当前环境无法发送', 'error')
      return
    }
    let type
    let body
    let size
    if (stagedImage) {
      type = stagedImage.type
      body = stagedImage.base64
      size = stagedImage.size
      if (size > MAX_IMAGE_BYTES) {
        const f = new File([new Blob([stagedImage.bytes], { type })], stagedImage.name, { type })
        handoffFiles([f])
        return
      }
    } else {
      const text = textarea.value
      if (!text) {
        setStatus('请先输入文字或粘贴图片', 'error')
        return
      }
      if (text.includes('\0')) {
        setStatus('文字包含不支持的空字符，请检查后重试', 'error')
        return
      }
      const encoded = utf8Bytes(text)
      if (encoded.length > MAX_TEXT_BYTES) {
        setStatus('文字超过 64 KB 上限，请分段发送', 'error')
        return
      }
      type = 'text'
      body = bytesToBase64(encoded)
      size = encoded.length
    }
    const to = selectedTo || targetSelect.value || ''
    if (!to) {
      updateTargetGuide()
      setStatus('请先在「发送到」明确选择接收设备', 'error')
      return
    }
    const sentText = type === 'text' ? textarea.value : null
    const sentImage = type === 'text' ? null : stagedImage
    putting = true
    putBtn.disabled = true
    pasteBtn.disabled = true
    try {
      const res = await call({ op: 'clipPut', to, type, body })
      if (closed) return
      if (res && res.ok === false) throw new Error('rejected')
      if (sentImage && stagedImage === sentImage) setStagedImage(null)
      if (sentText !== null && textarea.value === sentText) {
        textarea.value = ''
        updateDraftState()
      }
      setStatus('已发送', 'good')
      safeNotify(type === 'text' ? '剪贴板文字已发送' : '剪贴板图片已发送')
    } catch {
      if (!closed) setStatus('发送失败，请检查目标设备权限或网络后重试', 'error')
    } finally {
      putting = false
      if (!closed) {
        putBtn.disabled = false
        pasteBtn.disabled = false
      }
    }
  }

  function onPaste(event) {
    if (closed) return
    const dt = event.clipboardData
    if (!dt) return
    event.preventDefault()
    void handleClipboardTransfer(dt)
  }

  function onDragOver(event) {
    if (closed || !event.dataTransfer) return
    if (Array.from(event.dataTransfer.types || []).includes('Files')) {
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    }
  }

  function onDrop(event) {
    if (closed || !event.dataTransfer) return
    const files = Array.from(event.dataTransfer.files || [])
    if (!files.length) return
    event.preventDefault()
    void (async () => {
      const directSend = []
      for (const f of files) {
        if ((f.type || '').startsWith('image/') && f.size <= MAX_IMAGE_BYTES) {
          await handleImageBlob(f, f.name)
        } else {
          directSend.push(f)
        }
      }
      if (directSend.length) handoffFiles(directSend)
    })()
  }

  function onCancel(event) {
    event.preventDefault()
    close()
  }

  function onBackdropClick(event) {
    if (event.target !== dlg) return
    const r = dlg.getBoundingClientRect()
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) {
      close()
    }
  }

  dlg.addEventListener('paste', onPaste)
  dlg.addEventListener('dragover', onDragOver)
  dlg.addEventListener('drop', onDrop)
  dlg.addEventListener('cancel', onCancel)
  dlg.addEventListener('click', onBackdropClick)
  dlg.addEventListener('close', () => {
    if (!closed) cleanup()
  })

  function cleanup() {
    if (closed) return
    closed = true
    activeClose = activeClose === close ? null : activeClose
    if (noticeTimer) clearTimeout(noticeTimer)
    clearInterval(refreshTimer)
    clearInterval(expiryTimer)
    dlg.removeEventListener('paste', onPaste)
    dlg.removeEventListener('dragover', onDragOver)
    dlg.removeEventListener('drop', onDrop)
    dlg.removeEventListener('cancel', onCancel)
    dlg.removeEventListener('click', onBackdropClick)
    textarea.value = ''
    pendingGets.clear()
    cardMap.clear()
    idEpoch.clear()
    for (const id of Array.from(knownBodies.keys())) dropEntryBody(id)
    knownBodies.clear()
    if (stagedImage?.objectUrl) revokeObjectUrl(stagedImage.objectUrl)
    stagedImage = null
    for (const url of Array.from(ownedObjectUrls)) revokeObjectUrl(url)
    items = []
    previewImg.removeAttribute('src')
    for (const helper of Array.from(dlg.querySelectorAll('.id-clip-copy-helper-wrap'))) helper.remove()
    listBox.replaceChildren()
    statusLine.textContent = ''
    try { if (dlg.open) dlg.close() } catch { /* ignore */ }
    if (dlg.isConnected) dlg.remove()
    if (lastFocus && lastFocus.isConnected && typeof lastFocus.focus === 'function') {
      try { lastFocus.focus({ preventScroll: true }) } catch { /* ignore */ }
    }
    if (!notifiedClose) {
      notifiedClose = true
      try { onClose?.() } catch { /* host callback must not break cleanup */ }
    }
  }

  function close() {
    cleanup()
  }

  const refreshTimer = setInterval(() => {
    if (closed) return
    if (tab === 'inbox' && !listLoading && document.visibilityState !== 'hidden') void loadList()
  }, REFRESH_MS)
  // Local expiry sweep runs independently of clipList connectivity/tab and of
  // clipboard content, using only the expires headers already received.
  const expiryTimer = setInterval(sweepExpired, 1000)

  activeClose = close
  updateDraftState()
  ;(document.body || document.documentElement).append(dlg)
  try {
    dlg.showModal()
  } catch {
    dlg.setAttribute('open', '')
  }
  textarea.focus({ preventScroll: true })
  void loadList()
  return close
}
