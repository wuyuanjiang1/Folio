// Durable send journal for Folio sender.
// Per-account IndexedDB store, per-task transactions, WebCrypto AES-GCM when
// crypto.subtle is available (falls back to unencrypted IndexedDB records on
// plain HTTP without subtle). Never touches `document` at module init.
//
// File contents for browser (Blob/File) tasks are snapshotted ONCE at enqueue
// into immutable 4 MiB parts in a separate `blobs` store. Parts never reference
// the original disk path or File handle, are written only once, and are only
// read on demand (one part at a time) when uploading.

export const SNAPSHOT_PART_BYTES = 4 * 1024 * 1024

const DB_PREFIX = 'folio-send-journal-v1-'
const STORE = 'tasks'
const BLOB_STORE = 'blobs'
const DB_VERSION = 3
const EXPIRES_INDEX = 'by-expires'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function toHex(u8) {
  let s = ''
  for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).padStart(2, '0')
  return s
}

function u8Concat(parts) {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) { out.set(p, off); off += p.length }
  return out
}

function bytesToB64(u8) {
  let bin = ''
  for (let i = 0; i < u8.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + 0x8000, u8.length)))
  }
  return btoa(bin)
}

function b64ToBytes(b64) {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function isQuotaError(err) {
  if (!err) return false
  const name = String(err.name || '')
  const code = Number(err.code)
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 || code === 1014 || /quotaexceeded|quota exceeded|配额不足|空间不足|磁盘已满|存储空间/i.test(String(err.message || ''))
}

export function isValidJournalKey(value) {
  return typeof value === 'string' && value.trim().length > 0 &&
    value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value)
}

function subtleAvailable() {
  const s = globalThis.crypto?.subtle
  return Boolean(s && typeof s.importKey === 'function' &&
    typeof s.encrypt === 'function' && typeof s.decrypt === 'function' &&
    typeof s.digest === 'function')
}

async function deriveScopeAndKey(journalKey, namespace) {
  if (!isValidJournalKey(journalKey)) throw new Error('journalKey 无效')
  const rawKey = encoder.encode(journalKey.trim())
  const ns = String(namespace || 'default')
  const info = `folio-send-journal-v1:${ns}`
  if (subtleAvailable()) {
    const hkdfKey = await crypto.subtle.importKey('raw', rawKey, 'HKDF', false, ['deriveBits', 'deriveKey'])
    const salt = await crypto.subtle.digest('SHA-256', encoder.encode(`${info}:salt`))
    const scopeBits = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('scope') },
      hkdfKey, 256,
    )
    const aesKey = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('aes-gcm') },
      hkdfKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
    )
    return { namespace: ns, scope: `v1:${toHex(new Uint8Array(scopeBits))}`, key: aesKey, encrypted: true }
  }
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9, h3 = 0x01000193, h4 = 0x85ebca6b
  const mix = encoder.encode(`${info}:${journalKey.trim()}`)
  for (let i = 0; i < mix.length; i++) {
    const b = mix[i]
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0
    h3 = Math.imul(h3 ^ (b + i), 0x7feb352d) >>> 0
    h4 = Math.imul(h4 ^ (b + i), 0x85ebca6b ^ 0x12345678) >>> 0
  }
  const buf = new Uint8Array(16)
  const dv = new DataView(buf.buffer)
  dv.setUint32(0, h1, true); dv.setUint32(4, h2, true)
  dv.setUint32(8, h3, true); dv.setUint32(12, h4, true)
  return { namespace: ns, scope: `plain:${toHex(buf)}`, key: null, encrypted: false }
}

async function sealValue(scopeInfo, aadString, record) {
  if (!scopeInfo.encrypted || !scopeInfo.key) {
    return { enc: false, data: record }
  }
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const aad = encoder.encode(`${scopeInfo.scope}|${aadString}`)
  const plain = encoder.encode(JSON.stringify(record))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, scopeInfo.key, plain))
  return { enc: true, data: bytesToB64(u8Concat([iv, ct])) }
}

async function openValue(scopeInfo, aadString, row) {
  if (!row || typeof row !== 'object' || !row.box || typeof row.box !== 'object') return null
  const box = row.box
  if (!box.enc) {
    if (scopeInfo.encrypted) return null
    return box.data && typeof box.data === 'object' ? { ...box.data } : null
  }
  if (!scopeInfo.encrypted || !scopeInfo.key) return null
  try {
    const raw = b64ToBytes(box.data)
    if (raw.length < 29) return null
    const iv = raw.subarray(0, 12)
    const ct = raw.subarray(12)
    const aad = encoder.encode(`${scopeInfo.scope}|${aadString}`)
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, scopeInfo.key, ct)
    return JSON.parse(decoder.decode(plain))
  } catch {
    return null
  }
}

async function sealPart(scopeInfo, key, u8) {
  if (!scopeInfo.encrypted || !scopeInfo.key) return { enc: false, bytes: u8 }
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const aad = encoder.encode(`${scopeInfo.scope}|part|${key}`)
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, scopeInfo.key, u8))
  return { enc: true, iv, bytes: ct }
}

async function openPart(scopeInfo, key, row) {
  if (!row) return null
  if (!row.enc) {
    if (scopeInfo.encrypted || !(row.bytes instanceof Uint8Array)) return null
    return row.bytes
  }
  if (!scopeInfo.encrypted || !scopeInfo.key || !(row.bytes instanceof Uint8Array)) return null
  try {
    const aad = encoder.encode(`${scopeInfo.scope}|part|${key}`)
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row.iv, additionalData: aad }, scopeInfo.key, row.bytes)
    return new Uint8Array(plain)
  } catch {
    return null
  }
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error || new Error('IndexedDB 请求失败'))
  })
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error || Object.assign(new Error('IndexedDB 事务中止'), { aborted: true }))
  })
}

function blobKey(taskId, entryIndex, partIndex) {
  return `${taskId}:${entryIndex}:${partIndex}`
}

function blobPrefix(taskId) {
  return `${taskId}:`
}

export function partKeyRange(taskId) {
  const prefix = blobPrefix(taskId)
  return IDBKeyRange.bound(prefix, prefix + '\uffff')
}


// A browser login gets a fresh queue key. After a crash the old key may
// never return. Reap only expired keys, without opening payloads or needing
// an identity from an earlier login. Never run this on an idle timer.
let checkedOtherJournals = false
async function reapOtherJournals(currentName) {
  const idb = globalThis.indexedDB
  if (checkedOtherJournals || typeof idb?.databases !== 'function') return
  checkedOtherJournals = true
  const end = IDBKeyRange.bound(1, Date.now())
  const all = await idb.databases()
  for (const {name, version} of all) {
    if (typeof name !== 'string' || name === currentName || version !== DB_VERSION ||
        !name.startsWith(DB_PREFIX) || !/^(v1:[a-f0-9]{64}|plain:[a-f0-9]{32})$/.test(name.slice(DB_PREFIX.length))) continue
    let other
    try {
      const req = idb.open(name)
      // A concurrent logout may have removed this DB after databases().
      // Aborting creation also prevents empty out-of-date databases.
      req.onupgradeneeded = () => req.transaction.abort()
      other = await reqToPromise(req)
      other.onversionchange = () => other.close()
      if (other.version !== DB_VERSION || !other.objectStoreNames.contains(STORE) ||
          !other.objectStoreNames.contains(BLOB_STORE)) continue
      const tx = other.transaction([STORE, BLOB_STORE], 'readwrite')
      const done = txDone(tx)
      for (const table of [STORE, BLOB_STORE]) {
        const store = tx.objectStore(table)
        if (!store.indexNames.contains(EXPIRES_INDEX)) continue
        const cursor = store.index(EXPIRES_INDEX).openKeyCursor(end)
        cursor.onsuccess = () => {
          if (!cursor.result) return
          store.delete(cursor.result.primaryKey)
          cursor.result.continue()
        }
      }
      await done
    } catch { /* Other sessions cannot prevent startup of this one. */ }
    finally { other?.close() }
  }
}

function openDatabase(name) {
  return new Promise((resolve, reject) => {
    const idb = globalThis.indexedDB
    if (!idb) { reject(new Error('当前环境不支持 IndexedDB')); return }
    let req
    try { req = idb.open(name, DB_VERSION) } catch (e) { reject(e); return }
    req.onupgradeneeded = () => {
      const db = req.result
      const tx = req.transaction
      const taskStore = db.objectStoreNames.contains(STORE) ? tx.objectStore(STORE) : db.createObjectStore(STORE, { keyPath: 'id' })
      const blobStore = db.objectStoreNames.contains(BLOB_STORE) ? tx.objectStore(BLOB_STORE) : db.createObjectStore(BLOB_STORE, { keyPath: 'key' })
      if (!taskStore.indexNames.contains(EXPIRES_INDEX)) taskStore.createIndex(EXPIRES_INDEX, 'expiresAt', { unique: false })
      if (!blobStore.indexNames.contains(EXPIRES_INDEX)) blobStore.createIndex(EXPIRES_INDEX, 'expiresAt', { unique: false })
    }
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => { try { db.close() } catch { /* ignore */ } }
      resolve(db)
    }
    req.onerror = () => reject(req.error || new Error('无法打开 IndexedDB'))
  })
}

export function createSendJournal({ journalKey, namespace = 'default' } = {}) {
  let db = null
  let scopeInfo = null
  let closed = false
  let degraded = false
  let quotaNotified = false
  let lastError = ''

  const ready = (async () => {
    scopeInfo = await deriveScopeAndKey(journalKey, namespace)
    db = await openDatabase(DB_PREFIX + scopeInfo.scope)
    void reapOtherJournals(db.name).catch(() => {})
    return true
  })().catch((err) => {
    degraded = true
    lastError = String(err?.message || err || '本地持久化不可用')
    throw err
  })
  ready.catch(() => {})

  async function ensureOpen() {
    if (closed) throw new Error('日志存储已关闭')
    await ready
    if (closed) throw new Error('日志存储已关闭')
    return db
  }

  // Metadata-only save (never touches blob snapshot parts).
  async function putTask(record, { mode = 'merge', expectedRev = null } = {}) {
    if (degraded) return { ok: false, degraded: true, reason: lastError || '持久化已降级' }
    if (closed) return { ok: false, degraded: true, reason: '已关闭' }
    const rec = JSON.parse(JSON.stringify(record))
    const savedAt = Date.now()
    const createdMs = typeof rec.created === 'string' ? Date.parse(rec.created) : Number(rec.created)
    const created = Number.isFinite(createdMs) ? createdMs : savedAt
    rec.created = new Date(created).toISOString()
    rec.savedAt = savedAt
    rec.expiresAt = created + 7 * 24 * 3600 * 1000
    const rev = Number.isSafeInteger(rec.rev) ? rec.rev : 0
    const box = await sealValue(scopeInfo, `task|${rec.id}`, rec)
    // IndexedDB serializes read/write transactions on this store across
    // tabs. The revision check and write share a transaction. Encryption
    // finishes first so no WebCrypto await can auto-commit the transaction.
    try {
      const handle = await ensureOpen()
      const tx = handle.transaction(STORE, 'readwrite')
      const done = txDone(tx)
      const os = tx.objectStore(STORE)
      const existing = await reqToPromise(os.get(rec.id))
      if (!existing && mode === 'update') {
        tx.abort()
        await done.catch(() => {})
        return { ok: false, missing: true }
      }
      if (existing) {
        if (mode === 'insert' || (expectedRev !== null && existing.rev !== expectedRev) || existing.rev > rev) {
          tx.abort()
          await done.catch(() => {})
          return { ok: false, existed: mode === 'insert', stale: mode !== 'insert' }
        }
      }
      const row = {
        id: rec.id,
        rev,
        expiresAt: rec.expiresAt,
        updatedAt: savedAt,
        ownerId: existing?.ownerId || '',
        leaseUntil: existing?.leaseUntil || 0,
        box,
      }
      os.put(row)
      await done
      return { ok: true, rev }
    } catch (err) {
      if (isQuotaError(err)) {
        lastError = '本地存储配额不足，未交接任务仅在当前会话保留，刷新后可能丢失'
        quotaNotified = true
        return { ok: false, quota: true, degraded: true, reason: lastError }
      }
      return { ok: false, degraded: false, reason: String(err?.message || err || '保存失败') }
    }
  }

  // Write one immutable snapshot part (called ONCE per part at enqueue).
  async function putBlobPart(taskId, entryIndex, partIndex, u8, expiresAt = Date.now() + 7 * 24 * 3600 * 1000) {
    if (degraded) return { ok: false, degraded: true, reason: lastError }
    if (closed) return { ok: false, degraded: true, reason: '已关闭' }
    const key = blobKey(taskId, entryIndex, partIndex)
    try {
      const box = await sealPart(scopeInfo, key, u8)
      const handle = await ensureOpen()
      const tx = handle.transaction(BLOB_STORE, 'readwrite')
      const done = txDone(tx)
      tx.objectStore(BLOB_STORE).put({ key, taskId, expiresAt, ...box })
      await done
      return { ok: true }
    } catch (err) {
      if (isQuotaError(err)) {
        lastError = '本地存储配额不足，未交接任务仅在当前会话保留，刷新后可能丢失'
        quotaNotified = true
        return { ok: false, quota: true, degraded: true, reason: lastError }
      }
      return { ok: false, degraded: false, reason: String(err?.message || err || '快照写入失败') }
    }
  }

  async function readBlobPart(taskId, entryIndex, partIndex) {
    if (closed) return null
    try {
      const key = blobKey(taskId, entryIndex, partIndex)
      const handle = await ensureOpen()
      const row = await reqToPromise(handle.transaction(BLOB_STORE, 'readonly').objectStore(BLOB_STORE).get(key))
      return await openPart(scopeInfo, key, row)
    } catch {
      return null
    }
  }

  async function deleteBlobParts(taskId) {
    try {
      const handle = await ensureOpen()
      const tx = handle.transaction(BLOB_STORE, 'readwrite')
      const done = txDone(tx)
      tx.objectStore(BLOB_STORE).delete(partKeyRange(taskId))
      await done
      return true
    } catch { return false }
  }

  async function getTaskRecord(id) {
    if (closed) return null
    const handle = await ensureOpen()
    const tx = handle.transaction(STORE, 'readonly')
    const row = await reqToPromise(tx.objectStore(STORE).get(id))
    if (!row || row.expiresAt <= Date.now()) return null
    const rec = await openValue(scopeInfo, `task|${id}`, row)
    if (!rec || rec.v !== 1) return null
    return { ...rec, rev: row.rev || 0, ownerId: row.ownerId || '', leaseUntil: row.leaseUntil || 0 }
  }

  async function listAll({ includeExpired = false } = {}) {
    if (closed) return []
    const handle = await ensureOpen()
    const tx = handle.transaction(STORE, 'readonly')
    const rows = await reqToPromise(tx.objectStore(STORE).getAll())
    const now = Date.now()
    const out = []
    for (const row of rows || []) {
      if (!row || !row.id) continue
      if (!includeExpired && row.expiresAt && row.expiresAt <= now) continue
      const rec = await openValue(scopeInfo, `task|${row.id}`, row)
      if (!rec || rec.v !== 1) continue
      out.push({ ...rec, rev: row.rev || 0, ownerId: row.ownerId || '', leaseUntil: row.leaseUntil || 0 })
    }
    out.sort((a, b) => Date.parse(a.created || 0) - Date.parse(b.created || 0))
    return out
  }

  // Purge ONLY expired keys via the `expiresAt` index on both stores (key cursor,
  // never deserializes large blob values). Single-task delete uses IDBObjectStore.delete(range).
  async function purgeExpired() {
    if (closed || !db) return []
    const now = Date.now()
    const range = IDBKeyRange.upperBound(now, true)
    const purged = []

    // 1) Find expired task ids via index key cursor (keys only).
    const expiredIds = await new Promise((resolve) => {
      try {
        const ids = []
        const tx = db.transaction(STORE, 'readonly')
        const req = tx.objectStore(STORE).index(EXPIRES_INDEX).openKeyCursor(range)
        req.onsuccess = () => {
          const cur = req.result
          if (cur) { ids.push(cur.primaryKey); cur.continue() }
        }
        tx.oncomplete = () => resolve(ids)
        tx.onabort = () => resolve(ids)
        tx.onerror = () => resolve(ids)
      } catch { resolve([]) }
    })

    // 2) Decrypt expired task metadata (small) to collect tickets for forget, then delete in per-task transaction.
    for (const id of expiredIds) {
      try {
        const row = await reqToPromise(db.transaction(STORE, 'readonly').objectStore(STORE).get(id))
        const rec = row ? await openValue(scopeInfo, `task|${id}`, row) : null
        if (rec) purged.push(rec)
      } catch { /* ignore */ }
      await deleteTask(id, null).catch(() => {})
    }

    // 3) Purge expired orphan blob parts (e.g. interrupted snapshot) using ONLY
    // the expiresAt index key cursor and delete(range) batches of contiguous keys.
    try {
      const blobKeys = await new Promise((resolve) => {
        const keys = []
        try {
          const tx = db.transaction(BLOB_STORE, 'readonly')
          const req = tx.objectStore(BLOB_STORE).index(EXPIRES_INDEX).openKeyCursor(range)
          req.onsuccess = () => { const cur = req.result; if (cur) { keys.push(cur.primaryKey); cur.continue() } }
          tx.oncomplete = () => resolve(keys)
          tx.onabort = () => resolve(keys)
          tx.onerror = () => resolve(keys)
        } catch { resolve(keys) }
      })
      for (let i = 0; i < blobKeys.length; i += 200) {
        const batch = blobKeys.slice(i, i + 200)
        const tx = db.transaction(BLOB_STORE, 'readwrite')
        const done = txDone(tx)
        for (const k of batch) tx.objectStore(BLOB_STORE).delete(k)
        await done.catch(() => {})
      }
    } catch { /* ignore */ }

    // Orphan parts left by an interrupted snapshot are NOT deleted here: another
    // tab may still be mid-snapshot. They expire automatically via the expiresAt
    // index (step 3 above) after 7 days.
    return purged
  }

  // Atomic per-task delete: removes both metadata row and snapshot parts in the
  // SAME transaction.
  async function deleteTask(id, expectedRev = null) {
    if (closed) return { ok: true, degraded: true }
    try {
      const handle = await ensureOpen()
      const tx = handle.transaction([STORE, BLOB_STORE], 'readwrite')
      const done = txDone(tx)
      const os = tx.objectStore(STORE)
      const existing = await reqToPromise(os.get(id))
      if (!existing) {
        tx.objectStore(BLOB_STORE).delete(partKeyRange(id))
        await done
        return { ok: true, missing: true }
      }
      if (expectedRev !== null && (existing.rev || 0) > expectedRev) {
        tx.abort()
        await done.catch(() => {})
        return { ok: false, kept: true }
      }
      os.delete(id)
      tx.objectStore(BLOB_STORE).delete(partKeyRange(id))
      await done
      return { ok: true }
    } catch { return { ok: false } }
  }

  // WebCrypto may outlive an IndexedDB transaction. Read and encrypt outside
  // the write transaction, then commit only if the same revision is current.
  // The holder persists the submission flag before making its final RPC.
  async function requestControl(id, action, { instanceId = '' } = {}) {
    if (closed || !['pause', 'cancel'].includes(action)) return { ok: false }
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const record = await getTaskRecord(id)
        if (!record) return { ok: false, missing: true }
        if (record.sealing || record.refsInFlight || record.sealed) return { ok: false, frozen: true }
        if (record.state === 'canceled' || (action === 'pause' && record.state === 'failed')) {
          return { ok: false, stale: true }
        }
        const rev = record.rev
        record.rev = rev + 1
        record.controlEpoch = (Number(record.controlEpoch) || 0) + 1
        record.controlAction = action
        record.controlBy = instanceId
        record.state = action === 'cancel' ? 'canceled' : 'paused'
        record.paused = action === 'pause'
        record.cancelRequested = action === 'cancel'
        record.message = ''
        delete record.ownerId
        delete record.leaseUntil
        const result = await putTask(record, { mode: 'update', expectedRev: rev })
        if (result.stale) continue
        return { ...result, controlEpoch: record.controlEpoch, record }
      }
    } catch { /* caller must not apply an uncommitted action locally */ }
    return { ok: false }
  }

  async function claimLease(id, instanceId, leaseMs = 30000) {
    if (closed || !db) return { ok: false }
    try {
      const handle = await ensureOpen()
      const tx = handle.transaction(STORE, 'readwrite')
      const done = txDone(tx)
      const os = tx.objectStore(STORE)
      const row = await reqToPromise(os.get(id))
      const now = Date.now()
      if (!row || (row.ownerId && row.ownerId !== instanceId && row.leaseUntil > now)) {
        tx.abort()
        await done.catch(() => {})
        return { ok: false }
      }
      row.ownerId = instanceId
      row.leaseUntil = now + leaseMs
      os.put(row)
      await done
      return { ok: true, leaseUntil: row.leaseUntil }
    } catch { return { ok: false } }
  }

  // Returns { ok, ownerId, leaseUntil, revoked:boolean, cancelled:boolean, deleted:boolean, controlEpoch, controlAction }
  async function checkAndRenewLease(id, instanceId, leaseMs = 30000) {
    if (closed || !db) return { ok: false, lost: true }
    try {
      const handle = await ensureOpen()
      const tx = handle.transaction(STORE, 'readwrite')
      const done = txDone(tx)
      const os = tx.objectStore(STORE)
      const row = await reqToPromise(os.get(id))
      if (!row) {
        tx.abort()
        await done.catch(() => {})
        return { ok: false, lost: true, deleted: true }
      }
      const now = Date.now()
      if (row.ownerId !== instanceId || (row.leaseUntil && row.leaseUntil <= now)) {
        tx.abort()
        await done.catch(() => {})
        return { ok: false, lost: true }
      }
      row.leaseUntil = now + leaseMs
      os.put(row)
      await done
      const rec = await openValue(scopeInfo, `task|${id}`, row)
      return {
        ok: true,
        ownerId: row.ownerId,
        leaseUntil: row.leaseUntil,
        controlEpoch: rec?.controlEpoch || 0,
        controlAction: rec?.controlAction || '',
        state: rec?.state || '',
      }
    } catch { return { ok: false } }
  }

  async function releaseLease(id, instanceId) {
    if (closed || !db) return
    try {
      const handle = await ensureOpen()
      const tx = handle.transaction(STORE, 'readwrite')
      const done = txDone(tx)
      const os = tx.objectStore(STORE)
      const row = await reqToPromise(os.get(id))
      if (row && row.ownerId === instanceId) {
        row.ownerId = ''
        row.leaseUntil = 0
        os.put(row)
      }
      await done
    } catch { /* ignore */ }
  }

  async function clearAll() {
    if (closed || !db) return { ok: true }
    try {
      const handle = await ensureOpen()
      const tx = handle.transaction([STORE, BLOB_STORE], 'readwrite')
      const done = txDone(tx)
      tx.objectStore(STORE).clear()
      tx.objectStore(BLOB_STORE).clear()
      await done
      return { ok: true }
    } catch { return { ok: false } }
  }

  function close() {
    if (closed) return
    closed = true
    try { db?.close() } catch { /* ignore */ }
  }

  return {
    ready,
    scope: () => scopeInfo?.scope || '',
    isEncrypted: () => Boolean(scopeInfo?.encrypted),
    isDegraded: () => degraded,
    getLastError: () => lastError,
    wasQuotaExceeded: () => quotaNotified,
    putTask,
    putBlobPart,
    readBlobPart,
    deleteBlobParts,
    getTaskRecord,
    listAll,
    purgeExpired,
    deleteTask,
    requestControl,
    claimLease,
    checkAndRenewLease,
    releaseLease,
    clearAll,
    close,
  }
}
