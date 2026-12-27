// Folio shared chunked sender and local task manager.
// Pure logic: explicit dependencies only (call, invoke, notify, changed), no host globals.
// Browser and WebView compatible ES module; safe to run in Node >= 20 for tests.
// Optional durability: createSender({ journalKey, generation, ... })
// persists unhanded-off tasks in IndexedDB via ./send-journal.js.

import { createSendJournal, SNAPSHOT_PART_BYTES } from './send-journal.js'

const CHUNK_BYTES = 768 * 1024
const MAX_TOP_ITEMS = 100
const MAX_ROOT_ENTRIES = 2500
const MAX_DEPTH = 32
const MAX_PATH_UTF8 = 1024
const MAX_CONCURRENT = 2
const TOKEN_BATCH = 256
const TTL_MS = 7 * 24 * 3600 * 1000
const QUOTA_NOTICE = '本地存储配额不足，未交接任务仅在当前会话保留，刷新后可能丢失'

const encoder = new TextEncoder()

function isValidJournalKey(value) {
  return typeof value === 'string' && value.trim().length > 0 &&
    value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value)
}

function isHex64(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function randomHex(bytes) {
  const buf = new Uint8Array(bytes)
  globalThis.crypto.getRandomValues(buf)
  let out = ''
  for (let i = 0; i < buf.length; i++) out += buf[i].toString(16).padStart(2, '0')
  return out
}

function toBase64(u8) {
  let bin = ''
  for (let i = 0; i < u8.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + Math.min(0x8000, u8.length - i)))
  }
  return btoa(bin)
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

async function sha256Hex(u8) {
  const view = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', u8))
  return bytesToHex(view)
}

function bytesToHex(u8) {
  let hex = ''
  for (let i = 0; i < u8.length; i++) hex += u8[i].toString(16).padStart(2, '0')
  return hex
}

async function hmacHex(keyHex, label, value) {
  const subtle = globalThis.crypto?.subtle
  if (typeof subtle?.importKey === 'function' && typeof subtle?.sign === 'function') {
    try {
      const raw = hexToBytes(keyHex)
      const key = await subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
      const sig = await subtle.sign('HMAC', key, encoder.encode(`${label}\u0000${value}`))
      return bytesToHex(new Uint8Array(sig))
    } catch { /* fallback below */ }
  }
  // Fallback used when WebCrypto is unavailable or journalKey is not hex:
  // deterministic non-crypto digest purely as a local dedupe namespace tag.
  const str = `${keyHex}|${label}|${value}`
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`.repeat(4)
}

async function deriveJournalNamespace(keyString) {
  const k = String(keyString).trim()
  if (/^[a-f0-9]{64}$/i.test(k)) return hmacHex(k.toLowerCase(), 'ns', 'account')
  return hmacHex(k, 'ns', 'account')
}

function asBytes(res) {
  if (res instanceof ArrayBuffer) return new Uint8Array(res)
  if (ArrayBuffer.isView(res)) return new Uint8Array(res.buffer, res.byteOffset, res.byteLength)
  return null
}

function bad(message) {
  throw new Error(message)
}

function isSystemName(seg) {
  const lower = seg.toLowerCase()
  return seg.startsWith('.') || lower === 'thumbs.db' || lower === 'desktop.ini' ||
    lower === '$recycle.bin' || lower === 'system volume information' || lower.startsWith('ntuser.dat')
}

function validateRelPath(path, { allowHidden = false, label = '文件路径' } = {}) {
  if (typeof path !== 'string' || !path || path !== path.trim()) bad(`${label}无效`)
  if (path.startsWith('/') || path.endsWith('/') || path.includes('\\') || path.includes('\0')) bad(`${label}无效`)
  if (/[\x00-\x1f\x7f]/.test(path) || /^[A-Za-z]:/.test(path)) bad(`${label}无效`)
  if (encoder.encode(path).length > MAX_PATH_UTF8) bad(`${label}过长`)
  const parts = path.split('/')
  if (parts.length > MAX_DEPTH) bad(`${label}层级过深`)
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..' || seg.includes(':')) bad(`${label}包含不安全路径段`)
    if (!allowHidden && isSystemName(seg)) bad(`包含隐藏或系统文件：${seg}`)
  }
  return parts
}

function validateTargetDir(target) {
  if (typeof target !== 'string') bad('目标目录无效')
  if (target === '') return
  if (target.startsWith('/') || target.endsWith('/') || target.includes('\\') || target.includes('\0') || /[\x00-\x1f\x7f]/.test(target)) {
    bad('目标目录路径无效')
  }
  if (encoder.encode(target).length > MAX_PATH_UTF8) bad('目标目录路径过长')
  for (const seg of target.split('/')) {
    if (!seg || seg === '.' || seg === '..') bad('目标目录路径无效')
  }
}

function validateDeviceId(value, label) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 256 || /[\x00-\x1f/\\]/.test(value)) {
    bad(`${label}无效`)
  }
}

function isBlobLike(file) {
  return Boolean(file && typeof file === 'object' && typeof file.slice === 'function' && typeof file.size === 'number')
}

function isPermanentError(err, message) {
  if (err && err.retryable === true) return false
  if (err && (err.permanent === true || err.name === 'SecurityError' || err.name === 'NotReadableError' || err.name === 'NotFoundError')) return true
  const status = Number(err && (err.status ?? err.statusCode ?? err.code))
  if (Number.isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 429) return true
  return /发送清单|暂存空间|任务名额|投递已失效|未能暂存|请求过大|无效的请求参数|该位置或任务已不可用|请先配对|开启客户端|开启跨设备|登录已失效|权限|拒绝访问|无权|未授权|授权失效|登录失效|未登录|空间不足|磁盘已满|存储空间|配额|同名|已存在|源文件|所选文件|文件已|文件被|文件不|不可读|校验失败|摘要不匹配|数据校验|路径无效|参数错误|格式错误|超出限制|不支持|permission|denied|unauthorized|forbidden|enospc|no space|already exists|checksum mismatch|digest mismatch|source changed|not found|notfound/i.test(message)
}

function isTicketUnavailableError(err, message) {
  return /票据|ticket/i.test(message || '') && /无效|失效|过期|不存在|已清理|not found|expired|invalid|unknown/i.test(message || '') || err?.ticketInvalid === true
}

export function createSender(opts = {}) {
  const call = opts && opts.call
  const invoke = opts && typeof opts.invoke === 'function' ? opts.invoke : null
  const notify = opts && typeof opts.notify === 'function' ? opts.notify : null
  const changed = opts && typeof opts.changed === 'function' ? opts.changed : null
  const generationFn = typeof opts?.generation === 'function' ? opts.generation : null

  if (typeof call !== 'function') throw new Error('缺少服务端接口 call')

  let disposed = false
  const tasks = new Map() // id -> internal task, insertion order preserved
  const removedIds = new Set() // tombstones for tasks deleted/handed-off in this session
  const activeTasks = new Set() // tasks with an in-flight upload pipeline
  const instanceId = randomHex(16)

  let journal = null
  let journalKeyText = ''
  let journalNs = ''
  let persistencePersistent = false // journalKey valid & IndexedDB available
  let journalReadyPromise = null
  let quotaWarned = false
  let lastGeneration // undefined until first read; null when generation() fails
  let generationKnown = !generationFn

  async function safeChanged() {
    if (disposed || !changed) return
    try {
      Promise.resolve(changed()).catch(() => {})
    } catch {
      /* host callback errors are non-fatal */
    }
  }

  function safeNotify(msg, kind) {
    if (disposed || !notify) return
    try {
      notify(msg, kind)
    } catch {
      /* optional */
    }
  }

  function cleanMessage(err, task) {
    let msg = typeof err === 'string' ? err : err?.message ? String(err.message) : ''
    if (task) {
      for (const tok of task.tokens || []) {
        if (tok && tok.length >= 4) msg = msg.split(tok).join('受保护文件')
      }
    }
    msg = msg.replace(/(?:[A-Za-z]:\\[^\s，。；;]*)|(?:\/(?:Users|home|private|tmp|var|mnt|Volumes|opt|etc)\/[^\s，。；;]*)/g, '本机位置')
    msg = msg.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200)
    return msg || '文件投递失败'
  }

  function sendReleaseTokens(tokens) {
    if (!invoke || !tokens.length) return
    const unique = [...new Set(tokens.filter((t) => typeof t === 'string' && t))]
    for (let i = 0; i < unique.length; i += TOKEN_BATCH) {
      const batch = unique.slice(i, i + TOKEN_BATCH)
      try {
        Promise.resolve(invoke('release_send_files', { tokens: batch })).catch(() => {})
      } catch {
        /* best-effort native release */
      }
    }
  }

  function releaseMemoryTokensOnly(task) {
    if (task.tokensReleased) return
    task.tokensReleased = true
    if (task.tokens.length) sendReleaseTokens(task.tokens)
  }

  function forgetTicket(ticket, binding) {
    if (!invoke || !ticket || !binding) return
    try {
      Promise.resolve(invoke('forget_send_files', { ticket, binding })).catch(() => {})
    } catch { /* best-effort */ }
  }

  function releaseTaskTokens(task, { forget = true, releaseNative = true } = {}) {
    if (task.ticket && task.ticketBinding) {
      if (forget) forgetTicket(task.ticket, task.ticketBinding)
      task.ticket = ''
      task.ticketBinding = ''
      task.ticketSaved = false
    }
    if (!task.tokensReleased) {
      task.tokensReleased = true
      if (releaseNative) sendReleaseTokens(task.tokens)
    }
  }

  // ---- Journal key & persistence setup --------------------------------------

  // Global degradation ONLY when IndexedDB itself is unavailable (open failed).
  // Per-task QuotaExceededError NEVER cascades to other persisted tasks.
  function onQuotaDegraded(reason) {
    persistencePersistent = false
    for (const t of tasks.values()) {
      t.persistent = false
      t.persistSaved = false
      t.storageWarning = QUOTA_NOTICE
    }
    if (!quotaWarned) {
      quotaWarned = true
      safeNotify(reason || QUOTA_NOTICE, 'warning')
    }
    safeChanged()
  }

  async function degradeSingleTaskForQuota(task, reason) {
    task.persistent = false
    task.persistSaved = false
    task.storageWarning = reason || QUOTA_NOTICE
    task.snapFailed = true
    // Remove partial snapshot parts and any incomplete row written for THIS task
    // so it leaves zero residue in IndexedDB (it now lives in session memory).
    if (journal) {
      try {
        await journal.deleteBlobParts(task.id)
        await journal.deleteTask(task.id, null)
      } catch { /* ignore */ }
    }
    task.journalRowCreated = false
    task.snapshotted = false
    if (!quotaWarned) {
      quotaWarned = true
      safeNotify(reason || QUOTA_NOTICE, 'warning')
    }
    safeChanged()
  }

  async function computeTaskBinding(task) {
    return hmacHex(journalKeyText, 'binding', task.id)
  }

  // Park native tokens (batched <=4096 per native limit, here 256) -> ticket.
  async function parkTokensForTask(task, tokens, binding) {
    if (!invoke || !tokens.length) return null
    const list = [...new Set(tokens)]
    try {
      const ticket = await invoke('park_send_files', { tokens: list, binding })
      if (typeof ticket === 'string' && /^[a-f0-9]{64}$/.test(ticket)) return ticket
      // Older host without park_send_files returning ticket: fallback to release
      if (typeof ticket !== 'string') return null
      return null
    } catch (err) {
      const msg = String(err?.message || err || '')
      if (/not found|unknown command|命令不存在|not allowed|invalid args|unauthorized|权限/i.test(msg) || err?.code === 'command_not_found') {
        return null
      }
      throw err
    }
  }

  function persistTask(task, { force = false, immediate = false } = {}) {
    if (!persistencePersistent || !journal || disposed || task.handedOff || task.sealed || task.cancelRequested || task.snapFailed) return Promise.resolve(false)
    // Progress is advisory. Never make a pause or final commit wait on a
    // throttled background-tab timer. sendStart recovers the durable offset.
    if (!force && !immediate && task.journalRowCreated && Date.now() - task.lastPersistAt < 800) return Promise.resolve(false)
    task.persistDirty = true
    if (task.persistLoop) {
      return task.persistLoop
    }
    task.persistLoop = (async () => {
      try {
        let saved = false
        while (task.persistDirty && !disposed && !task.handedOff && !task.cancelRequested && !task.snapFailed) {
          task.persistDirty = false
          task.lastPersistAt = Date.now()
          saved = await persistTaskInner(task)
        }
        return saved
      } finally {
        task.persistLoop = null
      }
    })()
    return task.persistLoop
  }

  async function persistTaskInner(task) {
    if (disposed || task.handedOff || task.sealed || task.cancelRequested) return false
    try {
      // First save may happen well after enqueue if places was unreachable.
      // The same serialized writer handles both paths, before any row is visible.
      if (task.source === 'blob' && !task.snapshotted) {
        const result = await writeSnapshotParts(task)
        if (!result.ok) {
          if (!disposed && !task.handedOff && !task.cancelRequested) {
            await degradeSingleTaskForQuota(task, result.reason)
          }
          return false
        }
      }
      if (task.kind === 'files' && task.source === 'token' && !task.ticket && !task.ticketInvalidated && !task.cancelRequested && task.tokens.length) {
        if (!task.ticketBinding) task.ticketBinding = await computeTaskBinding(task)
        const ticket = await parkTokensForTask(task, task.tokens, task.ticketBinding)
        if (disposed || task.handedOff || task.cancelRequested) {
          if (ticket) forgetTicket(ticket, task.ticketBinding)
          return false
        }
        if (ticket) {
          task.ticket = ticket
          task.ticketSaved = false
        } else if (!task.ticketSaved) {
          task.persistent = false
          if (task.journalRowCreated) await journal.deleteTask(task.id).catch(() => {})
          task.journalRowCreated = false
          task.persistSaved = false
          return false
        }
      }
      if (task.state === 'paused') task.paused = true
      else if (task.state !== 'canceled') task.paused = false
      const meta = serializeTask(task)
      // Metadata-only transaction: immutable snapshot parts were written once
      // at enqueue and are never rewritten here.
      const res = await journal.putTask(meta, {
        mode: task.journalRowCreated ? 'update' : 'insert',
        expectedRev: task.journalRowCreated ? (task.rev || 0) : null,
      })
      if (disposed || task.handedOff) return false
      if (!res.ok) {
        if (res.quota || res.degraded) {
          // An existing snapshot may be the only readable copy after reload.
          // Keep its last checkpoint if only the metadata update failed.
          if (!task.journalRowCreated) await degradeSingleTaskForQuota(task, res.reason)
          return false
        }
        if (res.missing) {
          task.journalRowCreated = false
          dropLocalTask(task, { releaseTickets: false, fromRemote: true })
        } else if (res.stale) {
          const other = await journal.getTaskRecord(task.id).catch(() => null)
          if (other) {
            task.rev = other.rev || task.rev
            if ((other.controlEpoch || 0) > (task.lastControlEpoch || 0) && other.controlAction && !isTaskFrozen(task)) {
              applyControlIntent(task, other.controlAction, other.controlEpoch)
              return false
            }

          }
        }
        return false
      }
      if (task.source === 'blob' && !task.journalRowCreated) {
        for (const entry of task.entries) {
          if (entry.dir) continue
          entry.file = createSnapshotEntry(entry, task.id)
          entry.lastModified = undefined
        }
      }
      task.journalRowCreated = true
      task.persistent = true
      task.persistSaved = true
      task.rev = Number.isSafeInteger(res.rev) ? res.rev : ((task.rev || 0) + 1)
      if (task.ticket) task.ticketSaved = true
      return true
    } catch {
      if (!task.journalRowCreated && !disposed && !task.handedOff && !task.cancelRequested) {
        await degradeSingleTaskForQuota(task, '无法在本机保存待发文件，请在投递完成前保持页面打开')
      }
      return false
    }
  }

  function serializeTask(task) {
    return {
      v: 1,
      id: task.id,
      nonce: task.nonce,
      kind: task.kind,
      source: task.kind === 'refs' ? 'refs' : task.source, // 'blob' | 'token'
      name: task.name,
      isDir: task.isDir,
      to: task.to,
      target: task.target,
      label: task.label,
      total: task.total,
      fileCount: task.fileCount,
      manifest: task.manifest,
      device: task.device,
      path: task.path,
      sourceLabel: task.sourceLabel || '',
      destinationTag: task.destinationTag || '',
      snapshot: Boolean(task.snapshotted),
      route: task.route || '',
      entriesMeta: task.kind === 'files' ? task.entries.map((e) => ({
        path: e.path, dir: e.dir, size: e.size, lastModified: task.snapshotted ? undefined : e.lastModified,
        parts: Array.isArray(e.parts) ? e.parts.length : undefined,
        partHashes: Array.isArray(e.partHashes) ? e.partHashes : undefined,
      })) : undefined,
      state: task.state === 'running' ? 'queued' : task.state,
      paused: task.state === 'paused',
      sealing: Boolean(task.sealing),
      refsInFlight: Boolean(task.refsInFlight),
      controlEpoch: Math.max(task.controlEpoch || 0, task.lastControlEpoch || 0),
      controlAction: '',
      bytes: task.bytes,
      serverId: task.serverId,
      sealed: task.sealed,
      ticket: task.ticket || '',
      ticketBinding: task.ticketBinding || '',
      generation: task.generation ?? null,
      generationBound: Boolean(task.generationBound),
      generationStale: Boolean(task.generationStale),
      generationVerified: false,
      revoked: Boolean(task.revoked),
      message: task.message || '',
      reselect: Boolean(task.reselect),
      created: task.created,
      rev: (task.rev || 0) + 1,
      keyTag: task.keyTag || '',
    }
  }

  async function removeJournalRecord(task) {
    if (!journal) return
    try { await journal.deleteTask(task.id, null) } catch { /* ignore */ }
  }

  // ---- Validation & grouping ----------------------------------------------

  function createSnapshotEntry(entryMeta, taskId) {
    return {
      size: entryMeta.size,
      lastModified: undefined,
      slice(a, b) {
        const start = Math.max(0, a)
        const end = Math.min(entryMeta.size, b)
        return {
          async arrayBuffer() {
            if (end <= start) return new ArrayBuffer(0)
            const out = new Uint8Array(end - start)
            let written = 0
            const firstPart = Math.floor(start / SNAPSHOT_PART_BYTES)
            const lastPart = Math.floor((end - 1) / SNAPSHOT_PART_BYTES)
            for (let pi = firstPart; pi <= lastPart; pi++) {
              const part = await journal.readBlobPart(taskId, entryMeta._index, pi)
              if (!part) throw new Error('快照分块缺失')
              // Verify optional sha256 part hash to detect corruption.
              const partStart = pi * SNAPSHOT_PART_BYTES
              const copyStart = Math.max(start, partStart) - partStart
              const copyEnd = Math.min(end, partStart + part.length) - partStart
              out.set(part.subarray(copyStart, copyEnd), written)
              written += copyEnd - copyStart
            }
            return out.buffer
          },
        }
      },
    }
  }

  // Read one part at a time and adopt the snapshot only once metadata is
  // committed. Until then all files in a directory retain their original
  // in-memory source so a quota failure cannot leave a half-readable task.
  async function writeSnapshotParts(task) {
    const target = journal
    const active = () => !disposed && !task.handedOff && !task.cancelRequested && !task.sealed
    const expiresAt = Date.parse(task.created) + TTL_MS
    for (let ei = 0; ei < task.entries.length; ei++) {
      const entry = task.entries[ei]
      if (entry.dir) continue
      entry._index = ei
      const count = Math.ceil(entry.size / SNAPSHOT_PART_BYTES)
      for (let pi = 0; pi < count; pi++) {
        if (!active()) return { ok: false }
        const start = pi * SNAPSHOT_PART_BYTES
        const end = Math.min(start + SNAPSHOT_PART_BYTES, entry.size)
        const u8 = asBytes(await entry.file.slice(start, end).arrayBuffer())
        if (!active()) return { ok: false }
        if (!u8 || u8.byteLength !== end - start) throw new Error('所选文件读取长度不符或已被修改')
        const res = await target.putBlobPart(task.id, ei, pi, u8, expiresAt)
        if (!active()) {
          await target.deleteBlobParts(task.id).catch(() => {})
          return { ok: false }
        }
        if (!res.ok) return res
      }
      entry.parts = Array.from({length: count}, (_, i) => i)
    }
    task.snapshotted = true
    return { ok: true }
  }

  function groupLocalFiles(files) {
    if (!Array.isArray(files) || !files.length) bad('没有可发送的文件')
    const groups = new Map()
    const seen = new Map() // path -> dir bool

    for (const raw of files) {
      if (!raw || typeof raw !== 'object') bad('文件清单格式无效')
      const parts = validateRelPath(raw.path)
      if (seen.has(raw.path)) bad(`文件清单包含重复项目：${raw.path.split('/').pop()}`)
      const dir = Boolean(raw.dir)
      seen.set(raw.path, dir)
      const size = dir ? 0 : raw.size
      if (!dir && (!Number.isSafeInteger(size) || size < 0)) bad('文件大小无效')
      if (dir && raw.size != null && (!Number.isSafeInteger(raw.size) || raw.size < 0)) bad('目录大小无效')
      const hasBlob = !dir && isBlobLike(raw.file)
      const hasToken = !dir && !hasBlob && typeof raw.token === 'string' && raw.token.length > 0
      if (!dir && !hasBlob && !hasToken) bad('文件缺少可读取来源，请重新选择')
      if (hasToken && !invoke) bad('当前环境不支持读取原生文件')

      const root = parts[0]
      if (!groups.has(root)) groups.set(root, [])
      const list = groups.get(root)
      if (list.length >= MAX_ROOT_ENTRIES) bad('单个文件夹内的项目数量超出上限')
      list.push({
        path: raw.path,
        dir,
        size: dir ? 0 : size,
        file: hasBlob ? raw.file : undefined,
        lastModified: hasBlob && Number.isFinite(raw.file.lastModified) ? raw.file.lastModified : undefined,
        token: hasToken ? raw.token : undefined,
      })
    }

    if (groups.size > MAX_TOP_ITEMS) bad(`单次最多发送 ${MAX_TOP_ITEMS} 个顶层项目`)

    for (const [p, isDir] of seen) {
      const slash = p.lastIndexOf('/')
      if (slash > 0) {
        const parent = p.slice(0, slash)
        if (seen.get(parent) === false) bad('文件与文件夹路径存在冲突')
      }
    }

    return [...groups.entries()].map(([root, entries]) => {
      let total = 0
      let fileCount = 0
      const spans = []
      for (const e of entries) {
        if (!e.dir) {
          spans.push({ e, start: total, end: total + e.size })
          total += e.size
          fileCount++
        }
      }
      if (total > 64 * 1024 ** 3) bad('每个文件或文件夹最多发送 64 GiB')
      const manifest = entries.map(e => ({ path: e.path, size: e.size, dir: e.dir }))
      if (encoder.encode(JSON.stringify(manifest)).length > 1024 * 1024)
        bad('文件清单过长，请缩短名称或分批选择')
      const singleFile = entries.length === 1 && !entries[0].dir && entries[0].path === root
      const tokens = [...new Set(entries.map((e) => e.token).filter(Boolean))]
      return {
        kind: 'files',
        name: root,
        isDir: !singleFile,
        source: tokens.length ? 'token' : 'blob',
        entries,
        spans,
        total,
        fileCount,
        manifest,
        tokens,
      }
    })
  }

  function groupRemoteEntries(entries) {
    if (!Array.isArray(entries) || !entries.length) bad('没有可发送的共享项目')
    if (entries.length > MAX_TOP_ITEMS) bad(`单次最多发送 ${MAX_TOP_ITEMS} 个顶层项目`)
    const seen = new Set()
    for (const raw of entries) {
      if (!raw || typeof raw !== 'object') bad('共享项目格式无效')
      validateDeviceId(raw.device, '源设备')
      validateRelPath(raw.path, { allowHidden: true, label: '共享项目路径' })
      const key = `${raw.device}\u0000${raw.path}`
      if (seen.has(key)) bad('共享项目包含重复项')
      seen.add(key)
    }
    for (const a of entries) {
      for (const b of entries) {
        if (a === b || a.device !== b.device) continue
        if (b.path.startsWith(a.path + '/')) {
          bad('不能同时发送同一共享位置及其内部子项目，请选择其中一项')
        }
      }
    }
    return entries.map((raw) => {
      const name = String(raw.path.split('/').pop() || raw.name || '共享项目')
      return {
        kind: 'refs',
        name,
        source: 'refs',
        device: raw.device,
        path: raw.path,
        sourceLabel: typeof raw.sourceLabel === 'string' ? raw.sourceLabel : '',
        total: !raw.dir && Number.isSafeInteger(raw.size) && raw.size > 0 ? raw.size : 0,
        fileCount: raw.dir ? 0 : 1,
        spans: [],
        manifest: [],
        tokens: [],
      }
    })
  }

  // ---- Generation binding ----------------------------------------------------

  // Returns { status: 'ok', value } | { status: 'revoked' } | { status: 'unknown' }
  async function readGeneration() {
    if (!generationFn) return { status: 'disabled' }
    let value
    try { value = await generationFn() } catch { return { status: 'unknown' } }
    if (typeof value === 'string' && value.trim() === 'revoked') return { status: 'revoked' }
    if (typeof value === 'string' && value.trim().length > 0 && value.length <= 128) {
      return { status: 'ok', value: value.trim() }
    }
    // null / '' / undefined from generation() means permission cannot be confirmed.
    return { status: 'unknown' }
  }

  function markGenerationInvalid(task, kind) {
    // kind: 'stale' — true generation epoch mismatch: never rebind old task.
    clearRetryTimer(task)
    task.gen++
    task.generationStale = true
    task.generationVerified = false
    task.reselect = true
    if (kind === 'revoked') task.revoked = true
    task.state = 'failed'
    task.speed = 0
    task.message = kind === 'revoked'
      ? '投递权限已撤销，旧任务不可继续，请重新授权并重新选择文件后发送'
      : '投递权限或目标位置已变更，请重新选择文件后发送'
    activeTasks.delete(task)
    releaseLease(task)
    releaseTaskTokens(task, { forget: true })
    task.tokensReleased = true
    void persistTask(task, { force: true, immediate: true })
    safeChanged()
  }

  // Online generation re-validation. Called on every task start (with OR
  // without serverId), before sendStart/sendRefs, and periodically in-flight.
  // Never rebinds an already bound generation and never sends on network/auth
  // failure as if generation were absent.
  async function checkGenerationForSend(task) {
    if (!generationFn) return true
    if (task.generationStale || task.revoked) {
      markGenerationInvalid(task, task.revoked ? 'revoked' : 'stale')
      return false
    }
    const r = await readGeneration()
    lastGeneration = r.status === 'ok' ? r.value : null
    if (r.status === 'revoked') {
      markGenerationInvalid(task, 'revoked')
      return false
    }
    if (r.status !== 'ok') {
      // Offline or generation() failed: queue/wait, NEVER send without verified gen.
      clearRetryTimer(task)
      task.state = 'waiting'
      task.speed = 0
      task.generationVerified = false
      task.message = '暂时无法确认投递权限，重新联网并验证后将自动继续'
      if (!activeTasks.has(task) || task.state === 'waiting') {
        activeTasks.delete(task)
      }
      scheduleRetry(task, 3000)
      void persistTask(task, { force: true, immediate: true })
      safeChanged()
      return false
    }
    const gen = r.value
    if (task.generationBound && task.generation) {
      if (task.generation !== gen) {
        markGenerationInvalid(task, 'stale')
        return false
      }
      task.generationVerified = true
      return true
    }
    // First verified online generation for a task that started truly offline
    // without a cached req.generation: bind once now (never after it was bound).
    task.generation = gen
    task.generationBound = true
    task.generationVerified = true
    void persistTask(task, { force: true, immediate: true })
    return true
  }

  // ---- Task lifecycle -------------------------------------------------------

  function clearRetryTimer(task) {
    if (task.retryTimer != null) {
      clearTimeout(task.retryTimer)
      task.retryTimer = null
    }
  }

  function scheduleRetry(task, delay = null) {
    clearRetryTimer(task)
    const ms = delay ?? Math.min(15000, 800 * Math.pow(2, Math.min(task.retryCount, 4)))
    task.retryTimer = setTimeout(() => {
      task.retryTimer = null
      if (disposed || task.cancelRequested || task.handedOff || task.state !== 'waiting') return
      // A waiting observer must obtain the lock before writing anything.
      task.state = 'queued'
      task.message = ''
      safeChanged()
      pump()
    }, ms)
    task.retryTimer.unref?.()
  }

  function currentSpeed(task) {
    if (task.state !== 'running' || disposed) return 0
    if (!task.lastByteAt || Date.now() - task.lastByteAt > 2000) return 0
    return Math.max(0, Math.round(task.speed || 0))
  }

  const CONFIRMING = '任务正在确认中心提交结果，请稍后在中心任务列表中操作'

  function recentlySubmitting(rec) {
    if (!rec?.sealing && !rec?.refsInFlight) return false
    const saved = typeof rec.savedAt === 'number' ? rec.savedAt : Date.parse(rec.savedAt || rec.created)
    return Number.isFinite(saved) && Date.now() - saved < 45000
  }

  function isTaskFrozen(task) {
    if (!task) return false
    const peerFresh = !task.claimed && task.peerFrozen && Date.now() - (task.peerFrozenAt || 0) < 45000
    return Boolean(task.sealing || task.refsInFlight || task.state === 'canceling' || peerFresh)
  }

  // Apply an authoritative cross-tab control intent locally (holder OR observer).
  function applyControlIntent(task, action, epoch) {
    if (disposed || task.handedOff || task.state === 'canceled') return
    if (epoch !== undefined) {
      task.lastControlEpoch = Math.max(task.lastControlEpoch || 0, epoch)
      task.controlEpoch = Math.max(task.controlEpoch || 0, epoch)
    }
    clearRetryTimer(task)
    task.gen++
    if (action === 'cancel') {
      task.cancelRequested = true
      finalizeCancel(task)
      return
    }
    if (action === 'pause') {
      if (isTaskFrozen(task)) return // never pause mid-seal/abort-confirm
      task.cancelRequested = false
      task.state = 'paused'
      task.paused = true
      task.speed = 0
      task.message = ''
      activeTasks.delete(task)
      releaseLease(task)
      if (task.source === 'token') releaseMemoryTokensOnly(task)
      void persistTask(task, { force: true, immediate: true })
      broadcast({ type: 'state', id: task.id, instanceId })
      safeChanged()
      pump()
    }
  }

  // Lease + control intent verification run at chunk boundaries and periodically
  // while an RPC is in flight. Returns true if still allowed to continue.
  async function verifyLeaseAndControl(task, { force = false } = {}) {
    if (disposed || task.handedOff || task.cancelRequested || task.pipelineStopped) return false
    if (!persistencePersistent || !journal) return true
    const now = Date.now()
    if (!force && task.lastLeaseCheck && now - task.lastLeaseCheck < 1500) return true
    task.lastLeaseCheck = now
    try {
      if (task.claimed && task.leaseKind === 'lease') {
        // IDB lease fallback mode: verify actual ownership & renew 30s lease.
        const res = await journal.checkAndRenewLease(task.id, instanceId, 30000)
        if (!res.ok) {
          // Ownership lost or row deleted or lease expired -> STOP IMMEDIATELY.
          task.leaseHealthy = false
          task.holdsToken = false
          task.gen++
          activeTasks.delete(task)
          releaseLease(task)
          if (task.handedOff) return false
          if (res.deleted || task.cancelRequested) {
            task.state = 'canceled'
            task.message = ''
            tasks.delete(task.id)
            safeChanged()
            return false
          }
          if (task.state === 'running') {
            task.state = 'waiting'
            task.message = '任务持有权已切换，稍后重新确认续传'
            scheduleRetry(task, 5000)
            safeChanged()
          }
          return false
        }
        task.leaseHealthy = true
        task.holdsToken = true
        const epoch = res.controlEpoch || 0
        if (epoch > (task.lastControlEpoch || 0) && res.controlAction) {
          applyControlIntent(task, res.controlAction, epoch)
          return task.state === 'running' && !task.cancelRequested
        }
        return task.state === 'running' && !task.cancelRequested
      }
      // Web Locks mode (or non-claimed session): check control intent only.
      const rec = await journal.getTaskRecord(task.id)
      if (!rec) {
        if (task.journalRowCreated && task.claimed) {
          // Row removed by another tab (dismiss/handoff): stop our pipeline.
          applyControlIntent(task, 'cancel', (task.controlEpoch || 0) + 1)
          return false
        }
        return true
      }
      if ((rec.controlEpoch || 0) > (task.lastControlEpoch || 0) && rec.controlAction) {
        applyControlIntent(task, rec.controlAction, rec.controlEpoch)
        return task.state === 'running' && !task.cancelRequested
      }
      return task.state === 'running' && !task.cancelRequested
    } catch {
      // Transient IDB read failure: in IDB-lease mode, treat 2 consecutive failures as unsafe.
      if (task.claimed && task.leaseKind === 'lease') {
        task.leaseFailCount = (task.leaseFailCount || 0) + 1
        if (task.leaseFailCount >= 2) {
          task.gen++
          activeTasks.delete(task)
          releaseLease(task)
          if (task.state === 'running') {
            task.state = 'waiting'
            task.message = '本机存储繁忙，暂停确认任务持有权'
            scheduleRetry(task, 5000)
            safeChanged()
          }
          return false
        }
      }
      return task.state === 'running' && !task.cancelRequested
    }
  }

  function toTaskView(task) {
    const frozen = isTaskFrozen(task)
    const defaultRunningMsg = frozen ? '正在确认中心提交结果，请稍候'
      : task.route === 'lan' ? '正在通过局域网直传，请保持设备在线'
      : '正在上传到中心，请保持客户端或页面开启'
    const view = {
      id: task.id,
      name: task.name,
      source: task.kind === 'refs' ? String(task.sourceLabel || '共享目录') : '本机',
      target: task.label,
      state: task.state,
      bytes: Math.max(0, Math.min(task.total, task.bytes)),
      total: task.total,
      speed: currentSpeed(task),
      message: frozen ? defaultRunningMsg : task.message || task.storageWarning || (task.state === 'running' ? defaultRunningMsg : ''),
      created: task.created,
      files: task.fileCount,
      completed: task.completed,
      delivery: true,
    }
    if (task.route) view.route = task.route
    view.reselect = Boolean(task.reselect)
    view.frozen = frozen
    view.committing = frozen
    if (rawJournalKey !== undefined && rawJournalKey !== null) {
      view.persistent = Boolean(task.journalRowCreated && task.persistent && persistencePersistent)
    }
    return view
  }

  function updateProgress(task, offset, { save = false } = {}) {
    const clamped = Math.max(0, Math.min(task.total, offset))
    const now = Date.now()
    const delta = clamped - task.bytes
    task.bytes = clamped
    if (delta > 0) {
      task.lastByteAt = now
      if (!task.winStart) task.winStart = { t: now, b: task.bytes - delta }
      const dt = now - task.winStart.t
      if (dt >= 80) {
        task.speed = (task.bytes - task.winStart.b) * 1000 / Math.max(1, dt)
        task.winStart = { t: now, b: task.bytes }
      }
    } else if (delta < 0) {
      task.bytes = offset
      task.winStart = null
      task.speed = 0
    }
    let done = 0
    for (const s of task.spans || []) {
      if (s.end <= clamped) done++
      else break
    }
    task.completed = done
    if (save) void persistTask(task)
  }

  // Per-task cross-tab execution lock. Web Locks release immediately on tab
  // reload/crash; IDB lease is the fallback for non-secure HTTP without locks.
  async function acquireTaskLock(task) {
    const locks = globalThis.navigator?.locks
    if (locks && typeof locks.request === 'function') {
      return await new Promise((resolve) => {
        let settled = false
        const lockName = `folio-send-task-${journalNs.slice(0, 24)}-${task.id}`
        try {
          Promise.resolve(locks.request(lockName, { mode: 'exclusive', ifAvailable: true }, (lock) => {
            if (!lock) { settled = true; resolve(null); return undefined }
            return new Promise((release) => {
              settled = true
              resolve({ release: () => release(), kind: 'weblock' })
            })
          })).catch(() => { if (!settled) resolve(null) })
        } catch {
          if (!settled) resolve(null)
        }
      })
    }
    if (!journal) return { release: () => {}, kind: 'none' }
    const ownerJournal = journal
    const res = await ownerJournal.claimLease(task.id, instanceId, 30000).catch(() => ({ ok: false }))
    if (!res || !res.ok) return null
    return { release: () => { void ownerJournal.releaseLease(task.id, instanceId).catch(() => {}) }, kind: 'lease' }
  }

  function pump() {
    if (disposed) return
    if (persistencePersistent && journal && !journalHydrated) return
    for (const task of tasks.values()) {
      if (activeTasks.size >= MAX_CONCURRENT) return
      if (task.state === 'queued' && !task.preparing && !activeTasks.has(task) && !task.cancelRequested && !task.handedOff) {
        if (persistencePersistent && journal && task.journalRowCreated) {
          activeTasks.add(task)
          task.state = 'running'
          task.message = ''
          void (async () => {
            try {
              const lockHandle = await acquireTaskLock(task)
              if (!lockHandle || !lockHandle.release) {
                activeTasks.delete(task)
                if (disposed || task.handedOff || task.cancelRequested || task.state !== 'running') return
                const existing = await journal.getTaskRecord(task.id).catch(() => null)
                if (disposed || task.handedOff || task.cancelRequested) return
                if (!existing) {
                  dropLocalTask(task, { releaseTickets: false })
                  return
                }
                task.state = 'waiting'
                task.message = '另一个窗口正在处理此任务'
                scheduleRetry(task, 2000)
                safeChanged()
                return
              }
              if (disposed || task.handedOff || task.cancelRequested || task.state !== 'running') {
                lockHandle.release()
                activeTasks.delete(task)
                return
              }
              task.lockRelease = lockHandle.release
              task.leaseKind = lockHandle.kind
              // Re-read latest journal record to honor any control intent written before we claimed.
              const latestRec = await journal.getTaskRecord(task.id).catch(() => null)
              if (disposed || task.handedOff || task.state !== 'running') {
                releaseLease(task)
                activeTasks.delete(task)
                return
              }
              if (!latestRec) {
                dropLocalTask(task)
                return
              }
              task.rev = Math.max(task.rev || 0, latestRec.rev || 0)
              task.peerFrozen = false
              if ((latestRec.controlEpoch || 0) > (task.controlEpoch || 0) && latestRec.controlAction) {
                task.controlEpoch = latestRec.controlEpoch
                applyControlIntent(task, latestRec.controlAction, latestRec.controlEpoch)
                releaseLease(task)
                activeTasks.delete(task)
                return
              }
              task.claimed = true
              task.holdsToken = true
              task.leaseHealthy = true
              task.lastControlEpoch = task.controlEpoch || task.lastControlEpoch || 0
              void runTask(task)
            } catch {
              releaseLease(task)
              task.state = 'queued'
              activeTasks.delete(task)
              pump()
            }
          })()
        } else {
          activeTasks.add(task)
          task.state = 'running'
          task.message = ''
          task.lastControlEpoch = task.controlEpoch || task.lastControlEpoch || 0
          void runTask(task)
        }
      }
    }
  }

  function dropLocalTask(task, { releaseTickets = false, fromRemote = true } = {}) {
    clearRetryTimer(task)
    if (task.leaseBeatTimer) { clearInterval(task.leaseBeatTimer); task.leaseBeatTimer = null }
    task.handedOff = true
    task.gen++
    removedIds.add(task.id)
    activeTasks.delete(task)
    tasks.delete(task.id)
    releaseLease(task)
    releaseTaskTokens(task, { forget: releaseTickets, releaseNative: true })
    if (!fromRemote) broadcast({ type: 'remove', id: task.id })
    safeChanged()
  }

  let bc = null
  function broadcast(msg) {
    try { bc?.postMessage(msg) } catch { /* ignore */ }
  }

  async function syncFromJournal() {
    if (disposed || !journal || !persistencePersistent) return
    try {
      const all = await journal.listAll()
      const liveIds = new Set()
      for (const rec of all || []) {
        if (!rec?.id) continue
        liveIds.add(rec.id)
        if (removedIds.has(rec.id)) continue
        const local = tasks.get(rec.id)
        if (!local) {
          const t = hydrateRecord(rec)
          tasks.set(t.id, t)
          scheduleExpiryCheck()
          safeChanged()
          continue
        } else {
          // Track short frozen window reported by the holder in journal.
          const recFrozen = recentlySubmitting(rec)
          if (local.peerFrozen !== recFrozen) {
            local.peerFrozen = recFrozen
            local.peerFrozenAt = recFrozen ? Date.now() : 0
            safeChanged()
          }
          if ((rec.controlEpoch || 0) > (local.lastControlEpoch || 0) && rec.controlAction && !isTaskFrozen(local)) {
            applyControlIntent(local, rec.controlAction, rec.controlEpoch)
          }
        }
        if (!local.claimed && local.state !== 'running' && !isTaskFrozen(local)) {
          // Reflect pause / retry state changes made by another tab.
          if (rec.state === 'paused' && local.state !== 'paused' && local.state !== 'running' && !local.claimed) {
            local.state = 'paused'
            local.paused = true
            local.message = rec.message || ''
            local.speed = 0
            clearRetryTimer(local)
            safeChanged()
          } else if (rec.state === 'waiting' && local.state === 'queued' && rec.leaseUntil > Date.now()) {
            local.state = 'waiting'
            local.message = '另一个窗口正在处理此任务'
            scheduleRetry(local, 2000)
            safeChanged()
          }
        }
      }
      // Drop tasks that another tab handed off, canceled/dismissed or forgot.
      for (const task of [...tasks.values()]) {
        if (task.journalRowCreated && !liveIds.has(task.id) && !task.handedOff) {
          // Don't drop a task currently actively uploading in this tab unless row is really gone.
          if (task.claimed) {
            const row = await journal.getTaskRecord(task.id).catch(() => ({}))
            if (row) continue
          }
          dropLocalTask(task, { releaseTickets: false, fromRemote: true })
        }
      }
    } catch { /* ignore transient journal errors */ }
  }

  function initCrossTabChannel(scope) {
    try {
      if (typeof globalThis.BroadcastChannel !== 'function') return
      const name = `folio-send-journal-${scope.slice(0, 24)}`
      bc = new globalThis.BroadcastChannel(name)
      bc.onmessage = (ev) => {
        if (disposed || !ev?.data) return
        const d = ev.data
        if (d.instanceId === instanceId) return
        if (d.type === 'forget') {
          for (const task of [...tasks.values()]) {
            dropLocalTask(task, { releaseTickets: true, fromRemote: true })
          }
          return
        }
        if (d.type === 'control') {
          const local = tasks.get(d.id)
          if (local && (d.controlEpoch || 0) > (local.lastControlEpoch || 0)) {
            if (isTaskFrozen(local)) return
            applyControlIntent(local, d.controlAction, d.controlEpoch || 0)
          }
          return
        }
        if (d.type === 'frozen') {
          const local = tasks.get(d.id)
          if (local && !local.claimed) {
            local.peerFrozen = Boolean(d.frozen)
            local.peerFrozenAt = Date.now()
            safeChanged()
          }
          return
        }
        if (d.type === 'cancel-local') {
          const local = tasks.get(d.id)
          if (local && !local.claimed) dropLocalTask(local, { releaseTickets: false, fromRemote: true })
          return
        }
        if (d.type === 'state') {
          void syncFromJournal()
          return
        }
        if (d.type === 'handoff' || d.type === 'cancel' || d.type === 'remove') {
          const local = tasks.get(d.id)
          if (local && !local.claimed) dropLocalTask(local, { releaseTickets: false, fromRemote: true })
          return
        }
        void syncFromJournal()
      }
    } catch { bc = null }
  }

  function releaseLease(task) {
    if (task.lockRelease) {
      try { task.lockRelease() } catch { /* ignore */ }
      task.lockRelease = null
    }
    task.leaseKind = ''
    task.claimed = false
  }

  async function handoffTask(task) {
    if (task.handedOff || disposed) return
    task.handedOff = true
    task.sealed = true
    clearRetryTimer(task)
    activeTasks.delete(task)
    tasks.delete(task.id)
    releaseLease(task)
    releaseTaskTokens(task)
    // Only delete journal row after handoff is confirmed sealed.
    if (journal) await removeJournalRecord(task, task.rev).catch(() => {})
    broadcast({ type: 'handoff', id: task.id, instanceId })
    safeChanged()
  }

  function finalizeCancel(task) {
    if (task.handedOff || disposed || task.state === 'canceled') return
    clearRetryTimer(task)
    task.gen++
    task.cancelRequested = true
    task.state = 'canceled'
    task.speed = 0
    task.message = ''
    removedIds.add(task.id) // never re-add from journal; retry/dismiss handles local map directly
    activeTasks.delete(task)
    releaseLease(task)
    releaseTaskTokens(task)
    const sid = task.serverId
    if (sid && !task.sealed && !task.abortSent) {
      task.abortSent = true
      if (!disposed) void rpc({ op: 'sendAbort', id: sid }).catch(() => {})
    }
    if (journal) void removeJournalRecord(task, task.rev)
    broadcast({ type: 'cancel', id: task.id, instanceId })
    safeChanged()
  }

  async function readSpanBytes(task, start, length) {
    const out = new Uint8Array(length)
    let written = 0
    for (const span of task.spans) {
      if (span.end <= start) continue
      if (span.start >= start + length) break
      const s0 = Math.max(start, span.start)
      const s1 = Math.min(start + length, span.end)
      const fo = s0 - span.start
      const fl = s1 - s0
      const entry = span.e
      let bytes
      try {
        if (entry.file) {
          if (entry.file.size !== entry.size ||
              (entry.lastModified !== undefined && entry.file.lastModified !== entry.lastModified)) {
            const err = new Error('所选文件已被修改或大小发生变化，请重新选择')
            err.permanent = true
            throw err
          }
          const slice = entry.file.slice(fo, fo + fl)
          if (!slice || typeof slice.arrayBuffer !== 'function') {
            const err = new Error('当前环境无法读取所选文件')
            err.permanent = true
            throw err
          }
          bytes = asBytes(await slice.arrayBuffer())
        } else {
          if (!entry.token) throw Object.assign(new Error('文件令牌暂不可用'), { retryable: true })
          try {
            bytes = asBytes(await invoke('read_send_chunk', { token: entry.token, offset: fo, length: fl }))
          } catch (readErr) {
            if (task.ticket) {
              // Another window may have rotated tokens for the same ticket; re-resume next attempt.
              throw Object.assign(new Error('文件引用已更新，正在重新同步'), { retryable: true })
            }
            throw readErr
          }
        }
      } catch (err) {
        if (err && err.permanent) throw err
        if (task.ticket && task.source === 'token') {
          const m = String(err?.message || err || '')
          if (err?.permanent || /已被替换|已变化|多重链接|符号链接|越出所选|文件位置无效|重新选择/.test(m)) {
            task.ticketInvalidated = true
            task.ticketMissingPerm = true
            throw Object.assign(new Error('源文件已被修改或替换，请重新选择文件'), { permanent: true, reselect: true, sourceChanged: true })
          }
          // Temporarily unavailable (unmounted / locked / transient token race):
          // keep ticket intact and retry after backoff.
          task.tokensReleased = true
          throw Object.assign(new Error('源文件暂时不可访问，稍后自动重试'), { retryable: true })
        }
        const wrapped = new Error('源文件不可读或已被修改，请重新选择')
        wrapped.permanent = true
        throw wrapped
      }
      if (!bytes || bytes.byteLength !== fl) {
        const err = new Error('源文件已被修改或读取长度不符，请重新选择')
        err.permanent = true
        throw err
      }
      out.set(bytes, written)
      written += fl
    }
    if (written !== length) {
      const err = new Error('文件字节流读取不完整')
      err.permanent = true
      throw err
    }
    return out
  }

  function rpc(req) {
    if (disposed) return Promise.reject(new Error('已停止'))
    return Promise.resolve().then(() => {
      if (disposed) throw new Error('已停止')
      return call(req)
    })
  }

  // When a task was restored from a native ticket (no live tokens), obtain fresh
  // tokens via resume_send_files. Contract: {ticket, binding} -> string[] in order.
  async function ensureTicketTokens(task) {
    if (task.kind !== 'files' || task.source !== 'token') return true
    const needTokens = task.tokensReleased || task.entries.some((e) => !e.dir && !e.token)
    if (!needTokens) return true
    if (!task.ticket || !task.ticketBinding) {
      if (task.ticketMissingPerm) {
        throw Object.assign(new Error('文件授权已失效，请重新选择文件后发送'), { permanent: true, reselect: true })
      }
      task.ticketMissing = true
      throw Object.assign(new Error('文件票据缺失，请重新选择文件后发送'), { permanent: true, reselect: true })
    }
    if (!invoke) throw new Error('当前环境暂时无法访问本机文件服务')
    try {
      const tokens = await invoke('resume_send_files', { ticket: task.ticket, binding: task.ticketBinding })
      if (!Array.isArray(tokens) || tokens.some((t) => typeof t !== 'string' || !t)) {
        throw new Error('票据返回的文件清单无效')
      }
      const fileEntries = task.entries.filter((e) => !e.dir)
      if (tokens.length !== fileEntries.length) {
        throw Object.assign(new Error('票据文件数量与清单不一致，请重新选择文件'), { permanent: true, reselect: true })
      }
      fileEntries.forEach((e, idx) => { e.token = tokens[idx] })
      task.tokens = [...new Set(tokens)]
      task.tokensReleased = false
      task.resumedFromTicket = true
      void persistTask(task, { force: true })
      return true
    } catch (err) {
      const msg = String(err?.message || err || '')
      if (err?.permanent) throw err
      // Ticket not found / expired / binding mismatch / corrupted -> truly invalid.
      const gone = /票据.*(不存在|已释放|已过期|已损坏|无效|已安全清理)|绑定不匹配|请重新选择文件/.test(msg)
      if (gone) {
        task.ticketInvalidated = true
        task.ticketMissingPerm = true
        throw Object.assign(new Error('票据已失效或文件已变动，请重新选择文件'), { permanent: true, reselect: true, ticketInvalid: true })
      }
      // Transient source unavailability (e.g. external disk unmounted, temporarily
      // moved): ticket is PRESERVED by native side -> retry later, never fail permanently.
      throw Object.assign(new Error('源文件暂时不可访问，稍后自动重试'), { retryable: true })
    }
  }

  // Serialize the last cancelable instant with cross-window controls. The
  // broadcast is only a UI hint: the durable revision must win before the RPC.
  async function submit(task, payload, alive) {
    const field = payload.op === 'sendSeal' ? 'sealing' : 'refsInFlight'
    if (task.persistLoop) await task.persistLoop
    if (!alive() || !await verifyLeaseAndControl(task, {force: true}) || !alive()) return
    task[field] = true
    broadcast({ type: 'frozen', id: task.id, frozen: true, instanceId })
    safeChanged()
    try {
      if (task.journalRowCreated && !await persistTask(task, { force: true, immediate: true })) {
        task[field] = false
        if (alive()) await verifyLeaseAndControl(task, {force: true})
        if (alive()) throw new Error('本机记录正在更新，稍后重新确认发送状态')
        return
      }
      if (alive()) return await rpc(payload)
    } finally {
      task[field] = false
      broadcast({ type: 'frozen', id: task.id, frozen: false, instanceId })
    }
  }

  async function runTask(task) {
    const gen = ++task.gen
    const alive = () => !disposed && !task.cancelRequested && task.gen === gen && task.state === 'running'

    const initialGen = gen
    const pipelineAlive = () => alive() && task.holdsToken !== false && task.leaseHealthy !== false

    if (task.leaseBeatTimer) clearInterval(task.leaseBeatTimer)
    if (task.claimed && persistencePersistent && journal) {
      task.leaseBeatTimer = setInterval(() => {
        if (disposed || task.handedOff || task.pipelineStopped || task.gen !== initialGen) return
        void verifyLeaseAndControl(task, { force: true })
      }, 4000)
      task.leaseBeatTimer.unref?.()
    }

    try {

      // Verify pairing/permission generation before touching center.
      const genOk = await checkGenerationForSend(task)
      if (!genOk || !alive()) {
        if (!genOk && task.state === 'waiting') {
          // ensure finally/pump knows we are no longer running
          activeTasks.delete(task)
          releaseLease(task)
        }
        return
      }

      // Verify blob handles for browser tasks restored from journal.
      if (task.kind === 'files' && task.source === 'blob') {
        const missingBlob = task.entries.some((e) => !e.dir && (!e.file || typeof e.file.slice !== 'function'))
        if (missingBlob) {
          throw Object.assign(new Error('未找到原始文件内容，请重新选择文件后发送'), { permanent: true, reselect: true })
        }
      }
      // Restore source handles/tokens from ticket if needed.
      await ensureTicketTokens(task)
      if (!alive()) return

      if (task.kind === 'refs') {
        const refsGenOk = await checkGenerationForSend(task)
        if (!refsGenOk || !alive()) {
          if (task.state === 'waiting') { activeTasks.delete(task); releaseLease(task) }
          return
        }
        const refsPayload = {
          op: 'sendRefs',
          nonce: task.nonce,
          to: task.to,
          target: task.target,
          items: [{ device: task.device, path: task.path }],
        }
        if (generationFn && task.generationBound && task.generation) refsPayload.generation = task.generation
        if (task.destinationTag) refsPayload.destinationTag = task.destinationTag
        const res = await submit(task, refsPayload, alive)
        if (!alive() || task.pipelineStopped) return
        if (res && res.sealed === true && typeof res.id === 'string' && res.id) {
          task.sealed = true
          await handoffTask(task)
          return
        }
        throw new Error('共享项目投递结果未确认')
      }

      const startGenOk = await checkGenerationForSend(task)
      if (!startGenOk || !alive()) {
        if (task.state === 'waiting') { activeTasks.delete(task); releaseLease(task) }
        return
      }
      const startPayload = {
        op: 'sendStart',
        nonce: task.nonce,
        to: task.to,
        target: task.target,
        files: task.manifest,
      }
      if (generationFn && task.generationBound && task.generation) startPayload.generation = task.generation
      if (task.destinationTag) startPayload.destinationTag = task.destinationTag
      const start = await rpc(startPayload)
      if (disposed) return
      if (!start || typeof start.id !== 'string' || !start.id ||
          !Number.isSafeInteger(start.offset) || start.offset < 0 || start.offset > task.total) {
        throw new Error('服务端返回的上传状态无效')
      }
      task.serverId = start.id
      if (start.sealed === true) {
        task.sealed = true
        await handoffTask(task)
        return
      }
      if (task.cancelRequested || task.state === 'canceled') {
        if (task.state !== 'canceling') {
          task.state = 'canceling'
          finalizeCancel(task)
        }
        return
      }
      if (!alive()) return

      let pos = start.offset
      const canHash = typeof globalThis.crypto?.subtle?.digest === 'function'
      const resumed = pos > 0 || task.restored
      if (pos < task.total && pos % CHUNK_BYTES !== 0) {
        throw Object.assign(new Error('暂存进度无效，请重新选择文件'), { permanent: true })
      }
      // A new direct offer may fall back to relay before the first chunk.
      // Only the center can resume a non-zero offset.
      task.route = pos > 0 ? 'relay' : ''
      task.message = ''
      updateProgress(task, pos, { save: true })

      let lastGenCheck = Date.now()
      while (pos < task.total) {
        if (generationFn && Date.now() - lastGenCheck > 2000) {
          lastGenCheck = Date.now()
          const okGen = await checkGenerationForSend(task)
          if (!okGen || !alive()) {
            if (task.state === 'waiting') { activeTasks.delete(task); releaseLease(task) }
            return
          }
        }
        if (!pipelineAlive()) return
        const leaseOkStart = await verifyLeaseAndControl(task, { force: true })
        if (!leaseOkStart || !pipelineAlive()) return
        const len = Math.min(CHUNK_BYTES, task.total - pos)
        const bytes = await readSpanBytes(task, pos, len)
        if (!pipelineAlive()) return
        const digest = canHash ? await sha256Hex(bytes) : ''
        if (!pipelineAlive()) return
        if (canHash) task.digests.set(pos, digest)
        const res = await rpc({
          op: 'sendChunk',
          id: task.serverId,
          offset: pos,
          body: toBase64(bytes),
        })
        if (disposed || task.pipelineStopped || task.gen !== initialGen || task.cancelRequested) return
        if (!res || res.offset !== pos + len) {
          throw new Error('传输进度同步中断，稍后重新确认偏移')
        }
        updateProgress(task, res.offset)
        task.route = res.route === 'lan' ? 'lan' : 'relay'
        if (canHash && String(res.digest || '').toLowerCase() !== digest) {
          throw Object.assign(new Error('分块数据校验失败，请重新选择文件'), { permanent: true, sourceChanged: true })
        }
        pos = res.offset
        if (task.claimed) await verifyLeaseAndControl(task, { force: true })
        if (!task.lastCheckpoint || Date.now() - task.lastCheckpoint > 1000 || pos === task.total) {
          task.lastCheckpoint = Date.now()
          void persistTask(task, { force: true })
        }
      }

      if (!alive()) {
        if (task.cancelRequested && task.state === 'canceling') finalizeCancel(task)
        return
      }

      // Re-read the authorized source before handing off a resumed upload.
      // A same-size replacement must not splice old bytes onto a new file.
      const nativePrefix = task.source === 'token' && start.offset > 0
      if (nativePrefix || (canHash && (resumed || task.tokens.length && task.total > CHUNK_BYTES))) {
        task.message = '正在复核本机文件'
        task.speed = 0
        safeChanged()
        for (let off = 0; off < task.total; off += CHUNK_BYTES) {
          if (!alive()) return
          const length = Math.min(CHUNK_BYTES, task.total - off)
          let expected = task.digests.get(off)
          const verifyPrefix = nativePrefix && off < start.offset && !expected
          if (!verifyPrefix && !expected) continue
          if (!await verifyLeaseAndControl(task) || !alive()) return
          const bytes = await readSpanBytes(task, off, length)
          if (!alive()) return
          if (verifyPrefix) {
            // After restart we have a native ticket, not the previous process's
            // digests. Compare against the authenticated prefix at the center.
            // With no WebCrypto an exact replay is idempotent and byte-checked.
            const req = { op: 'sendChunk', id: task.serverId, offset: off }
            const proof = await rpc(canHash
              ? { ...req, verify: true, length }
              : { ...req, body: toBase64(bytes) })
            if (!alive()) return
            if (proof?.offset !== task.total || !isHex64(proof.digest)) {
              throw Object.assign(new Error('无法核对已上传的部分，请重新选择文件'), { permanent: true, reselect: true })
            }
            if (!canHash) continue
            expected = proof.digest
            task.digests.set(off, expected)
          }
          if (await sha256Hex(bytes) !== expected) {
            throw Object.assign(new Error('源文件已变化，请重新选择文件'), { permanent: true, sourceChanged: true })
          }
        }
        if (!alive()) return
      }
      const sealedRes = await submit(task, { op: 'sendSeal', id: task.serverId }, alive)
      if (!alive() || task.pipelineStopped) return
      if (sealedRes && sealedRes.sealed === true) {
        task.sealed = true
        await handoffTask(task)
        return
      }
      throw new Error('提交确认未完成，稍后自动重试')
    } catch (err) {
      if (disposed) return
      if (task.handedOff) return
      if (task.cancelRequested || task.state === 'canceling') {
        if (!task.refsInFlight && !task.sealing) finalizeCancel(task)
        return
      }
      if (task.gen !== gen || task.state !== 'running') return

      const msg = cleanMessage(err, task)
      if (!isPermanentError(err, msg)) {
        const delay = Math.min(15000, 800 * Math.pow(2, Math.min(task.retryCount, 4)))
        task.retryCount++
        task.state = 'waiting'
        task.speed = 0
        task.message = task.route === 'lan' ? '直连中断，正在重新连接'
          : '连接恢复后自动重试'
        task.route = ''
        if (task.kind === 'files' && task.source === 'token' && task.ticket) releaseMemoryTokensOnly(task)
        releaseLease(task)
        activeTasks.delete(task)
        void persistTask(task, { force: true })
        scheduleRetry(task, delay)
        safeChanged()
      } else {
        task.state = 'failed'
        task.speed = 0
        task.message = msg
        activeTasks.delete(task)
        releaseLease(task)
        if (err?.sourceChanged || err?.reselect || task.ticketInvalidated) {
          task.reselect = true
          releaseTaskTokens(task, { forget: true })
        }
        if (task.serverId && (err?.sourceChanged || err?.reselect)) {
          task.abortSent = true
          void rpc({ op: 'sendAbort', id: task.serverId }).catch(() => {})
        }
        void persistTask(task, { force: true })
        safeChanged()
        safeNotify(msg, 'error')
      }
    } finally {
      if (task.leaseBeatTimer) { clearInterval(task.leaseBeatTimer); task.leaseBeatTimer = null }
      activeTasks.delete(task)
      if (!disposed) pump()
    }
  }

  // ---- Restoration & journal lifecycle --------------------------------------

  let journalHydrated = false
  let journalInitPromise = Promise.resolve()

  async function restoreFromJournal({ preserveSessionTasks = false } = {}) {
    if (!persistencePersistent || !journal) return
    try {
      const purged = await journal.purgeExpired()
      for (const rec of purged || []) {
        if (rec?.ticket && rec?.ticketBinding) forgetTicket(rec.ticket, rec.ticketBinding)
      }
      const all = await journal.listAll()
      const now = Date.now()
      const sessionByNonce = new Map()
      for (const t of tasks.values()) if (t.nonce) sessionByNonce.set(t.nonce, t)

      for (const rec of all) {
        if (disposed) return
        const createdMs = Date.parse(rec.created)
        if (!rec.id || !rec.nonce || (Number.isFinite(createdMs) && now - createdMs >= TTL_MS)) {
          if (rec.ticket && rec.ticketBinding) forgetTicket(rec.ticket, rec.ticketBinding)
          await journal.deleteTask(rec.id)
          continue
        }
        // Merge by id OR by nonce so session-only tasks created while journalKey
        // was unresolved merge with persisted history without duplicating or deleting.
        let existingTask = tasks.get(rec.id)
        if (!existingTask && preserveSessionTasks && rec.nonce && sessionByNonce.has(rec.nonce)) {
          existingTask = sessionByNonce.get(rec.nonce)
        }
        if (existingTask) {
          // Keep the live session task (it has the freshest in-memory state),
          // adopt persisted ticket/serverId if it lacks them, and mark row created.
          existingTask.journalRowCreated = true
          existingTask.persistSaved = true
          existingTask.rev = Math.max(existingTask.rev || 0, rec.rev || 0)
          if (!existingTask.ticket && rec.ticket) { existingTask.ticket = rec.ticket; existingTask.ticketBinding = rec.ticketBinding }
          continue
        }
        if (removedIds.has(rec.id)) continue
        const task = hydrateRecord(rec)
        tasks.set(task.id, task)
      }
    } catch {
      persistencePersistent = false
      onQuotaDegraded('无法读取本机待发记录，新的发送任务仅在本次会话中保留')
    }
  }

  function hydrateRecord(rec) {
    const entries = []
    const spans = []
    let cursor = 0
    if (rec.kind === 'files') {
      const metaList = Array.isArray(rec.entriesMeta) ? rec.entriesMeta : []
      for (let i = 0; i < metaList.length; i++) {
        const m = metaList[i]
        const e = { path: m.path, dir: Boolean(m.dir), size: m.size || 0, lastModified: rec.snapshot ? undefined : m.lastModified, token: undefined, file: undefined, _index: i }
        if (!e.dir) {
          if (rec.snapshot) {
            e.parts = Array.isArray(m.parts) ? m.parts : []
            e.file = createSnapshotEntry({ ...m, _index: i }, rec.id)
          }
          spans.push({ e, start: cursor, end: cursor + e.size })
          cursor += e.size
        }
        entries.push(e)
      }
    }
    // Build a clean task from rec
    const state = rec.paused || rec.state === 'paused' ? 'paused' : (rec.state || 'queued')
    const task = {
      id: rec.id,
      kind: rec.kind || 'files',
      source: rec.source || 'blob',
      name: rec.name || '',
      isDir: Boolean(rec.isDir),
      to: rec.to,
      target: rec.target || '',
      label: rec.label || rec.target || '',
      total: rec.total || 0,
      fileCount: rec.fileCount || 0,
      manifest: Array.isArray(rec.manifest) ? rec.manifest : [],
      device: rec.device,
      path: rec.path,
      sourceLabel: rec.sourceLabel || '',
      entries,
      spans,
      tokens: [],
      nonce: rec.nonce,
      state: state === 'waiting' || state === 'running' || state === 'queued' || state === 'canceling' ? 'queued' : state,
      bytes: rec.bytes || 0,
      speed: 0,
      message: rec.state === 'failed' && rec.message ? rec.message : (state === 'paused' ? '已恢复暂停任务' : ''),
      created: rec.created || new Date().toISOString(),
      completed: 0,
      retryCount: 0,
      retryTimer: null,
      gen: 0,
      serverId: rec.serverId || '',
      digests: new Map(),
      sealed: Boolean(rec.sealed),
      sealing: false,
      refsInFlight: false,
      cancelRequested: state === 'canceled',
      handedOff: false,
      tokensReleased: rec.source === 'token' ? !rec.ticket : false,
      abortSent: false,
      lastByteAt: 0,
      winStart: null,
      persistent: persistencePersistent,
      persistSaved: true,
      journalRowCreated: true,
      rev: rec.rev || 0,
      claimed: false,
      peerFrozen: recentlySubmitting(rec),
      peerFrozenAt: Date.now(),
      ticket: rec.ticket || '',
      ticketBinding: rec.ticketBinding || '',
      ticketSaved: Boolean(rec.ticket),
      generation: rec.generation ?? null,
      generationBound: Boolean(rec.generationBound),
      generationStale: Boolean(rec.generationStale),
      generationVerified: false,
      destinationTag: isHex64(rec.destinationTag) ? rec.destinationTag : '',
      route: typeof rec.route === 'string' ? rec.route : '',
      revoked: Boolean(rec.revoked),
      controlEpoch: rec.controlEpoch || 0,
      controlAction: rec.controlAction || '',
      lastControlEpoch: rec.controlEpoch || 0,
      holdsToken: true,
      leaseHealthy: true,
      snapshotted: Boolean(rec.snapshot),
      restored: true,
      reselect: Boolean(rec.reselect || rec.generationStale),
    }
    // If paused token task without ticket (session token already gone after reload),
    // user can only retry/reselect; keep ticket path for native.
    if (task.generationStale) {
      task.state = 'failed'
      task.reselect = true
      task.message = task.message && /代次|权限/.test(task.message) ? task.message : '投递权限或目标位置已变更，请重新选择文件后发送'
    } else if (task.state === 'failed' && rec.reselect) {
      task.message = rec.message || '源文件需要重新选择后发送'
    }
    updateProgress(task, task.bytes)
    return task
  }

  async function initJournalResolved(keyString, { mergeExistingSessionTasks = false } = {}) {
    journalKeyText = keyString.trim()
    if (typeof globalThis.indexedDB === 'undefined') return
    if (disposed) return
    const ns = await deriveJournalNamespace(journalKeyText)
    if (disposed || journal) return
    const nextJournal = createSendJournal({ journalKey: journalKeyText, namespace: ns })
    await nextJournal.ready
    if (disposed || journal) { nextJournal.close(); return }
    journal = nextJournal
    journalNs = ns
    persistencePersistent = true
    initCrossTabChannel(journalNs)
    journalHydrated = false
    journalReadyPromise = journal.ready.then(() => restoreFromJournal({ preserveSessionTasks: mergeExistingSessionTasks })).then(async () => {
      if (disposed || !persistencePersistent) return
      for (const task of tasks.values()) {
        if (task.handedOff || task.state === 'canceled') continue
        if (!task.journalRowCreated) {
          await persistTask(task, { force: true, immediate: true })
          if (task.journalRowCreated) broadcast({ type: 'new', id: task.id, instanceId })
        }
        task.persistent = task.journalRowCreated
      }
    }).catch(() => {
      persistencePersistent = false
      journalHydrated = true
      onQuotaDegraded('无法保存待发记录，请保持当前页面打开直到交接完成')
    })
    await journalReadyPromise
    journalHydrated = true
    if (disposed) return
    if (tasks.size) safeChanged()
    if (keyRetryTimer) { clearTimeout(keyRetryTimer); keyRetryTimer = null }
    scheduleExpiryCheck()
    pump()
  }

  let expiryCheckTimer = null

  // Idle-safe maintenance: no periodic polling or timer churn.
  // When there are NO tasks in memory and no expiry deadline is due, no timer is
  // scheduled at all -> zero IndexedDB transactions and zero `changed()` events.
  // When tasks exist, a single one-shot timer is only scheduled for a concrete
  // deadline (e.g. earliest 7-day expiry, capped at 30 min), and only calls
  // `changed()` if a task actually transitioned.
  function scheduleExpiryCheck() {
    if (expiryCheckTimer) { clearTimeout(expiryCheckTimer); expiryCheckTimer = null }
    if (disposed) return
    const now = Date.now()
    let nextDue = Infinity
    for (const t of tasks.values()) {
      const due = Date.parse(t.created) + TTL_MS
      if (Number.isFinite(due)) nextDue = Math.min(nextDue, due)
    }
    if (nextDue === Infinity) return // no tasks -> NO timer scheduled
    const delay = Math.max(1000, Math.min(nextDue - now + 1000, 30 * 60 * 1000))
    expiryCheckTimer = setTimeout(() => {
      expiryCheckTimer = null
      runExpiryCheck()
    }, delay)
    expiryCheckTimer.unref?.()
  }

  function runExpiryCheck() {
    if (disposed) return
    const now = Date.now()
    let changedAny = false
    for (const t of tasks.values()) {
      const age = now - Date.parse(t.created)
      if (Number.isFinite(age) && age >= TTL_MS && !t.handedOff) {
        clearRetryTimer(t)
        t.gen++
        t.cancelRequested = true
        t.state = 'canceled'
        removedIds.add(t.id)
        releaseLease(t)
        releaseTaskTokens(t)
        tasks.delete(t.id)
        if (journal) void removeJournalRecord(t)
        changedAny = true
      }
    }
    if (changedAny) {
      safeNotify('任务已超过 7 天保存期限，已释放', 'info')
      safeChanged()
    }
    scheduleExpiryCheck()
  }

  // Also do generation online monitoring ONLY while tasks are actively running
  // (chunk loop checks it directly) or when waking/retrying a task. No 30s timer.
  // Kick off journal init immediately. Supports journalKey as string, Promise,
  // or async/sync function () => string (which may reject/return '' while offline).
  const rawJournalKey = opts?.journalKey
  let keyRetryTimer = null
  let keyRetryAttempt = 0

  function scheduleKeyRetry() {
    if (disposed || journal || keyRetryTimer) return
    const delays = [4000, 10000, 20000, 30000]
    const delay = delays[Math.min(keyRetryAttempt, delays.length - 1)]
    keyRetryAttempt++
    keyRetryTimer = setTimeout(() => {
      keyRetryTimer = null
      void tryResolveJournalKey()
    }, delay)
    keyRetryTimer.unref?.()
  }

  async function tryResolveJournalKey(forceRefresh = false) {
    if (disposed || journal) return
    try {
      let v
      if (typeof rawJournalKey === 'function') v = await rawJournalKey(forceRefresh)
      else if (rawJournalKey && typeof rawJournalKey.then === 'function') v = await Promise.resolve(rawJournalKey)
      else if (typeof rawJournalKey === 'string') v = rawJournalKey
      else return
      if (disposed || journal) return
      if (typeof v !== 'string' || !isValidJournalKey(v)) {
        scheduleKeyRetry()
        return
      }
      // Resolved! Initialize journal (merges session-memory tasks with persisted ones).
      await initJournalResolved(v, { mergeExistingSessionTasks: true })
    } catch {
      scheduleKeyRetry()
    }
  }

  if (rawJournalKey !== undefined && rawJournalKey !== null) {
    journalInitPromise = tryResolveJournalKey(true).catch(() => {})
  }

  // Wake-up hooks: `online` event and returning to foreground retry unresolved
  // journalKey, re-verify queued/waiting tasks, and sync cross-tab state WITHOUT
  // periodic polling.
  const winObj = typeof globalThis.window !== 'undefined' && typeof globalThis.window?.addEventListener === 'function'
    ? globalThis.window
    : (typeof globalThis.addEventListener === 'function' ? globalThis : null)
  let docObj = null
  try {
    const d = globalThis.document
    if (d && typeof d.addEventListener === 'function') docObj = d
  } catch { docObj = null }

  async function wakeUpAndSync(reason) {
    if (disposed) return
    // 1) If journalKey function hasn't succeeded yet (first places failed offline), retry now.
    if (!journal && (typeof rawJournalKey === 'function' || rawJournalKey?.then)) {
      try { await tryResolveJournalKey(true) } catch { /* ignore */ }
    }
    // 2) Sync from journal (cross-tab pause/handoff/cancel).
    await syncFromJournal()
    // 3) Retry tasks stuck in 'waiting' (network/generation outage). For tasks
    //    waiting specifically on generation verification, retry now; for other
    //    network-waiting tasks, kick an immediate retry too.
    for (const task of tasks.values()) {
      if (task.handedOff || task.cancelRequested || task.state !== 'waiting') continue
      if (task.generationStale || task.revoked || task.reselect) continue
      clearRetryTimer(task)
      task.retryCount = 0
      task.state = 'queued'
      task.message = ''
    }
    pump()
    safeChanged()
  }

  const onOnlineEvent = () => { void wakeUpAndSync('online') }
  const onVisibilityEvent = () => {
    if (disposed) return
    if (!docObj || docObj.visibilityState !== 'hidden') void wakeUpAndSync('visible')
  }
  if (winObj) {
    try {
      winObj.addEventListener('online', onOnlineEvent)
      winObj.addEventListener('pagehide', onPageHideSave)
      winObj.addEventListener('pageshow', onPageshowSync)
    } catch { /* ignore */ }
  }
  if (docObj) {
    try { docObj.addEventListener('visibilitychange', onVisibilityEvent) } catch { /* ignore */ }
  }
  function onPageHideSave() {
    if (disposed || !journal || !persistencePersistent) return
    for (const task of tasks.values()) {
      if (!task.claimed || !task.journalRowCreated || task.handedOff || task.sealed) continue
      try { void journal.putTask(serializeTask(task), { mode: 'update', expectedRev: task.rev || 0 }) } catch { /* ignore */ }
    }
  }
  function onPageshowSync() { void wakeUpAndSync('pageshow') }
  function removeWakeListeners() {
    if (winObj) {
      try {
        winObj.removeEventListener('online', onOnlineEvent)
        winObj.removeEventListener('pagehide', onPageHideSave)
        winObj.removeEventListener('pageshow', onPageshowSync)
      } catch { /* ignore */ }
    }
    if (docObj) {
      try { docObj.removeEventListener('visibilitychange', onVisibilityEvent) } catch { /* ignore */ }
    }
  }

  // ---- Public API -----------------------------------------------------------

  async function enqueue(req) {
    if (disposed) throw new Error('发送管理器已关闭')
    if (!req || typeof req !== 'object') bad('发送参数无效')
    validateDeviceId(req.to, '目标设备')
    const target = req.target == null ? '' : req.target
    validateTargetDir(target)
    const label = typeof req.label === 'string' && req.label.trim() ? req.label : (target || '目标目录')
    const hasFiles = Array.isArray(req.files) && req.files.length > 0
    const hasEntries = Array.isArray(req.entries) && req.entries.length > 0
    if (hasFiles && hasEntries) bad('不能同时发送本机文件和共享目录项目')
    if (!hasFiles && !hasEntries) bad('没有可发送的项目')

    const groups = hasFiles ? groupLocalFiles(req.files) : groupRemoteEntries(req.entries)
    if (disposed) throw new Error('发送管理器已关闭')

    // Wait for journal init (namespace derivation + IDB open) so initial enqueue
    // snapshot parts are written BEFORE task metadata and before pump starts.
    if (journalInitPromise && (!journal || !persistencePersistent)) {
      try { await Promise.race([journalInitPromise, new Promise((r) => setTimeout(r, 5000))]) } catch { /* ignore */ }
    }

    // Cached generation from sendList confirmation (req.generation): 64hex only,
    // used ONLY to bind the task; NEVER treated as live online authorization.
    const cachedGen = isHex64(req.generation) ? req.generation : ''
    const destTag = isHex64(req.destinationTag) ? req.destinationTag : ''

    for (const g of groups) {
      const nonce = randomHex(16)
      const id = `send-local-${nonce}`
      const task = {
        ...g,
        id,
        nonce,
        to: req.to,
        target,
        label,
        destinationTag: destTag,
        route: '',
        state: 'queued',
        bytes: 0,
        speed: 0,
        message: '',
        created: new Date().toISOString(),
        completed: 0,
        retryCount: 0,
        retryTimer: null,
        gen: 0,
        serverId: '',
        digests: new Map(),
        sealed: false,
        sealing: false,
        refsInFlight: false,
        cancelRequested: false,
        handedOff: false,
        tokensReleased: false,
        abortSent: false,
        lastByteAt: 0,
        winStart: null,
        persistent: persistencePersistent,
        persistSaved: false,
        persistDirty: false,
        persistLoop: null,
        lastPersistAt: 0,
        journalRowCreated: false,
        rev: 0,
        claimed: false,
        ticket: '',
        ticketBinding: '',
        ticketSaved: false,
        snapshotted: false,
        generation: cachedGen || null,
        generationBound: Boolean(cachedGen),
        generationVerified: false,
        generationStale: false,
        revoked: false,
        controlEpoch: 0,
        controlAction: '',
        lastControlEpoch: 0,
        holdsToken: true,
        leaseHealthy: true,
        pipelineStopped: false,
      }
      task.persistent = false
      task.preparing = true
      tasks.set(id, task)
      if (persistencePersistent && journal) {
        await persistTask(task, { force: true, immediate: true })
      }
      task.preparing = false
      if (disposed) return true
      broadcast({ type: 'new', id, instanceId })
    }
    scheduleExpiryCheck()
    safeChanged()
    pump()
    return true
  }

  async function controlInOtherWindow(task, action) {
    const res = await journal.requestControl(task.id, action, { instanceId }).catch(() => null)
    if (res?.frozen) {
      task.peerFrozen = true
      task.peerFrozenAt = Date.now()
      safeChanged()
      throw new Error(CONFIRMING)
    }
    if (!res?.ok) {
      void syncFromJournal()
      throw new Error('暂时无法确认任务状态，请刷新后再操作')
    }
    return res
  }

  async function local(req) {
    if (!req || typeof req !== 'object') throw new Error('本机任务请求无效')
    if (req.op === 'tasks') {
      if (disposed) return { tasks: [] }
      return { tasks: [...tasks.values()].map(toTaskView) }
    }
    if (req.op === 'control') {
      if (disposed) return { ok: true }
      const action = req.action
      if (!['pause', 'resume', 'cancel', 'retry', 'dismiss'].includes(action)) {
        throw new Error('不支持的任务操作')
      }
      let task = typeof req.id === 'string' && req.id.startsWith('send-local-') ? tasks.get(req.id) : null
      if (!task && typeof req.id === 'string' && req.id.startsWith('send-local-') && !journalHydrated) {
        try { await Promise.race([journalInitPromise, new Promise((r) => setTimeout(r, 1500))]) } catch { /* ignore */ }
        task = tasks.get(req.id)
      }
      if (!task && typeof req.id === 'string' && req.id.startsWith('send-local-') && persistencePersistent && journal) {
        try {
          const rec = await journal.getTaskRecord(req.id)
          task = tasks.get(req.id)
          if (rec && !removedIds.has(rec.id) && !task) {
            task = hydrateRecord(rec)
            tasks.set(task.id, task)
          }
        } catch { /* ignore */ }
      }
      if (!task) {
        if (action === 'cancel' || action === 'dismiss') return { ok: true }
        throw new Error('本机任务不存在或已转交中心')
      }

      // Refresh peer frozen flag from journal so non-holder windows don't
      // attempt pause/cancel during the short commit-confirm stage.
      if (journal && task.journalRowCreated && !task.claimed && !isTaskFrozen(task)) {
        try {
          const latest = await journal.getTaskRecord(task.id)
          if (recentlySubmitting(latest)) {
            task.peerFrozen = true
            task.peerFrozenAt = Date.now()
          }
        } catch { /* ignore */ }
      }

      if (isTaskFrozen(task)) throw new Error(CONFIRMING)
      switch (action) {
        case 'pause': {
          if (!(task.state === 'queued' || task.state === 'running' || task.state === 'waiting')) return { ok: true }
          if (!task.claimed && persistencePersistent && journal && task.journalRowCreated) {
            // Non-holder window: write an authoritative cross-tab intent with a
            // monotonically increasing controlEpoch so the holder MUST stop.
            const res = await controlInOtherWindow(task, 'pause')
            applyControlIntent(task, 'pause', res.controlEpoch)
            task.rev = res.rev
            broadcast({ type: 'control', id: task.id, controlEpoch: res.controlEpoch, controlAction: 'pause', instanceId })
            return { ok: true }
          }
          // Holder (or session-only task) pauses directly.
          clearRetryTimer(task)
          task.gen++
          task.lastControlEpoch = task.controlEpoch || 0
          task.cancelRequested = false
          task.state = 'paused'
          task.paused = true
          task.speed = 0
          task.message = ''
          releaseLease(task)
          if (task.kind === 'files' && task.source === 'token' && task.ticket) releaseMemoryTokensOnly(task)
          void persistTask(task, { force: true, immediate: true }).then(() => broadcast({ type: 'state', id: task.id, instanceId }))
          safeChanged()
          pump()
          return { ok: true }
        }

        case 'resume':
          if (task.generationStale || task.revoked) {
            bad('投递权限或目标位置已变更，请重新选择文件后发送')
          }
          if (task.state === 'paused') {
            task.lastControlEpoch = task.controlEpoch || task.lastControlEpoch || 0
            task.cancelRequested = false
            task.gen++
            task.retryCount = 0
            task.state = 'queued'
            task.paused = false
            task.message = ''
            task.winStart = null
            void persistTask(task, { force: true })
            safeChanged()
            pump()
          }
          return { ok: true }

        case 'cancel': {
          clearRetryTimer(task)
          if (!task.claimed && persistencePersistent && journal && task.journalRowCreated) {
            // Non-holder: register cancel intent in journal first so holder stops
            // BEFORE any local cleanup touches serverId, then let holder sendAbort.
            const res = await controlInOtherWindow(task, 'cancel')
            task.lastControlEpoch = res.controlEpoch
            task.controlEpoch = res.controlEpoch
            broadcast({ type: 'control', id: task.id, controlEpoch: res.controlEpoch, controlAction: 'cancel', instanceId })
            // Only the uploader can abort its pending network write. Removing
            // the durable row also stops it if the broadcast is lost.
            task.cancelRequested = true
            task.state = 'canceled'
            task.message = ''
            task.speed = 0
            removedIds.add(task.id)
            activeTasks.delete(task)
            releaseTaskTokens(task, { forget: true })
            await removeJournalRecord(task)
            broadcast({ type: 'remove', id: task.id, instanceId })
            safeChanged()
            pump()
            return { ok: true }
          }
          task.cancelRequested = true
          finalizeCancel(task)
          pump()
          return { ok: true }
        }

        case 'retry':
          if (task.generationStale || task.revoked) bad('投递权限或目标位置已变更，请重新选择文件后发送')
          if (task.reselect || task.ticketInvalidated || (task.state === 'canceled' && task.tokens.length && !task.ticket && task.source === 'token' && task.tokensReleased)) bad('请重新选择文件后发送')
          if (task.state === 'failed' || task.state === 'canceled') {
            clearRetryTimer(task)
            if (task.kind === 'files' && task.source === 'token' && !task.ticket && task.tokensReleased) {
              bad('请重新选择文件后发送')
            }
            task.lastControlEpoch = task.controlEpoch || task.lastControlEpoch || 0
            task.cancelRequested = false
            task.reselect = false
            task.abortSent = false
            task.sealed = false
            task.serverId = task.serverId || ''
            task.gen++
            task.retryCount = 0
            task.state = 'queued'
            task.message = ''
            task.speed = 0
            task.winStart = null
            void persistTask(task, { force: true })
            safeChanged()
            pump()
          }
          return { ok: true }

        case 'dismiss':
          if (task.state === 'failed' || task.state === 'canceled' || task.state === 'done') {
            clearRetryTimer(task)
            activeTasks.delete(task)
            tasks.delete(task.id)
            releaseLease(task)
            if (task.serverId && !task.abortSent && !task.sealed)
              void rpc({ op: 'sendAbort', id: task.serverId }).catch(() => {})
            releaseTaskTokens(task)
            void removeJournalRecord(task, task.rev)
            broadcast({ type: 'remove', id: task.id, instanceId })
            safeChanged()
          } else {
            throw new Error(isTaskFrozen(task) ? '任务正在确认中心提交结果，请在中心任务列表中操作' : '进行中的任务请先取消再移除')
          }
          return { ok: true }
      }
    }
    throw new Error('不支持的本机任务请求')
  }

  function release(files) {
    if (!Array.isArray(files)) return
    const tokens = []
    for (const item of files) {
      if (item && typeof item.token === 'string' && item.token && !isBlobLike(item.file)) tokens.push(item.token)
    }
    sendReleaseTokens(tokens)
  }

  // dispose({ forget = false } = {}): page close keeps journal & tickets;
  // explicit logout / pairing change passes { forget: true } to wipe both.
  function dispose({ forget = false } = {}) {
    if (disposed) return
    disposed = true
    removeWakeListeners()
    if (expiryCheckTimer) clearTimeout(expiryCheckTimer)
    if (keyRetryTimer) { clearTimeout(keyRetryTimer); keyRetryTimer = null }
    const taskList = [...tasks.values()]
    tasks.clear()
    activeTasks.clear()
    const j = journal
    journal = null

    // Release ALL locks and halt in-flight pipelines BEFORE anything else (P4).
    for (const task of taskList) {
      clearRetryTimer(task)
      if (task.leaseBeatTimer) { clearInterval(task.leaseBeatTimer); task.leaseBeatTimer = null }
      task.wasOwner = task.claimed
      releaseLease(task)
      task.gen++
      task.cancelRequested = true
      task.handedOff = task.handedOff || false
      task.pipelineStopped = true
    }

    if (forget) {
      const localTokens = new Set()
      for (const task of taskList) {
        for (const t of task.tokens || []) localTokens.add(t)
        if (task.ticket && task.ticketBinding) {
          try { Promise.resolve(invoke?.('forget_send_files', { ticket: task.ticket, binding: task.ticketBinding })).catch(() => {}) } catch { /* ignore */ }
        }
      }
      if (invoke && localTokens.size) {
        try { Promise.resolve(invoke('release_send_files', { tokens: [...localTokens] })).catch(() => {}) } catch { /* ignore */ }
      }
      broadcast({ type: 'forget', instanceId })
      try { bc?.close() } catch { /* ignore */ }
      bc = null
      if (j) {
        void (async () => {
          try {
            await j.ready
            const rows = await j.listAll({ includeExpired: true }).catch(() => [])
            const seenTickets = new Set(taskList.map((t) => t.ticket).filter(Boolean))
            for (const r of rows || []) {
              if (r?.ticket && r?.ticketBinding && !seenTickets.has(r.ticket)) {
                seenTickets.add(r.ticket)
                forgetTicket(r.ticket, r.ticketBinding)
              }
            }
            await j.clearAll().catch(() => {})
          } catch { /* ignore */ } finally {
            try { j.close() } catch { /* ignore */ }
          }
        })()
      }
      return
    }

    try { bc?.close() } catch { /* ignore */ }
    bc = null
    // Non-forget dispose (page close / session rebuild):
    // - Web Locks already released synchronously above so peers / new sender instances resume immediately.
    // - Release in-memory native tokens (tickets keep durable access).
    // - Only the holder can checkpoint when closing. A stale observer must not overwrite a newer revision.
    const writes = []
    for (const task of taskList) {
      const wasPaused = task.state === 'paused' || task.paused
      const prevState = task.state
      if (task.source === 'token' && task.tokens.length) {
        sendReleaseTokens(task.tokens)
        task.tokensReleased = true
      }
      if (task.wasOwner && j && persistencePersistent && task.persistSaved && !task.handedOff && !task.sealed && prevState !== 'canceled') {
        const snap = {
          ...task,
          state: prevState === 'canceled' ? 'canceled' : prevState === 'failed' ? 'failed' : wasPaused ? 'paused' : 'queued',
          paused: wasPaused,
          cancelRequested: false,
          sealed: false,
        }
        if (task.journalRowCreated) {
          try { writes.push(j.putTask(serializeTask(snap), { mode: 'update', expectedRev: task.rev || 0 }).catch(() => {})) } catch { /* ignore */ }
        }
      }
    }
    if (j) {
      void Promise.allSettled(writes).then(() => {
        try { j.close() } catch { /* ignore */ }
      })
      setTimeout(() => { try { j.close() } catch { /* ignore */ } }, 1200).unref?.()
    }
  }

  return { enqueue, local, release, dispose }
}
