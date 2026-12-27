// Offline regression tests for windows/ui/sender.js
// Run: node windows/tests/sender.mjs
// Uses only Node built-ins (node:test, node:assert, node:crypto) and an in-memory mock center.
// Never touches the network, real user files, or service configuration.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { createSender } from '../ui/sender.js'
import { createSendPlaces } from '../ui/send-places.js'

const CHUNK = 768 * 1024

function patternBytes(size, seed = 7) {
  const b = new Uint8Array(size)
  let x = seed >>> 0
  for (let i = 0; i < size; i++) {
    x = (x * 1664525 + 1013904223) >>> 0
    b[i] = x >>> 24
  }
  return b
}

function sha256(u8) {
  return crypto.createHash('sha256').update(u8).digest('hex')
}

function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

function fromB64(s) {
  return new Uint8Array(Buffer.from(s, 'base64'))
}

function mockBlob(bytes, lastModified = 1700000000000) {
  const copy = new Uint8Array(bytes)
  return {
    size: copy.length,
    lastModified,
    slice(a, b) {
      const sub = copy.slice(a, b)
      return { arrayBuffer: async () => sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength) }
    },
  }
}

function bytesEqual(a, b) {
  assert.equal(a.length, b.length)
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * In-memory model of the center contract with strict offset idempotency,
 * nonce idempotency, seal idempotency, fault hooks, and disconnect simulation.
 */
class MockCenter {
  constructor() {
    this.tasksById = new Map() // sealed or staging upload id -> state
    this.byNonce = new Map()
    this.serverTasks = [] // CopyTask rows once sealed
    this.calls = []
    this.online = true
    this.failNext = [] // array of predicates/fns (req) => Error | null
    this.onChunk = null // async hook before processing chunk
    this.beforeSeal = null // async hook before seal completes
    this.onSendStart = null
    this.canTransfer = true
    this.denyOps = new Set()
    this.releaseDelayMs = 0
  }

  disconnect(err = new Error('网络连接已断开')) {
    this.online = false
    this.disconnectErr = err
  }

  reconnect() {
    this.online = true
  }

  call = async (req) => {
    const cleanReq = { ...req }
    this.calls.push(cleanReq)
    if (!this.online) throw this.disconnectErr || new Error('网络连接已断开')
    if (this.denyOps.has(req.op)) throw new Error('没有权限执行跨设备发送')
    if (this.failNext.length) {
      const fn = this.failNext.shift()
      const err = await fn(req)
      if (err) throw err
    }

    switch (req.op) {
      case 'sendStart': {
        assert.equal(this.canTransfer, true, 'sendStart requires canTransfer')
        assert.match(String(req.nonce), /^[0-9a-f]{32}$/)
        assert.ok(typeof req.to === 'string' && req.to)
        assert.ok(typeof req.target === 'string')
        assert.ok(Array.isArray(req.files) && req.files.length > 0)
        const serialized = JSON.stringify({ nonce: req.nonce, to: req.to, target: req.target, files: req.files })
        if (this.byNonce.has(req.nonce)) {
          const prev = this.byNonce.get(req.nonce)
          assert.equal(prev.serialized, serialized, 'same nonce with different params must fail')
          if (prev.sealed) return { id: prev.id, offset: prev.total, sealed: true }
          return { id: prev.id, offset: prev.received, sealed: false }
        }
        if (this.onSendStart) await this.onSendStart(req)
        const total = req.files.reduce((s, f) => s + (f.dir ? 0 : f.size), 0)
        const id = `center-${crypto.randomBytes(6).toString('hex')}`
        const st = { id, nonce: req.nonce, serialized, to: req.to, target: req.target, files: req.files, total, received: 0, bytes: new Uint8Array(total), sealed: false, aborted: false }
        this.byNonce.set(req.nonce, st)
        this.tasksById.set(id, st)
        return { id, offset: 0, sealed: false }
      }
      case 'sendChunk': {
        const st = this.tasksById.get(req.id)
        assert.ok(st, `unknown upload id ${req.id}`)
        assert.ok(!st.sealed && !st.aborted, 'cannot write sealed or aborted upload')
        if (this.onChunk) await this.onChunk(req, st)
        const data = fromB64(req.body)
        assert.ok(data.length <= CHUNK, 'chunk exceeds 768 KiB')
        assert.ok(data.length > 0, 'empty chunk must not be sent')
        if (req.offset !== st.received) {
          throw new Error(`分块偏移错误：期望 ${st.received}，收到 ${req.offset}`)
        }
        assert.ok(req.offset + data.length <= st.total, 'chunk overflows total size')
        st.bytes.set(data, req.offset)
        st.received += data.length
        return { offset: st.received, digest: sha256(data) }
      }
      case 'sendSeal': {
        const st = this.tasksById.get(req.id)
        assert.ok(st)
        if (this.beforeSeal) await this.beforeSeal(req, st)
        if (!st.sealed) {
          assert.equal(st.received, st.total, 'cannot seal incomplete upload')
          st.sealed = true
          this.serverTasks.push({ id: st.id, name: st.files[0].path, state: 'running', bytes: st.total, total: st.total, delivery: true })
        }
        return { id: st.id, sealed: true }
      }
      case 'sendAbort': {
        const st = this.tasksById.get(req.id)
        if (st && !st.sealed) {
          st.aborted = true
          this.tasksById.delete(st.id)
        }
        return { ok: true }
      }
      case 'sendRefs': {
        assert.equal(this.canTransfer, true)
        assert.ok(Array.isArray(req.items) && req.items.length === 1)
        if (this.byNonce.has(req.nonce)) {
          const prev = this.byNonce.get(req.nonce)
          assert.ok(prev.isRefs)
          assert.equal(prev.to, req.to)
          assert.equal(prev.target, req.target)
          assert.deepEqual(prev.items, req.items)
          return { id: prev.id, sealed: true }
        }
        const id = `ref-${crypto.randomBytes(6).toString('hex')}`
        this.byNonce.set(req.nonce, { nonce: req.nonce, id, isRefs: true, to: req.to, target: req.target, items: req.items, sealed: true })
        this.serverTasks.push({ id, name: req.items[0].path, state: 'waiting', bytes: 0, total: 0, delivery: true })
        return { id, sealed: true }
      }
      default:
        throw new Error(`unexpected op ${req.op}`)
    }
  }
}

function makeNativeEnv(filesMap) {
  // filesMap: Map<token, {bytes:Uint8Array, lastModified:number}>
  const released = []
  const reads = []
  const store = new Map(filesMap)
  const invoke = async (name, args) => {
    if (name === 'release_send_files') {
      assert.ok(Array.isArray(args.tokens))
      released.push(...args.tokens)
      return { ok: true }
    }
    if (name === 'read_send_chunk') {
      assert.deepEqual(Object.keys(args).sort(), ['length', 'offset', 'token'])
      assert.ok(args.length > 0 && args.length <= CHUNK)
      reads.push({ ...args })
      const f = store.get(args.token)
      if (!f) throw new Error('文件授权已失效')
      if (f.origSize === undefined) f.origSize = f.bytes.length
      if (f.bytes.length !== f.origSize) {
        throw new Error('文件大小或修改时间已变动，拒绝读取')
      }
      const curLen = f.bytes.length
      if (args.offset + args.length > curLen) {
        // Simulate Rust returning shorter read when truncated or throwing
        const sub = f.bytes.subarray(args.offset, Math.max(args.offset, curLen))
        return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength)
      }
      const sub = f.bytes.subarray(args.offset, args.offset + args.length)
      return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength)
    }
    throw new Error(`unexpected invoke ${name}`)
  }
  return { invoke, released, reads, store }
}

async function waitFor(fn, { timeout = 3000, interval = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((r) => setTimeout(r, interval))
  }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('01 接口形状、id 前缀、delivery 标记与顶层分组（独立 nonce / 空目录 / 顺序）', async () => {
  const center = new MockCenter()
  const s = createSender({ call: center.call })
  assert.deepEqual(Object.keys(s).sort(), ['dispose', 'enqueue', 'local', 'release'])
  assert.equal(s.localTasks, undefined)

  const a1 = patternBytes(100, 1)
  const a2 = patternBytes(200, 2)
  const b1 = patternBytes(50, 3)
  const entries = [
    { path: '项目/子/a.txt', size: a1.length, file: mockBlob(a1) },
    { path: '项目/空目录', dir: true, size: 0 },
    { path: '项目/b.bin', size: a2.length, file: mockBlob(a2) },
    { path: '项目/子/空2', dir: true, size: 0 },
    { path: '单文件.pdf', size: b1.length, file: mockBlob(b1) },
  ]
  assert.equal(await s.enqueue({ to: 'dev-nas', target: '', label: 'NAS / 根目录', files: entries }), true)
  const { tasks } = await s.local({ op: 'tasks' })
  assert.equal(tasks.length, 2)
  const folderTask = tasks.find((t) => t.name === '项目')
  const fileTask = tasks.find((t) => t.name === '单文件.pdf')
  assert.ok(folderTask && fileTask)
  assert.notEqual(folderTask.id, fileTask.id)
  assert.ok(tasks.every((t) => t.id.startsWith('send-local-') && t.delivery === true))
  assert.equal(folderTask.total, 300)
  assert.equal(folderTask.files, 2)
  assert.equal(fileTask.total, 50)

  // Each top-level item has its own nonce and its own sendStart.
  await waitFor(() => center.serverTasks.length === 2, { label: 'both handoffs' })
  assert.equal((await s.local({ op: 'tasks' })).tasks.length, 0, 'handed-off local tasks removed')
  assert.equal(center.byNonce.size, 2)
  const folderStart = center.calls.find((c) => c.op === 'sendStart' && c.files.length === 4)
  assert.deepEqual(folderStart.files.map((f) => f.path), ['项目/子/a.txt', '项目/空目录', '项目/b.bin', '项目/子/空2'])
  assert.deepEqual(folderStart.files.map((f) => f.dir), [false, true, false, true])
  const st = [...center.byNonce.values()].find((v) => !v.isRefs && v.files.length === 4)
  assert.ok(bytesEqual(st.bytes, concat([a1, a2])), 'folder stream concatenates non-dir files in input order')
  s.dispose()
})

test('02 参数与路径安全校验：拒绝目录注入、隐藏文件、超限、混合源、共享父子重叠', async () => {
  const center = new MockCenter()
  const s = createSender({ call: center.call })
  const b = mockBlob(patternBytes(10))
  const base = { to: 'dev', target: 'inbox', label: 'NAS / inbox' }
  const badCases = [
    { ...base, files: [] },
    { ...base, files: [{ path: '../escape.txt', size: 10, file: b }] },
    { ...base, files: [{ path: 'a/../../b.txt', size: 10, file: b }] },
    { ...base, files: [{ path: '/abs.txt', size: 10, file: b }] },
    { ...base, files: [{ path: 'a\\b.txt', size: 10, file: b }] },
    { ...base, files: [{ path: 'C:evil.txt', size: 10, file: b }] },
    { ...base, files: [{ path: '.env', size: 10, file: b }] },
    { ...base, files: [{ path: 'dir/.git/config', size: 10, file: b }] },
    { ...base, files: [{ path: 'dir/Thumbs.db', size: 10, file: b }] },
    { ...base, files: [{ path: 'dup.txt', size: 10, file: b }, { path: 'dup.txt', size: 10, file: b }] },
    { ...base, files: [{ path: 'same', size: 10, file: b }, { path: 'same/x.txt', size: 10, file: b }] },
    { ...base, files: [{ path: 'bad.txt', size: -1, file: b }] },
    { ...base, files: [{ path: 'no-source.txt', size: 10 }] },
    { ...base, files: [{ path: `${'a'.repeat(40)}/x`.replace('x', 'b'.repeat(1100)), size: 10, file: b }] },
    { ...base, files: Array.from({ length: 101 }, (_, i) => ({ path: `root${i}/f`, size: 1, file: mockBlob(new Uint8Array(1)) })) },
    { ...base, target: '../outside', files: [{ path: 'a.txt', size: 10, file: b }] },
    { ...base, to: '', files: [{ path: 'a.txt', size: 10, file: b }] },
    { ...base, files: [{ path: 'a.txt', size: 10, file: b }], entries: [{ device: 'd', path: 'p' }] },
    { ...base, entries: [{ device: 'd', path: 'docs' }, { device: 'd', path: 'docs/sub' }] },
  ]
  for (const c of badCases) {
    await assert.rejects(s.enqueue(c), (e) => e instanceof Error)
  }
  // Depth > 32
  const deep = Array.from({ length: 33 }, (_, i) => `d${i}`).join('/')
  await assert.rejects(s.enqueue({ ...base, files: [{ path: deep, size: 1, file: b }] }))
  assert.equal(center.calls.length, 0, 'invalid input must not hit server')
  s.dispose()
})

test('03 大文件跨多块字节比对（跨文件边界 span）+ SHA-256 digest 校验', async () => {
  const center = new MockCenter()
  const s = createSender({ call: center.call })
  const f1 = patternBytes(CHUNK + 12345, 11) // crosses chunk boundary
  const f2 = patternBytes(900 * 1024, 22)
  const expected = concat([f1, f2])
  await s.enqueue({
    to: 'nas', target: 'dir/sub', label: 'NAS / dir/sub',
    files: [
      { path: 'bundle/part1.bin', size: f1.length, file: mockBlob(f1) },
      { path: 'bundle/.hidden', dir: true, size: 0 }, // skipped? no: hidden rejected
    ].slice(0, 1).concat([
      { path: 'bundle/part2.bin', size: f2.length, file: mockBlob(f2) },
    ]),
  })
  await waitFor(() => center.serverTasks.length === 1)
  const st = [...center.byNonce.values()][0]
  assert.ok(bytesEqual(st.bytes, expected))
  assert.equal(sha256(st.bytes), sha256(expected))
  const chunkCalls = center.calls.filter((c) => c.op === 'sendChunk')
  assert.ok(chunkCalls.length >= 3)
  assert.ok(chunkCalls.every((c) => fromB64(c.body).length <= CHUNK))
  assert.ok(center.calls.some((c) => c.op === 'sendSeal' && c.id === st.id))
  s.dispose()
})

test('04 原生 token 只传给 invoke 且读取长度精确、release 幂等、绝不发给服务端', async () => {
  const raw = patternBytes(700 * 1024, 99)
  const token = 'tok_SECRET_abc1234567890'
  const env = makeNativeEnv(new Map([[token, { bytes: raw, lastModified: 1 }]]))
  const center = new MockCenter()
  const s = createSender({ call: center.call, invoke: env.invoke })

  await s.enqueue({
    to: 'nas', target: '', label: 'NAS / 根目录',
    files: [{ path: 'photo.raw', size: raw.length, token }],
  })
  await waitFor(() => center.serverTasks.length === 1)
  assert.ok(bytesEqual([...center.byNonce.values()][0].bytes, raw))

  const allRpcText = JSON.stringify(center.calls)
  assert.ok(!allRpcText.includes(token), 'native token leaked into server RPC!')
  assert.ok(!allRpcText.includes('tok_SECRET'), 'token prefix leaked!')
  assert.ok(env.reads.length > 0)
  assert.ok(env.reads.every((r) => r.token === token && r.offset >= 0))
  assert.deepEqual(env.released, [token], 'native token released once on handoff')

  // release() itself must be idempotent & synchronous and never call call()
  const beforeCalls = center.calls.length
  s.release([{ path: 'photo.raw', size: raw.length, token: 'tok_OTHER_9999' }])
  s.release([{ path: 'photo.raw', size: raw.length, token: 'tok_OTHER_9999' }])
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(env.released.filter((t) => t === 'tok_OTHER_9999').length, 2, 'release(tokens) forwards to Rust which is idempotent')
  assert.equal(center.calls.length, beforeCalls)
  s.dispose()
})

test('05 原生文件中途变更（大小变动）导致失败，不静默发送损坏数据，取消后归还 token', async () => {
  const token = 'tok_MUTATE_1'
  const raw = patternBytes(2 * 1024 * 1024, 5)
  const entry = { bytes: raw }
  const env = makeNativeEnv(new Map([[token, entry]]))
  const center = new MockCenter()
  let injected = false
  center.onChunk = async (req) => {
    if (!injected && req.offset === 0) {
      injected = true
      // After first chunk is on server, native file grows -> Rust side rejects subsequent read
      entry.bytes = patternBytes(raw.length + 4096, 777)
    }
  }
  const s = createSender({ call: center.call, invoke: env.invoke })
  await s.enqueue({ to: 'nas', target: '', files: [{ path: 'big.bin', size: raw.length, token }] })
  const task = (await s.local({ op: 'tasks' })).tasks[0]
  await waitFor(async () => (await s.local({ op: 'tasks' })).tasks[0]?.state === 'failed', { label: 'failed on mutation' })
  assert.equal(center.serverTasks.length, 0, 'mutated source must not be sealed')
  assert.ok(env.released.includes(token) === false)
  await s.local({ op: 'control', id: task.id, action: 'cancel' })
  assert.ok(env.released.includes(token), 'token released on cancel after terminal failure')
  s.dispose()
})

test('06 原生文件截断导致读取长度不足而失败；File.lastModified 改变也失败', async () => {
  // 6a: native truncation (offset+length exceeds new size)
  const t1 = 'tok_TRUNC'
  const raw = patternBytes(1024 * 1024, 12)
  const env = makeNativeEnv(new Map([[t1, { bytes: raw }]]))
  const center = new MockCenter()
  let cut = false
  center.onChunk = async (req) => {
    if (!cut && req.offset === 0) {
      cut = true
      // Truncate without expectedSize guard -> read returns fewer bytes than requested
      env.store.get(t1).bytes = raw.subarray(0, CHUNK + 100 * 1024)
    }
  }
  const s = createSender({ call: center.call, invoke: env.invoke })
  await s.enqueue({ to: 'nas', target: '', files: [{ path: 'a.bin', size: raw.length, token: t1 }] })
  await waitFor(async () => (await s.local({ op: 'tasks' })).tasks[0]?.state === 'failed')
  assert.equal(center.serverTasks.length, 0)
  s.dispose()

  // 6b: regular File with changed lastModified
  const b1 = patternBytes(1024, 3)
  const blob = mockBlob(b1, 111)
  const center2 = new MockCenter()
  const s2 = createSender({ call: center2.call })
  await s2.enqueue({ to: 'nas', target: '', files: [{ path: 'm.txt', size: b1.length, file: blob }] })
  await waitFor(() => center2.serverTasks.length === 1) // fast completes; do a gated one to mutate before read
  s2.dispose()

  const center3 = new MockCenter()
  const gate = deferred()
  center3.onSendStart = () => gate.promise
  const b2 = patternBytes(4096, 8)
  const blob2 = mockBlob(b2, 1000)
  const s3 = createSender({ call: center3.call })
  await s3.enqueue({ to: 'nas', target: '', files: [{ path: 'm2.txt', size: b2.length, file: blob2 }] })
  await waitFor(() => center3.calls.some((c) => c.op === 'sendStart'))
  // Simulate OS file replacement between selection and slice
  blob2.slice = (a, z) => mockBlob(patternBytes(4096, 999), 2000).slice(a, z)
  blob2.lastModified = 2000
  gate.resolve()
  await waitFor(async () => (await s3.local({ op: 'tasks' })).tasks[0]?.state === 'failed')
  assert.equal(center3.serverTasks.length, 0)
  s3.dispose()
})

test('07 并行上限 2、排队与真实进度更新', async () => {
  const center = new MockCenter()
  let inFlight = 0
  let peak = 0
  center.onChunk = async (req) => {
    inFlight++
    peak = Math.max(peak, inFlight)
    await new Promise((r) => setTimeout(r, 25))
    inFlight--
  }
  const s = createSender({ call: center.call })
  const files = []
  const expected = new Map()
  for (let i = 0; i < 6; i++) {
    const data = patternBytes(512 * 1024, i + 1)
    expected.set(`f${i}.bin`, data)
    files.push({ path: `f${i}.bin`, size: data.length, file: mockBlob(data) })
  }
  await s.enqueue({ to: 'nas', target: '', files })
  const early = await s.local({ op: 'tasks' })
  assert.ok(early.tasks.filter((t) => t.state === 'running').length <= 2)
  assert.equal(early.tasks.filter((t) => t.state === 'queued').length, 4)
  await waitFor(() => center.serverTasks.length === 6, { timeout: 10000 })
  assert.equal(peak, 2, `expected peak concurrency 2, got ${peak}`)
  for (const st of center.byNonce.values()) {
    assert.ok(bytesEqual(st.bytes, expected.get(st.files[0].path)))
  }
  s.dispose()
})

test('08 暂停 / 继续：暂停后不再发送新块，继续后按服务端 offset 续传', async () => {
  const center = new MockCenter()
  const s = createSender({ call: center.call })
  const raw = patternBytes(5 * 1024 * 1024, 42)
  center.onChunk = async () => { await new Promise((r) => setTimeout(r, 10)) }
  await s.enqueue({ to: 'nas', target: '', files: [{ path: 'movie.bin', size: raw.length, file: mockBlob(raw) }] })
  const task = (await s.local({ op: 'tasks' })).tasks[0]
  await waitFor(() => center.calls.filter((c) => c.op === 'sendChunk').length >= 2)

  await s.local({ op: 'control', id: task.id, action: 'pause' })
  await new Promise((r) => setTimeout(r, 80)) // allow in-flight chunk to settle
  const stateAfterPause = (await s.local({ op: 'tasks' })).tasks[0]
  assert.equal(stateAfterPause.state, 'paused')
  const chunksAtPause = center.calls.filter((c) => c.op === 'sendChunk').length
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(center.calls.filter((c) => c.op === 'sendChunk').length, chunksAtPause, 'no chunks sent while paused')

  await s.local({ op: 'control', id: task.id, action: 'resume' })
  await waitFor(() => center.serverTasks.length === 1)
  const st = [...center.byNonce.values()][0]
  assert.ok(bytesEqual(st.bytes, raw))
  assert.ok(center.calls.filter((c) => c.op === 'sendStart').length >= 2, 'resume re-syncs offset via sendStart')
  s.dispose()
})

test('09 取消未提交任务：尽力 sendAbort、不归入中心已提交、不重复 abort', async () => {
  const center = new MockCenter()
  const s = createSender({ call: center.call })
  const raw = patternBytes(3 * 1024 * 1024, 77)
  center.onChunk = async () => { await new Promise((r) => setTimeout(r, 15)) }
  await s.enqueue({ to: 'nas', target: '', files: [{ path: 'c.bin', size: raw.length, file: mockBlob(raw) }] })
  const task = (await s.local({ op: 'tasks' })).tasks[0]
  await waitFor(() => center.calls.some((c) => c.op === 'sendChunk'))
  await s.local({ op: 'control', id: task.id, action: 'cancel' })
  const view = (await s.local({ op: 'tasks' })).tasks[0]
  assert.equal(view.state, 'canceled')
  await waitFor(() => center.calls.some((c) => c.op === 'sendAbort'))
  assert.equal(center.calls.filter((c) => c.op === 'sendAbort').length, 1)
  assert.equal(center.serverTasks.length, 0)
  assert.equal(center.byNonce.size, 1)

  // dismiss removes canceled task
  assert.deepEqual(await s.local({ op: 'control', id: task.id, action: 'dismiss' }), { ok: true })
  assert.equal((await s.local({ op: 'tasks' })).tasks.length, 0)
  s.dispose()
})

test('10 断网自动恢复：等待重试 -> 重新 sendStart 获取 offset -> 不重发已确认块', async () => {
  const center = new MockCenter()
  const s = createSender({ call: center.call })
  const raw = patternBytes(2.5 * CHUNK | 0, 33)
  const receivedBeforeDrop = []
  center.onChunk = async (req, st) => {
    // Drop connection right before receiving the 2nd chunk
    if (req.offset >= CHUNK && st.received === CHUNK && center.online) {
      receivedBeforeDrop.push(st.received)
      center.disconnect(new Error('socket hang up'))
      setTimeout(() => center.reconnect(), 900)
    }
  }
  await s.enqueue({ to: 'nas', target: '', files: [{ path: 'net.bin', size: raw.length, file: mockBlob(raw) }] })
  await waitFor(async () => (await s.local({ op: 'tasks' })).tasks[0]?.state === 'waiting', { timeout: 3000, label: 'waiting state' })
  assert.equal((await s.local({ op: 'tasks' })).tasks[0].message.includes('重试'), true)
  await waitFor(() => center.serverTasks.length === 1, { timeout: 6000, label: 'resumed & sealed' })
  const st = [...center.byNonce.values()][0]
  assert.ok(bytesEqual(st.bytes, raw), 'bytes exact after reconnect from offset')
  const starts = center.calls.filter((c) => c.op === 'sendStart')
  assert.ok(starts.length >= 2, 'reconnect issues sendStart with same nonce')
  assert.ok(starts.every((c) => c.nonce === starts[0].nonce), 'same nonce across retries')
  s.dispose()
})

test('11 部分提交后 sendStart 网络响应丢失 -> 重试幂等恢复 sealed=true 直接结束，绝不重复 seal', async () => {
  const center = new MockCenter()
  const s = createSender({ call: center.call })
  let droppedSealResp = false
  // Simulate seal succeeded at center, but HTTP response lost (thrown error to client).
  // Implement via call wrapper instead of hook: intercept call return.
  let firstSealDone = null
  const wrappedCall = async (req) => {
    const res = await center.call(req)
    if (req.op === 'sendSeal' && !droppedSealResp) {
      droppedSealResp = true
      firstSealDone = res
      center.disconnect(new Error('response lost after seal'))
      setTimeout(() => center.reconnect(), 700)
      throw new Error('response lost after seal')
    }
    return res
  }
  const s2 = createSender({ call: wrappedCall })
  const raw = patternBytes(150 * 1024, 61)
  await s2.enqueue({ to: 'nas', target: '', files: [{ path: 'exact.dat', size: raw.length, file: mockBlob(raw) }] })
  await waitFor(() => center.serverTasks.length === 1, { timeout: 5000 })
  await new Promise((r) => setTimeout(r, 1500))
  assert.equal(center.serverTasks.length, 1, 'exactly one server task created')
  assert.equal(center.calls.filter((c) => c.op === 'sendSeal').length, 1, 'no blind duplicate sendSeal after commit')
  assert.equal((await s2.local({ op: 'tasks' })).tasks.length, 0, 'local task handed off and removed')
  assert.ok(bytesEqual(center.tasksById.get(firstSealDone.id).bytes, raw))
  s2.dispose()
  s.dispose()
})

test('12 权限拒绝（403 / 权限文案）不可盲目重试，显示明确中文错误，可重试原 nonce', async () => {
  const center = new MockCenter()
  const s = createSender({ call: center.call })
  center.failNext.push(async (req) => {
    if (req.op === 'sendStart') {
      center.denyOps.add('sendStart')
      return new Error('没有权限执行跨设备发送，请在管理中心授权')
    }
    return null
  })
  const raw = patternBytes(1024, 17)
  await s.enqueue({ to: 'nas', target: '', label: 'NAS / 目录', files: [{ path: 'a.bin', size: raw.length, file: mockBlob(raw) }] })
  await waitFor(async () => (await s.local({ op: 'tasks' })).tasks[0]?.state === 'failed')
  await new Promise((r) => setTimeout(r, 1200))
  assert.equal(center.calls.filter((c) => c.op === 'sendStart').length, 1, 'permission error must not blind-retry')
  const failedTask = (await s.local({ op: 'tasks' })).tasks[0]
  assert.ok(failedTask.message.includes('权限') || failedTask.message.includes('授权'))
  const firstNonce = center.calls.find((c) => c.op === 'sendStart').nonce

  // Revoke denial and retry original nonce
  center.denyOps.delete('sendStart')
  await s.local({ op: 'control', id: failedTask.id, action: 'retry' })
  await waitFor(() => center.serverTasks.length === 1)
  const nonces = new Set(center.calls.filter((c) => c.op === 'sendStart').map((c) => c.nonce))
  assert.deepEqual([...nonces], [firstNonce], 'retry uses original nonce')
  s.dispose()
})

test('13 错序 / 偏移冲突：服务端拒绝旧 offset 后客户端从服务端 offset 恢复且不重复数据', async () => {
  const center = new MockCenter()
  const raw = patternBytes(CHUNK + 64 * 1024, 101)
  // Simulate lost ack after first chunk: center advances, client throws network error.
  let dropAck = true
  const wrapped = async (req) => {
    const res = await center.call(req)
    if (req.op === 'sendChunk' && req.offset === 0 && dropAck) {
      dropAck = false
      throw new Error('chunk ack timeout (network)')
    }
    return res
  }
  const s2 = createSender({ call: wrapped })
  await s2.enqueue({ to: 'nas', target: '', files: [{ path: 'o.bin', size: raw.length, file: mockBlob(raw) }] })
  await waitFor(() => center.serverTasks.length === 1, { timeout: 6000 })
  const st = [...center.byNonce.values()][0]
  assert.ok(bytesEqual(st.bytes, raw))
  assert.equal(center.serverTasks.length, 1)
  // Second chunk must NOT have been sent with offset 0 after reconnect (resumed from CHUNK).
  const chunkOffsets = center.calls.filter((c) => c.op === 'sendChunk').map((c) => c.offset)
  assert.deepEqual(chunkOffsets, [0, CHUNK], `expected resume from CHUNK without duplicate offset 0, got ${chunkOffsets}`)
  s2.dispose()
})

test('14 错序 sendChunk 返回 offset 不一致时重同步而非盲目跳过字节', async () => {
  const center = new MockCenter()
  let corruptOnce = true
  const wrapped = async (req) => {
    const res = await center.call(req)
    if (req.op === 'sendChunk' && corruptOnce) {
      corruptOnce = false
      return { offset: req.offset + 1, digest: res.digest } // bogus offset
    }
    return res
  }
  const s = createSender({ call: wrapped })
  const raw = patternBytes(200 * 1024, 55)
  await s.enqueue({ to: 'nas', target: '', files: [{ path: 'b.bin', size: raw.length, file: mockBlob(raw) }] })
  await waitFor(() => center.serverTasks.length === 1, { timeout: 6000 })
  assert.ok(bytesEqual([...center.byNonce.values()][0].bytes, raw))
  s.dispose()
})

test('15 sendRefs 一次一项、同源 nonce 幂等、成功后转交中心并触发 changed', async () => {
  const center = new MockCenter()
  let changedCount = 0
  const s = createSender({ call: center.call, changed: () => { changedCount++ } })
  await s.enqueue({
    to: 'nas', target: '', label: 'NAS / 根目录',
    entries: [
      { device: 'mac', path: '共享/文档', name: '文档', dir: true, size: 0 },
      { device: 'mac', path: '共享/a.iso', name: 'a.iso', dir: false, size: 12345 },
    ],
  })
  await waitFor(() => center.serverTasks.length === 2)
  await waitFor(async () => (await s.local({ op: 'tasks' })).tasks.length === 0)
  const refsCalls = center.calls.filter((c) => c.op === 'sendRefs')
  assert.equal(refsCalls.length, 2)
  assert.ok(refsCalls.every((c) => c.items.length === 1))
  assert.ok(changedCount >= 2)
  s.dispose()
})

test('16 取消恰逢 sendSeal 在途（新冻结契约）：提交确认短阶段冻结拒绝取消，封包完成后交接且不发 sendAbort', async () => {
  const center = new MockCenter()
  const sealGate = deferred()
  center.beforeSeal = async () => { await sealGate.promise }
  const s = createSender({ call: center.call })
  const raw = patternBytes(32 * 1024, 19)
  await s.enqueue({ to: 'nas', target: '', files: [{ path: 'tiny.txt', size: raw.length, file: mockBlob(raw) }] })
  await waitFor(() => center.calls.some((c) => c.op === 'sendSeal'))
  const task = (await s.local({ op: 'tasks' })).tasks[0]
  assert.equal(task.state, 'running')
  assert.equal(task.frozen, true, 'frozen flag exposed during sendSeal')
  await assert.rejects(
    s.local({ op: 'control', id: task.id, action: 'cancel' }),
    /中心任务/,
    'cancel during seal is rejected with explicit instruction'
  )
  assert.equal((await s.local({ op: 'tasks' })).tasks[0].state, 'running', 'task never pretends to cancel during seal')
  sealGate.resolve()
  await waitFor(() => center.serverTasks.length === 1)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(center.serverTasks.length, 1, 'task handed to center')
  assert.equal(center.calls.filter((c) => c.op === 'sendAbort').length, 0, 'never abort a sealed task')
  assert.equal((await s.local({ op: 'tasks' })).tasks.length, 0)
  s.dispose()
})

test('17 dispose 退出销毁：未完成任务被丢弃、原生 token 归还、之后绝不调用 call / invoke 读取', async () => {
  const center = new MockCenter()
  const token = 'tok_DISPOSE_123'
  const env = makeNativeEnv(new Map([[token, { bytes: patternBytes(2 * 1024 * 1024, 3) }]]))
  const s = createSender({ call: center.call, invoke: env.invoke })
  center.onChunk = async () => { await new Promise((r) => setTimeout(r, 30)) }
  await s.enqueue({
    to: 'nas', target: '',
    files: [
      { path: 'd1.bin', size: 2 * 1024 * 1024, token },
      { path: 'd2.bin', size: 100, file: mockBlob(new Uint8Array(100)) },
    ],
  })
  await waitFor(() => center.calls.length > 0)
  s.dispose()
  const snapshot = center.calls.length
  const readsSnapshot = env.reads.length
  await new Promise((r) => setTimeout(r, 250))
  assert.equal(center.calls.length, snapshot, 'dispose must stop issuing call()')
  assert.equal(env.reads.length, readsSnapshot, 'dispose must stop native reads')
  assert.ok(env.released.includes(token))
  assert.deepEqual(await s.local({ op: 'tasks' }), { tasks: [] })
  await assert.rejects(s.enqueue({ to: 'nas', target: '', files: [{ path: 'x', size: 1, file: mockBlob(new Uint8Array(1)) }] }))
  // dispose is idempotent
  s.dispose()
})

test('18 错误消息脱敏：不泄漏绝对路径或原生 token 到任务 message', async () => {
  const center = new MockCenter()
  const token = 'tok_PRIVATE_99887766'
  const s = createSender({
    call: center.call,
    invoke: async (name) => {
      if (name === 'read_send_chunk') throw new Error(`open /Users/alice/秘密目录/secret.txt denied (${token})`)
      return { ok: true }
    },
  })
  await s.enqueue({ to: 'nas', target: '', files: [{ path: 'secret.txt', size: 100, token }] })
  await waitFor(async () => (await s.local({ op: 'tasks' })).tasks[0]?.state === 'failed')
  const msg = (await s.local({ op: 'tasks' })).tasks[0].message
  assert.ok(!msg.includes(token), 'token in message')
  assert.ok(!msg.includes('/Users/'), 'absolute path in message')
  s.dispose()
})

test('19 在真实浏览器（或 Node WebCrypto）下模块可独立 import 且无宿主依赖', async () => {
  const src = await fs.readFile(new URL('../ui/sender.js', import.meta.url), 'utf8')
  assert.ok(!src.includes('__TAURI__'), 'must not use window.__TAURI__')
  assert.ok(!src.includes('localStorage'), 'must not persist paths/tokens to localStorage')
  assert.ok(!src.includes('innerHTML'))
})

test('20 真实 Edge 浏览器环境运行分块上传与取消（验证 WebCrypto/btoa/File.slice 兼容）', { timeout: 30000 }, async (t) => {
  const pwPath = process.env.PLAYWRIGHT_CORE || new URL('../../macos/desktop/ui/node_modules/playwright-core/index.mjs', import.meta.url).href
  const edgePath = process.env.TEST_BROWSER || process.env.EDGE_PATH || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  let chromium
  try {
    ({ chromium } = await import(pwPath))
  } catch (e) {
    t.skip(`playwright-core 不可用：${e.message}`)
    return
  }
  const browser = await chromium.launch({ executablePath: edgePath, headless: true }).catch(async () => {
    t.skip('本机 Edge 无法启动，跳过浏览器测试')
    return null
  })
  if (!browser) return
  try {
    const page = await browser.newPage()
    await page.route('**/*', async (route) => {
      const pathname = new URL(route.request().url()).pathname
      if (pathname.startsWith('/ui/')) {
        try {
          const body = await fs.readFile(new URL('..' + pathname, import.meta.url))
          return route.fulfill({ body, contentType: 'text/javascript; charset=utf-8' })
        } catch { return route.fulfill({ status: 404, body: '' }) }
      }
      return route.fulfill({ body: '<!doctype html><meta charset="utf-8">', contentType: 'text/html' })
    })
    await page.goto('http://127.0.0.1/')
    const result = await page.evaluate(async (moduleUrl) => {
      const { createSender } = await import(moduleUrl)
      const tasks = new Map()
      const chunks = []
      const call = async (req) => {
        if (req.op === 'sendStart') {
          if (!tasks.has(req.nonce)) tasks.set(req.nonce, { id: 't' + req.nonce.slice(0, 8), offset: 0, bytes: [] })
          const st = tasks.get(req.nonce)
          return { id: st.id, offset: st.offset, sealed: false }
        }
        if (req.op === 'sendChunk') {
          const bin = atob(req.body)
          const u8 = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
          const st = [...tasks.values()].find((x) => x.id === req.id)
          st.bytes.push(u8)
          st.offset += u8.length
          chunks.push(u8.length)
          const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', u8))).map((b) => b.toString(16).padStart(2, '0')).join('')
          return { offset: st.offset, digest }
        }
        if (req.op === 'sendSeal') return { id: req.id, sealed: true }
        return { ok: true }
      }
      const s = createSender({ call })
      const part1 = new Uint8Array(300000).fill(65)
      const part2 = new Uint8Array(700000).fill(66)
      await s.enqueue({
        to: 'nas', target: 'recv', label: 'NAS / recv',
        files: [
          { path: 'folder/a.bin', size: part1.length, file: new File([part1], 'a.bin') },
          { path: 'folder/empty', dir: true, size: 0 },
          { path: 'folder/b.bin', size: part2.length, file: new File([part2], 'b.bin') },
        ],
      })
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const { tasks: list } = await s.local({ op: 'tasks' })
        if (list.length === 0) break
        await new Promise((r) => setTimeout(r, 20))
      }
      const st = [...tasks.values()][0]
      const all = new Uint8Array(st.offset)
      let off = 0
      for (const c of st.bytes) { all.set(c, off); off += c.length }
      const tailOk = all[all.length - 1] === 66 && all[300001] === 66 && all[0] === 65
      s.dispose()
      return { offset: st.offset, expected: 1000000, tailOk, chunks: chunks.length, sealed: st.offset === 1000000 }
    }, '/ui/sender.js')
    assert.deepEqual(result, { offset: 1000000, expected: 1000000, tailOk: true, chunks: 2, sealed: true })
  } finally {
    await browser.close()
  }
})

test('21 丢失首块回执后被同尺寸同时间文件替换，拒绝混合提交', async () => {
  const center = new MockCenter()
  const data = patternBytes(CHUNK + 873, 123)
  const file = {size: data.length, lastModified: 1700000000000, slice(a, b) {return new Blob([data.slice(a, b)])}}
  let dropped = false
  const sender = createSender({call: async req => {
    const res = await center.call(req)
    if (!dropped && req.op === 'sendChunk') {
      dropped = true
      data[0] ^= 255
      data[CHUNK] ^= 255
      throw new Error('网络连接中断')
    }
    return res
  }})
  try {
    await sender.enqueue({to:'nas', target:'', files:[{path:'index.bin', size:data.length, file}]})
    await waitFor(async () => (await sender.local({op:'tasks'})).tasks[0]?.state === 'failed')
    const [task] = (await sender.local({op:'tasks'})).tasks
    assert.match(task.message, /已变化/)
    assert.equal(center.calls.filter(r => r.op === 'sendSeal').length, 0)
    assert.equal(center.calls.filter(r => r.op === 'sendAbort').length, 1)
    await assert.rejects(sender.local({op:'control',id:task.id,action:'retry'}), /重新选择/)
    assert.equal(center.serverTasks.length, 0)
  } finally { sender.dispose() }
})

test('22 中心返回错误摘要时停止并归还原生授权', async () => {
  const center = new MockCenter()
  const token = '1234567890abcdef'.repeat(2)
  const env = makeNativeEnv(new Map([[token,{bytes:patternBytes(500)}]]))
  const sender = createSender({invoke:env.invoke,call:async req => {
    const result = await center.call(req)
    if (req.op === 'sendChunk') result.digest = '0'.repeat(64)
    return result
  }})
  try {
    await sender.enqueue({to:'nas',target:'',files:[{path:'data.bin',size:500,token}]})
    await waitFor(() => env.released.length === 1)
    const [task] = (await sender.local({op:'tasks'})).tasks
    assert.equal(task.state, 'failed')
    assert.match(task.message, /校验失败/)
    assert.equal(center.serverTasks.length,0)
    assert.equal(center.tasksById.size,0)
  } finally {sender.dispose()}
})

test('23 仅确认过的位置可离线选择，配对、退出、过期、撤权与损坏记录均隔离', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const memory = new Map()
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:{
    getItem: (k) => memory.get(k), setItem: (k,v) => memory.set(k,v), removeItem: k => memory.delete(k),
  }})
  const key = crypto.randomBytes(32).toString('hex')
  const root = {op:'sendList',device:'',path:'',offset:0}
  const target = {...root,device:'nas',path:'收件箱/单据'}
  const confirm = {confirm:true,name:'工作站'}
  let status = 200
  const call = async req => {
    if (status === 403) throw Object.assign(new Error('没有授权'),{status})
    if (status === 503) throw new Error('无法连接文件索引，请检查网络或更新中心后重试')
    return {device:req.device,path:req.path,writable:true,canTransfer: status === 200}
  }
  const now = Date.now
  try {
    let recent = createSendPlaces(call,key)
    await recent.list(target)
    assert.equal(memory.size,0)
    await recent.list(target,confirm)
    const [[slot,encrypted]] = memory
    assert.ok(!encrypted.includes(key) && !encrypted.includes('单据') && !encrypted.includes('工作站'))
    recent.dispose()
    status = 503
    recent = createSendPlaces(call,key)
    const offline = await recent.list(root)
    assert.equal(offline.cached,true)
    assert.deepEqual(offline.items.map(p => [p.name,p.online,p.writable]), [['工作站',false,false]])
    const virtual = await recent.list({...target,path:'收件箱'})
    assert.equal(virtual.writable,false)
    assert.equal(virtual.items[0].path,target.path)
    assert.equal((await recent.list(target,confirm)).writable,true)
    await assert.rejects(recent.list({...target,path:'收件箱/另一个目录'}))
    await assert.rejects(createSendPlaces(call,crypto.randomBytes(32).toString('hex')).list(root))
    await assert.rejects(createSendPlaces(call).list(root))
    memory.set(slot,encrypted.slice(0,4) + 'NAGe' + encrypted.slice(8))
    await assert.rejects(createSendPlaces(call,key).list(root))
    memory.set(slot,encrypted)
    Date.now = () => now() + 8 * 86400000
    await assert.rejects(recent.list(root))
    Date.now = now
    status = 403
    await assert.rejects(recent.list(target,confirm), /没有授权/)
    assert.equal(memory.size,0)
    status = 503
    await assert.rejects(recent.list(root))
    status = 200
    await recent.list(target,confirm)
    status = 401
    assert.equal((await recent.list(root)).canTransfer,false)
    assert.equal(memory.size,0)
    status = 200
    const web = createSendPlaces(call)
    await web.list(target,confirm)
    assert.equal(memory.size,0)
    status = 503
    assert.ok((await web.list(root)).cached)
    web.dispose()
    await assert.rejects(web.list(root))
  } finally {
    Date.now = now
    if (previous) Object.defineProperty(globalThis,'localStorage',previous)
    else delete globalThis.localStorage
  }
})

test('24 中心不可达时先在本机排队，恢复后单次送达，断线期间能暂停或取消', async () => {
  const center = new MockCenter()
  center.disconnect(new Error('无法连接文件索引，请检查网络或更新中心后重试'))
  const sender = createSender({call:center.call})
  const bytes = patternBytes(8192)
  const files = ['要发送.pdf','撤回.pdf'].map(path => ({path,size:bytes.length,file:mockBlob(bytes)}))
  try {
    await sender.enqueue({to:'nas',target:'收件',files})
    await waitFor(async () => (await sender.local({op:'tasks'})).tasks.filter(t => t.state === 'waiting').length === 2)
    const [a,b] = (await sender.local({op:'tasks'})).tasks
    await sender.local({op:'control',id:a.id,action:'pause'})
    await sender.local({op:'control',id:b.id,action:'cancel'})
    center.reconnect()
    await new Promise(r => setTimeout(r,850))
    assert.equal(center.serverTasks.length,0)
    await sender.local({op:'control',id:a.id,action:'resume'})
    await waitFor(() => center.serverTasks.length === 1)
    assert.equal(center.serverTasks[0].name,'要发送.pdf')
    assert.deepEqual([...center.tasksById.values()][0].bytes,bytes)
    assert.equal(center.calls.filter(req => req.op === 'sendSeal').length,1)
  } finally {sender.dispose()}
})

// ---------------------------------------------------------------------------
// Durable persistence end-to-end tests (real Edge + isolated 127.0.0.1 HTTP center)
// ---------------------------------------------------------------------------

async function startDurableEnv(t, { userDataDir, online = true } = {}) {
  const http = await import('node:http')
  const fsSync = await import('node:fs')
  const pathMod = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const uiDir = new URL('../ui/', import.meta.url)
  const durableRoot = pathMod.resolve(pathMod.dirname(fileURLToPathSafe(import.meta.url)), '../../build/durable')
  fsSync.mkdirSync(durableRoot, { recursive: true })
  let profileDir = userDataDir
  let cleanupDir = false
  if (!profileDir) {
    profileDir = fsSync.mkdtempSync(pathMod.join(durableRoot, 'sender-e2e-'))
    cleanupDir = true
  }

  const center = {
    online,
    byNonce: new Map(),
    byId: new Map(),
    serverTasks: [],
    calls: [],
    deny: false,
    generation: 'gen-1',
    hooks: {},
  }

  const digestOf = (u8) => crypto.createHash('sha256').update(u8).digest('hex')

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST' && u.pathname === '/rpc') {
      let body = ''
      for await (const chunk of req) body += chunk
      let r
      try { r = JSON.parse(body) } catch { r = {} }
      center.calls.push({ ...r, _at: Date.now() })
      const reply = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
        res.end(JSON.stringify(obj))
      }
      if (!center.online) { reply(503, { error: '中心暂时离线' }); return }
      if (center.deny) { reply(403, { error: '没有权限执行跨设备发送，配对已撤销' }); return }
      if (center.hooks[r.op]) {
        const custom = await center.hooks[r.op](r, center)
        if (custom) { reply(custom.status || 200, custom.body || custom); return }
      }
      if (r.op === 'sendStart') {
        let st = center.byNonce.get(r.nonce)
        const ser = JSON.stringify({ to: r.to, target: r.target, files: r.files })
        if (st && st.ser !== ser) { reply(409, { error: 'nonce 参数不一致' }); return }
        if (!st) {
          const total = r.files.reduce((s, f) => s + (f.dir ? 0 : f.size), 0)
          st = { id: 'up-' + r.nonce.slice(0, 12), nonce: r.nonce, ser, offset: 0, total, sealed: false, aborted: false, parts: new Map(), files: r.files }
          center.byNonce.set(r.nonce, st)
          center.byId.set(st.id, st)
        }
        reply(200, { id: st.id, offset: st.offset, sealed: st.sealed })
        return
      }
      if (r.op === 'sendChunk') {
        const st = center.byId.get(r.id)
        if (!st || st.sealed || st.aborted) { reply(409, { error: '任务不可用' }); return }
        const bytes = Buffer.from(r.body, 'base64')
        if (r.offset !== st.offset) { reply(409, { error: 'offset 不匹配' }); return }
        st.parts.set(r.offset, bytes)
        st.offset += bytes.length
        reply(200, { offset: st.offset, digest: digestOf(bytes) })
        return
      }
      if (r.op === 'sendSeal') {
        const st = center.byId.get(r.id)
        if (!st || st.offset !== st.total) { reply(409, { error: '未完成' }); return }
        if (!st.sealed) {
          st.sealed = true
          const out = Buffer.concat([...st.parts.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]))
          center.serverTasks.push({ id: st.id, name: st.files[0].path, bytes: out, nonce: st.nonce })
        }
        reply(200, { id: st.id, sealed: true })
        return
      }
      if (r.op === 'sendAbort') {
        const st = center.byId.get(r.id)
        if (st && !st.sealed) { st.aborted = true; center.byId.delete(st.id); center.byNonce.delete(st.nonce) }
        reply(200, { ok: true })
        return
      }
      if (r.op === 'sendRefs') {
        let prev = center.byNonce.get(r.nonce)
        if (!prev) {
          prev = { id: 'ref-' + r.nonce.slice(0, 8), sealed: true }
          center.byNonce.set(r.nonce, prev)
          center.serverTasks.push({ id: prev.id, name: r.items[0].path, bytes: new Uint8Array(0), nonce: r.nonce, isRef: true })
        }
        reply(200, { id: prev.id, sealed: true })
        return
      }
      reply(400, { error: 'unknown op' })
      return
    }
    if (u.pathname.startsWith('/ui/')) {
      const filePath = pathMod.join(pathMod.resolve(fileURLToPathSafe(uiDir)), u.pathname.slice('/ui/'.length))
      fs.readFile(filePath).then((buf) => {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
        res.end(buf)
      }).catch(() => { res.writeHead(404); res.end() })
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end('<!doctype html><meta charset="utf-8"><title>durable-test</title>')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  const pwPath = process.env.PLAYWRIGHT_CORE ||
    new URL('../../macos/desktop/ui/node_modules/playwright-core/index.mjs', import.meta.url).href
  const edgePath = process.env.TEST_BROWSER || process.env.EDGE_PATH ||
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  const { chromium } = await import(pwPath)

  async function launch() {
    return chromium.launchPersistentContext(profileDir, { executablePath: edgePath, headless: true })
  }

  const state = {
    port, center, profileDir, online: (v) => { center.online = v },
    url: `http://127.0.0.1:${port}`,
    launch,
    cleanup: async () => {
      server.closeAllConnections?.()
      server.unref()
      await new Promise((r) => server.close(r))
      if (cleanupDir) { try { fsSync.rmSync(profileDir, { recursive: true, force: true }) } catch {} }
    },
  }
  return state
}

import { fileURLToPath as fileURLToPathSafe } from 'node:url'

async function newDurablePage(context, originUrl, opts = {}) {
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route(`${originUrl}/**`, (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/' || url.pathname === '') {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8">' })
    }
    return route.continue()
  })
  if (opts.initScript) await page.addInitScript(opts.initScript)
  await page.goto(originUrl + '/')
  page._pageErrors = errors
  return page
}

async function waitBrowser(fn, { timeout = 15000, interval = 50 } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > deadline) throw new Error('timeout in browser condition')
    await new Promise((r) => setTimeout(r, interval))
  }
}

test('25 真实 Edge 断网重载/恢复：大 Blob 不整块入内存、保留 nonce 与字节断点续传、配额之外持久化标记正确', { timeout: 45000 }, async (t) => {
  const env = await startDurableEnv(t, { online: false })
  let context
  try {
    context = await env.launch()
    const page = await newDurablePage(context, env.url)
    const key = crypto.randomBytes(32).toString('hex')
    const out1 = await page.evaluate(async (key) => {
      const { createSender } = await import('/ui/sender.js')
      const s = createSender({ call: async (req) => {
        const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
        const j = await r.json()
        if (!r.ok) throw Object.assign(new Error(j.error || '网络错误'), { status: r.status })
        return j
      }, journalKey: key })
      // 2.5 MB file = 4 chunks (768K * 3 + tail)
      const size = 2.5 * 1024 * 1024
      const bytes = new Uint8Array(size)
      for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 17) & 255
      // Deterministic expected SHA-256 computed via subtle on stream
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('')
      await s.enqueue({ to: 'nas', target: 'inbox', label: 'NAS/inbox', files: [{ path: 'video.bin', size, file: new Blob([bytes]) }] })
      await new Promise((r) => setTimeout(r, 500))
      const view = (await s.local({ op: 'tasks' })).tasks
      s.dispose() // page close (keep journal)
      return { view, hash, size }
    }, key)
    assert.equal(out1.view.length, 1)
    assert.equal(out1.view[0].persistent, true)
    assert.equal(out1.view[0].state, 'waiting')

    // Reconnect and reload the page (real navigation reload!)
    env.online(true)
    await page.reload()
    const out2 = await page.evaluate(async (key) => {
      const { createSender } = await import('/ui/sender.js')
      const s = createSender({ call: async (req) => {
        const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
        const j = await r.json()
        if (!r.ok) throw Object.assign(new Error(j.error || '网络错误'), { status: r.status })
        return j
      }, journalKey: key })
      window.__s2 = s
      return true
    }, key)
    assert.equal(out2, true)
    try {
      await waitFor(() => env.center.serverTasks.length === 1, { timeout: 15000, label: 'sealed after reload' })
    } catch (e) {
      const dbg = await page.evaluate(() => window.__s2.local({ op: 'tasks' }))
      throw new Error('seal timeout: ' + JSON.stringify({ tasks: dbg.tasks, calls: env.center.calls.map((c) => c.op + (c.offset !== undefined ? '@' + c.offset : '')) }))
    }
    await page.waitForTimeout(300)
    const afterView = await page.evaluate(() => window.__s2.local({ op: 'tasks' }).then((r) => r.tasks))
    assert.deepEqual(afterView, [], 'task removed after handoff')
    const st = env.center.serverTasks[0]
    const { createHash } = crypto
    assert.equal(createHash('sha256').update(st.bytes).digest('hex'), out1.hash, 'full bytes identical after reload')
    assert.equal(env.center.serverTasks.length, 1)
    await context.close()
    context = null

    // Reopen a fresh browser process with same profile: completed task must NOT resurrect
    context = await env.launch()
    const p3 = await newDurablePage(context, env.url)
    const resurrect = await p3.evaluate(async (key) => {
      const { createSender } = await import('/ui/sender.js')
      const s = createSender({ call: async (req) => {
        const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
        return r.json()
      }, journalKey: key })
      await new Promise((r) => setTimeout(r, 600))
      const list = (await s.local({ op: 'tasks' })).tasks
      s.dispose({ forget: true })
      return list
    }, key)
    assert.deepEqual(resurrect, [], 'sealed & handed-off task never reappears after new browser session')
  } finally {
    if (context) await context.close().catch(() => {})
    await env.cleanup()
  }
})

test('26 真实进程崩溃恢复：SIGKILL 浏览器进程后用同一 profile 重启，任务从断点恢复且不重复投递', { timeout: 60000 }, async (t) => {
  const env = await startDurableEnv(t, { online: false })
  let context
  try {
    context = await env.launch()
    const page = await newDurablePage(context, env.url)
    const key = crypto.randomBytes(32).toString('hex')
    const crashData = await page.evaluate(async (key) => {
      const { createSender } = await import('/ui/sender.js')
      const s = createSender({ call: async (req) => {
        const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
        const j = await r.json()
        if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status })
        return j
      }, journalKey: key })
      const bytes = new Uint8Array(1024 * 1024 + 12345)
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 13 + 5) & 255
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('')
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'crash.bin', size: bytes.length, file: new Blob([bytes]) }] })
      await new Promise((r) => setTimeout(r, 700))
      // Force SIGKILL crash (no dispose at all!)
      window.__crashReady = true
      window.__nonceInfo = { hash }
      return { nonce: s.local ? (await s.local({ op: 'tasks' })).tasks[0].id : null, hash }
    }, key)
    await page.evaluate(() => { navigator.locks.request('dummy-hold', () => new Promise(() => {})) })
    // Kill browser process hard (simulate power loss / crash without graceful shutdown)
    const browser = context.browser()
    // Playwright persistent context doesn't expose process directly on browser(); kill child processes via pkill -f userDataDir
    const { execFileSync } = await import('node:child_process')
    try {
      execFileSync('pkill', ['-9', '-f', `user-data-dir=${env.profileDir}`])
    } catch { /* ignore */ }
    context = null
    await new Promise((r) => setTimeout(r, 800))

    // New browser process on same profile
    context = await env.launch()
    const p2 = await newDurablePage(context, env.url)
    env.online(true)
    const ok = await p2.evaluate(async ({ key }) => {
      const { createSender } = await import('/ui/sender.js')
      const s = createSender({ call: async (req) => {
        const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
        const j = await r.json()
        if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status })
        return j
      }, journalKey: key })
      window.__s2 = s
      return true
    }, { key })
    assert.equal(ok, true)
    await waitFor(() => env.center.serverTasks.length === 1, { timeout: 15000, label: 'sealed after crash recovery' })
    await p2.waitForTimeout(400)
    assert.equal(env.center.serverTasks.length, 1, 'exactly one server task created after crash')
    assert.equal(crypto.createHash('sha256').update(env.center.serverTasks[0].bytes).digest('hex'), crashData.hash, 'bytes intact after crash')
    const list = await p2.evaluate(() => window.__s2.local({ op: 'tasks' }).then((r) => r.tasks))
    assert.deepEqual(list, [])
  } finally {
    if (context) await context.close().catch(() => {})
    await env.cleanup()
  }
})

test('27 多标签页并发同源：不重复发送同一任务、不互相删除或误释放他人任务', { timeout: 45000 }, async (t) => {
  const env = await startDurableEnv(t, { online: false })
  let context
  try {
    context = await env.launch()
    const p1 = await newDurablePage(context, env.url)
    const p2 = await newDurablePage(context, env.url)
    const key = crypto.randomBytes(32).toString('hex')
    const callScript = `(req => fetch('/rpc', { method: 'POST', body: JSON.stringify(req) }).then(async r => { const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status }); return j }))`

    // Page 1 enqueues 3 offline tasks (one shared folder 'folder' with 2 files + another root 'solo')
    const ids1 = await p1.evaluate(async ({ key, callSrc }) => {
      const { createSender } = await import('/ui/sender.js')
      const s = createSender({ call: eval(callSrc), journalKey: key })
      window.__s1 = s
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'folder/a.bin', size: 2048, file: new Blob([new Uint8Array(2048).fill(1)]) }] })
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'folder/b.bin', size: 2048, file: new Blob([new Uint8Array(2048).fill(2)]) }] })
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'solo.bin', size: 2048, file: new Blob([new Uint8Array(2048).fill(3)]) }] })
      await new Promise((r) => setTimeout(r, 500))
      return (await s.local({ op: 'tasks' })).tasks.map((t) => ({ id: t.id, name: t.name, persistent: t.persistent }))
    }, { key, callSrc: callScript })
    assert.equal(ids1.length, 3)
    assert.ok(ids1.every((t) => t.persistent))

    // Page 2 opens and adopts the same 3 tasks without starting duplicate uploads while offline
    await p2.evaluate(async ({ key, callSrc }) => {
      const { createSender } = await import('/ui/sender.js')
      const s = createSender({ call: eval(callSrc), journalKey: key })
      window.__s2 = s
    }, { key, callSrc: callScript })
    await p2.waitForTimeout(800)
    const p2Tasks = await p2.evaluate(() => window.__s2.local({ op: 'tasks' }).then((r) => r.tasks))
    assert.equal(p2Tasks.length, 3, 'second tab sees the same 3 persisted tasks')

    // Both tabs reconnect and race to resume at the same instant
    env.online(true)
    await Promise.all([
      p1.evaluate(async () => { const l = (await window.__s1.local({ op: 'tasks' })).tasks; await Promise.all(l.map(t => window.__s1.local({ op: 'control', id: t.id, action: 'resume' }))) }),
      p2.evaluate(async () => { const l = (await window.__s2.local({ op: 'tasks' })).tasks; await Promise.all(l.map(t => window.__s2.local({ op: 'control', id: t.id, action: 'resume' }))) }),
    ])
    await waitFor(() => env.center.serverTasks.length >= 3, { timeout: 20000, label: 'all 3 sealed' })
    await p1.waitForTimeout(1000)
    assert.equal(env.center.serverTasks.length, 3, 'multi-tab concurrency never duplicates delivery')
    const nonceSet = new Set(env.center.serverTasks.map((s) => s.nonce))
    assert.equal(nonceSet.size, 3)
    // Verify only one sendSeal per task
    const seals = env.center.calls.filter((c) => c.op === 'sendSeal')
    assert.equal(seals.length, 3, `expected exactly 3 sendSeal calls, got ${seals.length}`)

    // Now verify cancel/dismiss isolation: Tab1 creates 2 new offline tasks, Tab2 cancels/dismisses ONLY task B
    env.online(false)
    const pair = await p1.evaluate(async ({ callSrc }) => {
      // Reuse existing sender in Tab1 (disposed? not yet)
      await window.__s1.enqueue({ to: 'nas', target: '', files: [{ path: 'keep-me.bin', size: 100, file: new Blob([new Uint8Array(100).fill(7)]) }] })
      await window.__s1.enqueue({ to: 'nas', target: '', files: [{ path: 'drop-me.bin', size: 100, file: new Blob([new Uint8Array(100).fill(8)]) }] })
      await new Promise((r) => setTimeout(r, 400))
      const list = (await window.__s1.local({ op: 'tasks' })).tasks
      return list.map((t) => ({ id: t.id, name: t.name }))
    }, { callSrc: callScript })
    const keep = pair.find((t) => t.name === 'keep-me.bin')
    const drop = pair.find((t) => t.name === 'drop-me.bin')
    assert.ok(keep && drop)
    // Tab2 cancel + dismiss drop-me, pause keep-me
    await p2.evaluate(async ({ keepId, dropId }) => {
      // Wait until Tab2 sees them via sync
      for (let i = 0; i < 50; i++) {
        const cur = (await window.__s2.local({ op: 'tasks' })).tasks
        if (cur.some((t) => t.id === dropId)) break
        await new Promise((r) => setTimeout(r, 50))
      }
      await window.__s2.local({ op: 'control', id: dropId, action: 'cancel' })
      await new Promise((r) => setTimeout(r, 100))
      await window.__s2.local({ op: 'control', id: dropId, action: 'dismiss' }).catch(e => console.error('dismiss err', e))
      await window.__s2.local({ op: 'control', id: keepId, action: 'pause' })
    }, { keepId: keep.id, dropId: drop.id })
    await p1.waitForTimeout(800)
    const p1After = await p1.evaluate(() => window.__s1.local({ op: 'tasks' }).then((r) => r.tasks))
    assert.equal(p1After.some((t) => t.id === keep.id), true, 'other tab keep task not deleted')
    assert.equal(p1After.find((t) => t.id === keep.id)?.state, 'paused', 'pause from peer tab synced')
    assert.equal(p1After.some((t) => t.id === drop.id), false, 'canceled+dismissed task removed everywhere: ' + JSON.stringify({p1After, pair}))

    await p1.evaluate(() => window.__s1.dispose({ forget: true }))
    await p2.evaluate(() => window.__s2.dispose({ forget: true }))
  } finally {
    if (context) await context.close().catch(() => {})
    await env.cleanup()
  }
})

test('28 配对撤权与代际变化：撤权失败不盲目重试、登出 forget 不复发；generation 变化后绝不自动重发旧单', { timeout: 45000 }, async (t) => {
  const env = await startDurableEnv(t, { online: true })
  let context
  try {
    context = await env.launch()
    const page = await newDurablePage(context, env.url)
    const key = crypto.randomBytes(32).toString('hex')
    await page.evaluate(async ({ key }) => {
      const { createSender } = await import('/ui/sender.js')
      window.__genVal = 'gen-A'
      const s = createSender({
        call: async (req) => {
          const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
          const j = await r.json()
          if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status })
          return j
        },
        journalKey: key,
        generation: async () => window.__genVal,
      })
      window.__sr = s
      // Pause first so it doesn't upload before we revoke
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'keep.bin', size: 500, file: new Blob([new Uint8Array(500).fill(9)]) }] })
      await new Promise((r) => setTimeout(r, 400))
    }, { key })
    // Ensure one task completed with gen-A (serverTasks=1), then enqueue offline task with gen-A and rotate gen
    await waitFor(() => env.center.serverTasks.length === 1)
    env.online(false)
    await page.evaluate(async () => {
      await window.__sr.enqueue({ to: 'nas', target: '', files: [{ path: 'old-gen.bin', size: 600, file: new Blob([new Uint8Array(600).fill(3)]) }] })
      await new Promise((r) => setTimeout(r, 400))
      window.__sr.dispose() // close page with old-gen task pending & bound to gen-A
    })
    // Rotate generation to gen-B and open new sender: old-gen task MUST NOT auto-send
    env.online(true)
    await page.evaluate(async ({ key }) => {
      window.__genVal = 'gen-B'
      const { createSender } = await import('/ui/sender.js')
      window.__sr2 = createSender({
        call: async (req) => {
          const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
          const j = await r.json()
          if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status })
          return j
        },
        journalKey: key,
        generation: async () => window.__genVal,
      })
    }, { key })
    await page.waitForTimeout(1500)
    const listGenB = await page.evaluate(() => window.__sr2.local({ op: 'tasks' }).then((r) => r.tasks))
    assert.equal(listGenB.length, 1)
    assert.equal(listGenB[0].state, 'failed', 'old generation task marked failed (needs reselect) after generation change')
    assert.match(listGenB[0].message, /权限|代次|代际/)
    assert.equal(env.center.serverTasks.length, 1, 'old generation task never auto-sent after pairing epoch changed')
    await assert.rejects(
      page.evaluate((id) => window.__sr2.local({ op: 'control', id, action: 'retry' }), listGenB[0].id),
      /重新选择文件/,
      'manual retry must never rebind stale generation'
    )
    await assert.rejects(
      page.evaluate((id) => window.__sr2.local({ op: 'control', id, action: 'resume' }), listGenB[0].id),
      /重新选择文件/,
      'manual resume must never rebind stale generation'
    )
    await page.evaluate(async (id) => {
      await window.__sr2.local({ op: 'control', id, action: 'dismiss' }).catch(() => {})
      await window.__sr2.local({ op: 'control', id, action: 'cancel' }).catch(() => {})
      await window.__sr2.local({ op: 'control', id, action: 'dismiss' }).catch(() => {})
    }, listGenB[0].id)

    // Pairing revoke via 403 on a fresh task with gen-B -> fails once without blind retry; then forget on logout wipes journal
    await page.evaluate(() => { window.__genVal = 'gen-B' })
    env.center.deny = true
    await page.evaluate(async () => {
      await window.__sr2.enqueue({ to: 'nas', target: '', files: [{ path: 'denied.bin', size: 100, file: new Blob([new Uint8Array(100)]) }] })
    })
    try {
      await waitFor(async () => (await page.evaluate(() => window.__sr2.local({ op: 'tasks' }).then((r) => r.tasks))).some((t) => t.name === 'denied.bin' && t.state === 'failed'), { timeout: 5000 })
    } catch (e) {
      const debugInfo = await page.evaluate(() => window.__sr2.local({ op: 'tasks' }))
      throw new Error('timeout on denied task: ' + JSON.stringify({ debugInfo, calls: env.center.calls.slice(-8), deny: env.center.deny }))
    }
    const callsBefore = env.center.calls.filter((c) => c.op === 'sendStart' && c.files[0]?.path === 'denied.bin').length
    await page.waitForTimeout(1000)
    const callsAfter = env.center.calls.filter((c) => c.op === 'sendStart' && c.files[0]?.path === 'denied.bin').length
    assert.equal(callsBefore, 1)
    assert.equal(callsAfter, 1, '403 permission denial never blind-retries')

    // Explicit logout forget clears all
    env.center.deny = false
    await page.evaluate(() => window.__sr2.dispose({ forget: true }))
    await page.waitForTimeout(500)
    const afterForget = await page.evaluate(async ({ key }) => {
      const { createSender } = await import('/ui/sender.js')
      const s = createSender({ call: async (req) => {
        const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
        return r.json()
      }, journalKey: key })
      await new Promise((r) => setTimeout(r, 600))
      const tasks = (await s.local({ op: 'tasks' })).tasks
      s.dispose({ forget: true })
      return tasks
    }, { key })
    assert.deepEqual(afterForget, [], 'logout forget removed all tasks of this account')
  } finally {
    if (context) await context.close().catch(() => {})
    await env.cleanup()
  }
})

test('29 用户取消与恢复暂停：断网入队后暂停并刷新页面，暂停状态持久保留不自动发送；取消后永不复发', { timeout: 45000 }, async (t) => {
  const env = await startDurableEnv(t, { online: false })
  let context
  try {
    context = await env.launch()
    const page = await newDurablePage(context, env.url)
    const key = crypto.randomBytes(32).toString('hex')
    const info = await page.evaluate(async (key) => {
      const { createSender } = await import('/ui/sender.js')
      const call = async (req) => {
        const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
        const j = await r.json()
        if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status })
        return j
      }
      const s = createSender({ call, journalKey: key })
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'pause-me.bin', size: 4096, file: new Blob([new Uint8Array(4096).fill(1)]) }] })
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'cancel-me.bin', size: 4096, file: new Blob([new Uint8Array(4096).fill(2)]) }] })
      await new Promise((r) => setTimeout(r, 400))
      const list = (await s.local({ op: 'tasks' })).tasks
      for (const t of list) {
        await s.local({ op: 'control', id: t.id, action: t.name === 'pause-me.bin' ? 'pause' : 'cancel' })
      }
      await new Promise((r) => setTimeout(r, 400))
      s.dispose()
      return true
    }, key)
    assert.equal(info, true)
    // Reconnect and reload: paused stays paused, canceled never comes back
    env.online(true)
    await page.reload()
    const out = await page.evaluate(async (key) => {
      const { createSender } = await import('/ui/sender.js')
      const call = async (req) => {
        const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
        return r.json()
      }
      const s = createSender({ call, journalKey: key })
      await new Promise((r) => setTimeout(r, 800))
      const restored = (await s.local({ op: 'tasks' })).tasks
      const p = restored.find((t) => t.name === 'pause-me.bin')
      if (p) await s.local({ op: 'control', id: p.id, action: 'resume' })
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const cur = (await s.local({ op: 'tasks' })).tasks
        if (cur.length === 0) break
        await new Promise((r) => setTimeout(r, 50))
      }
      s.dispose({ forget: true })
      return { restored }
    }, key)
    assert.equal(out.restored.length, 1, 'only paused task restored, canceled task never resurrects')
    assert.equal(out.restored[0].name, 'pause-me.bin')
    assert.equal(out.restored[0].state, 'paused', 'paused state persisted across reload')
    assert.equal(env.center.serverTasks.length, 1)
    assert.equal(env.center.serverTasks[0].name, 'pause-me.bin')
  } finally {
    if (context) await context.close().catch(() => {})
    await env.cleanup()
  }
})

test('30 权限签发重校验：已绑定 generation 无 serverId 也必须在线复核；离线联网先取 generation；revoked/null 绝不按无代次发送', { timeout: 45000 }, async (t) => {
  const env = await startDurableEnv(t, { online: true })
  let context
  try {
    context = await env.launch()
    const page = await newDurablePage(context, env.url)
    const key = crypto.randomBytes(32).toString('hex')
    const out = await page.evaluate(async (key) => {
      const { createSender } = await import('/ui/sender.js')
      const seenCalls = []
      let genBehavior = 'live'
      const G1 = '11'.repeat(32)
      const G2 = '22'.repeat(32)
      const G3 = '33'.repeat(32)
      let currentGen = G1
      const generation = async () => {
        if (genBehavior === 'offline') throw new Error('network offline')
        if (genBehavior === 'null') return null
        if (genBehavior === 'revoked') return 'revoked'
        return currentGen
      }
      const call = async (req) => {
        seenCalls.push({ ...req })
        if (req.op === 'sendStart') return { id: 'up-' + req.nonce, offset: 0, sealed: false }
        if (req.op === 'sendChunk') {
          const bin = atob(req.body)
          const u8 = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
          const dg = [...new Uint8Array(await crypto.subtle.digest('SHA-256', u8))].map((b) => b.toString(16).padStart(2, '0')).join('')
          return { offset: req.offset + bin.length, digest: dg }
        }
        if (req.op === 'sendSeal') return { id: req.id, sealed: true }
        if (req.op === 'sendRefs') return { id: 'r1', sealed: true }
        return { ok: true }
      }

      // Case A: generation() unavailable at creation -> queues and never sends until verified.
      genBehavior = 'offline'
      const s = createSender({ call, generation, journalKey: key })
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'a.bin', size: 1000, file: new Blob([new Uint8Array(1000).fill(1)]) }] })
      await new Promise((r) => setTimeout(r, 1200))
      const duringOfflineGen = (await s.local({ op: 'tasks' })).tasks.map((t) => ({ state: t.state, message: t.message }))
      const sentDuringOfflineGen = seenCalls.filter((c) => c.op === 'sendStart').length

      // Case B: generation() recovers -> binds once to G1 and sends with generation=G1
      genBehavior = 'live'
      for (let i = 0; i < 160; i++) {
        if ((await s.local({ op: 'tasks' })).tasks.length === 0) break
        await new Promise((r) => setTimeout(r, 50))
      }
      const afterOnlineGen = seenCalls.filter((c) => c.op === 'sendStart')

      // Case C: req.generation cached G1, live generation() is now G2 -> refuse without serverId, manual retry/resume never rebind.
      currentGen = G2
      const tag = Array.from(crypto.getRandomValues(new Uint8Array(32))).map((b) => b.toString(16).padStart(2, '0')).join('')
      await s.enqueue({ to: 'nas', target: '', generation: G1, destinationTag: tag, files: [{ path: 'cached-gen.bin', size: 500, file: new Blob([new Uint8Array(500)]) }] })
      await new Promise((r) => setTimeout(r, 900))
      const staleTasks = (await s.local({ op: 'tasks' })).tasks.filter((t) => t.name === 'cached-gen.bin')
      let manualRetryRejected = false
      let manualResumeRejected = false
      try { await s.local({ op: 'control', id: staleTasks[0].id, action: 'retry' }) } catch (e) { manualRetryRejected = /重新选择/.test(e.message) }
      try { await s.local({ op: 'control', id: staleTasks[0].id, action: 'resume' }) } catch (e) { manualResumeRejected = /重新选择/.test(e.message) }
      await new Promise((r) => setTimeout(r, 400))
      const staleAfterManual = (await s.local({ op: 'tasks' })).tasks.find((t) => t.name === 'cached-gen.bin')?.state

      // Case D: generation() returns 'revoked' or null -> no sendStart at all.
      genBehavior = 'revoked'
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'revoked.bin', size: 200, file: new Blob([new Uint8Array(200)]) }] })
      await new Promise((r) => setTimeout(r, 700))
      const revokedTask = (await s.local({ op: 'tasks' })).tasks.find((t) => t.name === 'revoked.bin')
      let revokedResumeRejected = false
      try { await s.local({ op: 'control', id: revokedTask.id, action: 'resume' }) } catch (e) { revokedResumeRejected = /重新选择/.test(e.message) }
      genBehavior = 'null'
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'nullgen.bin', size: 200, file: new Blob([new Uint8Array(200)]) }] })
      await new Promise((r) => setTimeout(r, 700))
      const nullTask = (await s.local({ op: 'tasks' })).tasks.find((t) => t.name === 'nullgen.bin')

      // Case E: refs send with valid destinationTag & verified generation; invalid destinationTag omitted
      genBehavior = 'live'
      currentGen = G3
      const tag2 = Array.from(crypto.getRandomValues(new Uint8Array(32))).map((b) => b.toString(16).padStart(2, '0')).join('')
      await s.enqueue({ to: 'nas', target: 'inbox', destinationTag: tag2, entries: [{ device: 'd1', path: '共享/文档' }] })
      await s.enqueue({ to: 'nas', target: 'inbox', destinationTag: 'not-hex', generation: 'short', entries: [{ device: 'd1', path: '无效标签' }] })
      for (let i = 0; i < 80; i++) {
        if (seenCalls.filter((c) => c.op === 'sendRefs').length >= 2) break
        await new Promise((r) => setTimeout(r, 40))
      }
      const refsCalls = seenCalls.filter((c) => c.op === 'sendRefs')
      const allStartPaths = seenCalls.filter((c) => c.op === 'sendStart').map((c) => c.files[0].path)
      s.dispose({ forget: true })
      return { duringOfflineGen, sentDuringOfflineGen, afterOnlineGen, G1, G3, staleTasks, staleAfterManual, manualRetryRejected, manualResumeRejected, revokedTask, nullTask, revokedResumeRejected, refsCalls, tag2, allStartPaths }
    }, key)

    assert.equal(out.sentDuringOfflineGen, 0, 'must NEVER send without verified generation when generation() fails')
    assert.equal(out.duringOfflineGen[0].state, 'waiting')
    assert.match(out.duringOfflineGen[0].message, /代际|权限/)
    assert.ok(out.afterOnlineGen.length >= 1, 'after reconnect generation() verified and task sent')
    assert.equal(out.afterOnlineGen[0].generation, out.G1, 'sendStart carries verified generation')
    assert.equal(out.staleTasks.length, 1)
    assert.equal(out.staleTasks[0].state, 'failed', 'req.generation mismatch with live generation() fails before send')
    assert.ok(!out.allStartPaths.includes('cached-gen.bin'), 'stale cached generation never reaches sendStart')
    assert.equal(out.manualRetryRejected, true)
    assert.equal(out.manualResumeRejected, true)
    assert.equal(out.staleAfterManual, 'failed', 'state remains failed after manual retry/resume attempt')
    assert.equal(out.revokedTask.state, 'failed', 'explicit revoked permission permanently fails the old task')
    assert.equal(out.revokedResumeRejected, true, 'revoked task resume rejected with reselect prompt')
    assert.notEqual(out.nullTask.state, 'running')
    assert.ok(!out.allStartPaths.includes('revoked.bin') && !out.allStartPaths.includes('nullgen.bin'))
    assert.equal(out.refsCalls.length, 2)
    const goodRef = out.refsCalls.find((c) => c.items[0].path === '共享/文档')
    const badRef = out.refsCalls.find((c) => c.items[0].path === '无效标签')
    assert.equal(goodRef.destinationTag, out.tag2)
    assert.equal(goodRef.generation, out.G3)
    assert.equal('destinationTag' in badRef, false)
  } finally {
    if (context) await context.close().catch(() => {})
    await env.cleanup()
  }
})

test('31 destinationTag 64hex 持久化透传 sendStart 与 sendRefs；同 nonce 断线重试携带相同 destinationTag；gen 一致在线后放行', { timeout: 45000 }, async (t) => {
  const env = await startDurableEnv(t, { online: false })
  let context
  try {
    context = await env.launch()
    const page = await newDurablePage(context, env.url)
    const key = crypto.randomBytes(32).toString('hex')
    const destTag = crypto.randomBytes(32).toString('hex')
    const cachedGen = 'ab'.repeat(32)

    await page.evaluate(async ({ key, destTag, cachedGen }) => {
      const { createSender } = await import('/ui/sender.js')
      window.__gen = cachedGen
      const call = async (req) => {
        const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
        const j = await r.json()
        if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status })
        return j
      }
      const s = createSender({ call, generation: async () => window.__gen, journalKey: key })
      await s.enqueue({ to: 'nas', target: 'inbox', label: 'NAS/inbox', destinationTag: destTag, generation: cachedGen, files: [{ path: 'tagged.bin', size: 2048, file: new Blob([new Uint8Array(2048).fill(42)]) }] })
      await new Promise((r) => setTimeout(r, 600))
      s.dispose() // close while offline
    }, { key, destTag, cachedGen })

    // Reopen with same cachedGen on generation() (online) -> allowed, destinationTag survives restore and is sent
    env.online(true)
    await page.evaluate(async ({ key, cachedGen }) => {
      const { createSender } = await import('/ui/sender.js')
      window.__gen = cachedGen
      window.__s2 = createSender({
        call: async (req) => {
          const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(req) })
          const j = await r.json()
          if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status })
          return j
        },
        generation: async () => window.__gen,
        journalKey: key,
      })
    }, { key, cachedGen })
    await waitFor(() => env.center.serverTasks.length === 1, { timeout: 15000 })
    const starts = env.center.calls.filter((c) => c.op === 'sendStart')
    assert.ok(starts.length >= 1)
    assert.ok(starts.every((c) => c.destinationTag === destTag), 'destinationTag persisted and sent on sendStart')
    assert.ok(starts.every((c) => c.generation === cachedGen), 'verified generation sent on sendStart')
    await page.evaluate(() => window.__s2.dispose({ forget: true }))
  } finally {
    if (context) await context.close().catch(() => {})
    await env.cleanup()
  }
})

test('32 sendChunk 返回 route:"lan" 时任务显示 route 与局域网直传提示；纯静态 import 无 URL 回退', async (t) => {
  const src = await fs.readFile(new URL('../ui/sender.js', import.meta.url), 'utf8')
  assert.ok(src.includes("from './send-journal.js'"), 'sender.js statically imports ./send-journal.js')
  assert.ok(!src.includes('new URL('), 'no URL-based dynamic import fallback')
  assert.ok(!src.includes('location.href'), 'no location.href import fallback')
  assert.ok(src.includes('view.committing = frozen') && src.includes('view.frozen = frozen') && src.includes('view.reselect = Boolean(task.reselect)'))

  const env = await startDurableEnv(t, { online: true })
  let context
  try {
    context = await env.launch()
    const page = await newDurablePage(context, env.url)
    const multiLan = await page.evaluate(async () => {
      const { createSender } = await import('/ui/sender.js')
      let resolveSecond
      const secondGate = new Promise((r) => { resolveSecond = r })
      const bytes = new Uint8Array(768 * 1024 + 10).fill(65)
      const call = async (req) => {
        if (req.op === 'sendStart') return { id: 'lm', offset: 0, sealed: false }
        if (req.op === 'sendChunk') {
          const bin = atob(req.body)
          const u8 = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
          const dg = [...new Uint8Array(await crypto.subtle.digest('SHA-256', u8))].map((b) => b.toString(16).padStart(2, '0')).join('')
          if (req.offset === 0) return { offset: 768 * 1024, digest: dg, route: 'lan' }
          await secondGate
          return { offset: req.offset + 10, digest: dg, route: 'lan' }
        }
        return { id: req.id, sealed: true }
      }
      const s = createSender({ call })
      await s.enqueue({ to: 'nas', target: '', files: [{ path: 'lan3.bin', size: bytes.length, file: new Blob([bytes]) }] })
      await new Promise((r) => setTimeout(r, 500))
      const view = (await s.local({ op: 'tasks' })).tasks
      return { view }
    })
    assert.equal(multiLan.view[0]?.route, 'lan')
    assert.match(multiLan.view[0]?.message || '', /局域网直传/)
  } finally {
    if (context) await context.close().catch(() => {})
    await env.cleanup()
  }
})

test('33 恢复原生票据后复核已上传前缀，同大小同时间的替换不拼接', async () => {
  const original = patternBytes(CHUNK + 41, 126)
  const hash = u8 => crypto.createHash('sha256').update(u8).digest('hex')
  for (const changed of [false, true]) {
    const token = 'abc12345'.repeat(4)
    const current = original.slice()
    if (changed) { current[0] ^= 0xff; current[CHUNK] ^= 0xff }
    const env = makeNativeEnv(new Map([[token, { bytes: current }]]))
    const calls = []
    const sender = createSender({ invoke: env.invoke, call: async req => {
      calls.push(req)
      if (req.op === 'sendStart') return { id: 'resume', offset: CHUNK, sealed: false }
      if (req.op === 'sendChunk' && req.verify) {
        return { offset: original.length, digest: hash(original.subarray(0, CHUNK)) }
      }
      if (req.op === 'sendChunk') return { offset: original.length, digest: hash(Buffer.from(req.body, 'base64')) }
      if (req.op === 'sendSeal') return { id: 'resume', sealed: true }
      if (req.op === 'sendAbort') return { ok: true }
      throw new Error(req.op)
    }})
    try {
      await sender.enqueue({to:'nas',target:'',files:[{path:'report.bin',size:current.length,token}]})
      await waitFor(() => calls.some(req => req.op === 'sendAbort' || req.op === 'sendSeal'))
      assert.deepEqual(calls.filter(r => r.verify), [
        { op:'sendChunk', id:'resume', offset:0, verify:true, length:CHUNK },
      ])
      assert.deepEqual(calls.filter(r => r.body).map(r => r.offset), [CHUNK])
      assert.equal(calls.some(r => r.op === 'sendSeal'), !changed)
      assert.equal(calls.some(r => r.op === 'sendAbort'), changed)
      if (changed) {
        const [task] = (await sender.local({op:'tasks'})).tasks
        assert.equal(task.state, 'failed')
        assert.equal(task.reselect, true)
      }
    } finally { sender.dispose() }
  }
})

test('34 直连中断后重用原任务，等待、中心转发与提交阶段不沿用直传提示', async () => {
  const bytes = patternBytes(CHUNK + 29)
  const nonces = [], relay = []
  const lanGate = deferred(), relayGate = deferred(), sealGate = deferred()
  const view = async () => (await sender.local({ op: 'tasks' })).tasks[0]
  const sender = createSender({ call: async req => {
    if (req.op === 'sendStart') {
      nonces.push(req.nonce)
      // direct is an offer, not evidence that a peer connection succeeded.
      return { id: 'recover', direct: true, offset: 0, sealed: false }
    }
    if (req.op === 'sendChunk') {
      const b = fromB64(req.body)
      const ack = { offset: req.offset + b.length, digest: sha256(b) }
      if (nonces.length === 1) {
        if (req.offset === 0) return { ...ack, route: 'lan' }
        await lanGate.promise
        throw Object.assign(new Error('直连中断，正在切换中心转发'), { status: 503 })
      }
      relay.push(b)
      if (req.offset) await relayGate.promise
      return ack
    }
    if (req.op === 'sendSeal') {
      await sealGate.promise
      return { id: req.id, sealed: true }
    }
    throw new Error(req.op)
  }})
  try {
    await sender.enqueue({ to: 'nas', target: '', files: [{ path: 'retry.bin', size: bytes.length, file: mockBlob(bytes) }] })
    await waitFor(async () => (await view())?.route === 'lan')
    lanGate.resolve()
    await waitFor(async () => (await view())?.state === 'waiting')
    assert.doesNotMatch((await view()).message, /正在通过局域网直传/)
    await waitFor(() => relay.length === 2)
    assert.equal((await view()).route, 'relay')
    assert.doesNotMatch((await view()).message, /局域网直传/)
    assert.deepEqual(nonces, [nonces[0], nonces[0]])
    bytesEqual(concat(relay), bytes)
    relayGate.resolve()
    await waitFor(async () => (await view())?.committing)
    assert.match((await view()).message, /确认中心提交/)
    sealGate.resolve()
    await waitFor(async () => !(await view()))
  } finally {
    lanGate.resolve()
    relayGate.resolve()
    sealGate.resolve()
    sender.dispose()
  }
})
