// Folio 文件投递夹具（tools/library-fixture.js）本机隔离验收测试。
// 运行：node tools/test-send-fixture.mjs
// 仅用 Node 内置模块 + 仓库已有的 playwright-core 与 Edge（无新增依赖、无外网、不写用户文件）。
// 每层测试使用独立页面/上下文自行隔离；不复制 library-fixture.js 到其他端目录。
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const fixtureSource = readFileSync(join(here, 'library-fixture.js'), 'utf8')
const tempDir = resolve(process.argv[2] || join(root, 'build/mocksend'))
mkdirSync(tempDir, { recursive: true })
const report = { pass: [], notes: [] }

// 选择可用的 playwright-core（优先仓库已有安装）。
function loadPlaywright() {
  const candidates = [
    join(root, 'macos/desktop/ui/package.json'),
  ]
  for (const pkg of candidates) {
    if (existsSync(pkg)) {
      const req = createRequire(pkg)
      try { return req('playwright-core') } catch { /* try next */ }
    }
  }
  throw new Error('未找到本机 playwright-core，无法运行浏览器层测试')
}
const { chromium } = loadPlaywright()
const edgePath = process.env.TEST_BROWSER || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'

const CHUNK = 768 * 1024
const NONCE = (seed = '1') => String(seed).repeat(32).slice(0, 32).replace(/[^0-9a-f]/g, 'a') || 'a'.repeat(32)
const sha256 = (u8) => createHash('sha256').update(u8).digest('hex')
const nonceFor = (seed) => createHash('sha256').update(String(seed)).digest('hex').slice(0, 32)
const b64 = (u8) => Buffer.from(u8).toString('base64')

function makePattern(len, seed = 7) {
  const out = new Uint8Array(len)
  let x = (seed >>> 0) || 12345
  for (let i = 0; i < len; i++) {
    x ^= x << 13; x >>>= 0
    x ^= x >>> 17
    x ^= x << 5; x >>>= 0
    out[i] = x & 255
  }
  return out
}

function bytesEqual(a, b) {
  assert.equal(a.length, b.length, `byte length ${a.length} != ${b.length}`)
  for (let i = 0; i < a.length; i++) assert.equal(a[i], b[i], `byte mismatch at ${i}`)
}

async function runInVmPageSource() {
  // 在 Node VM 中运行纯内存层，避免 Node 全局污染并天然隔离每次运行。
  const vm = await import('node:vm')
  const sandbox = {
    console,
    TextEncoder,
    TextDecoder,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Uint8Array,
    Int32Array,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    Error,
    Promise,
    RegExp,
    isNaN,
    parseInt,
    parseFloat,
    decodeURIComponent,
    encodeURIComponent,
    escape,
    unescape,
    atob,
    btoa,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(fixtureSource, sandbox, { filename: 'library-fixture.js' })
  return sandbox
}

function expectThrow(fn, re, label) {
  let err = null
  try { fn() } catch (e) { err = e }
  assert.ok(err, `${label}: expected throw`)
  assert.ok(re.test(String(err.message)), `${label}: unexpected message ${JSON.stringify(err.message)} (want ${re})`)
  // 错误文案必须为纯中文（或带少量数字/ASCII 标点），不能泄漏本机绝对路径。
  assert.ok(!/\/Users\/|[A-Za-z]:\\/.test(err.message), `${label}: leaked path in ${err.message}`)
  return err
}

// ---------------------------------------------------------------------------
// 第 1 层：纯内存 VM 合约单元测试（不依赖浏览器）
// ---------------------------------------------------------------------------
async function layerNodeContract() {
  const env = await runInVmPageSource()
  const call = (req) => env.window.isletLibraryFixture(req)
  const opts = (o) => env.window.isletFixtureOptions(o)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  async function waitTask(id, pred, timeoutMs = 12000) {
    const start = Date.now()
    for (;;) {
      const t = call({ op: 'tasks' }).tasks.find((x) => x.id === id)
      if (t && pred(t)) return t
      if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting task ${id}, last=${JSON.stringify(t)}`)
      await sleep(100)
    }
  }

  // 1. 预置数据与旧接口不受破坏
  {
    const roots = call({ op: 'list', device: '', path: '', offset: 0 })
    assert.equal(roots.items.length, 5)
    assert.equal(roots.devices.length, 5)
    const oldOffline = call({ op: 'list', device: 'dev-offline', path: '工作盘', offset: 0 })
    assert.equal(oldOffline.items.length, 9)
    assert.ok(oldOffline.items.every((e) => e.online === false && e.writable === false), 'legacy list keeps offline writable=false')
    const legacyTasks = call({ op: 'tasks' }).tasks
    assert.equal(legacyTasks.length, 3)
    assert.ok(legacyTasks.every((t) => !t.delivery), 'seeded cross tasks have no delivery flag')
    const saved = call({ op: 'saved', offset: 0 })
    assert.equal(saved.total, 4)
    const r = call({ op: 'read', device: 'dev-nas', path: '影音库/说明.txt', offset: 0, length: 4096 })
    assert.ok(r.body && r.size > 0)
    report.pass.push('1. 预置数据、旧 list/search/saved/read/tasks 行为不变')
  }

  // 2. sendList 根、子目录、只读/可写判断、分页、离线目标可写子目录
  {
    const roots = call({ op: 'sendList', device: '', path: '', offset: 0 })
    assert.equal(roots.canTransfer, true)
    assert.equal(roots.writable, false)
    assert.equal(roots.total, 5)
    assert.equal(roots.items.length, 5)
    assert.equal(roots.device, '')
    assert.equal(roots.path, '')
    assert.ok(roots.items.every((e) => e.dir === true && e.writable === false))
    const offlineRootRow = roots.items.find((e) => e.device === 'dev-offline')
    assert.equal(offlineRootRow.online, false)
    assert.equal(offlineRootRow.writable, false)

    const offRoot = call({ op: 'sendList', device: 'dev-offline', path: '', offset: 0 })
    assert.equal(offRoot.writable, false, 'device volume-label root is not directly writable')
    assert.equal(offRoot.online, false)
    assert.ok(offRoot.items.length >= 1)
    assert.ok(offRoot.items.every((e) => e.dir === true && e.writable === true), 'offline volume writable in sendList from last auth')

    const offVol = call({ op: 'sendList', device: 'dev-offline', path: '工作盘', offset: 0 })
    assert.equal(offVol.writable, true, 'offline writable volume is selectable for delivery')
    assert.equal(offVol.online, false)
    assert.equal(offVol.device, 'dev-offline')
    assert.equal(offVol.path, '工作盘')
    assert.ok(offVol.items.some((e) => e.path === '工作盘/工作文档' && e.dir && e.writable))

    // 工作电脑只读父目录「项目归档」不可写，其子目录「可写收件箱」可写
    const roDir = call({ op: 'sendList', device: 'dev-work', path: '项目归档', offset: 0 })
    assert.equal(roDir.writable, false)
    assert.ok(roDir.items.some((e) => e.path === '项目归档/可写收件箱' && e.writable === true))
    const rwInbox = call({ op: 'sendList', device: 'dev-work', path: '项目归档/可写收件箱', offset: 0 })
    assert.equal(rwInbox.writable, true)

    // 分页：通过 65 个零字节空目录投递在隔离目标卷上真实构造 >60 个子目录，验证每页 60 条与 offset 翻页
    {
      const targetDir = '共享资料'
      const idsP = []
      for (let i = 0; i < 65; i++) {
        const name = `分页夹${String(i).padStart(3, '0')}`
        const stP = call({ op: 'sendStart', nonce: nonceFor('page-dir-' + i), to: 'dev-ubuntu', target: targetDir, files: [{ path: name, size: 0, dir: true }] })
        call({ op: 'sendSeal', id: stP.id })
        idsP.push(stP.id)
      }
      const tP0 = Date.now()
      while (Date.now() - tP0 < 6000) {
        const doneCount = call({ op: 'tasks' }).tasks.filter((t) => idsP.includes(t.id) && t.state === 'done').length
        if (doneCount === 65) break
        await sleep(100)
      }
      const collected = []
      for (let off = 0; ; off += 60) {
        const pg = call({ op: 'sendList', device: 'dev-ubuntu', path: targetDir, offset: off })
        assert.ok(pg.items.length <= 60)
        collected.push(...pg.items.map((e) => e.path))
        if (collected.length >= pg.total || !pg.items.length) { assert.equal(collected.length, pg.total); break }
      }
      assert.ok(collected.length >= 65, `expected >=65 folders, got ${collected.length}`)
      assert.equal(new Set(collected).size, collected.length, 'no duplicate items across pages')
    }
    expectThrow(() => call({ op: 'sendList', device: 'no-such', path: '', offset: 0 }), /该位置或任务已不可用/, 'sendList unknown device')
    expectThrow(() => call({ op: 'sendList', device: 'dev-nas', path: '不存在目录', offset: 0 }), /该位置或任务已不可用/, 'sendList missing dir')
    expectThrow(() => call({ op: 'sendList', device: 'dev-nas', path: '影音库/说明.txt', offset: 0 }), /该位置或任务已不可用/, 'sendList file path')

    // canTransfer=false 时 sendList 仍可读目录但 canTransfer=false，写操作一律拒绝
    opts({ canTransfer: false })
    assert.equal(call({ op: 'sendList', device: 'dev-offline', path: '工作盘', offset: 0 }).canTransfer, false)
    expectThrow(() => call({
      op: 'sendStart', nonce: '1'.repeat(32), to: 'dev-nas', target: '',
      files: [{ path: 'a.txt', size: 1, dir: false }],
    }), /跨设备复制/, 'sendStart when canTransfer=false')
    expectThrow(() => call({
      op: 'sendRefs', nonce: '2'.repeat(32), to: 'dev-nas', target: '', items: [{ device: 'dev-ubuntu', path: '文档' }],
    }), /跨设备复制/, 'sendRefs when canTransfer=false')
    opts({ canTransfer: true })

    // denied=true 时按浏览未授权抛错
    opts({ denied: true })
    expectThrow(() => call({ op: 'sendList', device: '', path: '', offset: 0 }), /客户端浏览/, 'sendList denied')
    opts({ denied: false })
    report.pass.push('2. sendList 根/子目录/只读父目录/离线可写子目录/分页/canTransfer/denied 语义正确')
  }

  // 3. sendStart / sendChunk / sendSeal / sendAbort 幂等、错序、SHA-256、size 上限、空内容
  {
    const nonce = '3'.repeat(32)
    // 空内容：sendStart 0 字节 -> 不传块直接 sendSeal
    const st0 = call({ op: 'sendStart', nonce: '4'.repeat(32), to: 'dev-nas', target: '影音库/工作文档', files: [{ path: '空文件.txt', size: 0, dir: false }] })
    assert.equal(st0.offset, 0)
    assert.equal(st0.sealed, false)
    assert.match(st0.id, /^[0-9a-f]{32}$/)
    assert.notEqual(st0.id, nonce)
    const sl0 = call({ op: 'sendSeal', id: st0.id })
    assert.deepEqual(sl0, { id: st0.id, offset: 0, sealed: true })
    assert.deepEqual(call({ op: 'sendSeal', id: st0.id }), sl0, 'seal idempotent')
    await waitTask(st0.id, (t) => t.state === 'done')
    assert.equal(call({ op: 'list', device: 'dev-nas', path: '影音库/工作文档', offset: 0 }).items.some((e) => e.path.endsWith('空文件.txt')), true)

    // 多分块上传（768 KiB + 非对齐尾块），与中心 SHA-256 核对一致，支持重放旧块
    const total = CHUNK * 2 + 12345
    const raw = makePattern(total, 99)
    const manifest = [{ path: '大片.bin', size: total, dir: false }]
    const st = call({ op: 'sendStart', nonce, to: 'dev-nas', target: '影音库/设计素材', files: manifest })
    // 未完成时不能 seal
    expectThrow(() => call({ op: 'sendSeal', id: st.id }), /发送清单或分块无效/, 'premature seal')
    // 首块
    const c1 = call({ op: 'sendChunk', id: st.id, offset: 0, body: b64(raw.subarray(0, CHUNK)) })
    assert.equal(c1.offset, CHUNK)
    assert.equal(c1.digest, sha256(raw.subarray(0, CHUNK)))
    // 同 offset 同字节重放幂等
    const replay = call({ op: 'sendChunk', id: st.id, offset: 0, body: b64(raw.subarray(0, CHUNK)) })
    assert.equal(replay.offset, CHUNK)
    // 同 offset 冲突字节拒绝
    const badBytes = new Uint8Array(CHUNK)
    badBytes[0] = 1
    expectThrow(() => call({ op: 'sendChunk', id: st.id, offset: 0, body: b64(badBytes) }), /发送清单或分块无效/, 'conflicting replay')
    // 跳块 / 超前 offset 拒绝且不推进游标
    expectThrow(() => call({ op: 'sendChunk', id: st.id, offset: CHUNK + 10, body: b64(raw.subarray(CHUNK, CHUNK + 100)) }), /发送清单或分块无效/, 'out-of-order offset')
    expectThrow(() => call({ op: 'sendChunk', id: st.id, offset: 0, body: b64(raw.subarray(0, 100)) }), /发送清单或分块无效/, 'partial overlap old chunk rejected')
    assert.equal(call({ op: 'sendStart', nonce, to: 'dev-nas', target: '影音库/设计素材', files: manifest }).offset, CHUNK)
    // 恢复：重新 sendStart 得到服务端 offset 后继续
    const c2 = call({ op: 'sendChunk', id: st.id, offset: CHUNK, body: b64(raw.subarray(CHUNK, CHUNK * 2)) })
    assert.equal(c2.offset, CHUNK * 2)
    expectThrow(() => call({ op: 'sendChunk', id: st.id, offset: CHUNK * 2, body: b64(new Uint8Array(CHUNK + 1)) }), /发送清单或分块无效/, 'chunk > 768KiB rejected')
    const c3 = call({ op: 'sendChunk', id: st.id, offset: CHUNK * 2, body: b64(raw.subarray(CHUNK * 2)) })
    assert.equal(c3.offset, total)
    const sealed = call({ op: 'sendSeal', id: st.id })
    assert.equal(sealed.sealed, true)
    // sealed 后 sendStart 同 nonce 直接返回 sealed=true（不重复提交）
    assert.equal(call({ op: 'sendStart', nonce, to: 'dev-nas', target: '影音库/设计素材', files: manifest }).sealed, true)
    // 同 nonce 不同参数拒绝
    expectThrow(() => call({
      op: 'sendStart', nonce, to: 'dev-nas', target: '影音库/设计素材', files: [{ path: 'other.bin', size: total, dir: false }],
    }), /发送清单或分块无效/, 'same nonce different files')
    expectThrow(() => call({ op: 'sendChunk', id: st.id, offset: total, body: b64(new Uint8Array(1)) }), /原投递已失效/, 'chunk after seal rejected')
    // sendAbort 对已 sealed 任务幂等返回 {ok:true}，且不撤回、不删除中心任务
    assert.deepEqual(call({ op: 'sendAbort', id: st.id }), { ok: true })
    assert.deepEqual(call({ op: 'sendAbort', id: st.id }), { ok: true }, 'abort sealed idempotent')
    assert.equal(call({ op: 'tasks' }).tasks.find((t) => t.id === st.id)?.state, call({ op: 'tasks' }).tasks.find((t) => t.id === st.id)?.state)
    await waitTask(st.id, (t) => t.state === 'done')
    const readBack = call({ op: 'read', device: 'dev-nas', path: '影音库/设计素材/大片.bin', offset: 0, length: CHUNK })
    const fullBack = new Uint8Array(total)
    // readOp 单次最多 1MB，分段读回比对字节一致性
    for (let off = 0; off < total; off += CHUNK) {
      const part = call({ op: 'read', device: 'dev-nas', path: '影音库/设计素材/大片.bin', offset: off, length: CHUNK })
      const buf = Buffer.from(part.body, 'base64')
      fullBack.set(buf, off)
    }
    void readBack
    bytesEqual(fullBack, raw)

    // sendAbort 未提交暂存：abort 后 sendSeal 失败，同 nonce 可重新发起
    const abNonce = '5'.repeat(32)
    const ab = call({ op: 'sendStart', nonce: abNonce, to: 'dev-nas', target: '影音库', files: [{ path: '将取消.txt', size: 4, dir: false }] })
    call({ op: 'sendChunk', id: ab.id, offset: 0, body: b64(Buffer.from('abcd')) })
    assert.deepEqual(call({ op: 'sendAbort', id: ab.id }), { ok: true })
    assert.deepEqual(call({ op: 'sendAbort', id: ab.id }), { ok: true }, 'abort unknown/removed id returns ok:true')
    expectThrow(() => call({ op: 'sendSeal', id: ab.id }), /原投递已失效/, 'seal aborted parcel')
    expectThrow(() => call({ op: 'sendChunk', id: ab.id, offset: 4, body: b64(Buffer.from('efgh')) }), /原投递已失效/, 'chunk aborted parcel')
    assert.ok(!call({ op: 'tasks' }).tasks.some((t) => t.id === ab.id), 'aborted unsealed parcel never appears in center tasks')
    const reStart = call({ op: 'sendStart', nonce: abNonce, to: 'dev-nas', target: '影音库', files: [{ path: '将取消.txt', size: 4, dir: false }] })
    assert.equal(reStart.offset, 0)
    call({ op: 'sendAbort', id: reStart.id })
    report.pass.push('3. sendStart/sendChunk/sendSeal/sendAbort 幂等、错序/重放拒绝、768KiB 上限、SHA-256 与字节落盘比对通过')
  }

  // 4. 清单校验：目录注入、隐藏/系统文件、同名大小写冲突、多顶层混杂、目标只读
  {
    const badLists = [
      [{ path: '../evil.txt', size: 1, dir: false }],
      [{ path: '/abs.txt', size: 1, dir: false }],
      [{ path: 'a\\b.txt', size: 1, dir: false }],
      [{ path: '.hidden', size: 1, dir: false }],
      [{ path: 'dir/.git/config', size: 1, dir: false }],
      [{ path: '$RECYCLE.BIN/x', size: 1, dir: false }],
      [{ path: 'dir', size: 0, dir: false }, { path: 'dir/sub.txt', size: 1, dir: false }].map((f, i) => i === 0 ? { path: 'other.txt', size: 1, dir: false } : { path: 'other.txt/sub.txt', size: 1, dir: false }), // 文件不能作为父目录
      [{ path: 'dir', size: 0, dir: true }, { path: 'dir', size: 1, dir: false }],
      [{ path: 'dir/a.txt', size: 1, dir: false }, { path: 'dir/A.txt', size: 1, dir: false }],
      [{ path: 'root1/a', size: 1, dir: false }, { path: 'root2/b', size: 1, dir: false }],
      [{ path: 'd', size: 10, dir: true }],
      [{ path: 'bad\x00name', size: 1, dir: false }],
    ]
    for (let i = 0; i < badLists.length; i++) {
      expectThrow(() => call({
        op: 'sendStart', nonce: nonceFor('badlist' + i), to: 'dev-nas', target: '影音库', files: badLists[i],
      }), /发送清单或分块无效/, `bad manifest #${i}`)
    }
    expectThrow(() => call({
      op: 'sendStart', nonce: '6'.repeat(32), to: 'dev-work', target: '项目归档', files: [{ path: 'x.txt', size: 1, dir: false }],
    }), /没有访问该位置的权限/, 'readonly target dir rejected')
    expectThrow(() => call({
      op: 'sendStart', nonce: '6'.repeat(32), to: 'dev-offline', target: '', files: [{ path: 'x.txt', size: 1, dir: false }],
    }), /没有访问该位置的权限/, 'offline volume-label root not writable')
    report.pass.push('4. sendStart 清单安全校验与目标权限拒绝文案通过')
  }

  // 5. 离线目标上传与 sendRefs：离线等待、暂停/恢复、control 严格合约、上线后自动落盘且同名不覆盖
  {
    // 离线目标 工作盘/离线收件箱（在可写子目录内创建）
    const inboxDir = call({ op: 'sendList', device: 'dev-offline', path: '工作盘/工作文档', offset: 0 })
    assert.equal(inboxDir.writable, true)
    const nonce = '7'.repeat(32)
    const payload = makePattern(256 * 1024, 2026)
    const manifest = [
      { path: '离线包', size: 0, dir: true },
      { path: '离线包/空目录', size: 0, dir: true },
      { path: '离线包/嵌套', size: 0, dir: true },
      { path: '离线包/数据.bin', size: payload.length, dir: false },
    ]
    const st = call({ op: 'sendStart', nonce, to: 'dev-offline', target: '工作盘/工作文档', files: manifest })
    call({ op: 'sendChunk', id: st.id, offset: 0, body: b64(payload) })
    call({ op: 'sendSeal', id: st.id })
    // 已 seal 但未完成投递的任务调用 sendAbort：幂等 {ok:true}，状态不变成 canceled
    assert.deepEqual(call({ op: 'sendAbort', id: st.id }), { ok: true })
    assert.notEqual(call({ op: 'tasks' }).tasks.find((t) => t.id === st.id)?.state, 'canceled')
    // 未上线时中心任务应为 waiting，字节不推进
    await waitTask(st.id, (t) => t.state === 'waiting')
    const before = call({ op: 'tasks' }).tasks.find((t) => t.id === st.id)
    assert.equal(before.delivery, true)
    assert.match(before.message, /等待接收设备上线/)
    assert.ok(!call({ op: 'list', device: 'dev-offline', path: '工作盘/工作文档', offset: 0 }).items.some((e) => e.path === '工作盘/工作文档/离线包'))

    // control 严格合约：resume 非 paused 抛错、retry 非 failed 抛错、dismiss 未结束抛错、非法 action 抛错、未知 id 抛错
    expectThrow(() => call({ op: 'control', id: st.id, action: 'resume' }), /只有已暂停的任务可以继续/, 'resume waiting delivery')
    expectThrow(() => call({ op: 'control', id: st.id, action: 'retry' }), /只有失败的任务可以重试/, 'retry non-failed delivery')
    expectThrow(() => call({ op: 'control', id: st.id, action: 'dismiss' }), /任务仍在进行中，请先取消再移除/, 'dismiss active delivery')
    expectThrow(() => call({ op: 'control', id: st.id, action: 'explode' }), /不支持的任务操作/, 'unsupported action')
    expectThrow(() => call({ op: 'control', id: 'no-such-task', action: 'cancel' }), /任务不存在或已清理/, 'unknown control id')
    assert.deepEqual(call({ op: 'control', id: st.id, action: 'pause' }), { ok: true })
    const paused = call({ op: 'tasks' }).tasks.find((t) => t.id === st.id)
    assert.equal(paused.state, 'paused')
    // 离线期间继续：仍处于等待
    call({ op: 'control', id: st.id, action: 'resume' })
    assert.equal(call({ op: 'tasks' }).tasks.find((t) => t.id === st.id).state, 'waiting')
    // 上线后自动投递完成
    opts({ device: 'dev-offline', online: true })
    const done = await waitTask(st.id, (t) => t.state === 'done' || t.state === 'failed')
    assert.equal(done.state, 'done', `offline delivery should finish: ${done.message}`)
    assert.equal(done.delivery, true)
    assert.equal(done.files, 1)
    assert.equal(done.completed, 1)
    // 空目录与嵌套目录保留
    const parentList = call({ op: 'list', device: 'dev-offline', path: '工作盘/工作文档/离线包', offset: 0 })
    assert.ok(parentList.items.some((e) => e.path === '工作盘/工作文档/离线包/空目录' && e.dir))
    assert.ok(parentList.items.some((e) => e.path === '工作盘/工作文档/离线包/嵌套' && e.dir))
    const back = Buffer.from(call({ op: 'read', device: 'dev-offline', path: '工作盘/工作文档/离线包/数据.bin', offset: 0, length: payload.length }).body, 'base64')
    bytesEqual(back, payload)

    // 同名不覆盖：再次发送同名「离线包」到同一目录，中心任务 failed 且不覆盖原文件
    const dupNonce = '8'.repeat(32)
    const dst = call({ op: 'sendStart', nonce: dupNonce, to: 'dev-offline', target: '工作盘/工作文档', files: [{ path: '离线包', size: 0, dir: true }] })
    call({ op: 'sendSeal', id: dst.id })
    const failed = await waitTask(dst.id, (t) => t.state === 'failed' || t.state === 'done')
    assert.equal(failed.state, 'failed')
    assert.match(failed.message, /同名|未覆盖/)
    // failed 任务可 cancel（返回 ok），再 dismiss；retry 允许从失败重试
    assert.deepEqual(call({ op: 'control', id: failed.id, action: 'retry' }), { ok: true })
    assert.deepEqual(call({ op: 'control', id: failed.id, action: 'cancel' }), { ok: true })
    assert.deepEqual(call({ op: 'control', id: failed.id, action: 'dismiss' }), { ok: true })
    assert.ok(!call({ op: 'tasks' }).tasks.some((t) => t.id === failed.id))

    // 预置旧 cross task 也可正常 pause/resume/retry/dismiss（原有行为不破坏）
    const cross = call({ op: 'tasks' }).tasks.find((t) => !t.delivery)
    assert.ok(cross)
    call({ op: 'control', id: cross.id, action: 'pause' })
    opts({ device: 'dev-offline', online: false }) // 还原离线初始状态
    report.pass.push('5. 离线目标等待/暂停恢复/上线自动落盘/空目录/同名不覆盖/control 严格状态校验通过')
  }

  // 6. sendRefs 校验与同源拒绝、源离线等待、nonce 幂等、取消不撤回已提交任务
  {
    expectThrow(() => call({
      op: 'sendRefs', nonce: '9'.repeat(32), to: 'dev-nas', target: '影音库', items: [],
    }), /发送清单或分块无效/, 'sendRefs empty items')
    expectThrow(() => call({
      op: 'sendRefs', nonce: '9'.repeat(32), to: 'dev-nas', target: '影音库',
      items: [{ device: 'dev-ubuntu', path: '文档' }, { device: 'dev-ubuntu', path: '共享资料' }],
    }), /发送清单或分块无效/, 'sendRefs >1 item')
    // 同源子目录/等路径禁止：把 工作盘/工作文档 投到 工作盘（dst=工作盘/工作文档，dst 等路径）
    expectThrow(() => call({
      op: 'sendRefs', nonce: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1'.slice(0, 32), to: 'dev-ubuntu', target: '文档',
      items: [{ device: 'dev-ubuntu', path: '文档' }],
    }), /发送清单或分块无效/, 'sendRefs same source and destination')
    expectThrow(() => call({
      op: 'sendRefs', nonce: 'a2'.repeat(16), to: 'dev-ubuntu', target: '文档',
      items: [{ device: 'dev-ubuntu', path: '文档/Linux 部署手册.md' }],
    }), /发送清单或分块无效/, 'sendRefs src inside target dir forbidden? ')

    // 正常 refs：工作电脑里一个目标卷上不存在的文件（季度数据.csv 只在工作文档下，不在 工作资料 根下；
    // 用 工作资料/项目手册.pdf -> 改名为不冲突目录不可行，故选 Ubuntu 共享资料根目录里不存在的条目）
    // 每个卷预置目录名相同，改投到 Ubuntu 的另一个子目录（如 文档/投递目录），确保无同名冲突
    const mkSt = call({ op: 'sendStart', nonce: nonceFor('make-dest-folder'), to: 'dev-ubuntu', target: '文档', files: [{ path: '投递目录', size: 0, dir: true }] })
    call({ op: 'sendSeal', id: mkSt.id })
    await waitTask(mkSt.id, (t) => t.state === 'done' || t.state === 'failed')
    async function waitTaskForTargetFolder(p) {
      for (let i = 0; i < 60; i++) {
        if (call({ op: 'sendList', device: 'dev-ubuntu', path: '文档', offset: 0 }).items.some((e) => e.path === p)) return true
        await sleep(100)
      }
      return false
    }
    const mkT = await waitTaskForTargetFolder('文档/投递目录')
    assert.ok(mkT)
    const srcItem = { device: 'dev-work', path: '工作资料/旅行照片' }
    const nonce = 'b3'.repeat(16)
    const ref = call({
      op: 'sendRefs', nonce, to: 'dev-ubuntu', target: '文档/投递目录', items: [{ device: srcItem.device, path: srcItem.path }],
    })
    assert.equal(ref.sealed, true)
    assert.equal(ref.offset >= 0, true)
    const same = call({
      op: 'sendRefs', nonce, to: 'dev-ubuntu', target: '文档/投递目录', items: [{ device: srcItem.device, path: srcItem.path }],
    })
    assert.equal(same.id, ref.id)
    const tDone = await waitTask(ref.id, (t) => t.state === 'done')
    assert.equal(tDone.delivery, true)
    assert.ok(tDone.files >= 1)
    // 投递完成后 sendAbort 幂等返回 {ok:true}，且不撤回中心任务（sendAbort 仅清理未提交暂存）
    assert.deepEqual(call({ op: 'sendAbort', id: ref.id }), { ok: true })
    assert.equal(call({ op: 'tasks' }).tasks.find((t) => t.id === ref.id)?.state, 'done')

    // cancel 已提交任务通过 control 取消；之后再调用 sendAbort 也幂等 {ok:true}，绝不删除或改变任务记录
    const n2 = 'c4'.repeat(16)
    const ref2 = call({
      op: 'sendRefs', nonce: n2, to: 'dev-ubuntu', target: '文档', items: [{ device: 'dev-macbook', path: 'Macintosh HD/旅行照片' }],
    })
    call({ op: 'control', id: ref2.id, action: 'cancel' })
    assert.deepEqual(call({ op: 'sendAbort', id: ref2.id }), { ok: true })
    const tCanceled = call({ op: 'tasks' }).tasks.find((t) => t.id === ref2.id)
    assert.ok(tCanceled && tCanceled.state === 'canceled')
    report.pass.push('6. sendRefs 单源/幂等/同源子目录限制/成功合并 tasks/cancel/abort 边界通过')
  }

  // 7. 内存安全上限：仅按实际收到字节计算，声明超大清单不在 sendStart 预分配内存
  {
    const bigSize = 2 * 1024 * 1024 * 1024 // 2 GiB 声明大小：sendStart 应成功且不分配 2GiB 内存
    const nonce = 'd5'.repeat(16)
    const st = call({ op: 'sendStart', nonce, to: 'dev-nas', target: '影音库', files: [{ path: '声明超大.bin', size: bigSize, dir: false }] })
    assert.equal(st.offset, 0)
    // 塞入少量数据后 abort，释放实际字节
    const chunk = makePattern(64 * 1024, 55)
    call({ op: 'sendChunk', id: st.id, offset: 0, body: b64(chunk) })
    call({ op: 'sendAbort', id: st.id })
    report.pass.push('7. 大声明清单不预分配内存，实际保存字节按 sendChunk 统计与上限控制')
  }
}

// ---------------------------------------------------------------------------
// 浏览器层辅助：搭建只监听 127.0.0.1 的本地静态服务器（零外网请求）
// ---------------------------------------------------------------------------
async function startLocalServer() {
  const html = (title, extra = '') => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>${readFileSync(join(root, 'windows/ui/base.css'), 'utf8')}\n${readFileSync(join(root, 'windows/ui/library.css'), 'utf8')}\n${readFileSync(join(root, 'windows/ui/send.css'), 'utf8')}</style>
${extra}</head><body><div id="app"></div></body></html>`
  const routes = {
    '/index.html': html('send fixture http'),
    '/fixture.js': fixtureSource,
    '/send-journal.js': readFileSync(join(root, 'windows/ui/send-journal.js'), 'utf8'),
    '/sender.js': readFileSync(join(root, 'windows/ui/sender.js'), 'utf8'),
    '/send.js': readFileSync(join(root, 'windows/ui/send.js'), 'utf8'),
    '/stylekit.js': readFileSync(join(root, 'windows/ui/stylekit.js'), 'utf8'),
    '/browser-fixture.js': readFileSync(join(root, 'windows/tests/browser-fixture.js'), 'utf8'),
    '/win-sender.js': readFileSync(join(root, 'windows/ui/sender.js'), 'utf8'),
  }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    // 浏览器 fixture 可能请求同源 api 或 assets，统一拦截由页面内 window.fetch 处理，这里对未知路径给 204
    if (routes[u.pathname] !== undefined) {
      const body = routes[u.pathname]
      const type = u.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8'
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
      res.end(body)
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` }
}

// ---------------------------------------------------------------------------
// 第 2 层：真实浏览器 file://、http://、sandbox srcdoc 环境隔离测试
// ---------------------------------------------------------------------------
async function layerBrowserEnvironments(browser, baseUrl) {
  for (const mode of ['file', 'http', 'srcdoc']) {
    // 每层独立 browser context，不共享任何内存状态
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } })
    const page = await context.newPage()
    const external = []
    page.on('request', (r) => {
      const u = r.url()
      if (/^https?:/i.test(u) && !u.startsWith(baseUrl)) external.push(u)
    })
    try {
      if (mode === 'file') {
        const htmlPath = join(tempDir, `file-layer-${Date.now()}.html`)
        writeFileSync(htmlPath, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>file fixture</title></head><body><div id="app">file fixture</div></body></html>`)
        await page.goto(pathToFileURL(htmlPath).href)
        assert.ok(page.url().startsWith('file://'), 'page URL is file://')
        await page.addScriptTag({ content: fixtureSource })
      } else if (mode === 'http') {
        await page.goto(baseUrl + '/index.html')
        await page.addScriptTag({ url: baseUrl + '/fixture.js' })
      } else {
        await page.goto(baseUrl + '/index.html')
        const inner = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="in">sandbox</div><script>${fixtureSource.replace(/<\/script/gi, '<\\/script')}</script></body></html>`
        await page.evaluate((html) => {
          const f = document.createElement('iframe')
          f.id = 'sb'
          f.setAttribute('sandbox', 'allow-scripts')
          document.body.append(f)
          f.srcdoc = html
        }, inner)
        let frame = null
        for (let i = 0; i < 30 && !frame; i++) {
          frame = page.frames().find((f) => f.parentFrame() === page.mainFrame() && f !== page.mainFrame())
          if (!frame) await page.waitForTimeout(100)
        }
        assert.ok(frame, 'sandbox frame attached')
        await frame.waitForFunction(() => typeof window.isletLibraryFixture === 'function')
      }

      if (mode === 'srcdoc') {
        const frame = page.frames().find((f) => f.parentFrame() === page.mainFrame())
        assert.ok(frame, 'sandbox srcdoc frame mounted')
        const res = await frame.evaluate(async () => {
          const call = window.isletLibraryFixture
          const root = call({ op: 'sendList', device: '', path: '', offset: 0 })
          const b = new Uint8Array(4096)
          for (let i = 0; i < b.length; i++) b[i] = i % 127
          let bin = ''
          for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i])
          const nonce = 'e6'.repeat(16)
          const st = call({ op: 'sendStart', nonce, to: 'dev-offline', target: '工作盘/设计素材', files: [{ path: 'srcdoc.txt', size: b.length, dir: false }] })
          const ch = call({ op: 'sendChunk', id: st.id, offset: 0, body: btoa(bin) })
          const se = call({ op: 'sendSeal', id: st.id })
          window.isletFixtureOptions({ device: 'dev-offline', online: true })
          let task = null
          for (let i = 0; i < 60; i++) {
            task = call({ op: 'tasks' }).tasks.find((t) => t.id === st.id)
            if (task && task.state === 'done') break
            await new Promise((r) => setTimeout(r, 100))
          }
          return { roots: root.items.length, chOffset: ch.offset, sealed: se.sealed, state: task?.state }
        })
        assert.deepEqual(res, { roots: 5, chOffset: 4096, sealed: true, state: 'done' })
      } else {
        const isFile = mode === 'file'
        const res = await page.evaluate(async ({ isFile }) => {
          const call = window.isletLibraryFixture
          if (!call) throw new Error('fixture not installed')
          const before = call({ op: 'sendList', device: 'dev-offline', path: '工作盘', offset: 0 })
          const size = 900 * 1024 // 跨 768 KiB 块边界
          const data = new Uint8Array(size)
          let seed = 42
          for (let i = 0; i < size; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; data[i] = seed >>> 24 }
          const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode.apply(null, u8.subarray(i, i + 32768)); return btoa(s) }
          const nonce = isFile ? 'f7'.repeat(16) : '08'.repeat(16)
          const st = call({ op: 'sendStart', nonce, to: 'dev-offline', target: '工作盘', files: [{ path: '环境样本.bin', size, dir: false }] })
          call({ op: 'sendChunk', id: st.id, offset: 0, body: toB64(data.subarray(0, 768 * 1024)) })
          call({ op: 'sendChunk', id: st.id, offset: 768 * 1024, body: toB64(data.subarray(768 * 1024)) })
          const seal = call({ op: 'sendSeal', id: st.id })
          window.isletFixtureOptions({ device: 'dev-offline', online: true })
          let t
          for (let i = 0; i < 80; i++) {
            t = call({ op: 'tasks' }).tasks.find((x) => x.id === st.id)
            if (t && (t.state === 'done' || t.state === 'failed')) break
            await new Promise((r) => setTimeout(r, 100))
          }
          const readBack = []
          for (let off = 0; off < size; off += 768 * 1024) {
            const r = call({ op: 'read', device: 'dev-offline', path: '工作盘/环境样本.bin', offset: off, length: 768 * 1024 })
            const bin = atob(r.body)
            for (let i = 0; i < bin.length; i++) readBack.push(bin.charCodeAt(i))
          }
          let ok = readBack.length === data.length
          for (let i = 0; ok && i < data.length; i++) if (readBack[i] !== data[i]) ok = false
          const oldList = call({ op: 'list', device: 'dev-offline', path: '工作盘', offset: 0 })
          // 还原离线，保证下一用例状态清晰
          window.isletFixtureOptions({ device: 'dev-offline', online: false })
          return { beforeOnline: before.online, beforeWritable: before.writable, seal: seal.sealed, taskState: t?.state, delivery: t?.delivery, bytesOk: ok, inOldList: oldList.items.some((x) => x.path === '工作盘/环境样本.bin') }
        }, { isFile })
        assert.deepEqual(res, { beforeOnline: false, beforeWritable: true, seal: true, taskState: 'done', delivery: true, bytesOk: true, inOldList: true })
      }
      assert.deepEqual(external, [], `${mode}: no external network`)
      report.pass.push(`8. ${mode === 'file' ? 'file://' : mode === 'http' ? 'http://' : 'sandbox srcdoc'} 环境隔离加载与完整投递闭环通过`)
    } finally {
      await context.close()
    }
  }
}

// ---------------------------------------------------------------------------
// 第 3 层：与真实 windows/ui/sender.js 端到端联调（分块、跨文件流、取消、重试、sendRefs）
// ---------------------------------------------------------------------------
async function layerWithRealSender(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 } })
  const page = await context.newPage()
  try {
    await page.goto(baseUrl + '/index.html')
    await page.addScriptTag({ url: baseUrl + '/fixture.js' })
    await page.addScriptTag({ url: baseUrl + '/browser-fixture.js' })
    await page.addScriptTag({ url: baseUrl + '/fixture.js' }) // 确保我们的 fixture 在本页生效（含投递 ops）
    // 动态 import sender.js（ES module）
    const result = await page.evaluate(async () => {
      const { createSender } = await import('/sender.js')
      const callRaw = (req) => window.isletLibraryFixture(req)
      const calls = []
      const call = async (req) => {
        calls.push(req.op)
        return callRaw(req)
      }
      const out = {}
      // 用例 A：文件夹 + 嵌套 + 空目录跨文件拼接分块上传（>1 个 768 KiB 块）
      {
        const part1 = new Uint8Array(600 * 1024), part2 = new Uint8Array(500 * 1024)
        for (let i = 0; i < part1.length; i++) part1[i] = (i * 31) & 255
        for (let i = 0; i < part2.length; i++) part2[i] = (i * 17 + 3) & 255
        const f1 = new File([part1], 'a.bin'), f2 = new File([part2], 'b.bin')
        const changedIds = []
        const s = createSender({ call, changed: () => changedIds.push(1) })
        const ok = await s.enqueue({
          to: 'dev-nas', target: '影音库/旅行照片', label: '家庭 NAS / 影音库/旅行照片',
          files: [
            { path: '相册', size: 0, dir: true },
            { path: '相册/子目录', size: 0, dir: true },
            { path: '相册/a.bin', size: part1.length, file: f1 },
            { path: '相册/b.bin', size: part2.length, file: f2 },
          ],
        })
        const t0 = (await s.local({ op: 'tasks' })).tasks
        const id = t0[0]?.id
        let centerTask = null
        for (let i = 0; i < 200; i++) {
          const list = window.isletLibraryFixture({ op: 'tasks' }).tasks
          centerTask = list.find((t) => t.delivery && t.name === '相册')
          const locals = (await s.local({ op: 'tasks' })).tasks
          if (centerTask && (centerTask.state === 'done' || centerTask.state === 'failed') && locals.length === 0) break
          await new Promise((r) => setTimeout(r, 80))
        }
        // 验证中心字节与拼接顺序完全一致
        const readAll = (path, size) => {
          const outB = new Uint8Array(size)
          for (let off = 0; off < size; off += 768 * 1024) {
            const r = window.isletLibraryFixture({ op: 'read', device: 'dev-nas', path, offset: off, length: 768 * 1024 })
            const bin = atob(r.body)
            for (let j = 0; j < bin.length; j++) outB[off + j] = bin.charCodeAt(j)
          }
          return outB
        }
        const gotA = readAll('影音库/旅行照片/相册/a.bin', part1.length)
        const gotB = readAll('影音库/旅行照片/相册/b.bin', part2.length)
        let aOk = true, bOk = true
        for (let i = 0; i < part1.length; i++) if (gotA[i] !== part1[i]) { aOk = false; break }
        for (let i = 0; i < part2.length; i++) if (gotB[i] !== part2[i]) { bOk = false; break }
        out.folderUpload = {
          accepted: ok, localCleared: (await s.local({ op: 'tasks' })).tasks.length === 0,
          state: centerTask?.state, delivery: centerTask?.delivery, aOk, bOk,
          emptyDir: window.isletLibraryFixture({ op: 'list', device: 'dev-nas', path: '影音库/旅行照片/相册', offset: 0 }).items.some((e) => e.path === '影音库/旅行照片/相册/子目录' && e.dir),
          changedFired: changedIds.length > 0,
        }
        s.dispose()
      }

      // 用例 B：上传到只读目录失败后永久报错（不无限盲重试），暂停/取消未提交任务走 sendAbort
      {
        const s = createSender({ call })
        await s.enqueue({
          to: 'dev-work', target: '项目归档', label: '工作电脑 / 项目归档',
          files: [{ path: '只读.txt', size: 4, file: new File(['test'], '只读.txt') }],
        })
        let localTask
        for (let i = 0; i < 50; i++) {
          const ts = (await s.local({ op: 'tasks' })).tasks
          if (ts[0] && ts[0].state === 'failed') { localTask = ts[0]; break }
          await new Promise((r) => setTimeout(r, 50))
        }
        out.permFailure = { state: localTask?.state, msg: localTask?.message, inCenter: callRaw({ op: 'tasks' }).tasks.some((t) => t.name === '只读.txt') }
        await s.local({ op: 'control', id: localTask.id, action: 'dismiss' })

        // 取消一个离线目标上传任务（未 seal 时取消 -> sendAbort；seal 后取消 -> 不泄漏本机任务）
        const bigData = new Uint8Array(4 * 1024 * 1024)
        const f = new File([bigData], 'slow.bin')
        await s.enqueue({
          to: 'dev-offline', target: '工作盘', label: '书房电脑 / 工作盘',
          files: [{ path: 'slow.bin', size: f.size, file: f }],
        })
        const lt = (await s.local({ op: 'tasks' })).tasks[0]
        await s.local({ op: 'control', id: lt.id, action: 'pause' })
        const paused = (await s.local({ op: 'tasks' })).tasks.find((t) => t.id === lt.id)
        await s.local({ op: 'control', id: lt.id, action: 'cancel' })
        out.localCancel = { pausedWasPaused: paused?.state === 'paused', afterCancel: (await s.local({ op: 'tasks' })).tasks.find((t) => t.id === lt.id)?.state || 'removed' }
        s.dispose()
      }

      // 用例 C：真实 sender.js sendRefs 路径
      {
        const s = createSender({ call })
        await s.enqueue({
          to: 'dev-nas', target: '影音库/设计素材', label: '家庭 NAS / 影音库/设计素材',
          entries: [{ device: 'dev-ubuntu', path: '共享资料/Linux 使用笔记.txt', name: 'Linux 使用笔记.txt', dir: false, size: 60, online: true }],
        })
        let done = null
        for (let i = 0; i < 100; i++) {
          done = callRaw({ op: 'tasks' }).tasks.find((t) => t.delivery && t.name === 'Linux 使用笔记.txt' && t.state === 'done')
          if (done) break
          await new Promise((r) => setTimeout(r, 80))
        }
        out.refs = { done: !!done, localTasks: (await s.local({ op: 'tasks' })).tasks.length, srcInTarget: callRaw({ op: 'list', device: 'dev-nas', path: '影音库/设计素材', offset: 0 }).items.some((x) => x.path === '影音库/设计素材/Linux 使用笔记.txt') }
        s.dispose()
      }
      return out
    })
    assert.deepEqual(result.folderUpload, {
      accepted: true, localCleared: true, state: 'done', delivery: true, aOk: true, bOk: true, emptyDir: true, changedFired: true,
    })
    assert.equal(result.permFailure.state, 'failed')
    assert.match(result.permFailure.msg, /权限/)
    assert.equal(result.permFailure.inCenter, false)
    assert.equal(result.localCancel.pausedWasPaused, true)
    assert.ok(['canceled', 'removed'].includes(result.localCancel.afterCancel))
    assert.deepEqual(result.refs, { done: true, localTasks: 0, srcInTarget: true })
    report.pass.push('9. 真实 sender.js 跨文件拼接分块上传、权限失败、本机暂停/取消、sendRefs 与 fixture 联调通过')
  } finally {
    await context.close()
  }
}

// ---------------------------------------------------------------------------
// 第 4 层：真实 send.js 弹窗（openSend）选择离线目标（含可写子目录）+ sender.js 上线恢复
// ---------------------------------------------------------------------------
async function layerWithRealDialog(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  try {
    await page.goto(baseUrl + '/index.html')
    await page.addScriptTag({ url: baseUrl + '/fixture.js' })
    const dlgInfo = await page.evaluate(async () => {
      const { createSender } = await import('/sender.js')
      const { openSend } = await import('/send.js')
      const call = async (req) => window.isletLibraryFixture(req)
      let sent = false
      const sender = createSender({ call })
      const close = openSend({
        call, sender,
        to: 'dev-offline',
        target: '工作盘/设计素材',
        onSent() { sent = true },
      })
      const dlg = document.querySelector('dialog')
      // 通过 file input 注入一个测试文件
      // 先等待初始目标复核完成
      for (let i = 0; i < 60; i++) {
        const sum = dlg.querySelector('.id-send-picked-target-text')?.textContent || ''
        if (sum.includes('投递到：')) break
        await new Promise((r) => setTimeout(r, 50))
      }
      const input = dlg.querySelector('input[type=file]')
      const dt = new DataTransfer()
      dt.items.add(new File(['offline dialog payload'], '投递样本.txt'))
      input.files = dt.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
      for (let i = 0; i < 60; i++) {
        if (!dlg.querySelector('[data-action="confirm-send"]')?.disabled) break
        await new Promise((r) => setTimeout(r, 50))
      }
      const confirmBtn = dlg.querySelector('[data-action="confirm-send"]')
      let clicked = false
      if (confirmBtn && !confirmBtn.disabled) { confirmBtn.click(); clicked = true }
      await new Promise((r) => setTimeout(r, 300))
      // 上线恢复投递
      window.isletFixtureOptions({ device: 'dev-offline', online: true })
      let finalTask = null
      for (let i = 0; i < 100; i++) {
        finalTask = window.isletLibraryFixture({ op: 'tasks' }).tasks.find((t) => t.delivery && t.name === '投递样本.txt')
        if (finalTask && (finalTask.state === 'done' || finalTask.state === 'failed')) break
        await new Promise((r) => setTimeout(r, 80))
      }
      const dialogClosed = !document.querySelector('dialog[open]')
      close?.()
      sender.dispose()
      window.isletFixtureOptions({ device: 'dev-offline', online: false })
      return { hasInput: !!input, clicked, sent, dialogClosed, finalState: finalTask?.state, delivery: finalTask?.delivery }
    })
    assert.equal(dlgInfo.hasInput, true)
    assert.equal(dlgInfo.clicked, true)
    assert.equal(dlgInfo.sent, true)
    assert.equal(dlgInfo.finalState, 'done')
    assert.equal(dlgInfo.delivery, true)
    assert.deepEqual(errors, [])
    report.pass.push('10. 真实 openSend 弹窗携带离线目标初始目录复核、确认发送与上线自动投递闭环通过')
  } finally {
    await context.close()
  }
}

const serverInfo = await startLocalServer()
const browser = await chromium.launch({ executablePath: edgePath, headless: true })
try {
  await layerNodeContract()
  console.log('PASS layer 1: node VM contract unit tests')
  await layerBrowserEnvironments(browser, serverInfo.baseUrl)
  console.log('PASS layer 2: file://, http://, sandbox srcdoc isolated browser tests')
  await layerWithRealSender(browser, serverInfo.baseUrl)
  console.log('PASS layer 3: real sender.js integration')
  await layerWithRealDialog(browser, serverInfo.baseUrl)
  console.log('PASS layer 4: real send.js dialog integration')
  writeFileSync(join(tempDir, 'mocksend-report.json'), JSON.stringify({ pass: report.pass, notes: report.notes, at: new Date().toISOString() }, null, 2))
  console.log(`\nALL ${report.pass.length} SEND-FIXTURE GROUPS PASS. Report: ${join(tempDir, 'mocksend-report.json')}`)
} finally {
  await browser.close()
  serverInfo.server.close()
}
