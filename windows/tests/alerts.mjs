// Offline unit tests for windows/ui/alerts.js.
// Run: node windows/tests/alerts.mjs
// Pure JS with in-memory mocks. Never touches the network, real notification
// permission dialogs, system settings, localStorage on disk or user files.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createAlerts } from '../ui/alerts.js'

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)
const sleep = ms => new Promise(r => setTimeout(r, ms))

// Replace Node's experimental localStorage getter once so controllers never
// touch disk-backed storage or print warnings outside per-test overrides.
const fallbackStorage = (() => {
  const m = new Map()
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(String(k), String(v)), removeItem: k => m.delete(k) }
})()
Object.defineProperty(globalThis, 'localStorage', { value: fallbackStorage, configurable: true, writable: true })

function makeStorage() {
  const map = new Map()
  return {
    data: map,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)) },
    removeItem: k => { map.delete(k) },
  }
}

function makeNotificationMock(initial = 'default', decision = 'granted') {
  const instances = []
  let requests = 0
  function FakeNotification(title, opts) {
    this.title = title
    this.body = opts?.body
    this.tag = opts?.tag
    this.onclick = null
    this.closed = false
    this.close = () => { this.closed = true }
    instances.push(this)
  }
  FakeNotification.permission = initial
  FakeNotification.requestPermission = async () => {
    requests++
    FakeNotification.permission = decision
    return decision
  }
  return { Ctor: FakeNotification, instances, get requests() { return requests } }
}

function harness(overrides = {}) {
  const calls = []
  const invocations = []
  const inApp = []
  const opened = []
  const listeners = new Map()
  const unlistened = []
  const store = overrides.storage || makeStorage()

  const state = {
    events: [],
    tasks: [],
    nativeGranted: false,
    nativeNotifyOk: true,
    failCall: false,
    failLocal: false,
  }

  const uniqueKey = Array.from({ length: 32 }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, '0')).join('')
  const deps = {
    key: uniqueKey,
    call: async req => {
      calls.push(req)
      if (state.failCall) throw new Error('offline')
      return { events: state.events }
    },
    invoke: async (name, args) => {
      invocations.push({ name, args })
      if (name === 'notification_permission') return state.nativeGranted
      if (name === 'notify_transfer') return state.nativeNotifyOk
      return null
    },
    listen: async (name, cb) => {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(cb)
      return () => {
        listeners.get(name)?.delete(cb)
        unlistened.push(name)
      }
    },
    local: async req => {
      if (state.failLocal) throw new Error('local down')
      return { tasks: state.tasks }
    },
    open: target => { opened.push(target) },
    notify: (msg, kind) => { inApp.push({ msg, kind }) },
    ...overrides.deps,
  }

  return {
    deps, state, calls, invocations, inApp, opened, listeners, unlistened, store,
    emitNativeClick(payload) {
      for (const cb of listeners.get('folio-notice-click') || []) cb({ payload })
    },
    nativeClicks() { return listeners.get('folio-notice-click')?.size || 0 },
  }
}

async function withMockedGlobals({ storage, Notification, win }, fn) {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const prevNotif = Object.getOwnPropertyDescriptor(globalThis, 'Notification')
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  if (Notification) Object.defineProperty(globalThis, 'Notification', { value: Notification, configurable: true })
  else delete globalThis.Notification
  if (win) Object.defineProperty(globalThis, 'window', { value: win, configurable: true })
  else delete globalThis.window
  try { await fn() } finally {
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage)
    else delete globalThis.localStorage
    if (prevNotif) Object.defineProperty(globalThis, 'Notification', prevNotif)
    else delete globalThis.Notification
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
    else delete globalThis.window
  }
}

function ev(id, extra = {}) {
  return {
    id, device: 'dev-secret', path: '/私人目录/秘密计划.docx', name: '设备甲',
    received: true, at: '2026-12-27T10:00:00.000Z', route: 'lan', ...extra,
  }
}

test('disabled controller never polls, requests permission or subscribes window events', async () => {
  const h = harness()
  await withMockedGlobals({ storage: h.store, Notification: makeNotificationMock().Ctor, win: null }, async () => {
    const a = createAlerts(h.deps)
    assert.equal(a.enabled(), false)
    assert.equal(a.system(), false)
    await a.check()
    await sleep(30)
    assert.equal(h.calls.length, 0)
    assert.equal(h.invocations.length, 0)
    assert.equal(await a.enable(false), false)
    assert.equal(a.enabled(), false)
    a.dispose()
  })
})

test('permission denied still enables in-app prompts and system() stays false', async () => {
  const h = harness()
  const N = makeNotificationMock('default', 'denied')
  await withMockedGlobals({ storage: h.store, Notification: N.Ctor, win: null }, async () => {
    h.state.events = [ev('hist-1')]
    const a = createAlerts(h.deps)
    // History present before first enable is a baseline: no burst.
    assert.equal(await a.enable(true), true)
    assert.equal(a.enabled(), true)
    assert.equal(a.system(), false)
    assert.equal(h.inApp.length, 0)
    assert.equal(N.requests, 1)

    h.state.events = [...h.state.events, ev('new-1', { received: false })]
    await a.check()
    assert.equal(h.inApp.length, 1)
    assert.match(h.inApp[0].msg, /送达/)
    assert.equal(N.instances.length, 0)
    assert.equal(h.store.data.size > 0, true)
    a.dispose()
  })
})

test('native permission path: system() true, first baseline silent, dedup across polls and reload', async () => {
  const storage = makeStorage()
  const h1 = harness({ storage })
  h1.state.nativeGranted = true
  h1.state.events = [ev('old-1')]
  const a1 = createAlerts(h1.deps)
  assert.equal(await a1.enable(true), true)
  assert.equal(a1.system(), true)
  assert.equal(h1.invocations.filter(x => x.name === 'notification_permission').length, 1)
  assert.equal(h1.invocations.filter(x => x.name === 'notify_transfer').length, 0)
  a1.dispose()

  // Reload controller with the same account key: previously notified/newly added
  // historical events that were already baselined stay quiet; genuinely new ones alert once.
  const h2 = harness({ storage })
  h2.state.nativeGranted = true
  h2.state.events = [ev('old-1')]
  const a2 = createAlerts(h2.deps)
  await a2.enable(true)
  assert.equal(h2.invocations.filter(x => x.name === 'notify_transfer').length, 0)
  h2.state.events.push(ev('new-2', { at: '2026-12-27T11:00:00.000Z' }), ev('new-3', { at: '2026-12-27T12:00:00.000Z', received: false }))
  await a2.check()
  await a2.check()
  const sent = h2.invocations.filter(x => x.name === 'notify_transfer')
  assert.equal(sent.length, 2)
  assert.equal(sent[0].args.title, '收件完成')
  assert.equal(sent[1].args.title, '发送完成')
  assert.equal(JSON.stringify(sent[0].args).includes('秘密计划'), false)
  assert.equal(JSON.stringify(sent[0].args).includes('dev-secret'), false)

  // A third controller (another reload) sees the same events: no repeat notifications.
  const h3 = harness({ storage })
  h3.state.nativeGranted = true
  h3.state.events = h2.state.events
  const a3 = createAlerts(h3.deps)
  await a3.enable(true)
  await a3.check()
  assert.equal(h3.invocations.filter(x => x.name === 'notify_transfer').length, 0)
  a2.dispose()
  a3.dispose()
})

test('ID isolation by account key and opaque persistence (no path/id written to localStorage)', async () => {
  const storage = makeStorage()
  const hA = harness({ storage })
  const aA = createAlerts(hA.deps)
  await aA.enable(true)
  hA.state.events = [ev('shared-event-id')]
  await aA.check()
  assert.equal(hA.inApp.length, 1)
  for (const [k, v] of storage.data) {
    assert.equal(k.includes('shared-event-id'), false)
    assert.equal(v.includes('shared-event-id'), false)
    assert.equal(v.includes('私人目录'), false)
  }
  aA.dispose()

  // Different account/pairing domain must not inherit seen IDs.
  const hB = harness({ storage, deps: { key: KEY_B } })
  const aB = createAlerts(hB.deps)
  await aB.enable(true)
  hB.state.events = [ev('shared-event-id')]
  await aB.check()
  assert.equal(hB.inApp.length, 1)
  aB.dispose()
})

test('local download done notifications skip uploads and open(null) when no directory', async () => {
  const h = harness()
  const a2 = createAlerts(h.deps)
  h.state.tasks = [
    { id: 'dl-old', state: 'done', name: 'a.zip', source: '设备甲', target: '/下载' },
    { id: 'send-local-xyz', state: 'done', name: 'b.zip', delivery: true },
  ]
  await a2.enable(true)
  assert.equal(h.inApp.length, 0) // baseline done download not re-alerted

  h.state.tasks = [
    ...h.state.tasks,
    { id: 'dl-1', state: 'done', name: '报告.pdf', source: 'dev1', target: '' },
    { id: 'dl-running', state: 'running', name: 'c.pdf' },
    { id: 'send-local-2', state: 'done', delivery: true },
  ]
  await a2.check()
  assert.equal(h.inApp.length, 1)
  assert.match(h.inApp[0].msg, /下载已完成/)
  assert.equal(h.inApp[0].msg.includes('报告.pdf'), false)
  await a2.check()
  assert.equal(h.inApp.length, 1)
  a2.dispose()
})

test('native toast click wakes and calls open(event); local download click calls open(null)', async () => {
  const h = harness()
  h.state.nativeGranted = true
  h.state.nativeNotifyOk = true
  const a = createAlerts(h.deps)
  await a.enable(true)
  await sleep(5)

  h.state.events = [ev('ev-10', { device: 'd1', path: 'folder/file.txt' })]
  await a.check()
  const notices = h.invocations.filter(x => x.name === 'notify_transfer')
  assert.equal(notices.length, 1)
  const token = notices[0].args.id
  assert.equal(typeof token, 'string')
  assert.equal(token.startsWith('folio-al-'), true)
  h.emitNativeClick(token)
  assert.deepEqual(h.opened.length, 1)
  assert.equal(h.opened[0].id, 'ev-10')
  assert.equal(h.opened[0].path, 'folder/file.txt')

  h.state.tasks = [{ id: 'dl-click', state: 'done', name: 'x' }]
  await a.check()
  const notices2 = h.invocations.filter(x => x.name === 'notify_transfer')
  const token2 = notices2[notices2.length - 1].args.id
  h.emitNativeClick(token2)
  assert.deepEqual(h.opened[1], null)
  // Unknown payloads are ignored safely.
  h.emitNativeClick('folio-al-unknown')
  assert.equal(h.opened.length, 2)
  a.dispose()
})

test('browser Notification path (no native invoke): permission, onclick focus+open, fallback when constructor throws', async () => {
  const h = harness({ deps: { invoke: undefined, listen: undefined } })
  const N = makeNotificationMock('default', 'granted')
  let focused = 0
  const fakeWindow = {
    addEventListener: globalThis.addEventListener?.bind(globalThis) || (() => {}),
    removeEventListener: globalThis.removeEventListener?.bind(globalThis) || (() => {}),
    focus: () => { focused++ },
  }
  await withMockedGlobals({ storage: h.store, Notification: N.Ctor, win: fakeWindow }, async () => {
    const a = createAlerts(h.deps)
    await a.enable(true)
    assert.equal(a.system(), true)
    assert.equal(N.requests, 1)
    h.state.events = [ev('b-1')]
    await a.check()
    assert.equal(N.instances.length, 1)
    assert.equal(h.inApp.length, 0)
    N.instances[0].onclick()
    assert.equal(focused, 1)
    assert.equal(N.instances[0].closed, true)
    assert.equal(h.opened[0].id, 'b-1')
    a.dispose()
  })

  // Browser API exists but throws on construction -> in-app fallback.
  function ThrowingNotification() { throw new Error('blocked by platform') }
  ThrowingNotification.permission = 'granted'
  ThrowingNotification.requestPermission = async () => 'granted'
  const h2 = harness({ deps: { invoke: undefined, listen: undefined } })
  await withMockedGlobals({ storage: makeStorage(), Notification: ThrowingNotification, win: null }, async () => {
    const a = createAlerts(h2.deps)
    await a.enable(true)
    h2.state.events = [ev('b-2')]
    await a.check()
    assert.equal(h2.inApp.length, 1)
    a.dispose()
  })
})

test('folio-tasks-changed debounces, polling interval runs and merges concurrent checks', async () => {
  const handlers = new Map()
  const fakeWindow = {
    addEventListener: (n, fn) => handlers.set(n, fn),
    removeEventListener: (n, fn) => { if (handlers.get(n) === fn) handlers.delete(n) },
  }
  const h = harness()
  h.state.nativeGranted = true
  await withMockedGlobals({ storage: h.store, Notification: null, win: fakeWindow }, async () => {
    const a = createAlerts(h.deps)
    assert.equal(handlers.size, 0)
    await a.enable(true)
    assert.equal(typeof handlers.get('folio-tasks-changed'), 'function')
    const base = h.calls.length
    for (let i = 0; i < 10; i++) handlers.get('folio-tasks-changed')()
    await sleep(100)
    assert.equal(h.calls.length, base) // still inside 800ms debounce window
    await sleep(800)
    assert.equal(h.calls.length, base + 1)

    // Concurrent checks share one in-flight pass.
    const before = h.calls.length
    await Promise.all([a.check(), a.check(), a.check()])
    assert.ok(h.calls.length - before <= 2)

    await a.enable(false)
    assert.equal(handlers.size, 0)
    const offCount = h.calls.length
    await a.check()
    await sleep(50)
    assert.equal(h.calls.length, offCount)
    a.dispose()
  })
})

test('dispose clears listeners, timers and ignores late async responses or clicks', async () => {
  let resolveCall
  let callStarted
  const started = new Promise(r => { callStarted = r })
  const h = harness({
    deps: {
      call: req => req.op === 'events' ? new Promise(r => { resolveCall = r; callStarted() }) : Promise.resolve({}),
    },
  })
  const a = createAlerts(h.deps)
  const enabling = a.enable(true)
  await started
  a.dispose()
  a.dispose() // idempotent
  resolveCall?.({ events: [ev('late-1')] })
  await enabling
  h.emitNativeClick('folio-al-whatever')
  await sleep(20)
  assert.equal(a.enabled(), false)
  assert.equal(a.system(), false)
  assert.equal(h.opened.length, 0)
  assert.equal(h.inApp.length, 0)
  assert.equal(await a.enable(true), false)
  assert.equal(h.nativeClicks(), 0)
})

test('network failures and invalid key do not throw or write sensitive fallback keys', async () => {
  const h = harness({ deps: { key: 'not-a-hex-key' } })
  h.state.failCall = true
  h.state.failLocal = true
  const a = createAlerts(h.deps)
  assert.equal(await a.enable(true), true)
  assert.equal(h.inApp.length, 0) // failed fetch baselines nothing and throws nothing
  h.state.failCall = false
  h.state.failLocal = false
  h.state.events = [ev('existing-while-baseline')]
  await a.check() // first successful fetch establishes baseline without burst
  assert.equal(h.inApp.length, 0)
  h.state.events = [ev('ok-after-error')]
  await a.check()
  assert.equal(h.inApp.length, 1)
  a.dispose()
})

test('enable preference persists per key: reload auto-enables without requesting permission, only direct send', async () => {
  const storage = makeStorage()
  const h1 = harness({ storage })
  h1.state.nativeGranted = true
  await withMockedGlobals({ storage, Notification: null, win: null }, async () => {
    const a1 = createAlerts(h1.deps)
    assert.equal(a1.enabled(), false)
    await a1.enable(true)
    assert.equal(a1.enabled(), true)
    assert.equal(a1.system(), true)
    assert.equal(h1.invocations.filter(x => x.name === 'notification_permission').length, 1)
    a1.dispose()
  })

  // Simulate reload with fresh key: prior grant persisted. Must not call
  // notification_permission nor requestPermission on startup.
  const N = makeNotificationMock('default', 'denied')
  const h2 = harness({ storage, deps: { key: h1.deps.key } })
  h2.state.nativeGranted = true
  h2.state.events = [ev('old-before-reload')]
  await withMockedGlobals({ storage, Notification: N.Ctor, win: null }, async () => {
    const a2 = createAlerts(h2.deps)
    assert.equal(a2.enabled(), true) // synchronously restored for UI
    assert.equal(a2.system(), true)
    await sleep(20)
    assert.equal(h2.invocations.filter(x => x.name === 'notification_permission').length, 0)
    assert.equal(N.requests, 0)
    // New event after reload: sends native notify_transfer directly.
    h2.state.events.push(ev('after-reload', { received: true }))
    await a2.check()
    const sent = h2.invocations.filter(x => x.name === 'notify_transfer')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].args.title, '收件完成')
    assert.equal(N.instances.length, 0)
    assert.equal(h2.invocations.filter(x => x.name === 'notification_permission').length, 0)
    assert.equal(N.requests, 0)

    // Explicit close persists opt-out; another reload stays off.
    assert.equal(await a2.enable(false), false)
    assert.equal(a2.enabled(), false)
    a2.dispose()
  })

  const h3 = harness({ storage })
  h3.deps.key = h1.deps.key
  await withMockedGlobals({ storage, Notification: null, win: null }, async () => {
    const a3 = createAlerts(h3.deps)
    assert.equal(a3.enabled(), false)
    assert.equal(a3.system(), false)
    await sleep(20)
    assert.equal(h3.calls.length, 0)
    a3.dispose()
  })
})

test('preference is isolated by key and anonymous/invalid key never touches localStorage', async () => {
  const storage = makeStorage()
  const keyA = '1'.repeat(64)
  const keyB = '2'.repeat(64)
  await withMockedGlobals({ storage, Notification: null, win: null }, async () => {
    const a = createAlerts({ ...harness().deps, key: keyA })
    await a.enable(true)
    a.dispose()

    // Another account key is NOT auto-enabled by key A's preference.
    const b = createAlerts({ ...harness().deps, key: keyB })
    assert.equal(b.enabled(), false)
    b.dispose()

    // Invalid / missing / malformed keys never read or write localStorage.
    let reads = 0
    let writes = 0
    const spyStorage = {
      getItem: () => { reads++; return JSON.stringify({ v: 1, on: 1, sys: 1, eb: 1, lb: 1, ids: [] }) },
      setItem: () => { writes++ },
    }
    for (const badKey of [undefined, '', 'xyz', 'a'.repeat(63), 123]) {
      await withMockedGlobals({ storage: spyStorage, Notification: null, win: null }, async () => {
        const anon = createAlerts({ ...harness().deps, key: badKey })
        assert.equal(anon.enabled(), false) // ignores on:1 from storage
        await anon.enable(true)
        assert.equal(anon.enabled(), true)
        await anon.enable(false)
        anon.dispose()
      })
    }
    assert.equal(reads, 0)
    assert.equal(writes, 0)
  })
})

test('restored native grant whose direct notify_transfer fails still falls back to in-app notify', async () => {
  const storage = makeStorage()
  const key = '3'.repeat(64)
  await withMockedGlobals({ storage, Notification: null, win: null }, async () => {
    const first = harness({ storage, deps: { key } })
    first.state.nativeGranted = true
    const a1 = createAlerts(first.deps)
    await a1.enable(true)
    a1.dispose()

    const second = harness({ storage, deps: { key } })
    second.state.nativeGranted = false // user revoked in OS meanwhile
    second.state.nativeNotifyOk = false
    const a2 = createAlerts(second.deps)
    assert.equal(a2.enabled(), true)
    await sleep(10)
    second.state.events = [ev('fail-direct-1')]
    await a2.check()
    assert.equal(second.inApp.length, 1)
    // Never re-prompted permission during reload.
    assert.equal(second.invocations.filter(x => x.name === 'notification_permission').length, 0)
    a2.dispose()
  })
})

test('browser Notification popup failure (constructor throw or async onerror) triggers in-app notify', async () => {
  // Constructor throws despite permission === 'granted'
  function BrokenNotification() { throw new Error('OS popup failed') }
  BrokenNotification.permission = 'granted'
  BrokenNotification.requestPermission = async () => 'granted'
  await withMockedGlobals({ storage: makeStorage(), Notification: BrokenNotification, win: null }, async () => {
    const h = harness({ deps: { invoke: undefined, listen: undefined } })
    const a = createAlerts(h.deps)
    assert.equal(await a.enable(true), true)
    assert.equal(a.system(), true) // browser API reports granted permission
    h.state.events = [ev('broken-1')]
    await a.check()
    assert.equal(h.inApp.length, 1)
    a.dispose()
  })

  // Async onerror fired by browser after construction
  const instances = []
  function ErrorLaterNotification(title, opts) {
    this.title = title
    this.body = opts?.body
    instances.push(this)
  }
  ErrorLaterNotification.permission = 'granted'
  ErrorLaterNotification.requestPermission = async () => 'granted'
  await withMockedGlobals({ storage: makeStorage(), Notification: ErrorLaterNotification, win: null }, async () => {
    const h = harness({ deps: { invoke: undefined, listen: undefined } })
    const a = createAlerts(h.deps)
    await a.enable(true)
    h.state.events = [ev('err-later-1')]
    await a.check()
    assert.equal(instances.length, 1)
    assert.equal(h.inApp.length, 0) // not fallen back yet
    instances[0].onerror?.(new Error('delivery failed'))
    assert.equal(h.inApp.length, 1)
    assert.match(h.inApp[0].msg, /送达/)
    a.dispose()
  })
})

test('restored browser-only preference with granted Notification permission reports system() and alerts directly', async () => {
  const storage = makeStorage()
  const N = makeNotificationMock('granted', 'granted')
  const key = '4'.repeat(64)
  await withMockedGlobals({ storage, Notification: N.Ctor, win: null }, async () => {
    const h1 = harness({ storage, deps: { invoke: undefined, listen: undefined, key } })
    const a1 = createAlerts(h1.deps)
    await a1.enable(true)
    assert.equal(a1.system(), true)
    a1.dispose()

    const h2 = harness({ storage, deps: { invoke: undefined, listen: undefined, key } })
    const a2 = createAlerts(h2.deps)
    assert.equal(a2.enabled(), true)
    assert.equal(a2.system(), true)
    assert.equal(N.requests, 0)
    await sleep(10)
    h2.state.events = [ev('browser-restored-1')]
    await a2.check()
    assert.equal(N.instances.length, 1)
    assert.equal(h2.inApp.length, 0)
    a2.dispose()
  })
})

test('notification tokens omit queue keys and duplicate batches stay silent across tabs', async () => {
  const storage = makeStorage()
  await withMockedGlobals({storage, Notification: null, win: null}, async () => {
    const key = '1234cafe'.repeat(8)
    const a = harness({deps: {key}})
    const b = harness({deps: {key}})
    a.state.nativeGranted = b.state.nativeGranted = true
    const first = createAlerts(a.deps)
    await first.enable(true)
    const second = createAlerts(b.deps)
    await second.check()
    a.state.events = b.state.events = ['a','b','c','d','e'].map(id => ev(id))
    await first.check()
    await second.check()
    const calls = [...a.invocations, ...b.invocations].filter(x => x.name === 'notify_transfer')
    assert.equal(calls.length, 1)
    assert.match(calls[0].args.body, /5 项/)
    assert.ok(!calls[0].args.id.includes(key.slice(0, 8)))
    a.emitNativeClick(calls[0].args.id)
    assert.deepEqual(a.opened, [null])
    first.dispose()
    second.dispose()
  })
})

test('in-app notice opens its target and cannot navigate after opt-out', async () => {
  let navigate
  const h = harness({deps:{notify: (_text, _kind, visit) => { navigate = visit }}})
  const alerts = createAlerts(h.deps)
  await alerts.enable(true)
  h.state.events = [ev('in-app')]
  await alerts.check()
  navigate()
  assert.equal(h.opened[0].id, 'in-app')
  await alerts.enable(false)
  navigate()
  h.state.events.push(ev('disabled'))
  await alerts.enable(true)
  assert.equal(h.opened.length, 1)
  alerts.dispose()
})
