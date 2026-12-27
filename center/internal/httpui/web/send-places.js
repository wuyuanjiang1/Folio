// A destination hint can populate the picker during a center outage. It never
// authorizes an operation. The real sendStart/sendRefs still goes to the center.
// Browser state dies with its login. Desktop stores at most 12 confirmed paths,
// encrypted under a pairing-specific key. File selections never enter the cache.
const SLOT = 'folio.destinations.v1'
const TTL = 7 * 24 * 3600 * 1000
const LIMIT = 12

export function forgetDestinations() {
  try { localStorage.removeItem(SLOT) } catch { /* storage may be unavailable */ }
}

function disconnected(error) {
  const status = Number(error?.status ?? error?.statusCode)
  if (status && status < 500) return false
  return status === 503 || error?.code === 'unavailable' ||
    /无法连接文件索引|网络请求失败|暂时无法联系本机服务|failed to fetch|networkerror|load failed/i.test(String(error?.message ?? error))
}

function validPlace(p) {
  return p && typeof p.device === 'string' && /^[^/\\\x00-\x1f]{1,256}$/.test(p.device)
    && typeof p.name === 'string' && p.name.length > 0 && p.name.length <= 256
    && typeof p.path === 'string' && p.path.length <= 1024
    && (!p.path || p.path.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\\x00-\x1f]/.test(part)))
    && Number.isSafeInteger(p.at) && p.at <= Date.now() && p.at > Date.now() - TTL
}

function cachedListing(req, places) {
  if (!places.length) throw new Error('中心暂时离线。首次发送请先连接中心，确认收件位置。')
  const {device = '', path = '', offset = 0} = req
  const candidates = new Map()
  const prefix = path ? path + '/' : ''
  let writable = false, destinationTag, generation
  for (const p of places) {
    if (device && p.device !== device) continue
    if (device && p.path === path) {
      writable = true
      destinationTag = p.destinationTag
      generation = p.generation
      continue
    }
    if (device && !p.path.startsWith(prefix)) continue
    const next = device ? prefix + p.path.slice(prefix.length).split('/')[0] : ''
    const key = device ? next : p.device
    if (!candidates.has(key)) candidates.set(key, {
      device: p.device, name: p.name, label: p.name, path: next, dir: true, online: false, writable: false,
    })
    if (next === p.path) candidates.get(key).writable = true
  }
  if (device && !writable && !candidates.size) throw new Error('中心离线时只能选择最近确认过的收件位置。')
  return {device, path, items: [...candidates.values()].slice(offset, offset + 60),
    total: candidates.size, writable, destinationTag, generation, online: false, canTransfer: true, cached: true}
}

export function createSendPlaces(call, pairingKey) {
  const persistent = typeof pairingKey === 'string' && /^[a-f0-9]{64}$/.test(pairingKey) && !!globalThis.crypto?.subtle
  let places = []
  let key
  let disposed = false
  let revision = 0
  const ready = (async () => {
    if (!persistent) return
    try {
      const raw = Uint8Array.from(pairingKey.match(/../g), h => parseInt(h, 16))
      key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
      const record = localStorage.getItem(SLOT)
      if (!record || record.length > 128 * 1024) return
      const bytes = Uint8Array.from(atob(record), c => c.charCodeAt(0))
      const plain = await crypto.subtle.decrypt({name: 'AES-GCM', iv: bytes.slice(0, 12)}, key, bytes.slice(12))
      const saved = JSON.parse(new TextDecoder().decode(plain))
      if (!disposed && !revision && Array.isArray(saved)) places = saved.filter(validPlace).slice(0, LIMIT)
    } catch { /* No shared history across pairings, unsupported storage, or damaged records. */ }
  })()

  async function save() {
    const version = ++revision
    if (!persistent || disposed) return
    if (!places.length) { forgetDestinations(); return }
    if (!key) return
    try {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const encoded = new TextEncoder().encode(JSON.stringify(places))
      const data = new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, encoded))
      if (disposed || version !== revision) return
      let binary = String.fromCharCode(...iv)
      for (const b of data) binary += String.fromCharCode(b)
      localStorage.setItem(SLOT, btoa(binary))
    } catch { /* Use memory only when WebView persistence is unavailable. */ }
  }

  function revoke() {
    if (disposed) return
    places = []
    void save()
  }

  async function list(req, {confirm, name} = {}) {
    await ready
    if (disposed) throw new Error('会话已结束')
    let res
    try {
      res = await call(req)
    } catch (error) {
      if (!disposed && disconnected(error)) return cachedListing(req, places.filter(validPlace))
      if (error?.status === 403 || error?.status === 401 || /授权|权限|登录|无权|配对/.test(String(error?.message ?? error))) revoke()
      throw error
    }
    if (disposed) throw new Error('会话已结束')
    if (res?.canTransfer === false) revoke()
    if (res?.canTransfer !== true || !req.device || res.device !== req.device || res.path !== req.path) return res
    const p = {device: req.device, path: req.path, name, at: Date.now()}
    for (const k of ['destinationTag', 'generation']) {
      if (typeof res[k] === 'string' && /^[a-f0-9]{64}$/.test(res[k])) p[k] = res[k]
    }
    const remember = confirm && !req.offset && res.writable === true && validPlace(p)
    // A real deny always supersedes the cached path. Do not synthesize a
    // permission from a writable parent or a writable child.
    if (remember || res.writable === false) {
      const kept = places.filter(h => validPlace(h) && !(h.device === p.device && h.path === p.path))
      if (remember) kept.unshift(p)
      if (remember || kept.length !== places.length) {
        places = kept.slice(0, LIMIT)
        await save()
      }
    }
    return res
  }
  return {list, revoke, dispose() { disposed = true; places = []; key = null }}
}
