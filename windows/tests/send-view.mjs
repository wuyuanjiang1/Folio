// Standalone browser acceptance test for shared send dialog (send.js + send.css).
// Run with: node windows/tests/send-view.mjs
// Uses local Edge/Chromium via playwright-core, a local ephemeral HTTP fixture server
// and in-page mock call/sender only. Never touches real files, services or the network.

import http from 'node:http'
import path from 'node:path'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.resolve(__dirname, '../ui')
const ROOT_DIR = path.resolve(__dirname, '../..')
const BUILD_TMP = process.env.BUILD_DIR || path.resolve(ROOT_DIR, 'build/sendui')
const SHOT_DIR = process.env.SHOT_DIR || path.join(BUILD_TMP, 'shots')

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    pathToFileURL(path.resolve(ROOT_DIR, 'macos/desktop/ui/node_modules/playwright-core/index.mjs')).href,
    'playwright-core',
  ].filter(Boolean)
  for (const spec of candidates) {
    try { return await import(spec) } catch { /* next */ }
  }
  throw new Error('playwright-core not found')
}

async function launchBrowser(chromium) {
  const candidates = [
    process.env.BROWSER_PATH,
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean)
  for (const executablePath of candidates) {
    try {
      return await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
    } catch (err) {
      console.warn('launch failed for', executablePath, err.message)
    }
  }
  return chromium.launch({ headless: true, args: ['--no-sandbox'] })
}

const HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light" data-mode="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/stylekit.css">
  <link rel="stylesheet" href="/send.css">
  <script src="/library-fixture.js"></script>
  <style>
    html, body { margin: 0; height: 100%; background: var(--paper, #f5f6f8); color: var(--ink); font-family: var(--id-font, sans-serif); }
    .demo-bg { padding: 28px; color: var(--soft); font-size: 13px; }
  </style>
</head>
<body>
  <div class="demo-bg">Folio 书匣 · 隔离发送弹窗验收背景页</div>
  <script type="module">
    import { openSend } from '/send.js'
    import { initStyle, setStyle } from '/stylekit.js'
    initStyle()
    window.__openSend = openSend
    window.__libraryFixture = async (req) => window.isletLibraryFixture(req)
    window.__setTheme = (m) => setStyle(m)
  </script>
</body>
</html>`

const results = []
async function runCase(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`PASS  ${name}`)
  } catch (err) {
    results.push({ name, ok: false, error: err.message })
    console.error(`FAIL  ${name}\n      ${err.stack || err.message}`)
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}

// In-page mock server & controller injected per scenario.
const MOCK_SETUP = `
window.__setupMock = (config = {}) => {
  const calls = []
  const enqueues = []
  const releases = []
  const notifies = []
  let onSentCount = 0
  let onCloseCount = 0
  const state = {
    calls, enqueues, releases, notifies,
    get onSentCount() { return onSentCount },
    get onCloseCount() { return onCloseCount },
  }
  window.__m = state

  const dirs = config.dirs || {}
  const devices = config.devices || []
  const libDevices = config.libDevices || devices
  const libDirs = config.libDirs || dirs
  const delays = config.delays || {} // key device|path|offset -> ms
  const failOnce = new Set(config.failOpsOnce || [])
  const picks = []

  const call = async (req) => {
    calls.push(JSON.parse(JSON.stringify(req)))
    const key = req.op + ':' + (req.device || '') + '|' + (req.path || '') + '|' + (req.offset || 0)
    const delay = (config.delaySeq && config.delaySeq.length) ? config.delaySeq.shift() : (delays[key] || config.delay || 0)
    if (delay) await new Promise((r) => setTimeout(r, delay))
    if (state.closedByRevoke) throw new Error('不应在撤权后继续调用')
    if (config.failCallMatch && config.failCallMatch.some((m) => m.op === req.op && (m.device === undefined || m.device === req.device) && (m.path === undefined || m.path === req.path))) {
      throw new Error(config.failMatchMessage || '模拟目标路径读取失败')
    }
    if (failOnce.has(req.op)) { failOnce.delete(req.op); throw new Error(config.failMessage || '模拟目录读取失败') }
    if (req.op === 'list') {
      // libraryCall directory listing: intentionally canTransfer=false to prove
      // pin browsing does not require cross-device transfer permission.
      const off = req.offset || 0
      if (!req.device) {
        const page = libDevices.slice(off, off + 60)
        return { items: page, devices: libDevices.slice(0, 60), total: libDevices.length, canTransfer: false, partial: false }
      }
      const entry = libDirs[req.device + ':' + (req.path || '')] || { items: [], writable: false, online: true }
      const items = (entry.items || []).slice(off, off + 60)
      return { items, devices: libDevices.slice(0, 60), total: entry.total != null ? entry.total : (entry.items || []).length, canTransfer: false, partial: Boolean(entry.partial) }
    }
    if (req.op === 'describe') {
      const entry = libDirs[req.device + ':' + (req.path || '')]
      if (!entry || entry.missing || entry.describeFail) throw new Error('目录不存在或已移动')
      return {
        item: {
          device: req.device,
          path: req.path || '',
          name: entry.devName || (libDevices.find((d) => d.device === req.device)?.name) || req.device,
          label: entry.devLabel || (libDevices.find((d) => d.device === req.device)?.label) || req.device,
          dir: entry.dir !== false,
          online: entry.online !== false,
          writable: Boolean(entry.writable),
        },
        canTransfer: false,
      }
    }
    if (req.op !== 'sendList') throw new Error('未知 op: ' + req.op)
    if (state.canTransfer === false || state.revokeOnCall) {
      state.canTransfer = false
      return { canTransfer: false, items: [], total: 0, writable: false, online: true }
    }
    if (!req.device) {
      const page = devices.slice(req.offset || 0, (req.offset || 0) + 60)
      return { canTransfer: state.canTransfer !== false, items: page, total: devices.length, writable: false, online: true }
    }
    const keyDir = req.device + ':' + (req.path || '')
    const entry = dirs[keyDir] || { items: [], writable: false, online: true, total: (dirs[keyDir]?.items || []).length }
    if (state.overrideNextSendList && state.overrideNextSendList.length) {
      const ov = state.overrideNextSendList.shift()
      return { canTransfer: true, online: true, total: 0, items: [], ...ov }
    }
    const items = entry.items || []
    const off = req.offset || 0
    return {
      canTransfer: state.canTransfer !== false,
      items: items.slice(off, off + 60),
      total: entry.total != null ? entry.total : items.length,
      device: req.device,
      path: req.path || '',
      writable: Boolean(entry.writable),
      online: entry.online !== false,
      partial: Boolean(entry.partial),
    }
  }

  const sender = {
    async enqueue(payload) {
      // Snapshot serializable summary (keep File/token references count).
      const summary = {
        to: payload.to,
        target: payload.target,
        label: payload.label,
        hasFiles: 'files' in payload,
        hasEntries: 'entries' in payload,
        files: payload.files ? payload.files.map((f) => ({ path: f.path, size: f.size, dir: Boolean(f.dir), token: f.token || null, hasFile: Boolean(f.file), fileName: f.file?.name || '' })) : undefined,
        entries: payload.entries ? payload.entries.map((e) => ({ device: e.device, path: e.path })) : undefined,
      }
      enqueues.push(summary)
      if (state.enqueueDelayMs) await new Promise((r) => setTimeout(r, state.enqueueDelayMs))
      if (state.failEnqueueTimes && state.failEnqueueTimes.length > 0) {
        state.failEnqueueTimes.shift()
        throw new Error(state.enqueueErrorText || '目标位置暂时拒绝写入，请稍后重试')
      }
      return true
    },
    local() { return Promise.resolve({ tasks: [] }) },
    release(files) {
      releases.push((files || []).map((f) => ({ path: f.path, token: f.token || null })))
    },
    dispose() {},
  }
  state.canTransfer = config.canTransfer !== false
  state.revokeOnCall = false
  state.picks = picks
  state.placesCalls = 0
  state.placesData = config.placesData || null
  state.placesDelayMs = config.placesDelayMs || 0

  const mockPlaces = async () => {
    state.placesCalls++
    if (state.placesNeverResolve) return new Promise(() => {})
    if (state.placesDelayMs) await new Promise((r) => setTimeout(r, state.placesDelayMs))
    if (state.placesFailTimes && state.placesFailTimes.length > 0) {
      state.placesFailTimes.shift()
      throw new Error(state.placesErrorText || '模拟收件箱服务不可用')
    }
    return state.placesData || { self: '', admin: false, canTransfer: true, inboxes: [], pins: [] }
  }

  const mockOnPick = async (place) => {
    const snap = JSON.parse(JSON.stringify(place))
    if (state.onPickDelayMs) await new Promise((r) => setTimeout(r, state.onPickDelayMs))
    if (state.failNextPick) {
      state.failNextPick = false
      throw new Error(state.onPickErrorText || '保存常用位置被拒绝')
    }
    if (state.onPickFailTimes && state.onPickFailTimes.length > 0) {
      state.onPickFailTimes.shift()
      throw new Error(state.onPickErrorText || '保存常用位置被拒绝')
    }
    picks.push(snap)
    return { ok: true }
  }

  return (extra = {}) => {
    const { withPlaces, withOnPick, ...rest } = extra
    const closeFn = window.__openSend({
      call,
      sender,
      notify: (msg, kind) => { notifies.push({ msg, kind }) },
      onSent: () => { onSentCount++ },
      onClose: () => { onCloseCount++ },
      ...(withPlaces ? { places: mockPlaces } : {}),
      ...(withOnPick ? { onPick: mockOnPick } : {}),
      ...rest,
    })
    return closeFn
  }
}
`

// Fixture builders for target trees.
function makeTreeConfig() {
  const devs = [
    { device: 'dev-nas', name: '家庭 NAS', label: '家庭存储', path: '', dir: true, online: true, writable: false, last: '' },
    { device: 'dev-pc', name: '书房电脑', label: '书房 PC', path: '', dir: true, online: true, writable: false, last: '' },
    { device: 'dev-off', name: '离线笔记本', label: '旧笔记本', path: '', dir: true, online: false, writable: false, last: '2026-01-01T08:00:00Z' },
  ]
  const mkDir = (device, path, name, writable, online = true) => ({
    device, name, label: name, path, dir: true, online, writable, last: '',
  })
  const nasRootItems = [
    mkDir('dev-nas', 'docs', 'docs', true),
    mkDir('dev-nas', 'photos', 'photos', true),
    mkDir('dev-nas', 'readonly', 'readonly', false),
    ...Array.from({ length: 132 }, (_, i) => mkDir('dev-nas', `bulk/f${String(i + 1).padStart(3, '0')}`, `folder-${i + 1}`, i === 70)),
  ]
  // Put bulk folders under root bulk folder instead, to keep root clean:
  const nasCleanRoot = [
    mkDir('dev-nas', 'docs', 'docs', true),
    mkDir('dev-nas', 'photos', 'photos', true),
    mkDir('dev-nas', 'readonly', 'readonly', false),
    mkDir('dev-nas', 'many', 'many', true),
  ]
  const manyItems = Array.from({ length: 132 }, (_, i) => mkDir('dev-nas', `many/folder-${String(i + 1).padStart(3, '0')}`, `目录-${i + 1}`, i % 7 === 0))
  void nasRootItems
  const dirs = {
    'dev-nas:': { items: nasCleanRoot, writable: true, online: true },
    'dev-nas:docs': { items: [mkDir('dev-nas', 'docs/sub', 'sub', true)], writable: true, online: true },
    'dev-nas:photos': { items: [], writable: true, online: true },
    'dev-nas:readonly': { items: [mkDir('dev-nas', 'readonly/inner-writable', 'inner-writable', true)], writable: false, online: true },
    'dev-nas:readonly/inner-writable': { items: [], writable: true, online: true },
    'dev-nas:many': { items: manyItems, writable: true, online: true, total: 132 },
    'dev-pc:': { items: [mkDir('dev-pc', 'inbox', 'inbox', true)], writable: false, online: true },
    'dev-pc:inbox': { items: [mkDir('dev-pc', 'inbox/a', 'a', true)], writable: true, online: true },
    'dev-off:': { items: [mkDir('dev-off', '收件箱', '收件箱', true, false), mkDir('dev-off', '只读归档', '只读归档', false, false)], writable: true, online: false },
    'dev-off:收件箱': { items: [], writable: true, online: false },
  }
  return { devices: devs, dirs }
}

async function main() {
  await mkdir(SHOT_DIR, { recursive: true })
  await mkdir(BUILD_TMP, { recursive: true })

  const sendSrc = await readFile(path.join(UI_DIR, 'send.js'), 'utf8')
  assert(!sendSrc.includes('innerHTML'), 'send.js must not use innerHTML')
  assert(!sendSrc.includes('__TAURI__'), 'send.js must not touch window.__TAURI__')

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(HTML)
        return
      }
      const name = path.basename(url.pathname)
      if (['send.js', 'send.css', 'stylekit.js', 'stylekit.css', 'library-fixture.js'].includes(name)) {
        const file = name === 'library-fixture.js' ? path.join(__dirname, 'library-fixture.js') : path.join(UI_DIR, name)
        const type = name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8'
        res.writeHead(200, { 'content-type': type })
        res.end(await readFile(file))
        return
      }
      res.writeHead(404)
      res.end('not found')
    } catch (err) {
      res.writeHead(500)
      res.end(String(err.message))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  const { chromium } = await loadPlaywright()
  const browser = await launchBrowser(chromium)

  async function newScenario(config = {}, openOpts = {}, viewport = { width: 1280, height: 860 }) {
    const context = await browser.newContext({ viewport })
    await context.addInitScript(MOCK_SETUP)
    const page = await context.newPage()
    page.on('pageerror', (e) => console.error('  [pageerror]', e.message))
    await page.goto(baseUrl)
    await page.evaluate((cfg) => { window.__makeOpen = window.__setupMock(cfg) }, config)
    await page.evaluate((opts) => { window.__closeFn = window.__makeOpen(opts) }, openOpts)
    return { page, context, close: async () => { await context.close() } }
  }

  try {
    await runCase('同步创建 dialog、返回关闭函数、必需政策文案与初始禁用态', async () => {
      const cfg = makeTreeConfig()
      const { page, close } = await newScenario(cfg)
      try {
        const info = await page.evaluate(() => {
          const dlgs = document.querySelectorAll('dialog.id-send-dialog')
          const d = dlgs[0]
          return {
            count: dlgs.length,
            open: d?.open,
            isModal: d?.matches(':modal'),
            typeofClose: typeof window.__closeFn,
            text: d?.textContent || '',
            policy: d?.querySelector('.id-send-policy-text')?.textContent || '',
            confirmDisabled: d?.querySelector('[data-action="confirm-send"]')?.disabled,
            ariaLabel: d?.getAttribute('aria-label'),
          }
        })
        assert(info.count === 1 && info.open && info.isModal, 'dialog should be synchronously open modal')
        assert(info.typeofClose === 'function', 'openSend must return close function')
        assert(info.ariaLabel === '发送文件', 'aria-label should be 发送文件')
        assert(info.policy === '待发送文件可在本机暂存 7 天。送达后清除暂存，同名文件不会被覆盖。', `policy mismatch: ${info.policy}`)
        assert(info.confirmDisabled, 'confirm must be disabled before source & target are ready')
      } finally { await close() }
    })

    await runCase('设备根浏览、可写与只读目录、进入下级可写目录', async () => {
      const cfg = makeTreeConfig()
      const { page, close } = await newScenario(cfg)
      try {
        await page.waitForSelector('.id-send-dir-row')
        const rootRowCount = await page.locator('.id-send-dir-row').count()
        assert(rootRowCount === 3, `expected 3 device roots, got ${rootRowCount}`)
        // Enter 家庭 NAS
        await page.locator('[data-action="enter-device"]').first().click()
        await page.waitForFunction(() => document.querySelector('[data-action="pick-current"]') && !document.querySelector('[data-action="pick-current"]').disabled)
        // Click readonly folder's enter action (its name text)
        await page.locator('[data-action="enter-dir"][data-path="readonly"]').click()
        await page.waitForFunction(() => document.querySelector('.id-send-dir-status-text')?.textContent.includes('当前目录只读'))
        const roInfo = await page.evaluate(() => ({
          pickCurrentDisabled: document.querySelector('[data-action="pick-current"]').disabled,
          banner: document.querySelector('.id-send-banner')?.textContent || '',
          pickButtons: document.querySelectorAll('[data-action="pick-dir"]').length,
        }))
        assert(roInfo.pickCurrentDisabled, 'readonly dir current pick must be disabled')
        assert(roInfo.banner.includes('只读') && roInfo.banner.includes('可写共享'), 'readonly banner should explain read-only & writable share hint')
        assert(roInfo.pickButtons === 1, 'inner writable child folder must still have pick button')
        // Enter inner writable folder
        await page.locator('[data-action="enter-dir"][data-path="readonly/inner-writable"]').click()
        await page.waitForFunction(() => !document.querySelector('[data-action="pick-current"]').disabled)
        await page.locator('[data-action="pick-current"]').click()
        const picked = await page.locator('.id-send-picked-target').textContent()
        assert(picked.includes('家庭 NAS / readonly/inner-writable'), `unexpected target label: ${picked}`)
      } finally { await close() }
    })

    await runCase('分页 60/页（上一页/下一页与 offset 参数）', async () => {
      const cfg = makeTreeConfig()
      const { page, close } = await newScenario(cfg)
      try {
        await page.waitForSelector('[data-action="enter-device"]')
        await page.locator('[data-action="enter-device"]').first().click()
        await page.waitForSelector('[data-path="many"]')
        await page.locator('[data-action="enter-dir"][data-path="many"]').click()
        await page.waitForFunction(() => document.querySelectorAll('.id-send-dir-row').length === 60)
        let state = await page.evaluate(() => ({
          prevDis: document.querySelector('[data-action="prev-page"]').disabled,
          nextDis: document.querySelector('[data-action="next-page"]').disabled,
          info: document.querySelector('.id-send-pager-info').textContent,
        }))
        assert(!state.prevDis === false, 'prev must be disabled on first page')
        assert(state.prevDis && !state.nextDis, 'prev disabled, next enabled on page 1')
        await page.locator('[data-action="next-page"]').click()
        await page.waitForFunction(() => document.querySelector('.id-send-pager-info')?.textContent.includes('第 2/3 页'))
        await page.locator('[data-action="next-page"]').click()
        await page.waitForFunction(() => document.querySelector('.id-send-pager-info')?.textContent.includes('第 3/3 页'))
        const lastState = await page.evaluate(() => ({
          rows: document.querySelectorAll('.id-send-dir-row').length,
          nextDis: document.querySelector('[data-action="next-page"]').disabled,
          prevDis: document.querySelector('[data-action="prev-page"]').disabled,
        }))
        assert(lastState.rows === 12 && lastState.nextDis && !lastState.prevDis, `page 3 expected 12 rows & disabled next: ${JSON.stringify(lastState)}`)
        await page.locator('[data-action="prev-page"]').click()
        await page.waitForFunction(() => document.querySelector('.id-send-pager-info')?.textContent.includes('第 2/3 页'))
        const offsets = await page.evaluate(() => window.__m.calls.filter((c) => c.path === 'many').map((c) => c.offset))
        assert(JSON.stringify(offsets) === JSON.stringify([0, 60, 120, 60]), `unexpected offsets: ${JSON.stringify(offsets)}`)
      } finally { await close() }
    })

    await runCase('离线目标目录浏览与选择投递（按最后索引、上线后发送）', async () => {
      const cfg = makeTreeConfig()
      const { page, close } = await newScenario(cfg)
      try {
        await page.waitForSelector('.id-send-device-select option[value="dev-off"]', { state: 'attached' })
        await page.selectOption('.id-send-device-select', 'dev-off')
        await page.waitForSelector('[data-path="收件箱"]')
        await page.locator('[data-action="pick-dir"][data-path="收件箱"]').click()
        const summary = await page.locator('.id-send-picked-target').textContent()
        assert(summary.includes('离线笔记本 / 收件箱') && summary.includes('上线后自动发送'), `offline target summary: ${summary}`)
        await page.evaluate(() => {
          const dt = new DataTransfer()
          dt.items.add(new File(['hello'], 'note.txt', { type: 'text/plain' }))
          const input = document.querySelector('input[type="file"]:not([webkitdirectory])')
          input.files = dt.files
          input.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        await page.locator('[data-action="confirm-send"]').click()
        await page.waitForFunction(() => window.__m.enqueues.length === 1)
        const eq = await page.evaluate(() => ({ enq: window.__m.enqueues[0], sent: window.__m.onSentCount, dlgs: document.querySelectorAll('dialog').length }))
        assert(eq.enq.to === 'dev-off' && eq.enq.target === '收件箱' && eq.enq.label === '离线笔记本 / 收件箱', `enqueue target wrong: ${JSON.stringify(eq.enq)}`)
        assert(eq.enq.hasFiles && !eq.enq.hasEntries && eq.enq.files.length === 1, 'local mode must pass files only')
        assert(eq.sent === 1 && eq.dlgs === 0, 'accepted enqueue must close dialog and call onSent once')
      } finally { await close() }
    })

    await runCase('普通 file input 多选、同名/隐藏/路径注入防护、清单删除与释放', async () => {
      const cfg = makeTreeConfig()
      const nativeInitial = [
        { path: '原生.pdf', size: 4096, token: 'tok-native-1' },
        { path: '资料', dir: true, size: 0, token: 'tok-dir' },
        { path: '资料/a.txt', size: 12, token: 'tok-native-2' },
      ]
      const { page, close } = await newScenario(cfg, { initial: nativeInitial })
      try {
        await page.waitForSelector('.id-send-file-row[data-root="原生.pdf"]')
        // File picker multiple selection including duplicate 原生.pdf and hidden .env and traversal
        await page.evaluate(() => {
          const makeF = (name, size, rel) => {
            const f = new File([new Uint8Array(size)], name)
            if (rel) Object.defineProperty(f, 'webkitRelativePath', { value: rel })
            return f
          }
          const dt = new DataTransfer()
          for (const f of [
            makeF('b.txt', 100),
            makeF('原生.pdf', 999),
            makeF('.env', 20),
            makeF('ok.txt', 50),
          ]) dt.items.add(f)
          const input = document.querySelector('input[type="file"]:not([webkitdirectory])')
          input.files = dt.files
          input.dispatchEvent(new Event('change', { bubbles: true }))
          // Direct traversal injection attempt via webkitRelativePath
          const dt2 = new DataTransfer()
          dt2.items.add(makeF('evil.sh', 10, '../outside/evil.sh'))
          input.files = dt2.files
          input.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await page.waitForSelector('.id-send-file-row[data-root="b.txt"]')
        const roots = await page.locator('.id-send-file-row').evaluateAll((rows) => rows.map((r) => r.dataset.root))
        assert(roots.length === 4 && roots.includes('原生.pdf') && roots.includes('资料') && roots.includes('b.txt') && roots.includes('ok.txt'), `unexpected roots: ${roots}`)
        const note = await page.locator('.id-send-skip-note').textContent()
        assert(note.includes('同名') && note.includes('隐藏'), `skip note should mention duplicate and hidden: ${note}`)
        // Remove folder root 资料 -> should release its subtree tokens? (only removed items with tokens)
        await page.locator('[data-action="remove-root"][data-root="资料"]').click()
        const afterRm = await page.locator('.id-send-file-row').evaluateAll((rows) => rows.map((r) => r.dataset.root))
        assert(!afterRm.includes('资料') && afterRm.length === 3, `资料 should be removed: ${afterRm}`)

        // Esc close -> release remaining native tokens once, onClose once
        await page.keyboard.press('Escape')
        await page.waitForFunction(() => !document.querySelector('dialog.id-send-dialog'))
        const res = await page.evaluate(() => ({ rel: window.__m.releases, close: window.__m.onCloseCount, calls: window.__m.calls }))
        const releasedTokens = res.rel.flat().map((x) => x.token).filter(Boolean).sort()
        assert(JSON.stringify(releasedTokens) === JSON.stringify(['tok-dir', 'tok-native-1', 'tok-native-2']), `released tokens wrong: ${JSON.stringify(releasedTokens)}`)
        assert(res.close === 1, `onClose should be called once, got ${res.close}`)
        // Token never leaked to server call
        assert(!JSON.stringify(res.calls).includes('tok-native'), 'native token leaked into call() payload')
      } finally { await close() }
    })

    await runCase('文件夹 webkitdirectory input 与拖放（webkitGetAsEntry 多批 readEntries、空目录、嵌套）', async () => {
      const cfg = makeTreeConfig()
      const { page, close } = await newScenario(cfg)
      try {
        await page.waitForSelector('.id-send-device-select option[value="dev-nas"]', { state: 'attached' })
        // webkitdirectory input
        const hasWd = await page.evaluate(() => document.querySelector('input[webkitdirectory]') !== null)
        assert(hasWd, 'webkitdirectory input must exist')
        await page.evaluate(() => {
          const dt = new DataTransfer()
          const mk = (p) => {
            const f = new File(['abc'], p.split('/').pop())
            Object.defineProperty(f, 'webkitRelativePath', { value: p })
            return f
          }
          dt.items.add(mk('文档库/第一章.txt'))
          dt.items.add(mk('文档库/附件/图.png'))
          const inp = document.querySelector('input[webkitdirectory]')
          inp.files = dt.files
          inp.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await page.waitForSelector('.id-send-file-row[data-root="文档库"]')

        // Synthetic drag-and-drop with webkitGetAsEntry: 125 files (multi-batch readEntries), nested, empty dir, hidden file
        await page.evaluate(() => {
          const makeFileEntry = (name, size = 10) => ({
            isFile: true, isDirectory: false, name,
            file: (ok) => ok(new File([new Uint8Array(size)], name)),
          })
          const makeDirEntry = (name, children) => ({
            isFile: false, isDirectory: true, name,
            createReader: () => {
              let idx = 0
              return {
                readEntries: (ok) => {
                  // Chromium style batches of max 60 to exercise drain loop
                  const slice = children.slice(idx, idx + 60)
                  idx += slice.length
                  ok(slice)
                },
              }
            },
          })
          const kids = []
          for (let i = 0; i < 125; i++) kids.push(makeFileEntry(`f${i}.txt`, 20))
          kids.push(makeDirEntry('深层', [makeDirEntry('空目录', []), makeFileEntry('.DS_Store')]))
          const rootDir = makeDirEntry('拖入项目', kids)
          const singleFile = makeFileEntry('散落.txt', 88)

          const items = [
            { kind: 'file', webkitGetAsEntry: () => rootDir, getAsFile: () => null },
            { kind: 'file', webkitGetAsEntry: () => singleFile, getAsFile: () => null },
          ]
          const evt = new DragEvent('drop', { bubbles: true, cancelable: true })
          Object.defineProperty(evt, 'dataTransfer', { value: { items, files: [], types: ['Files'] } })
          document.querySelector('dialog.id-send-dialog').dispatchEvent(evt)
        })
        await page.waitForFunction(() => document.querySelector('.id-send-file-row[data-root="拖入项目"]') && document.querySelector('.id-send-file-row[data-root="散落.txt"]'))
        const rowText = await page.locator('.id-send-file-row[data-root="拖入项目"]').textContent()
        assert(rowText.includes('128 项'), `expected 128 entries under 拖入项目 (folder + 125 files + nested dir + empty dir), got: ${rowText}`)
        const skipNote = await page.locator('.id-send-skip-note').textContent()
        assert(skipNote.includes('隐藏'), `hidden .DS_Store inside dropped folder should be reported: ${skipNote}`)
      } finally { await close() }
    })

    await runCase('单个文件夹超限时整份排除，释放全部原生凭据并保留其他项目', async () => {
      // A directory plus 2500 files exceeds the limit, even with no explicit directory row.
      const initial = Array.from({ length: 2500 }, (_, i) => ({ path: '过大/' + i + '.txt', size: 1, token: 'big-' + i }))
      initial.push({ path: '正常.txt', size: 1, token: 'keep' })
      const { page, close } = await newScenario(makeTreeConfig(), { initial, to: 'dev-nas', target: 'docs' })
      try {
        await page.waitForSelector('.id-send-file-row[data-root="正常.txt"]')
        assert(await page.locator('.id-send-file-row').count() === 1, 'must not offer a partial folder')
        assert((await page.locator('.id-send-skip-note').textContent()).includes('2500'), 'must explain folder limit')
        const released = await page.evaluate(() => window.__m.releases.flat().map(item => item.token))
        assert(released.length === 2500 && new Set(released).size === 2500 && !released.includes('keep'), 'must release rejected tokens only')
      } finally { await close() }
    })

    await runCase('拖放事件结束后仍读取候选，读取中断的文件夹不会发送部分内容', async () => {
      const { page, close } = await newScenario(makeTreeConfig(), { to: 'dev-nas', target: 'docs' })
      try {
        await page.evaluate(() => {
          const file = name => ({ name, isFile: true, file: cb => cb(new File(['hello'], name)) })
          const bad = { name: '读取中断', isDirectory: true, createReader() {
            let first = true
            return { readEntries(resolve, reject) {
              if (first) { first = false; resolve([file('半个目录.txt')]) }
              else setTimeout(() => reject(new Error('read failure')), 30)
            } }
          } }
          const dt = { items: [bad, file('完整.txt')].map(entry => ({ kind: 'file', webkitGetAsEntry: () => entry })), files: [], types: ['Files'] }
          const event = new DragEvent('drop', { bubbles: true, cancelable: true })
          Object.defineProperty(event, 'dataTransfer', { value: dt })
          document.querySelector('dialog.id-send-dialog').dispatchEvent(event)
          dt.items.length = 0
        })
        await page.waitForSelector('.id-send-file-row[data-root="完整.txt"]')
        assert(await page.locator('.id-send-file-row').count() === 1, 'partial drag must not survive')
        assert((await page.locator('.id-send-skip-note').textContent()).includes('无法完整读取'), 'explain interrupted enumeration')
      } finally { await close() }
    })

    await runCase('原生候选 initial + 根目录 target="" + 锁定快照 + 双击防护 + onSent 后不归还原生 token', async () => {
      const cfg = makeTreeConfig()
      const initial = [{ path: '合同.docx', size: 12345, token: 'tok-c1' }, { path: '图纸', dir: true, size: 0, token: 'tok-c2' }]
      const { page, close } = await newScenario(cfg, { initial, to: 'dev-nas', target: '' })
      try {
        await page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        // Verify label & target snapshot, and fire double click / repeated submit
        await page.evaluate(() => {
          // Make enqueue slow so double click can happen while in flight
          window.__m.enqueueDelayMs = 120
          const btn = document.querySelector('[data-action="confirm-send"]')
          btn.click()
          btn.click()
          document.querySelector('[data-action="confirm-send"]').click()
        })
        await page.waitForFunction(() => window.__m.enqueues.length > 0)
        await page.waitForTimeout(300)
        const info = await page.evaluate(() => ({
          enq: window.__m.enqueues,
          rel: window.__m.releases,
          sent: window.__m.onSentCount,
          close: window.__m.onCloseCount,
          dlgs: document.querySelectorAll('dialog.id-send-dialog').length,
        }))
        assert(info.enq.length === 1, `double click must enqueue once, got ${info.enq.length}`)
        const one = info.enq[0]
        assert(one.to === 'dev-nas' && one.target === '', `root target='' must be preserved: ${JSON.stringify(one)}`)
        assert(one.label.startsWith('家庭 NAS / '), `label should be 设备名 / 目录: ${one.label}`)
        assert(one.files.length === 2 && one.files[0].token === 'tok-c1', 'initial Picked files must be passed with token')
        assert(info.rel.length === 0, 'native tokens must NOT be released after sender accepted them')
        assert(info.sent === 1 && info.close === 1 && info.dlgs === 0, 'onSent/onClose once, dialog removed')

        // Calling returned close function again must be a no-op
        const after = await page.evaluate(() => {
          window.__closeFn()
          window.__closeFn()
          return { close: window.__m.onCloseCount, sent: window.__m.onSentCount }
        })
        assert(after.close === 1 && after.sent === 1, 'returned close function must be idempotent')
      } finally { await close() }
    })

    await runCase('entries 共享目录模式：不混本机文件、直接 entries 提交、参数精确', async () => {
      const cfg = makeTreeConfig()
      const entries = [
        { device: 'dev-nas', name: '家庭 NAS', label: '家庭存储', path: '共享/设计规范', dir: true, size: 0, modified: '2026-01-01', online: true },
        { device: 'dev-nas', name: '家庭 NAS', label: '家庭存储', path: '共享/说明.md', dir: false, size: 2048, modified: '2026-01-01', online: true },
      ]
      const { page, close } = await newScenario(cfg, { entries, to: 'dev-pc', target: 'inbox' })
      try {
        await page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        const ui = await page.evaluate(() => ({
          dropHidden: document.querySelector('.id-send-drop').hidden,
          sourceActionsHidden: document.querySelector('.id-send-source-actions').hidden,
          rows: document.querySelectorAll('.id-send-file-row').length,
          text: document.querySelector('.id-send-files').textContent,
        }))
        assert(ui.dropHidden && ui.sourceActionsHidden && ui.rows === 2, `entries mode should hide local adders: ${JSON.stringify(ui)}`)
        await page.locator('[data-action="confirm-send"]').click()
        await page.waitForFunction(() => window.__m.enqueues.length === 1)
        const res = await page.evaluate(() => ({ enq: window.__m.enqueues[0], rel: window.__m.releases.length, sent: window.__m.onSentCount }))
        assert(res.enq.hasEntries && !res.enq.hasFiles, 'entries mode must pass entries only')
        assert(res.enq.to === 'dev-pc' && res.enq.target === 'inbox' && res.enq.label === '书房电脑 / inbox', `label/to mismatch: ${JSON.stringify(res.enq)}`)
        assert(res.enq.entries.length === 2 && res.enq.entries[0].path === '共享/设计规范', 'entries payload mismatch')
        assert(res.rel === 0 && res.sent === 1, 'entries mode must not release native files')
      } finally { await close() }
    })

    await runCase('提交前复核可写性失败、enqueue 失败保留可重试、成功后关闭', async () => {
      const cfg = makeTreeConfig()
      const { page, close } = await newScenario(cfg, {
        initial: [{ path: '报表.xlsx', size: 3210, token: 'tok-report' }],
        to: 'dev-nas',
        target: 'docs',
      })
      try {
        await page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        // 1) Recheck sendList returns writable=false (permission changed)
        await page.evaluate(() => {
          window.__m.overrideNextSendList = [{ device: 'dev-nas', path: 'docs', writable: false, online: true }]
        })
        await page.locator('[data-action="confirm-send"]').click()
        await page.waitForSelector('.id-send-error:not([hidden])')
        const err1 = await page.locator('.id-send-error').textContent()
        assert(err1.includes('不可写') || err1.includes('重新选择'), `expected target recheck failure, got ${err1}`)
        assert((await page.evaluate(() => window.__m.enqueues.length)) === 0, 'enqueue must NOT be called when target recheck fails')

        // 2) Reload current dir (server now reports writable again), fail enqueue once
        await page.locator('.id-send-icon-btn[aria-label="刷新目标目录"]').click()
        await page.waitForFunction(() => !document.querySelector('[data-action="pick-current"]').disabled)
        await page.evaluate(() => {
          window.__m.failEnqueueTimes = [1]
          window.__m.enqueueErrorText = '中心暂存空间不足'
        })
        await page.locator('[data-action="pick-current"]').click()
        await page.locator('[data-action="confirm-send"]').click()
        await page.waitForFunction(() => document.querySelector('.id-send-error:not([hidden])')?.textContent.includes('中心暂存空间不足'))
        const retryText = await page.locator('[data-action="confirm-send"]').textContent()
        assert(retryText.includes('重试'), `button should offer retry: ${retryText}`)
        assert(await page.locator('[data-action="confirm-send"]').isEnabled(), 'retry button must be enabled')
        assert(await page.locator('.id-send-file-row').count() === 1, 'files must be preserved after enqueue failure')

        // 3) Retry succeeds
        await page.locator('[data-action="confirm-send"]').click()
        await page.waitForFunction(() => window.__m.onSentCount === 1 && !document.querySelector('dialog.id-send-dialog'))
        const totalEnq = await page.evaluate(() => window.__m.enqueues.length)
        assert(totalEnq === 2, `expected 2 enqueue attempts, got ${totalEnq}`)
      } finally { await close() }
    })

    await runCase('竞态：慢响应不覆盖新目录、重复 openSend 清理旧弹窗', async () => {
      const cfg = makeTreeConfig()
      cfg.delays = { 'sendList:dev-nas|docs|0': 350, 'sendList:dev-nas|photos|0': 0 }
      const s2 = await newScenario(cfg)
      try {
        await s2.page.waitForSelector('[data-action="enter-device"]')
        await s2.page.locator('[data-action="enter-device"]').first().click()
        await s2.page.waitForSelector('[data-path="docs"]')
        await s2.page.evaluate(() => {
          document.querySelector('[data-action="enter-dir"][data-path="docs"]').click()
          const sel = document.querySelector('.id-send-device-select')
          sel.value = 'dev-pc'
          sel.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await s2.page.waitForFunction(() => document.querySelector('.id-send-dir-row[data-path="inbox"]'), { timeout: 3000 })
        await s2.page.waitForTimeout(450)
        const crumb = await s2.page.locator('.id-send-crumbs').textContent()
        assert(crumb.includes('书房电脑') && !crumb.includes('家庭 NAS /'), `stale response overwrote current view: ${crumb}`)

        // Re-entrancy: opening a second dialog closes the first and removes it from DOM
        await s2.page.evaluate(() => {
          window.__firstClosedBefore = window.__m.onCloseCount
          window.__close2 = window.__openSend({
            call: async (req) => ({ canTransfer: true, items: [], total: 0, writable: true, online: true, ...(req.device ? { device: req.device, path: req.path } : {}) }),
            sender: { enqueue: async () => true, release: () => {} },
          })
        })
        const dlgsNow = await s2.page.evaluate(() => document.querySelectorAll('dialog.id-send-dialog').length)
        assert(dlgsNow === 1, `only one send dialog should exist after second openSend, got ${dlgsNow}`)
      } finally { await s2.close() }
    })

    await runCase('目录加载慢响应精确竞态：旧目录后返回不覆盖新目录', async () => {
      const cfg = makeTreeConfig()
      cfg.delays = { 'sendList:dev-nas|docs|0': 400, 'sendList:dev-nas|photos|0': 20 }
      const { page, close } = await newScenario(cfg)
      try {
        await page.waitForSelector('[data-action="enter-device"]')
        await page.locator('[data-action="enter-device"]').first().click()
        await page.waitForSelector('[data-path="docs"]')
        await page.evaluate(() => {
          document.querySelector('[data-action="enter-dir"][data-path="docs"]').click()
          // Directly call crumb navigation by switching device? Use enter photos from cached DOM not available while loading;
          // trigger a second loadView through device select back and forth quickly.
          const sel = document.querySelector('.id-send-device-select')
          sel.value = 'dev-pc'
          sel.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await page.waitForFunction(() => document.querySelector('.id-send-dir-row[data-path="inbox"]'), { timeout: 2000 })
        await page.waitForTimeout(500)
        const crumb = await page.locator('.id-send-crumbs').textContent()
        assert(crumb.includes('书房电脑') && crumb.includes('设备根') === false, `stale docs response overwrote view: ${crumb}`)
      } finally { await close() }
    })

    await runCase('未发送取消按钮关闭释放原生 token，且关闭后不再调用接口', async () => {
      const cfg = makeTreeConfig()
      const { page, close } = await newScenario(cfg, { initial: [{ path: 'a.bin', size: 10, token: 'tok-close-1' }] })
      try {
        await page.waitForSelector('[data-action="cancel"]')
        await page.evaluate(() => { window.__m.calls.length = 0 })
        await page.locator('[data-action="cancel"]').click()
        await page.waitForFunction(() => !document.querySelector('dialog.id-send-dialog'))
        const r1 = await page.evaluate(() => ({ rel: window.__m.releases.flat().map((x) => x.token), close: window.__m.onCloseCount }))
        assert(JSON.stringify(r1.rel) === JSON.stringify(['tok-close-1']) && r1.close === 1, `cancel release mismatch: ${JSON.stringify(r1)}`)
        await page.waitForTimeout(250)
        const callsAfter = await page.evaluate(() => window.__m.calls.length)
        assert(callsAfter === 0, `no call() allowed after dialog close, got ${callsAfter}`)
      } finally { await close() }
    })

    await runCase('权限撤权（canTransfer=false）与提交中关闭均安全处理', async () => {
      // A: initial sendList returns canTransfer:false -> closes dialog, no crash, notify hint
      const cfg = makeTreeConfig()
      cfg.canTransfer = false
      const { page, close } = await newScenario(cfg)
      try {
        await page.waitForFunction(() => !document.querySelector('dialog.id-send-dialog'), { timeout: 3000 })
        const st = await page.evaluate(() => ({ close: window.__m.onCloseCount, notifies: window.__m.notifies }))
        assert(st.close === 1, 'onClose should fire when revoked at open')
        assert(st.notifies.some((n) => n.msg.includes('请在管理中心为本机开启客户端浏览和跨设备复制')), `expected preauth notify text, got ${JSON.stringify(st.notifies)}`)
      } finally { await close() }

      // B: enqueue pending -> user closes dialog -> late resolve does NOT trigger onSent or release
      const cfg2 = makeTreeConfig()
      const s2 = await newScenario(cfg2, {
        initial: [{ path: 'b.bin', size: 10, token: 'tok-inflight' }],
        to: 'dev-nas', target: 'docs',
      })
      try {
        await s2.page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        await s2.page.evaluate(() => {
          window.__m.enqueueDelayMs = 200
          document.querySelector('[data-action="confirm-send"]').click()
        })
        await s2.page.waitForFunction(() => document.querySelector('[data-action="confirm-send"]').textContent.includes('正在提交'))
        // Cancel button while in-flight: close via Escape (dialog cancel handler)
        await s2.page.keyboard.press('Escape')
        await s2.page.waitForFunction(() => !document.querySelector('dialog.id-send-dialog'))
        await s2.page.waitForTimeout(300)
        const r = await s2.page.evaluate(() => ({ sent: window.__m.onSentCount, rel: window.__m.releases.length, close: window.__m.onCloseCount }))
        assert(r.sent === 0 && r.close === 1 && r.rel === 0, `closed mid-submit must not call onSent or double-release: ${JSON.stringify(r)}`)
      } finally { await s2.close() }
    })

    await runCase('明暗主题、视觉美感截图与 320px 窄屏适配', async () => {
      const cfg = makeTreeConfig()
      const initial = [
        { path: '季度报告.pdf', size: 2480000, token: 'tok-screen-0' },
        { path: '设计源文件', dir: true, size: 0 },
        { path: '设计源文件/首页.sketch', size: 8400000, token: 'tok-screen-1' },
        { path: '设计源文件/标注/说明.txt', size: 2048, token: 'tok-screen-2' },
      ]
      const { page, close } = await newScenario(cfg, { initial, to: 'dev-nas', target: 'docs' }, { width: 1280, height: 860 })
      try {
        await page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        await page.waitForTimeout(120)
        const shotLight = path.join(SHOT_DIR, 'send-light.png')
        await page.screenshot({ path: shotLight })

        await page.evaluate(() => window.__setTheme('dark'))
        await page.waitForTimeout(120)
        await page.screenshot({ path: path.join(SHOT_DIR, 'send-dark.png') })

        // Narrow 320px in both themes
        await page.setViewportSize({ width: 320, height: 740 })
        await page.waitForTimeout(100)
        const narrowLight = await page.evaluate(() => {
          const r = document.querySelector('dialog.id-send-dialog').getBoundingClientRect()
          return { left: r.left, right: r.right, width: r.width, docScroll: document.documentElement.scrollWidth, vw: window.innerWidth }
        })
        assert(narrowLight.left >= -0.5 && narrowLight.right <= 320.5 && narrowLight.width <= 320, `dialog overflows 320px viewport: ${JSON.stringify(narrowLight)}`)
        await page.evaluate(() => window.__setTheme('light'))
        await page.waitForTimeout(80)
        await page.screenshot({ path: path.join(SHOT_DIR, 'send-narrow-320-light.png') })
        await page.evaluate(() => window.__setTheme('dark'))
        await page.waitForTimeout(80)
        await page.screenshot({ path: path.join(SHOT_DIR, 'send-narrow-320-dark.png') })

        // Overflow check inside dialog controls
        const overflow = await page.evaluate(() => {
          const dlg = document.querySelector('dialog.id-send-dialog')
          return [...dlg.querySelectorAll('button, select, .id-send-file-name')].filter((el) => {
            const r = el.getBoundingClientRect()
            return r.right > window.innerWidth + 1 || r.left < -1
          }).length
        })
        assert(overflow === 0, `${overflow} controls overflow 320px viewport`)
      } finally { await close() }

      // entries mode screenshot
      const s2 = await newScenario(makeTreeConfig(), {
        entries: [
          { device: 'dev-nas', name: '家庭 NAS', label: '家庭存储', path: '团队共享/2026 规划', dir: true, size: 0, online: true },
          { device: 'dev-nas', name: '家庭 NAS', label: '家庭存储', path: '团队共享/预算汇总.xlsx', dir: false, size: 482100, online: true },
        ],
        to: 'dev-off', target: '',
      }, { width: 1280, height: 860 })
      try {
        await s2.page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        await s2.page.evaluate(() => window.__setTheme('dark'))
        await s2.page.waitForTimeout(100)
        await s2.page.screenshot({ path: path.join(SHOT_DIR, 'send-entries-offline-dark.png') })
      } finally { await s2.close() }
    })

    // ---- 契约5 专项：收件箱快捷目标、pickOnly、库浏览接口与剪贴板文件 ----

    function makePlacesFixture(overrides = {}) {
      return {
        self: 'dev-pc',
        admin: false,
        canTransfer: true,
        inboxes: [
          { device: 'dev-pc', path: 'inbox', name: '书房电脑', label: '书房 PC', title: 'inbox', online: true, writable: true },
          { device: 'dev-nas', path: 'docs', name: '家庭 NAS', label: '家庭存储', title: 'docs', online: true, writable: true },
          { device: 'dev-nas', path: 'readonly', name: '家庭 NAS', label: '家庭存储', title: 'readonly', online: true, writable: false },
        ],
        pins: [
          { device: 'dev-nas', path: 'readonly', name: '家庭 NAS', label: '家庭存储', title: 'readonly', online: true, writable: false },
        ],
        ...overrides,
      }
    }

    await runCase('收件箱快捷目标：非阻塞加载、点击同弹窗设置并校验、仍需明确确认发送', async () => {
      const cfg = makeTreeConfig()
      cfg.placesData = makePlacesFixture()
      cfg.placesDelayMs = 120
      const s = await newScenario(cfg, { withPlaces: true }, { width: 1280, height: 860 })
      try {
        // Enter dialog immediately: sendList resolves before places (120ms), dialog is never blocked on places.
        await s.page.waitForSelector('[data-action="enter-device"]')
        const early = await s.page.evaluate(() => ({
          rows: document.querySelectorAll('.id-send-dir-row').length,
          chips: document.querySelectorAll('[data-action="quick-inbox"]').length,
        }))
        assert(early.rows === 3, `directory list must render without waiting for places: ${JSON.stringify(early)}`)
        await s.page.waitForSelector('[data-action="quick-inbox"][data-device="dev-pc"][data-path="inbox"]')
        // Add a source file via real input so confirm is enabled as soon as target is chosen
        await s.page.evaluate(() => {
          const dt = new DataTransfer()
          dt.items.add(new File(['quick'], 'quick.txt', { type: 'text/plain' }))
          const input = document.querySelector('input[type="file"]:not([webkitdirectory])')
          input.files = dt.files
          input.dispatchEvent(new Event('change', { bubbles: true }))
        })
        assert(await s.page.locator('[data-action="confirm-send"]').isDisabled(), 'confirm must be disabled before choosing any target')

        // Click first inbox shortcut: sets target in same dialog, revalidates via sendList, does NOT send.
        await s.page.locator('[data-action="quick-inbox"][data-device="dev-pc"][data-path="inbox"]').click()
        await s.page.waitForFunction(() => document.querySelector('.id-send-picked-target')?.textContent.includes('书房电脑 / inbox'))
        const st1 = await s.page.evaluate(() => ({
          dlgs: document.querySelectorAll('dialog.id-send-dialog').length,
          enq: window.__m.enqueues.length,
          confirmEnabled: !document.querySelector('[data-action="confirm-send"]').disabled,
          confirmLabel: document.querySelector('[data-action="confirm-send"]').textContent,
          calls: window.__m.calls.filter((c) => c.op === 'sendList' && c.device === 'dev-pc' && c.path === 'inbox'),
          ariaPressed: document.querySelector('[data-action="quick-inbox"][data-device="dev-pc"][data-path="inbox"]').getAttribute('aria-pressed'),
        }))
        assert(st1.dlgs === 1 && st1.enq === 0, `inbox shortcut must stay in same dialog and never auto-send: ${JSON.stringify(st1)}`)
        assert(st1.confirmEnabled && st1.confirmLabel === '确认发送', 'send must remain an explicit user confirmation')
        assert(st1.ariaPressed === 'true' && st1.calls.length >= 1, 'shortcut must verify inbox via sendList and mark active chip')
        await s.page.screenshot({ path: path.join(SHOT_DIR, 'picker-inbox-quick-light.png') })
      } finally { await s.close() }
    })

    await runCase('收件箱快捷目标：只读/失效目标拒绝且不覆盖原目标，手动导航取消慢校验竞态', async () => {
      const cfg = makeTreeConfig()
      cfg.placesData = makePlacesFixture()
      const s = await newScenario(cfg, { withPlaces: true, initial: [{ path: '速记.md', size: 40, token: 'quick-tok-1' }] })
      try {
        await s.page.waitForSelector('[data-action="quick-inbox"][data-device="dev-nas"][data-path="docs"]')
        // 1) Read-only inbox chip is rejected and never sets target
        await s.page.locator('[data-action="quick-inbox"][data-path="readonly"]').click()
        await s.page.waitForFunction(() => !document.querySelector('.id-send-error')?.hidden)
        const roErr = await s.page.locator('.id-send-error').textContent()
        assert(roErr.includes('不可写'), `expected read-only quick inbox rejection, got ${roErr}`)
        assert(!(await s.page.locator('.id-send-picked-target').textContent()).includes('readonly'), 'readonly quick target must not become target')

        // 2) Click writable inbox chip A then manual browsing before slow response resolves -> manual browsing wins.
        await s.page.evaluate(() => {
          document.querySelector('[data-action="quick-inbox"][data-device="dev-nas"][data-path="docs"]').click()
        })
        await s.page.waitForFunction(() => document.querySelector('.id-send-picked-target')?.textContent.includes('家庭 NAS / docs'))
        // Click chip B (书房电脑 / inbox) and confirm no send is auto-enqueued.
        await s.page.locator('[data-action="quick-inbox"][data-device="dev-pc"][data-path="inbox"]').click()
        await s.page.waitForFunction(() => document.querySelector('.id-send-picked-target')?.textContent.includes('书房电脑 / inbox'))
        assert((await s.page.evaluate(() => window.__m.enqueues.length)) === 0, 'inbox chip switch must never auto-send')
        assert((await s.page.locator('[data-action="confirm-send"]').textContent()) === '确认发送', 'final button stays 确认发送')
      } finally { await s.close() }

      const cfgRace = makeTreeConfig()
      cfgRace.placesData = makePlacesFixture({
        inboxes: [
          { device: 'dev-nas', path: 'photos', name: '家庭 NAS', label: '家庭存储', title: 'photos', online: true, writable: true },
          { device: 'dev-nas', path: 'docs', name: '家庭 NAS', label: '家庭存储', title: 'docs', online: true, writable: true },
        ],
      })
      cfgRace.delays = { 'sendList:dev-nas|photos|0': 400 }
      const r = await newScenario(cfgRace, { withPlaces: true }, { width: 1100, height: 820 })
      try {
        await r.page.waitForSelector('[data-action="quick-inbox"][data-path="photos"]')
        await r.page.evaluate(() => {
          document.querySelector('[data-action="quick-inbox"][data-path="photos"]').click()
          const sel = document.querySelector('.id-send-device-select')
          sel.value = 'dev-pc'
          sel.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await r.page.waitForTimeout(550)
        const after = await r.page.evaluate(() => ({
          targetConfirmed: document.querySelector('.id-send-picked-target')?.classList.contains('has-target'),
          confirmDis: document.querySelector('[data-action="confirm-send"]').disabled,
        }))
        assert(!after.targetConfirmed && after.confirmDis, `manual navigation during slow quick check must not be overwritten by stale response: ${JSON.stringify(after)}`)
      } finally { await r.close() }
    })

    await runCase('initial 本机剪贴板文件 {path,size,file:File} 无 token 正常添加并发送', async () => {
      const s = await newScenario(makeTreeConfig(), { to: 'dev-nas', target: 'docs' })
      try {
        await s.page.evaluate(() => {
          const f1 = new File(['hello clipboard image bytes'], '剪贴板截图.png', { type: 'image/png', lastModified: 1700000000000 })
          const f2 = new File(['plain text clip'], '备注.txt', { type: 'text/plain' })
          window.__openSend({
            call: async (req) => ({ canTransfer: true, items: [], total: 0, writable: true, online: true, ...(req.device ? { device: req.device, path: req.path } : {}) }),
            sender: { async enqueue(p) { window.__clipEnq = { to: p.to, target: p.target, files: p.files.map((x) => ({ path: x.path, size: x.size, sameF1: x.file === window.__f1 })) } }, release() {} },
            initial: [{ path: '剪贴板截图.png', size: f1.size, file: f1 }, { path: '备注.txt', size: f2.size, file: f2 }],
            to: 'dev-nas',
            target: 'docs',
          })
          window.__f1 = f1
        })
        await s.page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]')?.disabled)
        await s.page.locator('[data-action="confirm-send"]').click()
        await s.page.waitForFunction(() => Array.isArray(window.__clipEnq?.files))
        const info = await s.page.evaluate(() => window.__clipEnq)
        assert(info.to === 'dev-nas' && info.target === 'docs' && info.files.length === 2 && info.files[0].sameF1 && info.files[0].size === 27, `clipboard File initial should enqueue cleanly: ${JSON.stringify(info)}`)
      } finally { await s.close() }
    })

    await runCase('pickOnly=pin：libraryCall list/describe、canTransfer=false 不限制、只读目录可选并回调 Place', async () => {
      const cfg = makeTreeConfig()
      // give pin library browse a rich tree where folders can be read-only
      const libDevices = [
        { device: 'dev-nas', name: '家庭 NAS', label: '家庭存储', path: '', dir: true, online: true, writable: true },
        { device: 'dev-pc', name: '书房电脑', label: '书房 PC', path: '', dir: true, online: true, writable: false },
      ]
      const mk = (device, path, name, writable) => ({ device, name, label: name, path, dir: true, online: true, writable })
      const libDirs = {
        'dev-nas:': { items: [mk('dev-nas', '共享资料', '共享资料', false), mk('dev-nas', '个人库', '个人库', true)], writable: true },
        'dev-nas:共享资料': { items: [mk('dev-nas', '共享资料/规范', '规范', false)], writable: false },
        'dev-nas:共享资料/规范': { items: [], writable: false },
        'dev-nas:个人库': { items: [], writable: true },
        'dev-pc:': { items: [], writable: false },
      }
      const s = await newScenario({
        libDevices, libDirs,
        placesData: makePlacesFixture({ pins: [
          { device: 'dev-nas', path: '共享资料/规范', name: '家庭 NAS', label: '家庭存储', title: '规范', online: true, writable: false },
        ] }),
      }, { withPlaces: true, withOnPick: true, pickOnly: 'pin' })
      try {
        await s.page.waitForSelector('[data-action="quick-pin"]')
        const chrome = await s.page.evaluate(() => ({
          aria: document.querySelector('dialog.id-send-dialog')?.getAttribute('aria-label'),
          title: document.querySelector('.id-send-title')?.textContent,
          sourceHidden: document.querySelector('.id-send-source-section')?.hidden,
          policy: document.querySelector('.id-send-policy-text')?.textContent,
          confirmDis: document.querySelector('[data-action="confirm-send"]').disabled,
          noSendList: window.__m.calls.filter((c) => c.op === 'sendList').length,
        }))
        assert(chrome.aria === '选择常用位置' && chrome.title === '选择常用位置', `pin pickOnly titles wrong: ${JSON.stringify(chrome)}`)
        assert(chrome.sourceHidden && chrome.confirmDis && chrome.noSendList === 0, 'pickOnly pin must hide file section, disable confirm before selection and not use sendList')

        // Browse into device root and then a read-only folder via library list + describe (canTransfer=false everywhere).
        await s.page.locator('[data-action="enter-device"]').first().click()
        await s.page.waitForSelector('[data-action="enter-dir"][data-path="共享资料"]')
        await s.page.locator('[data-action="enter-dir"][data-path="共享资料"]').click()
        await s.page.waitForFunction(() => !document.querySelector('[data-action="pick-current"]').disabled)
        const status = await s.page.locator('.id-send-dir-status-text').textContent()
        assert(status.includes('只读目录（可添加）'), `read-only pin dir status: ${status}`)

        // Click child read-only folder 选择 directly (one click from parent dir)
        await s.page.locator('[data-action="pick-dir"][data-path="共享资料/规范"]').click()
        await s.page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        const pickedLabel = await s.page.locator('.id-send-picked-target').textContent()
        assert(pickedLabel.includes('家庭 NAS / 共享资料/规范') || pickedLabel.includes('共享资料/规范'), `pin picked label: ${pickedLabel}`)
        // Must not call onPick until explicit confirmation.
        assert((await s.page.evaluate(() => window.__m.picks.length)) === 0, 'onPick must not fire before explicit confirm')

        // Navigate to a different directory before confirming, then pick via keyboard on quick chip.
        await s.page.evaluate(() => window.__setTheme('dark'))
        await s.page.screenshot({ path: path.join(SHOT_DIR, 'picker-pin-dark.png') })
        await s.page.setViewportSize({ width: 320, height: 740 })
        await s.page.waitForTimeout(100)
        const narrow = await s.page.evaluate(() => {
          const r = document.querySelector('dialog.id-send-dialog').getBoundingClientRect()
          const overflow = [...document.querySelectorAll('dialog.id-send-dialog button, dialog.id-send-dialog select')].filter((el) => {
            const b = el.getBoundingClientRect()
            return b.right > window.innerWidth + 1 || b.left < -1
          }).length
          return { left: r.left, right: r.right, overflow }
        })
        assert(narrow.left >= -0.5 && narrow.right <= 320.5 && narrow.overflow === 0, `pickOnly pin narrow 320 overflow: ${JSON.stringify(narrow)}`)
        await s.page.screenshot({ path: path.join(SHOT_DIR, 'picker-pin-320-dark.png') })

        // Confirm via keyboard Enter on confirm button
        await s.page.locator('[data-action="confirm-send"]').focus()
        await s.page.keyboard.press('Enter')
        await s.page.waitForFunction(() => window.__m.picks.length === 1)
        const res = await s.page.evaluate(() => ({
          picks: window.__m.picks,
          enq: window.__m.enqueues.length,
          sent: window.__m.onSentCount,
          dlgs: document.querySelectorAll('dialog.id-send-dialog').length,
          calls: window.__m.calls,
        }))
        assert(res.picks[0].device === 'dev-nas' && res.picks[0].path === '共享资料/规范' && res.picks[0].writable === false && res.picks[0].online === true, `onPick Place shape wrong: ${JSON.stringify(res.picks[0])}`)
        assert(typeof res.picks[0].name === 'string' && typeof res.picks[0].label === 'string' && typeof res.picks[0].title === 'string', 'Place fields must match contract')
        assert(res.enq === 0 && res.sent === 0 && res.dlgs === 0, 'pickOnly must never enqueue/send and must close on success')
        assert(!res.calls.some((c) => c.op === 'sendList' || c.op === 'places' || c.op === 'pin'), 'pin mode only uses opts.call list/describe; places via places()')
      } finally { await s.close() }
    })

    await runCase('pickOnly=inbox：可写校验、admin=false 仅允许自身设备、提交前复核失败可重试', async () => {
      const cfg = makeTreeConfig()
      cfg.placesData = makePlacesFixture({ admin: false, self: 'dev-pc' })
      const s = await newScenario(cfg, { withPlaces: true, withOnPick: true, pickOnly: 'inbox' })
      try {
        await s.page.waitForSelector('[data-action="quick-inbox"][data-device="dev-pc"]')
        await s.page.waitForFunction(() => document.querySelector('.id-send-title')?.textContent === '选择收件箱目录')

        // 1) Non-self inbox chip (NAS) rejected with self-only hint; confirm stays disabled.
        await s.page.locator('[data-action="quick-inbox"][data-device="dev-nas"][data-path="docs"]').click()
        await s.page.waitForFunction(() => !document.querySelector('.id-send-error')?.hidden)
        const err1 = await s.page.locator('.id-send-error').textContent()
        assert(err1.includes('本人设备') || err1.includes('本设备'), `non-admin restriction message: ${err1}`)
        assert(await s.page.locator('[data-action="confirm-send"]').isDisabled(), 'confirm must stay disabled for non-self device')

        // 2) Manual browse into NAS via sendList: pick-current disabled and auth banner explains self-only.
        await s.page.selectOption('.id-send-device-select', 'dev-nas')
        await s.page.waitForFunction(() => document.querySelector('.id-send-device-select')?.value === 'dev-nas' && document.querySelectorAll('.id-send-dir-row').length >= 1)
        const manual = await s.page.evaluate(() => ({
          pickCurrentDis: document.querySelector('[data-action="pick-current"]').disabled,
          rowPickCount: document.querySelectorAll('[data-action="pick-dir"]').length,
          banner: document.querySelector('.id-send-banner')?.textContent || '',
        }))
        assert(manual.pickCurrentDis && manual.banner.includes('本人设备'), `manual NAS browsing must not allow inbox pick: ${JSON.stringify(manual)}`)
        if (manual.rowPickCount > 0) {
          await s.page.locator('[data-action="pick-dir"]').first().click()
          assert(await s.page.locator('[data-action="confirm-send"]').isDisabled(), 'non-self row pick must be rejected for non-admin inbox pickOnly')
        }

        // 3) Self inbox via sendList requires writable: browse readonly self dir and verify rejection.
        await s.page.selectOption('.id-send-device-select', 'dev-pc')
        await s.page.waitForSelector('[data-action="pick-dir"][data-path="inbox"]')
        await s.page.locator('[data-action="pick-dir"][data-path="inbox"]').click()
        await s.page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        assert(await s.page.evaluate(() => window.__m.picks.length === 0), 'must wait for explicit confirm button')

        // 4) Pre-confirm revalidation returns writable=false once -> error, no onPick, keep retry possible.
        await s.page.evaluate(() => { window.__m.overrideNextSendList = [{ device: 'dev-pc', path: 'inbox', writable: false, online: true }] })
        await s.page.locator('[data-action="confirm-send"]').click()
        await s.page.waitForFunction(() => !document.querySelector('.id-send-error')?.hidden)
        assert((await s.page.locator('.id-send-error').textContent()).includes('不可写') || (await s.page.locator('.id-send-error').textContent()).includes('重新选择'), 'pre-pick revalidation must block non-writable inbox')
        assert((await s.page.evaluate(() => window.__m.picks.length)) === 0, 'onPick must not run when inbox no longer writable')

        // Re-pick the self inbox chip (validates writable via sendList) and confirm succeeds with sendList check and onPick.
        await s.page.locator('[data-action="quick-inbox"][data-device="dev-pc"][data-path="inbox"]').click()
        await s.page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        await s.page.locator('[data-action="confirm-send"]').click()
        await s.page.waitForFunction(() => window.__m.picks.length === 1)
        const r = await s.page.evaluate(() => ({ picks: window.__m.picks, sent: window.__m.onSentCount, enq: window.__m.enqueues.length, dlgs: document.querySelectorAll('dialog').length }))
        assert(r.picks[0].device === 'dev-pc' && r.picks[0].path === 'inbox' && r.picks[0].writable === true && r.sent === 0 && r.enq === 0 && r.dlgs === 0, `pickOnly inbox result wrong: ${JSON.stringify(r)}`)
      } finally { await s.close() }

      // admin=true allows other devices' writable inbox.
      const cfgAdmin = makeTreeConfig()
      cfgAdmin.placesData = makePlacesFixture({ admin: true, self: 'dev-pc' })
      const sAdmin = await newScenario(cfgAdmin, { withPlaces: true, withOnPick: true, pickOnly: 'inbox' })
      try {
        await sAdmin.page.waitForSelector('[data-action="quick-inbox"][data-device="dev-nas"][data-path="docs"]')
        await sAdmin.page.locator('[data-action="quick-inbox"][data-device="dev-nas"][data-path="docs"]').click()
        await sAdmin.page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        await sAdmin.page.locator('[data-action="confirm-send"]').click()
        await sAdmin.page.waitForFunction(() => window.__m.picks.length === 1)
        const p = await sAdmin.page.evaluate(() => window.__m.picks[0])
        assert(p.device === 'dev-nas' && p.path === 'docs' && p.writable === true, `admin inbox pick should allow NAS writable inbox: ${JSON.stringify(p)}`)
      } finally { await sAdmin.close() }
    })

    await runCase('pickOnly 竞态与键盘：慢校验取消后关闭不回调 onPick、onPick 失败保留弹窗、快捷 chips 左右键可达', async () => {
      const cfg = makeTreeConfig()
      cfg.delays = { 'describe:dev-nas|共享资料|0': 450 }
      const libDevices = [{ device: 'dev-nas', name: '家庭 NAS', label: '家庭存储', path: '', dir: true, online: true, writable: true }]
      const libDirs = { 'dev-nas:共享资料': { items: [], writable: false, devName: '家庭 NAS' } }
      const s = await newScenario({ ...cfg, libDevices, libDirs,
        placesData: makePlacesFixture({
          pins: [
            { device: 'dev-nas', path: '共享资料', name: '家庭 NAS', title: '共享资料', online: true, writable: false },
          ],
        }),
      }, { withPlaces: true, withOnPick: true, pickOnly: 'pin' })
      try {
        await s.page.waitForSelector('[data-action="quick-pin"]')
        // ArrowRight key on chip group moves focus without error
        await s.page.locator('[data-action="quick-pin"]').focus()
        await s.page.keyboard.press('ArrowRight')
        // Trigger slow chip and close via Esc while verifying
        await s.page.locator('[data-action="quick-pin"]').click()
        await s.page.waitForFunction(() => document.querySelector('[data-action="confirm-send"]')?.textContent.includes('正在校验'))
        await s.page.keyboard.press('Escape')
        await s.page.waitForFunction(() => !document.querySelector('dialog.id-send-dialog'))
        await s.page.waitForTimeout(600)
        const afterClose = await s.page.evaluate(() => ({ picks: window.__m.picks.length, sent: window.__m.onSentCount }))
        assert(afterClose.picks === 0 && afterClose.sent === 0, `closing during slow pick check must never fire onPick: ${JSON.stringify(afterClose)}`)
      } finally { await s.close() }

      // onPick rejection keeps dialog open with retryable error.
      const cfgS2 = { ...makeTreeConfig(), placesData: makePlacesFixture({ pins: [] }) }
      const s2 = await newScenario(cfgS2, { withPlaces: true, withOnPick: true, pickOnly: 'pin' })
      try {
        await s2.page.waitForSelector('.id-send-device-select option[value="dev-nas"]', { state: 'attached' })
        await s2.page.selectOption('.id-send-device-select', 'dev-nas')
        await s2.page.waitForSelector('[data-action="pick-dir"][data-path="readonly"]')
        // readonly child in pin mode can be picked via its 选择 button
        await s2.page.locator('[data-action="pick-dir"][data-path="readonly"]').click()
        await s2.page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        await s2.page.evaluate(() => {
          window.__m.failNextPick = true
          window.__m.onPickErrorText = '常用位置已达上限（12 个）'
        })
        await s2.page.locator('[data-action="confirm-send"]').click()
        await s2.page.waitForFunction(() => !document.querySelector('.id-send-error')?.hidden && document.querySelector('.id-send-error')?.textContent.includes('已达上限'))
        assert(await s2.page.locator('dialog.id-send-dialog').count() === 1, 'failed onPick must keep dialog open')
        assert((await s2.page.locator('[data-action="confirm-send"]').textContent()).includes('重试'), 'retry label after onPick failure')
        await s2.page.locator('[data-action="confirm-send"]').click()
        await s2.page.waitForFunction(() => window.__m.picks.length === 1 && !document.querySelector('dialog.id-send-dialog'))
      } finally { await s2.close() }
    })

    await runCase('收件箱快捷目标：快速连点两个目标时慢的先发后至不覆盖后点的目标', async () => {
      const cfg = makeTreeConfig()
      cfg.delays = { 'sendList:dev-nas|photos|0': 450, 'sendList:dev-pc|inbox|0': 0 }
      cfg.placesData = makePlacesFixture({
        inboxes: [
          { device: 'dev-nas', path: 'photos', name: '家庭 NAS', label: '家庭存储', title: 'photos', online: true, writable: true },
          { device: 'dev-pc', path: 'inbox', name: '书房电脑', label: '书房 PC', title: 'inbox', online: true, writable: true },
        ],
      })
      const s = await newScenario(cfg, { withPlaces: true })
      try {
        await s.page.evaluate(() => {
          const dt = new DataTransfer()
          dt.items.add(new File(['说明内容'], '说明.txt', { type: 'text/plain' }))
          const input = document.querySelector('input[type="file"]:not([webkitdirectory])')
          input.files = dt.files
          input.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await s.page.waitForSelector('[data-action="quick-inbox"][data-path="photos"]')
        await s.page.locator('[data-action="quick-inbox"][data-path="photos"]').click()
        await s.page.waitForTimeout(40)
        await s.page.locator('[data-action="quick-inbox"][data-path="inbox"]').click()
        await s.page.waitForFunction(() => document.querySelector('.id-send-picked-target')?.textContent.includes('书房电脑 / inbox'))
        await s.page.waitForTimeout(550)
        const label = await s.page.locator('.id-send-picked-target').textContent()
        assert(label.includes('书房电脑 / inbox') && !label.includes('photos'), `slow first chip overwrote second chip: ${label}`)
        assert(await s.page.evaluate(() => window.__m.enqueues.length === 0), 'never auto-enqueue')
        await s.page.locator('[data-action="confirm-send"]').click()
        await s.page.waitForFunction(() => window.__m.enqueues.length === 1)
      } finally { await s.close() }
    })

    await runCase('契约5 端到端：真实共享 library-fixture（pin 与 inbox 写入 + 快捷目标再发送）', async () => {
      const { page, close } = await (async () => {
        const context = await browser.newContext({ viewport: { width: 1100, height: 840 } })
        const p = await context.newPage()
        await p.goto(baseUrl)
        return { page: p, close: () => context.close() }
      })()
      try {
        // 1) As desktop device dev-nas (non-admin, canTransfer true): pin a read-only folder and inbox own writable folder.
        const r1 = await page.evaluate(async () => {
          window.isletFixtureOptions({ platform: 'windows', asDevice: 'dev-work', canTransfer: true })
          const places = await window.__libraryFixture({ op: 'places' })
          const calls = []
          const libraryCall = async (req) => { calls.push(JSON.parse(JSON.stringify(req))); return window.isletLibraryFixture(req) }
          window.__pinSaved = []
          window.__pinClose = window.__openSend({
            call: libraryCall,
            places: () => Promise.resolve(window.isletLibraryFixture({ op: 'places' })),
            pickOnly: 'pin',
            onPick: async (place) => { window.__pinSaved.push(place); return window.__libraryFixture({ op: 'pin', device: place.device, path: place.path, enabled: true }) },
          })
          return { self: places.self, admin: places.admin, pinCount: places.pins.length, hasGeneration: Boolean(places.generation) }
        })
        assert(r1.admin === false && r1.self === 'dev-work' && r1.hasGeneration, `expected desktop non-admin places: ${JSON.stringify(r1)}`)
        // Pick the first available pin chip OR browse device root via list/describe (never sendList).
        await page.waitForSelector('.id-send-device-select option[value]:not([value=""])', { state: 'attached' })
        // Browse into a device via select; find a non-empty folder row and pick it via row 选择 or current dir
        const firstDevOpt = await page.evaluate(() => {
          const opts = [...document.querySelectorAll('.id-send-device-select option')].filter((o) => o.value)
          return opts.map((o) => ({ value: o.value, text: o.textContent }))
        })
        assert(firstDevOpt.length > 0, 'device select populated via library list')
        // Find a pin chip if one exists, else select first device and pick current root via describe
        if (await page.locator('[data-action="quick-pin"]').count()) {
          await page.locator('[data-action="quick-pin"]').first().click()
        } else {
          await page.selectOption('.id-send-device-select', firstDevOpt[0].value)
          await page.waitForFunction(() => !document.querySelector('[data-action="pick-current"]').disabled)
          await page.locator('[data-action="pick-current"]').click()
        }
        await page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        await page.locator('[data-action="confirm-send"]').click()
        await page.waitForFunction(() => window.__pinSaved.length === 1 && !document.querySelector('dialog.id-send-dialog'))
        const pinOps = await page.evaluate(() => window.isletLibraryFixture({ op: 'places' }).pins.length)
        assert(pinOps >= 1, `pin op persisted through fixture: ${pinOps}`)

        // 2) Non-admin desktop cannot pick another device's inbox via real fixture inbox op; can set its own inbox.
        await page.evaluate(async () => {
          window.__inboxSaved = []
          window.__inboxClose = window.__openSend({
            call: async (req, extra) => window.__libCallDelivery(req, extra),
            places: () => window.__libraryFixture({ op: 'places' }),
            pickOnly: 'inbox',
            onPick: async (place) => { window.__inboxSaved.push(place); return window.__libraryFixture({ op: 'inbox', device: place.device, path: place.path, enabled: true }) },
          })
          // Use a custom call that logs op usage
          window.__libCallDelivery = async (req) => window.isletLibraryFixture(req)
        })
        // Re-open cleanly with proper sendList call
        await page.evaluate(() => {
          window.__inboxClose()
          window.__inboxClose = window.__openSend({
            call: async (req) => window.__libraryFixture(req),
            places: () => window.__libraryFixture({ op: 'places' }),
            pickOnly: 'inbox',
            onPick: async (place) => { window.__inboxSaved.push(place); return window.__libraryFixture({ op: 'inbox', device: place.device, path: place.path, enabled: true }) },
          })
        })
        await page.waitForFunction(() => {
          const sel = document.querySelector('.id-send-device-select')
          return sel && [...sel.options].some((o) => o.value === 'dev-work')
        })
        await page.selectOption('.id-send-device-select', 'dev-work')
        // Volume label root '' is not writable in multi-volume devices; enter a writable folder instead.
        await page.waitForFunction(() => {
          const btn = document.querySelector('[data-action="enter-dir"][data-path], .id-send-dir-row [data-action="enter-dir"]')
          return Boolean(btn)
        })
        // Find a directly writable folder via sendList probe in page and enter it
        const selfDir = await page.evaluate(async () => {
          const root = window.isletLibraryFixture({ op: 'sendList', device: 'dev-work', path: '', offset: 0 })
          for (const it of root.items || []) {
            const sub = window.isletLibraryFixture({ op: 'sendList', device: 'dev-work', path: it.path, offset: 0 })
            if (sub.writable) return it.path
          }
          return ''
        })
        assert(selfDir, 'expected at least one writable directory on dev-work')
        await page.evaluate((p) => { document.querySelector('.id-send-device-select').value = 'dev-work'; window.__openSendTargetTestPath = p }, selfDir)
        await page.evaluate(async (p) => {
          // Click matching enter-dir or quick-inbox, else select volume via listView through device select crumb:
          const rowBtn = document.querySelector(`[data-action="enter-dir"][data-path="${CSS.escape(p)}"]`) || document.querySelector(`[data-action="pick-dir"][data-path="${CSS.escape(p)}"]`)
          if (rowBtn) rowBtn.click()
        }, selfDir)
        // If it wasn't directly listed (multi-level), use a fresh open with to/target selfDir (normal mode supports pre-target!)
        await page.waitForTimeout(150)
        if (!(await page.locator('.id-send-picked-target.has-target').count())) {
          await page.evaluate(async (p) => {
            document.querySelector('[data-action="cancel"]').click()
          }, selfDir)
          await page.waitForFunction(() => !document.querySelector('dialog.id-send-dialog'))
          await page.evaluate((p) => {
            window.__inboxClose = window.__openSend({
              call: async (req) => window.__libraryFixture(req),
              to: 'dev-work', target: p,
              places: () => window.__libraryFixture({ op: 'places' }),
              pickOnly: 'inbox',
              onPick: async (place) => { window.__inboxSaved.push(place); return window.__libraryFixture({ op: 'inbox', device: place.device, path: place.path, enabled: true }) },
            })
          }, selfDir)
          await page.waitForFunction(() => document.querySelector('.id-send-picked-target.has-target'))
        }
        await page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        await page.locator('[data-action="confirm-send"]').click()
        await page.waitForFunction(() => window.__inboxSaved.length === 1 && !document.querySelector('dialog.id-send-dialog'), { timeout: 10000 })
        const inboxList = await page.evaluate(() => window.isletLibraryFixture({ op: 'places' }).inboxes)
        assert(inboxList.some((p) => p.device === 'dev-work'), `self inbox saved via fixture: ${JSON.stringify(inboxList)}`)

        // 3) Normal send mode with inbox quick target from real fixture: click inbox chip sets target, user adds file, confirm send triggers recheck (mock sender) and closes.
        await page.evaluate(() => {
          window.__quickSent = []
          window.__libFixtureCalls = []
          window.__qClose = window.__openSend({
            call: async (req) => { window.__libFixtureCalls.push(JSON.parse(JSON.stringify(req))); return window.isletLibraryFixture(req) },
            sender: { async enqueue(p) { window.__quickSent.push({ to: p.to, target: p.target, destinationTag: p.destinationTag, generation: p.generation, files: p.files?.length || 0 }) }, release() {} },
            places: () => window.__libraryFixture({ op: 'places' }),
          })
        })
        await page.waitForSelector('[data-action="quick-inbox"][data-device="dev-work"]')
        await page.locator('[data-action="quick-inbox"][data-device="dev-work"]').first().click()
        await page.waitForFunction(() => document.querySelector('.id-send-picked-target')?.classList.contains('has-target'))
        await page.evaluate(() => {
          const dt = new DataTransfer()
          dt.items.add(new File(['e2e'], 'e2e.txt'))
          const inp = document.querySelector('input[type="file"]:not([webkitdirectory])')
          inp.files = dt.files
          inp.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await page.waitForFunction(() => !document.querySelector('[data-action="confirm-send"]').disabled)
        await page.locator('[data-action="confirm-send"]').click()
        await page.waitForFunction(() => window.__quickSent.length === 1 && !document.querySelector('dialog.id-send-dialog'), { timeout: 10000 })
        const sent = await page.evaluate(() => ({ sent: window.__quickSent, toCalls: window.__libFixtureCalls.filter((c) => c.op === 'sendList' && c.device === 'dev-work') }))
        assert(/^[0-9a-f]{64}$/.test(sent.sent[0].destinationTag), 'confirmed destination binding passed to sender')
        assert(/^[0-9a-f]{64}$/.test(sent.sent[0].generation), 'confirmed desktop grant passed to sender')
        assert(sent.sent[0].to === 'dev-work' && sent.sent[0].files === 1 && sent.toCalls.length >= 2, `inbox shortcut -> explicit confirm -> recheck sendList works on fixture: ${JSON.stringify(sent)}`)
      } finally { await close() }
    })
  } finally {

    await browser.close()
    server.close()
  }

  const failed = results.filter((r) => !r.ok)
  const summary = { passed: results.length - failed.length, total: results.length, shotDir: SHOT_DIR, results }
  await writeFile(path.join(BUILD_TMP, 'send-view-results.json'), JSON.stringify(summary, null, 2), 'utf8')
  console.log(`\nScreenshots: ${SHOT_DIR}`)
  console.log(`Summary: ${summary.passed}/${summary.total} passed`)
  if (failed.length) process.exitCode = 1
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
