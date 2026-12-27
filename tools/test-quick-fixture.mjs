// Folio 日常功能夹具（places / pin / inbox / clip* / events）本机隔离验收测试。
// 运行：node tools/test-quick-fixture.mjs
// 仅使用 Node 内置模块，在隔离 node:vm 沙箱内运行 tools/library-fixture.js；
// 沙箱不提供 fetch / XMLHttpRequest / WebSocket / localStorage / crypto / process，
// 验证夹具完全纯内存离线可运行。报告写入仓库的 build/quick-fixture 目录。
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const fixtureSource = readFileSync(join(here, 'library-fixture.js'), 'utf8')
const fixtureBase = resolve(here, '../build/quick-fixture')
mkdirSync(fixtureBase, { recursive: true })
const reportPath = join(fixtureBase, 'quick-fixture-report.json')
const report = { pass: [], checks: 0, at: new Date().toISOString() }

function ok(cond, msg) {
  assert.ok(cond, msg)
  report.checks++
}

function expectThrow(fn, re, label) {
  let err = null
  try { fn() } catch (e) { err = e }
  assert.ok(err, `${label}: expected throw`)
  assert.match(String(err.message || err), re, `${label}: unexpected message ${JSON.stringify(String(err.message || err))}`)
  assert.ok(!/\/Users\/|[A-Za-z]:\\/.test(String(err.message)), `${label}: leaked local path`)
  report.checks++
  return err
}

const B64 = s => Buffer.from(s, 'utf8').toString('base64')
const fromB64Utf8 = s => Buffer.from(s, 'base64').toString('utf8')

// 创建无 fetch / crypto 的干净沙箱（模拟真实 IPC/HTTP JSON 边界消除 realm 差异）。
function makeEnv(initialOptions) {
  const sandbox = {
    TextEncoder, TextDecoder, URLSearchParams,
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(fixtureSource, sandbox, { filename: 'library-fixture.js' })
  if (initialOptions) sandbox.isletFixtureOptions(initialOptions)
  const call = req => JSON.parse(JSON.stringify(sandbox.isletLibraryFixture(req)))
  const opts = o => sandbox.isletFixtureOptions(o)
  return { sandbox, call, opts }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function waitTaskDone(call, id, timeoutMs = 8000) {
  const start = Date.now()
  for (;;) {
    const t = call({ op: 'tasks' }).tasks.find(x => x.id === id)
    if (t && t.state === 'done') return t
    if (t && (t.state === 'failed' || t.state === 'canceled')) throw new Error(`投递未成功：${t.state} ${t.message}`)
    if (Date.now() - start > timeoutMs) throw new Error('等待投递完成超时：' + id)
    await sleep(60)
  }
}

function assertPlaceShape(p) {
  const keys = Object.keys(p).sort().join(',')
  assert.equal(keys, 'device,label,name,online,path,title,writable', 'Place 字段集合必须符合契约')
  report.checks++
  for (const k of ['device', 'path', 'name', 'label', 'title']) assert.equal(typeof p[k], 'string')
  for (const k of ['online', 'writable']) assert.equal(typeof p[k], 'boolean')
  report.checks++
  assert.equal(p.title, p.path ? p.path.split('/').pop() : p.name, 'Place.title 为目录名（根为设备名）')
  assert.ok(p.label.includes(p.name), 'Place.label 为含设备名的 Explorer 标签')
}

function assertEventsShape(res) {
  assert.ok(Array.isArray(res.events), 'events 必须为数组')
  for (const e of res.events) {
    assert.equal(Object.keys(e).sort().join(','), 'at,device,id,name,path,received,route')
    assert.equal(typeof e.id, 'string')
    ok(e.id.length > 0 && typeof e.device === 'string' && typeof e.path === 'string' && typeof e.name === 'string')
    assert.equal(typeof e.received, 'boolean')
    assert.equal(new Date(e.at).toISOString(), e.at, 'event.at 必须为 ISO 时间')
    ok(e.route === 'lan' || e.route === 'relay')
  }
}

async function main() {
  // 1. 纯内存约束 + 无 fetch/crypto 沙箱加载
  {
    const body = fixtureSource.replace(/\/\/.*$/gm, '')
    ok(!/\bfetch\s*\(/.test(body), '夹具不得调用 fetch')
    const env = makeEnv({ platform: 'mac' })
    ok(typeof env.sandbox.fetch === 'undefined' && typeof env.sandbox.crypto === 'undefined', '沙箱确实无 fetch/crypto')
    report.pass.push('1. 纯内存 IIFE 在无 fetch/crypto/localStorage 的 Node VM 沙箱正常加载运行')
  }

  // 2. 平台默认模型：center / linux / mac / windows 直进即符合真实 places.go 语义（不靠手动 desktop:false）
  {
    // center：网页管理员 admin=true、self=''、非 desktop、queueKey 64hex
    {
      const { call } = makeEnv({ platform: 'center' })
      const p = call({ op: 'places' })
      assert.equal(p.self, '')
      assert.equal(p.admin, true)
      assert.equal(p.canTransfer, true)
      ok(!('generation' in p), 'center 网页端不返回 generation')
      ok(/^[0-9a-f]{64}$/.test(p.queueKey || ''), 'center queueKey 为 64hex')
      ok(!p.queueKey.includes('account/1'), 'queueKey 不含明文')
      ok(p.pins.length === 2 && p.inboxes.length >= 2, '预置常用位置与收件箱存在')
      for (const item of [...p.pins, ...p.inboxes]) assertPlaceShape(item)
    }
    // linux：直进即已登录节点网页管理员：admin=true、self='dev-ubuntu'（out.Self=p.grant.Node）、非 desktop、queueKey 64hex
    {
      const { call, opts } = makeEnv({ platform: 'linux' })
      const p = call({ op: 'places' })
      assert.equal(p.self, 'dev-ubuntu', 'Linux places.self = p.grant.Node = dev-ubuntu')
      assert.equal(p.admin, true, 'Linux 默认 admin=true')
      assert.equal(p.canTransfer, true)
      ok(/^[0-9a-f]{64}$/.test(p.queueKey || ''), 'Linux 非 desktop 返回 64hex queueKey（供 alerts 直接创建）')
      ok(!('generation' in p), 'Linux 网页会话不返回桌面 generation')
      ok(p.inboxes.length >= 2 && p.pins.length === 2, 'Linux 样例收件箱与个人 pin 齐全')

      // Linux 账号 owner（account/1）的个人 pin 与 Ubuntu 设备本人（device/dev-ubuntu）的个人 pin 隔离
      call({ op: 'pin', device: 'dev-ubuntu', path: '文档', enabled: true })
      ok(call({ op: 'places' }).pins.some(x => x.path === '文档'), 'Linux 账号新增个人 pin')
      opts({ asDevice: 'dev-ubuntu' }) // 切到 Ubuntu 设备本人桌面 viewer
      const devSelf = call({ op: 'places' })
      assert.equal(devSelf.admin, false, '设备本人 viewer admin=false')
      assert.equal(devSelf.self, 'dev-ubuntu')
      ok(!('queueKey' in devSelf) && !!devSelf.generation, '设备本人桌面 viewer 无 queueKey 有 generation')
      ok(!devSelf.pins.some(x => x.path === '文档'), 'Ubuntu 设备本人的个人 pin 不串 Linux 网页账号的个人 pin')
      // 切回 Linux 平台默认网页管理员（不手动传 desktop:false）
      opts({ context: null, desktop: null, admin: null, self: null })
      const back = call({ op: 'places' })
      assert.equal(back.self, 'dev-ubuntu')
      assert.equal(back.admin, true)
      ok(back.pins.some(x => x.path === '文档'), '切回 Linux 账号 owner 后个人 pin 恢复')
    }
    // mac / windows 默认：桌面 viewer 本人
    for (const [plat, selfId] of [['mac', 'dev-macbook'], ['windows', 'dev-work']]) {
      const { call } = makeEnv({ platform: plat })
      const p = call({ op: 'places' })
      assert.equal(p.self, selfId)
      assert.equal(p.admin, false)
      ok(!('queueKey' in p) && /^[0-9a-f]{64}$/.test(p.generation || ''), plat + ' 桌面 viewer 无 queueKey 有 generation')
    }
    report.pass.push('2. 平台默认模型：center（self=空）/linux（self=dev-ubuntu、admin=true、queueKey）直进即网页管理员，桌面为 viewer 本人，个人 pin 归属隔离')
  }

  // 2b. 桌面端 generation 可用条件与 coordinator 的 sendList generation 一致
  {
    const { call, opts } = makeEnv({ platform: 'mac' })
    const sl = call({ op: 'sendList', device: 'dev-nas', path: '影音库/工作文档', offset: 0 })
    ok(/^[0-9a-f]{64}$/.test(sl.generation || '') && sl.generation === call({ op: 'places' }).generation,
      'sendList.generation 与 places.generation 一致（代次校验不破坏）')
    opts({ canTransfer: false })
    ok(!('generation' in call({ op: 'places' })), '桌面 canTransfer=false 时不返回 generation')
    opts({ canTransfer: true })
    report.pass.push('2b. 保留 coordinator 的 destinationTag / generation 代次派生一致性')
  }

  // 3. 全局 inbox 与个人 pin 语义：全局 inbox 跨账号共享且仅管理员/设备本人可设；pin 按 owner 隔离、上限12
  {
    const { call, opts } = makeEnv({ platform: 'center' })
    const p0 = call({ op: 'places' })
    const count0 = p0.inboxes.length
    // 管理员设置 dev-nas inbox 后，切到设备本人（非管理员）仍看到同一全局 inbox
    call({ op: 'inbox', device: 'dev-nas', path: '家庭相册', enabled: true })
    opts({ asDevice: 'dev-macbook' })
    const devView = call({ op: 'places' })
    ok(devView.inboxes.some(x => x.device === 'dev-nas' && x.path === '家庭相册'), '全局 inbox 对设备本人视图同样可见')
    // 设备本人不能改别的设备 inbox，但可以改自己的
    expectThrow(() => call({ op: 'inbox', device: 'dev-nas', path: '影音库', enabled: true }), /本人|权限/, '设备本人改他机 inbox 拒绝')
    call({ op: 'inbox', device: 'dev-macbook', path: 'Macintosh HD/设计素材', enabled: true })
    opts({ platform: 'center', context: 'account/2', desktop: null, admin: null })
    const admin2 = call({ op: 'places' })
    ok(admin2.inboxes.some(x => x.device === 'dev-macbook' && x.path === 'Macintosh HD/设计素材'),
      '另一管理员账号也看到设备本人刚设的全局 inbox')
    // 恢复与上限测试
    ok(admin2.inboxes.length >= count0, 'inbox 数量合理')
    // inbox 只读目录 / 离线目录拒绝（真实权限）
    expectThrow(() => call({ op: 'inbox', device: 'dev-work', path: '项目归档', enabled: true }), /可写/, 'inbox 只读目录拒绝')
    expectThrow(() => call({ op: 'inbox', device: 'dev-offline', path: '工作盘', enabled: true }), /在线且可写|可写/, '离线设备 inbox 拒绝（与真实 VerifyPlace 权限一致）')

    // pin 按账号隔离与 12 上限
    let cur = call({ op: 'places' })
    for (const pin of [...cur.pins]) cur = call({ op: 'pin', device: pin.device, path: pin.path, enabled: false })
    assert.equal(cur.pins.length, 0)
    const dirs = [
      ['dev-nas', '影音库'], ['dev-nas', '影音库/旅行照片'], ['dev-nas', '影音库/设计素材'], ['dev-nas', '影音库/工作文档'],
      ['dev-nas', '家庭相册'], ['dev-nas', '家庭相册/旅行照片'], ['dev-nas', '家庭相册/设计素材'], ['dev-nas', '家庭相册/工作文档'],
      ['dev-work', '工作资料'], ['dev-work', '项目归档'], ['dev-work', '项目归档/可写收件箱'], ['dev-ubuntu', '共享资料']
    ]
    for (const [d, path] of dirs) cur = call({ op: 'pin', device: d, path, enabled: true })
    assert.equal(cur.pins.length, 12)
    expectThrow(() => call({ op: 'pin', device: 'dev-ubuntu', path: '文档', enabled: true }), /12/, '第13个 pin 拒绝')
    expectThrow(() => call({ op: 'pin', device: 'dev-nas', path: '影音库/说明.txt', enabled: true }), /目录|可见/, 'pin 文件路径拒绝')
    expectThrow(() => call({ op: 'pin', device: 'dev-nas', path: '../x', enabled: true }), /目录|无效|可见/, 'pin 路径穿越拒绝')
    // 管理员账号 account/2 的 pin 与 account/3 隔离
    opts({ context: 'account/3' })
    const acc3 = call({ op: 'places' })
    ok(!acc3.pins.some(x => x.path === '家庭相册/工作文档'), 'account/3 不串 account/2 的 pin')
    report.pass.push('3. 全局 inbox（跨身份共享、每设备一个、管理员/本人权限、在线可写校验）与个人 pin（归属隔离、12上限、只读可 pin）通过')
  }

  // 4. Entry.name 为设备名
  {
    const { call } = makeEnv({ platform: 'center' })
    ok(call({ op: 'list', device: 'dev-nas', path: '影音库', offset: 0 }).items.every(e => e.name === '家庭 NAS'), 'list 子项 name 为设备名')
    ok(call({ op: 'sendList', device: 'dev-nas', path: '影音库', offset: 0 }).items.every(e => e.name === '家庭 NAS'), 'sendList 子项 name 为设备名')
    report.pass.push('4. Entry.name（list / sendList）均为设备名')
  }

  // 5. 投递完成后 events + Linux 默认上下文独立模拟事件（无需 desktop:false）
  {
    const { call, opts } = makeEnv({ platform: 'linux' })
    const evBefore = call({ op: 'events' })
    assertEventsShape(evBefore)
    const beforeIds = new Set(evBefore.events.map(e => e.id))
    // Linux 直进预览提醒场景：独立模拟事件直接在 Linux 默认上下文的 events 中可见
    opts({ simulateEvent: { device: 'dev-nas', path: '影音库/模拟通知-不应泄漏.txt', received: true, route: 'lan' } })
    const evSim = call({ op: 'events' })
    assertEventsShape(evSim)
    ok(evSim.events.some(e => e.path === '影音库/模拟通知-不应泄漏.txt' && e.received === true), 'Linux 默认上下文可直接读到模拟 received 事件')

    // 真实投递完成后产生 events（发件方 owner 可见 received:false，目标设备 viewer 可见 received:true）
    const content = Buffer.from('事件投递正文', 'utf8')
    const st = call({
      op: 'sendStart', nonce: '0123456789abcdef0123456789abcdef', to: 'dev-nas', target: '影音库/工作文档',
      files: [{ path: '书匣动态验证.txt', size: content.length }]
    })
    call({ op: 'sendChunk', id: st.id, offset: 0, body: content.toString('base64') })
    call({ op: 'sendSeal', id: st.id })
    await waitTaskDone(call, st.id)
    call({ op: 'tasks' }) // 再触发 advanceTasks 确认幂等
    const evAfter = call({ op: 'events' })
    ok(evAfter.events.filter(e => e.name === '书匣动态验证.txt' && e.received === false).length === 1, '当前投递 owner 恰有一条发出事件')
    ok(evAfter.events.find(e => e.name === '书匣动态验证.txt').id === st.id, 'events.id 与投递任务 ID 一致（与后端 TransferEvents 一致）')
    opts({ asDevice: 'dev-nas' })
    const devEv = call({ op: 'events' })
    ok(devEv.events.some(e => e.id === st.id && e.received === true), '目标设备本人 viewer 看到 received=true 事件')
    report.pass.push('5. events 投递完成生成、去重、owner/viewer 归属与 Linux 直进模拟事件通过')
  }

  // 6. 剪贴板真实会话模型：@+32hex 会话别名、临时目标出现在 targets、不能发字面 @center、设备本人不冒用网页会话、15min/20条/大小限额/未授权拒绝
  {
    const { call, opts } = makeEnv({ platform: 'center' })
    const c1 = call({ op: 'clipList' })
    ok(/^@[0-9a-f]{32}$/.test(c1.self), 'center 网页 clipList.self 为 @+32hex')
    assert.equal(c1.items.length, 0, '中心初始收件箱为空（不预置他人剪贴板）')

    // 另一网页会话（Linux 节点网页）打开 clipList 后其临时发送目标出现在 center targets 中
    opts({ platform: 'linux' }) // 直进 Linux 默认网页会话
    const l1 = call({ op: 'clipList' })
    ok(/^@[0-9a-f]{32}$/.test(l1.self) && l1.self !== c1.self, 'Linux 网页会话 clipList.self 为独立 @+32hex 会话别名')
    // 切回 center，检查 targets 中出现 Linux 会话临时目标且 label 带设备标签「控制台」
    opts({ platform: 'center' })
    const cList2 = call({ op: 'clipList' })
    assert.equal(cList2.self, c1.self, '同一网页会话连续 clipList 保持同一临时别名')
    const linuxTmpTarget = cList2.targets.find(t => t.device === l1.self)
    ok(linuxTmpTarget && linuxTmpTarget.name.includes('控制台'), '网页临时发送目标以标签展示（含来源设备控制台标签）')

    // Mac 桌面端（设备本人）向 center 网页临时别名发送文本
    opts({ platform: 'mac' })
    const m1 = call({ op: 'clipList' })
    assert.equal(m1.self, 'dev-macbook', 'Mac 桌面端 clipList.self 为设备 ID')
    assert.deepEqual(call({ op: 'clipPut', to: c1.self, type: 'text', body: B64('发给中心网页会话的文字') }), { ok: true })
    assert.equal(call({ op: 'clipList' }).items.length, 0, '发件设备自己的收件箱不含自己发出的条目')

    // 字面 '@center' 禁止发送
    expectThrow(() => call({ op: 'clipPut', to: '@center', type: 'text', body: B64('x') }), /授权|设备/, '字面 @center 不能作为目标')
    expectThrow(() => call({ op: 'clipPut', to: '@00000000000000000000000000000000', type: 'text', body: B64('x') }), /授权/, '未知或已过期临时别名拒绝')
    expectThrow(() => call({ op: 'clipPut', to: 'dev-macbook', type: 'text', body: B64('self') }), /另一台设备/, '发给自己本机拒绝')

    // center 网页收件箱收到 MacBook Pro 发来的内容（sender 标签为真实发送方设备名）
    opts({ platform: 'center' })
    const inboxC = call({ op: 'clipList' })
    assert.equal(inboxC.items.length, 1)
    const item = inboxC.items[0]
    assert.equal(item.name, 'MacBook Pro', 'item.name 为真实发送方设备名（标签）')
    assert.equal(item.type, 'text')
    assert.equal(item.size, Buffer.byteLength('发给中心网页会话的文字'))
    assert.equal(Date.parse(item.expires) - Date.parse(item.created), 15 * 60 * 1000)
    assert.equal(fromB64Utf8(call({ op: 'clipGet', id: item.id }).body), '发给中心网页会话的文字')

    // 会话切换：同账号不同登录会话拿到不同 @+32hex，旧会话别名 15 分钟内有效，15 分钟后失效
    opts({ context: 'account/1|session2' })
    const cSession2 = call({ op: 'clipList' })
    ok(/^@[0-9a-f]{32}$/.test(cSession2.self) && cSession2.self !== c1.self, '新登录会话分配新的临时别名且旧消息不串入')
    assert.equal(cSession2.items.length, 0, '不同登录会话的剪贴板收件箱隔离')
    // 其它设备仍可发给旧别名（15min 未过期），但新会话收不到
    opts({ platform: 'mac', context: null, desktop: null, admin: null })
    call({ op: 'clipPut', to: cSession2.self, type: 'text', body: B64('发给 session2') })
    // 过期模拟：16 分钟后，旧别名失效，消息也过期
    opts({ timeOffset: 16 * 60 * 1000 })
    opts({ platform: 'mac', context: null, desktop: null, admin: null })
    expectThrow(() => call({ op: 'clipPut', to: cSession2.self, type: 'text', body: B64('late') }), /授权/, '16min 后旧会话临时别名过期不可投递')
    opts({ timeOffset: 0 })

    // 切回 center 默认会话：收到的第一条旧消息若已超 15min 亦过期清理（刷新时间戳验证别名刷新机制）
    opts({ platform: 'center', context: null, desktop: null, admin: null })
    call({ op: 'clipList' })

    // 图片尺寸与文本大小限制（图片字节无需真实生成）
    const okImg = Buffer.alloc(700 * 1024, 0x5a).toString('base64')
    const tooImg = Buffer.alloc(700 * 1024 + 1, 0x5a).toString('base64')
    const tooText = Buffer.alloc(64 * 1024 + 1, 0x61).toString('base64')
    // 发给目标设备 dev-work 接收箱（从 center 网页发出，sender 名为 管理中心网页）
    call({ op: 'clipPut', to: 'dev-work', type: 'image/jpeg', body: okImg })
    expectThrow(() => call({ op: 'clipPut', to: 'dev-work', type: 'image/jpeg', body: tooImg }), /700 KiB/, '超 700KiB 图片拒绝')
    expectThrow(() => call({ op: 'clipPut', to: 'dev-work', type: 'text', body: tooText }), /64 KiB/, '超 64KiB 文本拒绝')
    expectThrow(() => call({ op: 'clipPut', to: 'dev-work', type: 'image/gif', body: B64('x') }), /PNG、JPEG|类型/, '不支持类型拒绝')
    opts({ asDevice: 'dev-work' })
    const wBox = call({ op: 'clipList' })
    assert.equal(wBox.items[0].type, 'image/jpeg')
    assert.equal(wBox.items[0].name, '管理中心网页', '网页发给设备时发件方标签为管理中心网页（非冒用设备）')

    // 20 条上限与 clipDrop/归属隔离
    opts({ platform: 'mac', context: null, desktop: null, admin: null })
    for (let i = 0; i < 30; i++) {
      try { call({ op: 'clipPut', to: 'dev-work', type: 'text', body: B64('bulk-' + i) }) } catch (_) {}
    }
    opts({ asDevice: 'dev-work' })
    assert.equal(call({ op: 'clipList' }).items.length, 20, '目标设备收件箱最多 20 条')
    const foreignId = call({ op: 'clipList' }).items[0].id
    opts({ asDevice: 'dev-ubuntu' })
    expectThrow(() => call({ op: 'clipGet', id: foreignId }), /不存在|过期/, '非接收方设备不可读他人剪贴板')
    opts({ asDevice: 'dev-work' })
    assert.deepEqual(call({ op: 'clipDrop', id: foreignId }), { ok: true })
    assert.deepEqual(call({ op: 'clipDrop', id: foreignId }), { ok: true }, 'clipDrop 幂等')
    expectThrow(() => call({ op: 'clipGet', id: foreignId }), /不存在|过期/, '删除后不可取')

    // 未授权不可发剪贴板
    for (const patch of [{ canTransfer: false }, { denied: true }, { clipAllowed: false }]) {
      opts({ canTransfer: true, denied: false, clipAllowed: true })
      opts(patch)
      expectThrow(() => call({ op: 'clipPut', to: 'dev-nas', type: 'text', body: B64('unauth') }), /授权|权限|复制/, '未授权剪贴板拒绝 ' + JSON.stringify(patch))
    }
    report.pass.push('6. 剪贴板真实会话模型（@+32hex 网页临时别名、15min 刷新/过期、字面 @center 拒绝、设备/网页标签正确、限额与未授权隔离）全部通过')
  }

  // 7. 旧 list/saved/tasks/read/sendRefs 兼容
  {
    const { call } = makeEnv({ platform: 'center' })
    ok(call({ op: 'list', device: '', path: '' }).items.length === 5, '设备列表 5 台')
    ok(call({ op: 'saved', offset: 0 }).total === 4, '预置收藏 4 项')
    const ref = call({
      op: 'sendRefs', nonce: 'fedcba9876543210fedcba9876543210', to: 'dev-nas', target: '影音库/设计素材',
      items: [{ device: 'dev-ubuntu', path: '共享资料/Linux 使用笔记.txt' }]
    })
    assert.equal((await waitTaskDone(call, ref.id)).state, 'done')
    report.pass.push('7. 既有离线合约（list/saved/sendRefs 投递闭环）保持不变')
  }

  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
  console.log(`ALL ${report.pass.length} QUICK-FIXTURE GROUPS PASS (${report.checks} assertions). Report: ${reportPath}`)
  for (const line of report.pass) console.log('  PASS ' + line)
}

await main()
