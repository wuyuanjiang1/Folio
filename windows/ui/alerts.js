// Shared transfer completion notifications for desktop and browser views.
// - Nothing asks for OS/browser permission until enable(true) (a user gesture).
// - With a valid 64-hex key, enabled preference + opaque dedup hashes persist per
//   key; reload restores enabled without prompting for permission again.
// - Anonymous/invalid key: memory-only, never reads or writes localStorage.
// - Notification copy never includes paths, file contents or clipboard data.

const STORE_PREFIX = 'folio.alerts.v1.'
const TOKEN_PREFIX = 'folio-al-'
const MAX_SEEN = 1000
const MAX_TOKENS = 256
const POLL_MS = 15000 // 10-20s low-cost background interval
const DEBOUNCE_MS = 800

// A compact deduplication key. It never serves as a credential.
function digest(text) {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

function slotFor(key) {
  return STORE_PREFIX + digest('slot:' + key)
}

function loadSeen(slot) {
  try {
    const raw = globalThis.localStorage?.getItem(slot)
    if (!raw || raw.length > 256 * 1024) return { ids: new Set(), ebase: false, lbase: false, on: false, sys: false }
    const parsed = JSON.parse(raw)
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.ids)) return { ids: new Set(), ebase: false, lbase: false, on: false, sys: false }
    const out = new Set()
    for (const item of parsed.ids) {
      if (typeof item === 'string' && /^[0-9a-f]{16}$/.test(item)) out.add(item)
      if (out.size >= MAX_SEEN) break
    }
    return { ids: out, ebase: parsed.eb === 1, lbase: parsed.lb === 1, on: parsed.on === 1, sys: parsed.sys === 1 }
  } catch {
    return { ids: new Set(), ebase: false, lbase: false, on: false, sys: false }
  }
}

function remember(list, value) {
  if (list.has(value)) return false
  list.add(value)
  if (list.size > MAX_SEEN) {
    const excess = list.size - MAX_SEEN
    let n = 0
    for (const old of list) {
      list.delete(old)
      if (++n >= excess) break
    }
  }
  return true
}

export function createAlerts({ call, invoke, listen, local, open, notify, key } = {}) {
  const keyHex = typeof key === 'string' && /^[a-f0-9]{64}$/i.test(key) ? key.toLowerCase() : ''
  const slot = keyHex ? slotFor(keyHex) : null
  const saved = slot ? loadSeen(slot) : { ids: new Set(), ebase: false, lbase: false, on: false, sys: false }
  const seen = saved.ids
  const tokens = new Map()
  const unlisteners = []

  let disposed = false
  const startupN = browserNotificationCtor()
  const startupBrowserGranted = startupN?.permission === 'granted'
  // Restore previously enabled preference synchronously so the UI reads enabled()
  // immediately. No permission prompt is ever issued on startup.
  let enabledFlag = saved.on
  let systemEverGranted = saved.sys
  let systemOk = saved.on && (saved.sys || startupBrowserGranted)
  let nativeOk = saved.on && saved.sys && typeof invoke === 'function'
  let browserOk = saved.on && startupBrowserGranted
  let eventsBaseline = saved.ebase
  let localBaseline = saved.lbase
  let pollTimer = null
  let debounceTimer = null
  let running = false
  let inFlight = null
  let queued = false
  let seq = 0
  let enabling = null
  let generation = 0

  function saveState() {
    if (!slot) return // anonymous / invalid key: memory only
    try {
      globalThis.localStorage?.setItem(slot, JSON.stringify({
        v: 1, on: enabledFlag ? 1 : 0, sys: systemEverGranted ? 1 : 0,
        eb: eventsBaseline ? 1 : 0, lb: localBaseline ? 1 : 0, ids: [...seen].slice(-MAX_SEEN),
      }))
    } catch { /* storage full or unavailable: memory dedup still applies */ }
  }

  function unref(timer) {
    timer?.unref?.()
    return timer
  }

  function trimTokens() {
    while (tokens.size > MAX_TOKENS) {
      const oldest = tokens.keys().next().value
      tokens.delete(oldest)
    }
  }

  function openTarget(target) {
    if (disposed || !enabledFlag || typeof open !== 'function') return
    try {
      Promise.resolve(open(target)).catch(() => {})
    } catch { /* navigation errors must not break notification callbacks */ }
  }

  function handleNativeClick(eventOrId) {
    if (disposed) return
    const id = typeof eventOrId === 'string' ? eventOrId : eventOrId?.payload
    if (typeof id !== 'string' || !id.startsWith(TOKEN_PREFIX)) return
    if (!tokens.has(id)) return
    const target = tokens.get(id)
    tokens.delete(id)
    openTarget(target)
  }

  function browserNotificationCtor() {
    const N = globalThis.Notification
    return typeof N === 'function' ? N : null
  }

  async function requestPermission() {
    nativeOk = false
    browserOk = false
    if (typeof invoke === 'function') {
      try { nativeOk = (await invoke('notification_permission', {})) === true } catch { nativeOk = false }
    }
    const N = browserNotificationCtor()
    if (!nativeOk && N) {
      try {
        if (N.permission === 'granted') browserOk = true
        else if (typeof N.requestPermission === 'function') {
          browserOk = (await N.requestPermission()) === 'granted' || N.permission === 'granted'
        }
      } catch { browserOk = false }
    }
    systemOk = nativeOk || browserOk
    if (systemOk) systemEverGranted = true
    return systemOk
  }

  async function emit(title, body, fallbackText, target) {
    if (disposed || !enabledFlag) return
    // A native notification can outlive the page. Its identifier must never
    // include even a prefix of the key used to protect this account's queue.
    const token = TOKEN_PREFIX + (++seq) + '-' + tokenSeed()
    tokens.set(token, target)
    trimTokens()

    let fallbackDone = false
    const doFallback = () => {
      if (fallbackDone || disposed || !enabledFlag) return
      fallbackDone = true
      tokens.delete(token)
      if (typeof notify === 'function') {
        try { notify(fallbackText, 'info', () => openTarget(target)) } catch {
          try { notify(fallbackText) } catch { /* ignore */ }
        }
      }
    }

    let shown = false
    if (nativeOk && typeof invoke === 'function') {
      try {
        shown = (await invoke('notify_transfer', { title, body, id: token })) !== false
      } catch { shown = false }
      if (!shown) {
        nativeOk = false
        systemOk = !!(nativeOk || browserOk)
      }
    }
    if (disposed || !enabledFlag) return
    if (!shown) {
      const N = browserNotificationCtor()
      if (N && (browserOk || N.permission === 'granted')) {
        try {
          const note = new N(title, { body, tag: token })
          // Asynchronous system delivery failure reported by the browser.
          note.onerror = () => { doFallback() }
          note.onclick = () => {
            try { globalThis.window?.focus?.() } catch { /* ignore */ }
            try { note.close?.() } catch { /* ignore */ }
            if (tokens.delete(token)) openTarget(target)
          }
          shown = true
          browserOk = true
        } catch { shown = false }
      }
    }
    if (!shown) doFallback()
  }

  function tokenSeed() {
    try {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
      return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
    } catch { return digest(String(Date.now()) + '/' + Math.random()) }
  }

  function isLocalDownload(task) {
    if (!task || typeof task !== 'object') return false
    if (typeof task.id !== 'string' || !task.id) return false
    if (task.state !== 'done') return false
    // sender.js upload tasks are merged into some local() adapters; skip them.
    if (task.delivery === true || task.id.startsWith('send-local-')) return false
    if (task.direction === 'upload' || task.direction === 'send') return false
    return true
  }

  async function performCheck() {
    const eventsP = typeof call === 'function'
      ? Promise.resolve().then(() => call({ op: 'events' })).catch(() => null)
      : Promise.resolve(null)
    const localP = typeof local === 'function'
      ? Promise.resolve().then(() => local({ op: 'tasks' })).catch(() => null)
      : Promise.resolve(null)
    const [evRes, taskRes] = await Promise.all([eventsP, localP])
    if (disposed || !enabledFlag) return

    // Tabs for one login share this slot. Refresh the in-memory set before
    // posting, so an event already handled in another tab remains silent.
    if (slot) for (const id of loadSeen(slot).ids) remember(seen, id)
    const jobs = []
    let changed = false

    const events = Array.isArray(evRes?.events) ? evRes.events : (Array.isArray(evRes) ? evRes : null)
    if (events) {
      const fresh = []
      const batch = new Set()
      const baselineNow = !eventsBaseline
      for (const ev of events) {
        if (!ev || (typeof ev.id !== 'string' && typeof ev.id !== 'number') || String(ev.id) === '') continue
        const hash = digest('e:' + String(ev.id))
        if (batch.has(hash)) continue
        batch.add(hash)
        if (!remember(seen, hash)) continue
        changed = true
        if (!baselineNow) fresh.push(ev)
      }
      eventsBaseline = true
      if (fresh.length > 3) {
        const summary = fresh.length + ' 项传输已完成'
        jobs.push(emit('传输完成', summary + '，点击查看传输中心。', summary, null))
      } else if (fresh.length) {
        fresh.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0))
        for (const ev of fresh) {
          const received = ev.received === true
          jobs.push(emit(
            received ? '收件完成' : '发送完成',
            received ? '新的文件已送达，点击定位查看。' : '文件已成功送达对方，点击定位查看。',
            received ? '收到新的文件送达，点击查看' : '文件已成功送达对方',
            ev,
          ))
        }
      }
    }

    const tasks = Array.isArray(taskRes?.tasks) ? taskRes.tasks : (Array.isArray(taskRes) ? taskRes : null)
    if (tasks) {
      const doneTasks = tasks.filter(isLocalDownload)
      if (!localBaseline) {
        for (const t of doneTasks) if (remember(seen, digest('t:' + t.id))) changed = true
        localBaseline = true
      } else {
        for (const t of doneTasks) {
          const hash = digest('t:' + t.id)
          if (!remember(seen, hash)) continue
          changed = true
          const dir = typeof t.folder === 'string' && t.folder ? t.folder : (typeof t.directory === 'string' && t.directory ? t.directory : '')
          jobs.push(emit(
            '下载完成', '本机下载已完成，点击查看传输进度。', '本机下载已完成',
            dir ? { path: dir, name: t.name, dir: true, local: true } : null,
          ))
        }
      }
    }

    if (changed) saveState()
    await Promise.all(jobs)
  }

  function runCheck() {
    if (disposed || !enabledFlag) return Promise.resolve()
    if (inFlight) {
      queued = true
      return inFlight
    }
    inFlight = (async () => {
      do {
        queued = false
        await performCheck()
      } while (queued && !disposed && enabledFlag)
    })().finally(() => { inFlight = null })
    return inFlight
  }

  function stopPolling() {
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null }
    if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null }
  }

  function onTasksChanged() {
    if (disposed || !enabledFlag) return
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = unref(setTimeout(() => {
      debounceTimer = null
      void runCheck()
    }, DEBOUNCE_MS))
  }

  function startRunning() {
    if (running || disposed || !enabledFlag) return
    running = true
    const target = globalThis.window || globalThis
    target?.addEventListener?.('folio-tasks-changed', onTasksChanged)
    pollTimer = unref(setInterval(() => { void runCheck() }, POLL_MS))
  }

  function stopRunning() {
    running = false
    stopPolling()
    const target = globalThis.window || globalThis
    target?.removeEventListener?.('folio-tasks-changed', onTasksChanged)
  }

  if (enabledFlag) {
    startRunning()
    // Restored preference: never request permission. Direct native sends use
    // the persisted granted state and fall back to in-app notify on failure.
    void runCheck()
  }

  // Listen for native toast clicks once per controller lifetime. Pure in-process
  // subscription: no polling and no permission prompts.
  if (typeof listen === 'function') {
    try {
      Promise.resolve(listen('folio-notice-click', handleNativeClick)).then(unlisten => {
        if (typeof unlisten !== 'function') return
        if (disposed) { try { unlisten() } catch { /* ignore */ } }
        else unlisteners.push(unlisten)
      }).catch(() => {})
    } catch { /* listen unsupported */ }
  }

  function enable(active) {
    const next = active === true
    if (disposed) return Promise.resolve(false)
    const gen = ++generation
    if (!next) {
      enabledFlag = false
      systemOk = false
      nativeOk = false
      browserOk = false
      stopRunning()
      tokens.clear()
      eventsBaseline = false
      localBaseline = false
      saveState() // persist opt-out so reload does not auto-enable
      return Promise.resolve(false)
    }
    if (enabledFlag && running) return Promise.resolve(true)
    if (enabling) return enabling

    enabling = (async () => {
      // enable(true) is invoked from a user gesture (toggle). On restored startup
      // where permission was already granted before, only verify existing grant
      // without popping a fresh browser prompt if denied.
      await requestPermission()
      if (disposed || gen !== generation) return false
      enabledFlag = true
      startRunning()
      saveState()
      await runCheck()
      return enabledFlag
    })().finally(() => { enabling = null })
    return enabling
  }

  function dispose() {
    if (disposed) return
    disposed = true
    generation++
    enabledFlag = false
    systemOk = false
    stopRunning()
    for (const fn of unlisteners.splice(0)) { try { fn() } catch { /* ignore */ } }
    tokens.clear()
  }

  return {
    enabled: () => enabledFlag,
    system: () => enabledFlag && systemOk,
    enable,
    check: () => runCheck(),
    dispose,
  }
}
