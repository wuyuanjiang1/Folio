// Folio 书匣日常新功能「快捷入口」四端离线隔离真实 UI 回归（mac / windows / linux / center）。
//
// 测试入口（与 tools/test-delivery.mjs 架构一致）：
//   node tools/test-quick.mjs [预览HTML路径或目录] [截图目录]
//   node tools/test-quick.mjs --build <隔离临时工作目录> [截图目录]
// 环境变量：
//   TEST_BROWSER            默认 Microsoft Edge
//   PREVIEW_SCREENSHOT_DIR  默认 <预览目录>/quick-screenshots（--build 时为 <临时工作目录>/quick-screenshots）
//
// 覆盖范围（每端在独立全新 BrowserContext + 独立 iframe srcdoc 中执行，先 Linux / 中心，再 Mac / Windows）：
//   1. 侧栏常用位置跳转：点击固定位置进入共享库文件夹视图，面包屑与标题对应；离线/只读固定项均展示。
//   2. 添加固定与取消固定：通过 .folio-pin-add 打开发送弹窗 pickOnly:'pin' 模式（不上传文件），
//      分别验证添加/删除离线目录与只读目录，固定/取消固定 RPC 与 places 快照同步一致。
//   3. 管理收件箱与从发送弹窗选择收件箱：打开 .folio-quick-config「收件箱与通知」弹窗，
//      非管理员只显示本设备收件箱、管理员显示全部设备收件箱；移除与「设置收件箱」（pickOnly:'inbox'）新增，
//      只读目录不可设为收件箱，非管理员只能设置本人设备；普通发送弹窗展示「收件箱快捷目标」chips，
//      点击 chip 仅选定投递目标不自动上传，注入内存 File 并点击「确认发送」后才 sendStart 到该收件箱目录。
//   4. 开关提醒：全程拦截替身模拟（原生 invoke notification_permission / notify_transfer 与浏览器
//      Notification 均为内存假对象，绝不调用本机授权或发出真实系统通知）。开启开关触发一次权限替身，
//      模拟 events 到达后产生不含文件名/路径的通知，关闭开关后不再产生通知。
//   5. 手动剪贴板输入发送 / 收件箱：全程使用内存 navigator.clipboard 替身与合成 paste 事件，
//      绝不接触真剪贴板。验证打开不自动读取、不自动选目标；按钮粘贴走替身；手动输入经 clipPut(text, base64)
//      发送；收件箱查看 clipGet 内容、复制走 writeText 替身、删除走 clipDrop。
//   6. 明暗主题与 320px 窄屏：主要布局截图；窄屏下快速入口、配置/剪贴板弹窗零横向溢出。
//   7. 全程零 http/https/ws 等外部请求、零下载/意外弹窗、零 pageerror/console.error，
//      生成的预览 HTML 不包含本机用户目录、仓库绝对路径或临时目录等敏感信息。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir, homedir, userInfo } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const homeRoot = resolve(root, '..')
const requireUI = createRequire(join(root, 'macos/desktop/ui/package.json'))
const { chromium } = requireUI('playwright-core')

const args = process.argv.slice(2)
let isolatedDir = ''
const positional = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--help' || args[i] === '-h') {
    console.log(
      'Usage:\n  node tools/test-quick.mjs [预览HTML或目录] [截图目录]\n' +
        '  node tools/test-quick.mjs --build <隔离临时目录> [截图目录]\n' +
        'Environment: TEST_BROWSER, PREVIEW_SCREENSHOT_DIR',
    )
    process.exit(0)
  }
  if (args[i] === '--build') {
    isolatedDir = args[++i] || ''
    assert.ok(isolatedDir, '--build 需要指定临时工作目录')
  } else {
    positional.push(args[i])
  }
}

function isInside(child, parent) {
  const prefix = parent.endsWith(sep) ? parent : parent + sep
  return child === parent || child.startsWith(prefix)
}

function assertSafeTempDir(dir, label) {
  const resolved = resolve(dir)
  for (const forbidden of [sep, homedir(), homeRoot, root, tmpdir()]) {
    assert.notEqual(resolved, forbidden, `${label} 不得直接使用共享根目录（${forbidden}），须为新建隔离临时子目录`)
  }
  assert.ok(!isInside(resolved, root), `${label} 不得位于 Git 仓库内部，避免产生临时文件`)
  return resolved
}

async function buildIsolatedPreview(workDir) {
  workDir = assertSafeTempDir(workDir, '--build 临时目录')
  mkdirSync(workDir, { recursive: true })
  const fixtureSrc = readFileSync(join(root, 'tools/library-fixture.js'), 'utf8')
  assert.ok(fixtureSrc.includes("'places'") && fixtureSrc.includes('clipList'), 'tools/library-fixture.js 尚未具备 places/clipList 能力')

  const repo = join(workDir, 'repo')
  const cp = (rel) => {
    const dest = join(repo, rel)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(join(root, rel), dest, { recursive: true })
  }
  for (const rel of [
    'tools/preview.mjs',
    'tools/preview-shell.html',
    'tools/library-fixture.js',
    'macos/tests/browser-fixture.js',
    'windows/ui',
    'windows/tests/browser-fixture.js',
    'center/cmd/link-node/web',
    'center/tests/node-fixture.js',
    'center/internal/httpui/web',
    'center/tests/browser-fixture.js',
  ]) cp(rel)

  const realMacUI = join(root, 'macos/desktop/ui')
  const isoMacUI = join(repo, 'macos/desktop/ui')
  mkdirSync(isoMacUI, { recursive: true })
  cpSync(join(realMacUI, 'package.json'), join(isoMacUI, 'package.json'))
  // 只读软链复用 node_modules，绝不复制 node_modules 或向其中写入缓存。
  if (!existsSync(join(isoMacUI, 'node_modules'))) {
    symlinkSync(join(realMacUI, 'node_modules'), join(isoMacUI, 'node_modules'), 'dir')
  }

  const { build: viteBuild } = await import(requireUI.resolve('vite'))
  await viteBuild({
    root: realMacUI,
    configFile: join(realMacUI, 'vite.config.ts'),
    cacheDir: join(workDir, 'vite-cache'),
    logLevel: 'warn',
    build: {
      outDir: join(isoMacUI, 'dist'),
      emptyOutDir: true,
    },
  })

  const outDir = join(workDir, 'preview')
  const r = spawnSync(
    process.execPath,
    [join(repo, 'tools/preview.mjs'), join(repo, 'macos'), outDir],
    { cwd: repo, encoding: 'utf8', env: { ...process.env, npm_config_offline: 'true' } },
  )
  if (r.status !== 0) {
    throw new Error('隔离 preview.mjs 构建失败：' + (r.stderr || r.stdout))
  }
  console.log('Isolated preview built: ' + r.stdout.trim())
  return join(outDir, '四端交互预览.html')
}

let previewPath
let shotArg = positional[isolatedDir ? 0 : 1]
if (isolatedDir) {
  previewPath = await buildIsolatedPreview(isolatedDir)
} else {
  previewPath = resolve(positional[0] || join(root, 'build/preview/四端交互预览.html'))
  if (previewPath.endsWith('/') || (existsSync(previewPath) && statSync(previewPath).isDirectory())) {
    previewPath = join(previewPath, '四端交互预览.html')
  }
}
const defaultShotBase = isolatedDir
  ? resolve(isolatedDir)
  : join(dirname(previewPath), '..')
const shotDir = resolve(
  shotArg ||
    process.env.PREVIEW_SCREENSHOT_DIR ||
    (isolatedDir ? join(defaultShotBase, 'quick-screenshots') : join(dirname(previewPath), 'quick-screenshots')),
)
if (isolatedDir) assertSafeTempDir(shotDir, '截图目录')
else mkdirSync(dirname(shotDir), { recursive: true })
mkdirSync(shotDir, { recursive: true })

const htmlText = readFileSync(previewPath, 'utf8')
for (const [label, needle] of [
  ['用户主目录', homedir()],
  ['仓库绝对路径', root],
  ['系统临时目录', tmpdir()],
  ['macOS 随机临时目录', '/var/folders/'],
  ['本机用户名', (() => { const u = userInfo().username; return u && u.length >= 3 ? u : '' })()],
]) {
  if (needle) assert.ok(!htmlText.includes(needle), `预览文件包含${label}（敏感环境信息）`)
}
for (const marker of ['id-send-dialog', 'folio-quick', 'id-clip-dialog']) {
  assert.ok(htmlText.includes(marker), `预览 HTML 缺少组件标记 ${marker}，请用 --build 隔离重建最新前端`)
}

// 平台顺序：Linux 与中心先检，再 Mac / Windows（并行迭代端放后面且独立收集结果）。
const PLATFORMS = ['linux', 'center', 'mac', 'windows']
const BROWSER_PATH = process.env.TEST_BROWSER || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
const NARROW_WIDTH = 320
const DEVICE_FOR_APP = { mac: 'dev-macbook', windows: 'dev-work', linux: 'dev-ubuntu', center: '' }

// 注入到每个 iframe 的替身：在最早时机保护 Notification / navigator.clipboard / execCommand，
// 即使 preview.mjs 的内联脚本把它们置为 undefined 也无法穿透到真实系统接口。
function installSystemStubs() {
  const spy = {
    nativePermCalls: [],
    nativeNotifyCalls: [],
    blockedNativeClipCalls: [],
    browserPermRequests: 0,
    browserNotifications: [],
    clipboardReads: 0,
    clipboardWrites: [],
    execCommandCalls: 0,
  }
  Object.defineProperty(window, '__sysSpy', { value: spy, configurable: true })

  class FakeNotification {
    constructor(title, opts = {}) {
      const rec = { title: String(title), body: String(opts?.body || ''), tag: String(opts?.tag || ''), note: null }
      rec.note = this
      spy.browserNotifications.push(rec)
      this.title = String(title)
      this.body = String(opts?.body || '')
      this.tag = String(opts?.tag || '')
      this.onclick = null
      this.onerror = null
      this.closed = false
    }
    close() { this.closed = true }
    static get permission() { return 'default' }
    static async requestPermission() {
      spy.browserPermRequests += 1
      return 'granted'
    }
  }

  const fakeClipboard = {
    async read() {
      spy.clipboardReads += 1
      const text = `替身剪贴板文本-${spy.clipboardReads}`
      const blob = new Blob([text], { type: 'text/plain' })
      return [{ types: ['text/plain'], getType: async () => blob }]
    },
    async readText() {
      spy.clipboardReads += 1
      return `替身readText文本-${spy.clipboardReads}`
    },
    async writeText(text) { spy.clipboardWrites.push(String(text)) },
    async write() { spy.clipboardWrites.push('[image/items]') },
  }

  const origDefineProperty = Object.defineProperty.bind(Object)
  origDefineProperty(window, '__mockNotificationCtor', { value: FakeNotification, configurable: true })
  origDefineProperty(window, '__mockClipboardObj', { value: fakeClipboard, configurable: true })
  origDefineProperty(window, 'Notification', { configurable: true, get: () => window.__mockNotificationCtor })
  origDefineProperty(navigator, 'clipboard', { configurable: true, get: () => window.__mockClipboardObj })
  Object.defineProperty = function (target, prop, desc) {
    if (target === window && prop === 'Notification') {
      return origDefineProperty(window, 'Notification', { configurable: true, get: () => window.__mockNotificationCtor })
    }
    if (target === navigator && prop === 'clipboard') {
      return origDefineProperty(navigator, 'clipboard', { configurable: true, get: () => window.__mockClipboardObj })
    }
    if (target === document && prop === 'execCommand') {
      return origDefineProperty(document, 'execCommand', { configurable: true, value: () => false })
    }
    return origDefineProperty(target, prop, desc)
  }
  document.execCommand = () => { spy.execCommandCalls += 1; return false }

  // 原生 Tauri invoke 替身：只拦截通知与剪贴板命令，其余命令（包括 state）原样透传给正式
  // browser-fixture（macos/tests 与 windows/tests 已正式提供 deliveryKey，不在用例内打补丁）。
  // 在文档初始化后短周期内（前 2 秒、25ms 轮询 + readystatechange 捕获阶段）包装当前生效的 invoke 对象，
  // 确保 fixture 脚本写入后的 invoke 引用也被包装；提醒开关点击前会再调用一次 __wrapInvokeNow() 收尾。
  const wrapInvoke = (obj) => {
    if (!obj || typeof obj.invoke !== 'function' || obj.__quickStubWrapped) return
    const orig = obj.invoke
    const wrapped = async function (cmd, ...rest) {
      if (cmd === 'notification_permission') {
        spy.nativePermCalls.push(Array.isArray(rest[0]) ? rest[0] : rest[0] || {})
        return true
      }
      if (cmd === 'notify_transfer') {
        spy.nativeNotifyCalls.push(rest[0] || {})
        return true
      }
      if (/clipboard/i.test(String(cmd))) {
        spy.blockedNativeClipCalls.push(cmd)
        throw new Error('测试禁止调用原生剪贴板命令: ' + cmd)
      }
      return orig.call(this, cmd, ...rest)
    }
    try { obj.invoke = wrapped } catch {}
    try { obj.__quickStubWrapped = true } catch {}
  }
  const wrapAll = () => {
    wrapInvoke(window.__TAURI_INTERNALS__)
    wrapInvoke(window.__TAURI__?.core)
  }
  document.addEventListener('readystatechange', wrapAll, true)
  const wrapTimer = setInterval(wrapAll, 25)
  setTimeout(() => clearInterval(wrapTimer), 2000)
  window.__wrapInvokeNow = wrapAll
}

const browser = await chromium.launch({ executablePath: BROWSER_PATH, headless: true })
const results = []
const allPlatformIssues = []

async function runPlatform(app) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 950 },
    acceptDownloads: false,
  })
  const networkRequests = []
  const issues = []
  const platformReport = { app, steps: [] }
  const stepOk = (name) => {
    platformReport.steps.push(name)
    console.log(`[${app}] PASS ${name}`)
  }
  results.push(platformReport)

  await context.route('**/*', (route) => {
    const url = route.request().url()
    if (/^(file|data|blob|about):/i.test(url)) return route.continue()
    networkRequests.push(url)
    return route.abort('blockedbyclient')
  })
  await context.addInitScript(installSystemStubs)

  const p = await context.newPage()
  p.setDefaultTimeout(15000)
  p.on('pageerror', (e) => issues.push('pageerror: ' + String(e?.stack || e).slice(0, 400)))
  p.on('console', (m) => {
    if (m.type() === 'error') issues.push('console.error: ' + m.text().slice(0, 240))
  })
  p.on('request', (r) => {
    const u = r.url()
    if (!/^(file|data|blob|about):/i.test(u)) {
      if (!networkRequests.includes(u)) networkRequests.push(u)
    }
  })
  p.on('download', (d) => {
    issues.push('unexpected download: ' + d.suggestedFilename())
    d.cancel().catch(() => {})
  })
  context.on('page', (extra) => {
    if (extra !== p) {
      issues.push('unexpected popup: ' + extra.url())
      extra.close().catch(() => {})
    }
  })

  const frame = () => p.frames().find((f) => f.parentFrame() === p.mainFrame()) || p.frames()[1]
  const screen = () => p.frameLocator('iframe')
  const libTitle = (title) => screen().locator('.id-lib-title').getByText(title, { exact: true })
  const shot = (name, locator) =>
    (locator || p.locator('iframe')).screenshot({ path: join(shotDir, `${app}-${name.replace(/\.png$/i, '')}.png`), animations: 'disabled' })

  async function installRpcSpy() {
    await frame().evaluate(() => {
      window.__quickRpc = []
      if (window.__quickRpcWrapped) return
      window.__quickRpcWrapped = true
      const orig = window.isletLibraryFixture
      window.isletLibraryFixture = function (req) {
        const rec = {
          op: req?.op,
          device: req?.device,
          path: req?.path,
          enabled: req?.enabled,
          to: req?.to,
          target: req?.target,
          type: req?.type,
          id: req?.id,
          body: req?.op === 'clipPut' ? req?.body : undefined,
        }
        try {
          const out = orig.apply(this, arguments)
          rec.ok = true
          window.__quickRpc.push(rec)
          return out
        } catch (e) {
          rec.ok = false
          rec.err = String(e?.message || e).slice(0, 120)
          window.__quickRpc.push(rec)
          throw e
        }
      }
    })
  }

  const getRpc = () => frame().evaluate(() => window.__quickRpc || [])
  const clearRpc = () => frame().evaluate(() => { window.__quickRpc = [] })
  const fixtureCall = (req) =>
    frame().evaluate((r) => window.isletLibraryFixture(r), req)
  const getSpy = () => frame().evaluate(() => {
    const s = window.__sysSpy
    return {
      nativePermCalls: s.nativePermCalls.length,
      nativeNotifyCalls: s.nativeNotifyCalls,
      blockedNativeClipCalls: s.blockedNativeClipCalls.length,
      browserPermRequests: s.browserPermRequests,
      browserNotifications: s.browserNotifications.map(({ title, body, tag }) => ({ title, body, tag })),
      clipboardReads: s.clipboardReads,
      clipboardWrites: s.clipboardWrites,
    }
  })

  async function setInnerWidth(w, height = 780) {
    await p.evaluate(({ w, height }) => {
      const fr = document.querySelector('iframe')
      fr.width = String(w)
      fr.height = String(height)
      fr.style.transform = 'none'
      fr.parentElement.style.width = w + 'px'
      fr.parentElement.style.height = height + 'px'
    }, { w, height })
    await frame().evaluate(() => window.dispatchEvent(new Event('resize')))
    await p.waitForTimeout(250)
  }

  async function restoreShellSize() {
    await p.evaluate(() => {
      const fr = document.querySelector('iframe')
      fr.removeAttribute('width')
      fr.removeAttribute('height')
      fr.removeAttribute('style')
      fr.parentElement.removeAttribute('style')
      window.dispatchEvent(new Event('resize'))
    })
    await p.waitForTimeout(300)
  }

  // 检查文档无横向滚动，且指定根内可见子元素不超出视口左右边界。
  async function assertNoOverflow(label, rootSelector, narrowW) {
    const m = await frame().evaluate(({ rootSel, w }) => {
      const docScroll = document.documentElement.scrollWidth
      const rootEl = rootSel ? document.querySelector(rootSel) : document.documentElement
      const offenders = []
      if (rootEl) {
        const rr = rootEl.getBoundingClientRect()
        const qRoot = rootEl.querySelector('.folio-quick')
        const leftBound = qRoot ? Math.min(rr.left, qRoot.getBoundingClientRect().left) : rr.left
        const rightBound = qRoot ? Math.max(rr.right, qRoot.getBoundingClientRect().right) : rr.right
        for (const el of (qRoot || rootEl).querySelectorAll('*')) {
          if (el instanceof HTMLElement || el instanceof SVGElement) {
            const r = el.getBoundingClientRect()
            if (r.width === 0 && r.height === 0) continue
            if (getComputedStyle(el).position === 'fixed') continue
            if (r.left < Math.max(-1, leftBound - 2) || r.right > Math.min(w + 1, rightBound + 2)) {
              // 弹窗内的滚动列表项允许垂直滚动容器裁剪，但左右不能超出容器视口。
              const inScrollable = el.closest('.fq-box, .folio-pin-list, .id-send-dir-list')
              if (inScrollable && inScrollable !== el) {
                const sr = inScrollable.getBoundingClientRect()
                if (r.left >= sr.left - 2 && r.right <= sr.right + 2) continue
              }
              offenders.push({ tag: el.tagName, cls: String(el.className).slice(0, 40), left: Math.round(r.left), right: Math.round(r.right) })
            }
          }
        }
      }
      const rect = rootEl ? rootEl.getBoundingClientRect().toJSON() : null
      const q = document.querySelector('.folio-quick')
      const qScrollDiff = q ? q.scrollWidth - q.clientWidth : 0
      return { vw: innerWidth, docScroll, rect, offenders: offenders.slice(0, 12), qScrollDiff, rootFound: !!rootEl }
    }, { rootSel: rootSelector, w: narrowW })
    assert.equal(m.vw, narrowW, `${app} ${label} 内层视口宽度为 ${narrowW}`)
    assert.ok(m.docScroll <= narrowW + 1, `${app} ${label} document 无横向溢出：docScroll=${m.docScroll} > ${narrowW}`)
    if (m.rect) {
      assert.ok(m.rect.left >= -2 && m.rect.right <= narrowW + 2, `${app} ${label} 容器完整落在视口内：${JSON.stringify(m.rect)}`)
    }
    assert.deepEqual(m.offenders, [], `${app} ${label} 关键子元素无横向越界：${JSON.stringify(m.offenders)}`)
    assert.ok(m.qScrollDiff <= 3, `${app} ${label} .folio-quick 内部无横向溢出（scrollWidth-clientWidth=${m.qScrollDiff}）`)
  }

  async function openConfig() {
    if (await screen().locator('dialog.folio-config[open]').count()) return screen().locator('dialog.folio-config[open]')
    await clickQuickControl('.folio-quick-config')
    const dlg = screen().locator('dialog.folio-config[open]')
    await dlg.waitFor({ state: 'visible' })
    return dlg
  }

  async function fl_ensureQuickVisible() {
    if (app === 'linux') {
      const toggle = screen().locator('.node-quick-toggle')
      if (await toggle.isVisible().catch(() => false)) {
        if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
      }
    } else if (app === 'center') {
      // 窄屏下通过顶部真实菜单按钮展开抽屉，并等待抽屉动画与可见状态稳定。
      const menuBtn = screen().locator('button.menu-toggle').first()
      if (await menuBtn.isVisible().catch(() => false)) {
        if ((await menuBtn.getAttribute('aria-expanded')) !== 'true') await menuBtn.click()
        await frame().waitForFunction(() => {
          const layout = document.querySelector('.layout')
          const sidebar = document.querySelector('aside.sidebar')
          if (!layout?.classList.contains('nav-open') || !sidebar) return false
          const r = sidebar.getBoundingClientRect()
          return getComputedStyle(sidebar).visibility === 'visible' && r.left >= -1 && r.right <= innerWidth + 1
        })
        await p.waitForTimeout(300)
      }
    }
  }

  async function closeCenterDrawerIfOpen() {
    if (app !== 'center') return
    const menuBtn = screen().locator('button.menu-toggle').first()
    if (await menuBtn.isVisible().catch(() => false)) {
      if ((await menuBtn.getAttribute('aria-expanded')) === 'true') {
        await screen().locator('.layout.nav-open .scrim').click({ position: { x: 285, y: 400 } })
        await frame().waitForFunction(() => !document.querySelector('.layout')?.classList.contains('nav-open'))
        await p.waitForTimeout(300)
      }
    }
  }

  // 严格通过真实可见 UI 按钮点击（不触发不可见 DOM 的兜底 click）。
  async function clickQuickControl(selector) {
    const btn = screen().locator(selector).first()
    if (!(await btn.isVisible().catch(() => false))) {
      await fl_ensureQuickVisible()
    }
    await btn.waitFor({ state: 'visible' })
    await btn.click()
  }

  async function closeConfig() {
    const dlg = screen().locator('dialog.folio-config[open]')
    if (await dlg.count()) {
      await dlg.getByRole('button', { name: '关闭', exact: true }).click()
      await screen().locator('dialog.folio-config').waitFor({ state: 'detached' })
    }
  }

  async function openTransfers() {
    if (!(await libTitle('传输中心').isVisible().catch(() => false))) {
      await restoreShellSize()
      await screen().locator('nav').getByRole('button', { name: '传输中心', exact: true }).first().click()
    }
    await libTitle('传输中心').waitFor({ state: 'visible' })
  }

  try {
    const url = pathToFileURL(previewPath).href + '?app=' + app
    await p.goto(url)
    const fl = screen()

    // Linux / Center 登录（若处于登录页）。
    const passInput = fl.getByLabel('密码', { exact: true })
    await passInput.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    if (await passInput.isVisible().catch(() => false)) {
      await fl.getByLabel('用户名', { exact: true }).fill('admin')
      await passInput.fill(app === 'linux' ? 'islet-demo' : 'offline-test')
      await fl.getByRole('button', { name: '登录', exact: true }).click()
    }

    await fl.locator('.folio-quick').waitFor({ state: 'visible', timeout: 20000 })
    await p.waitForTimeout(700)

    await installRpcSpy()

    // 初始 places 契约核对（严格断言默认夹具视角，不强制注入 admin/desktop）。
    const initialPlaces = await fixtureCall({ op: 'places' })
    assert.ok(Array.isArray(initialPlaces.pins) && initialPlaces.pins.length >= 2, app + ' 预置常用位置不少于 2 个')
    assert.ok(Array.isArray(initialPlaces.inboxes) && initialPlaces.inboxes.length >= 2, app + ' 预置收件箱不少于 2 个')
    assert.equal(typeof initialPlaces.admin, 'boolean')
    assert.ok(Array.isArray(initialPlaces.inboxes.filter((i) => i.device === 'dev-nas')))
    if (app === 'linux') {
      assert.equal(initialPlaces.self, 'dev-ubuntu', app + ' Linux 节点网页 places.self 为本节点设备 ID（grant.Node）')
      assert.equal(initialPlaces.admin, true, app + ' 管理员视图 admin=true')
      assert.match(initialPlaces.queueKey || '', /^[0-9a-f]{64}$/, app + ' queueKey 为 64hex')
      assert.ok(!('generation' in initialPlaces), app + ' 非桌面网页会话不返回 generation')
    } else if (app === 'center') {
      assert.equal(initialPlaces.admin, true, app + ' 管理员视图 admin=true')
      assert.equal(initialPlaces.self, '', app + ' 中心网页会话 places.self 为空')
      assert.match(initialPlaces.queueKey || '', /^[0-9a-f]{64}$/, app + ' queueKey 为 64hex')
    } else {
      assert.equal(initialPlaces.self, DEVICE_FOR_APP[app], app + ' 桌面 viewer self 为本机设备 ID')
      assert.ok(!('queueKey' in initialPlaces), app + ' 桌面端不返回 queueKey')
    }
    const initialPinCount = await fl.locator('button.folio-pin').count()
    assert.equal(initialPinCount, initialPlaces.pins.length, app + ' 侧栏固定项数量与 places.pins 一致')
    assert.equal(await fl.locator('.folio-clipboard').count(), 1, app + ' 剪贴板入口唯一')

    // ---- 1. 侧栏常用位置跳转（在线可写 + 只读固定目录） ----
    const travelPin = initialPlaces.pins.find((x) => x.path === '影音库/旅行照片') || initialPlaces.pins[0]
    await fl.locator('button.folio-pin').filter({ hasText: travelPin.title }).first().click()
    await libTitle(travelPin.title).waitFor({ state: 'visible' })
    const crumbs1 = await fl.locator('.id-lib-crumb').allInnerTexts()
    assert.ok(crumbs1.some((t) => t.includes(travelPin.name)), `${app} 面包屑包含设备名：${JSON.stringify(crumbs1)}`)
    assert.ok(crumbs1.some((t) => t.includes(travelPin.title)), `${app} 面包屑包含目录名：${JSON.stringify(crumbs1)}`)
    await shot('01-pin-jump-light.png')

    // 只读默认固定（项目归档 writable=false）也在侧栏展示且可跳转。
    const roPin = initialPlaces.pins.find((x) => x.writable === false)
    assert.ok(roPin, app + ' 预置常用位置包含只读目录（不得漏只读）')
    await fl.locator('button.folio-pin').filter({ hasText: roPin.title }).first().click()
    await libTitle(roPin.title).waitFor({ state: 'visible' })
    const roCrumb = (await fl.locator('.id-lib-crumb').allInnerTexts()).join(' / ')
    assert.ok(roCrumb.includes(roPin.title), app + ' 只读固定项点击后跳转到对应目录：' + roCrumb)
    stepOk('1. 侧栏常用位置跳转（在线目录与只读目录）与亮色布局截图')

    // ---- 2. 添加固定和删除（只读目录 + 离线目录均不漏，且 pickOnly 零上传） ----
    await clearRpc()
    // 2a. 删除默认只读固定
    const removeBtn = fl.getByRole('button', { name: `取消固定 ${roPin.name} / ${roPin.path}`, exact: true })
    await removeBtn.click({ force: true })
    await frame().waitForFunction((path) => {
      return ![...document.querySelectorAll('button.folio-pin')].some((b) => (b.getAttribute('aria-label') || '').includes(path))
    }, roPin.path)
    let afterPin = await fixtureCall({ op: 'places' })
    assert.ok(!afterPin.pins.some((x) => x.device === roPin.device && x.path === roPin.path), app + ' 只读固定已删除')

    // 2b. 通过 pickOnly pin 添加回只读目录
    await fl.locator('.folio-pin-add').click()
    const pinDlg = fl.locator('dialog.id-send-dialog[data-pick-only="pin"][open]')
    await pinDlg.waitFor({ state: 'visible' })
    assert.equal(await pinDlg.getAttribute('aria-label'), '选择常用位置')
    assert.ok(await pinDlg.locator('.id-send-source-section').isHidden(), app + ' pickOnly 弹窗隐藏上传文件区域')
    assert.match(await pinDlg.locator('button.id-send-primary').innerText(), /添加常用位置/)
    assert.ok(await pinDlg.locator('button.id-send-primary').isDisabled(), app + ' 未选位置时主按钮禁用')
    await pinDlg.locator('select.id-send-device-select').selectOption(roPin.device)
    await pinDlg.locator(`[data-action="pick-dir"][data-path="${roPin.path}"]`).click()
    await pinDlg.locator('.id-send-picked-target.has-target').waitFor()
    assert.match(await pinDlg.locator('.id-send-picked-target').innerText(), new RegExp(roPin.title))
    await pinDlg.locator('button.id-send-primary').click()
    await pinDlg.waitFor({ state: 'detached' })
    await frame().waitForFunction(() => [...document.querySelectorAll('button.folio-pin')].some((b) => b.getAttribute('aria-label') === '工作电脑 / 项目归档'))

    // 2c. 添加离线目录为固定
    await fl.locator('.folio-pin-add').click()
    const pinDlg2 = fl.locator('dialog.id-send-dialog[data-pick-only="pin"][open]')
    await pinDlg2.waitFor({ state: 'visible' })
    await pinDlg2.locator('select.id-send-device-select').selectOption('dev-offline')
    await pinDlg2.locator('[data-action="pick-dir"][data-path="工作盘"]').click()
    await pinDlg2.locator('.id-send-picked-target.has-target').waitFor()
    assert.match(await pinDlg2.locator('.id-send-picked-target').innerText(), /离线/, app + ' 离线目录选择明确标注离线')
    await pinDlg2.locator('button.id-send-primary').click()
    await pinDlg2.waitFor({ state: 'detached' })
    const offlinePinBtn = fl.locator('button.folio-pin[aria-label="书房电脑 / 工作盘 · 离线"]')
    await offlinePinBtn.waitFor({ state: 'visible' })
    afterPin = await fixtureCall({ op: 'places' })
    const offlinePlace = afterPin.pins.find((x) => x.device === 'dev-offline' && x.path === '工作盘')
    assert.ok(offlinePlace && offlinePlace.online === false, app + ' 离线目录保留在 places.pins 且 online=false')

    // 2d. 删除离线固定，还原只读默认固定留给最终状态核对
    await fl.getByRole('button', { name: '取消固定 书房电脑 / 工作盘', exact: true }).click({ force: true })
    await offlinePinBtn.waitFor({ state: 'detached' })
    const pinLogs = (await getRpc()).filter((r) => r.op === 'pin')
    assert.ok(pinLogs.some((r) => r.device === roPin.device && r.path === roPin.path && r.enabled === false && r.ok), app + ' pin 删除 RPC enabled:false')
    assert.ok(pinLogs.filter((r) => r.device === roPin.device && r.path === roPin.path && r.enabled === true && r.ok).length >= 1, app + ' pin 只读添加 RPC enabled:true')
    assert.ok(pinLogs.some((r) => r.device === 'dev-offline' && r.path === '工作盘' && r.enabled === true && r.ok), app + ' 离线目录 pin enabled:true RPC 成功')
    assert.ok(pinLogs.some((r) => r.device === 'dev-offline' && r.path === '工作盘' && r.enabled === false && r.ok), app + ' 离线目录 pin enabled:false RPC 成功')
    const uploadOps = (await getRpc()).filter((r) => ['sendStart', 'sendChunk', 'sendSeal', 'sendRefs'].includes(r.op))
    assert.deepEqual(uploadOps, [], app + ' pickOnly 添加固定绝不上传任何文件')
    stepOk('2. 添加固定与删除（只读目录、离线目录完整显示且可增删，pickOnly 零上传）')

    // ---- 3. 管理收件箱 + 从发送弹窗选择收件箱 ----
    // 3a. 配置弹窗列表权限视图核对（管理员全部 vs 非管理员仅本机）。
    let cfg = await openConfig()
    const expectedInboxRows = initialPlaces.admin
      ? (await fixtureCall({ op: 'places' })).inboxes.length
      : (await fixtureCall({ op: 'places' })).inboxes.filter((i) => i.device === initialPlaces.self).length
    await frame().waitForFunction((expected) => document.querySelectorAll('dialog.folio-config[open] .fq-inbox').length === expected, expectedInboxRows)
    assert.equal(await cfg.locator('.fq-inbox').count(), expectedInboxRows, app + ' 收件箱管理列表数量符合管理员/本人过滤规则')

    // 3b. 移除当前可见收件箱一项，再通过「设置收件箱」选回可写目录。
    const placesNow = await fixtureCall({ op: 'places' })
    const targetInboxRowData = initialPlaces.admin
      ? placesNow.inboxes.find((i) => i.device === 'dev-nas') || placesNow.inboxes[0]
      : placesNow.inboxes.find((i) => i.device === initialPlaces.self)
    const expectedRowsAfterRemove = expectedInboxRows - 1
    await clearRpc()
    await cfg.locator('.fq-inbox').filter({ hasText: targetInboxRowData.name }).first().locator('button.fq-remove').click()
    await frame().waitForFunction(({ devId, relPath, count }) => {
      const p = window.isletLibraryFixture({ op: 'places' })
      const gone = !p.inboxes.some((i) => i.device === devId && i.path === relPath)
      const uiCount = document.querySelectorAll('dialog.folio-config[open] .fq-inbox').length
      return gone && uiCount === count
    }, { devId: targetInboxRowData.device, relPath: targetInboxRowData.path, count: expectedRowsAfterRemove })
    const afterRemovePlaces = await fixtureCall({ op: 'places' })
    assert.ok(!afterRemovePlaces.inboxes.some((i) => i.device === targetInboxRowData.device && i.path === targetInboxRowData.path), app + ' 收件箱移除后 places 不再含旧目录')

    await cfg.locator('button.fq-choose').click()
    await cfg.waitFor({ state: 'detached' })
    const inboxDlg = fl.locator('dialog.id-send-dialog[data-pick-only="inbox"][open]')
    await inboxDlg.waitFor({ state: 'visible' })
    assert.equal(await inboxDlg.getAttribute('aria-label'), '选择收件箱目录')
    assert.match(await inboxDlg.locator('button.id-send-primary').innerText(), /设为收件箱/)

    // 只读目录不能设为收件箱：选择 dev-work 并进入「项目归档」目录。
    await inboxDlg.locator('select.id-send-device-select').selectOption('dev-work')
    await inboxDlg.locator('[data-action="enter-dir"][data-path="项目归档"]').click()
    await frame().waitForFunction(() => {
      const d = document.querySelector('dialog.id-send-dialog[data-pick-only="inbox"][open]')
      const btn = d?.querySelector('[data-action="pick-current"]')
      return Boolean(d && d.querySelector('.id-send-crumb.is-current')?.textContent?.includes('项目归档') && btn)
    })
    assert.ok(await inboxDlg.locator('[data-action="pick-current"]').isDisabled(), app + ' 只读目录「选择当前目录」按钮禁用')
    assert.equal(await inboxDlg.locator('[data-action="pick-dir"][data-path="项目归档"]').count(), 0, app + ' 只读目录行无收件箱选择按钮')

    // 非管理员尝试选择非本机设备目录被拦截。
    if (!initialPlaces.admin) {
      await inboxDlg.locator('select.id-send-device-select').selectOption('dev-nas')
      await p.waitForTimeout(500)
      assert.ok(await inboxDlg.locator('[data-action="pick-current"]').isDisabled(), app + ' 非管理员设置他机收件箱时选择当前目录禁用')
      assert.match(await inboxDlg.locator('.id-send-auth-banner, .id-send-banner, .id-send-dir-box').allInnerTexts().then((a) => a.join(' ')), /非管理员|本人设备/)
    }

    // 选定目标可写收件箱目录：管理员恢复 dev-nas 原收件箱，桌面端设本机工作目录下的子目录。
    const restoreTarget = initialPlaces.admin
      ? { device: targetInboxRowData.device, parent: '影音库', path: '影音库/工作文档' }
      : { device: initialPlaces.self, parent: DEVICE_FOR_APP[app] === 'dev-macbook' ? 'Macintosh HD' : '工作资料', path: null }
    await inboxDlg.locator('select.id-send-device-select').selectOption(restoreTarget.device)
    if (!restoreTarget.path) {
      const selfRootSub = await fixtureCall({ op: 'sendList', device: restoreTarget.device, path: '', offset: 0 })
      const vol = selfRootSub.items.find((x) => x.dir && x.writable) || { path: '' }
      restoreTarget.path = vol.path
      await frame().waitForFunction(({ dev, volPath }) => {
        const d = document.querySelector('dialog.id-send-dialog[data-pick-only="inbox"][open]')
        return Boolean(d?.querySelector(`[data-action="pick-dir"][data-path="${volPath}"]`)) || dev === '__none__'
      }, { dev: restoreTarget.device, volPath: vol.path })
    } else {
      await inboxDlg.locator(`[data-action="enter-dir"][data-path="${restoreTarget.parent}"]`).click()
    }
    await inboxDlg.locator(`[data-action="pick-dir"][data-path="${restoreTarget.path}"]`).click()
    await inboxDlg.locator('.id-send-picked-target.has-target').waitFor()
    await inboxDlg.locator('button.id-send-primary').click()
    await inboxDlg.waitFor({ state: 'detached' })
    const afterInboxSet = await fixtureCall({ op: 'places' })
    assert.ok(afterInboxSet.inboxes.some((i) => i.device === restoreTarget.device && i.path === restoreTarget.path), app + ' 新收件箱已写入 places.inboxes')

    cfg = await openConfig()
    await cfg.locator('.fq-inbox').filter({ hasText: restoreTarget.path.split('/').pop() }).first().waitFor()
    await closeConfig()
    const inboxRpc = (await getRpc()).filter((r) => r.op === 'inbox')
    assert.ok(inboxRpc.some((r) => r.enabled === false && r.ok), app + ' inbox enabled:false 移除 RPC 成功')
    assert.ok(inboxRpc.some((r) => r.enabled === true && r.device === restoreTarget.device && r.ok), app + ' inbox enabled:true 设置 RPC 成功')

    // 3c. 发送弹窗「收件箱快捷目标」chips：点击选定目标但仍需最终确认才发送。
    await openTransfers()
    await screen().locator('.id-lib').getByRole('button', { name: '发送文件', exact: true }).click()
    const sendDlg = fl.locator('dialog.id-send-dialog[open]:not([data-pick-only])')
    await sendDlg.waitFor({ state: 'visible' })
    const chip = sendDlg.locator(`button.id-send-quick-chip[data-action="quick-inbox"][data-device="${restoreTarget.device}"][data-path="${restoreTarget.path}"]`)
    await chip.waitFor({ state: 'visible' })
    await clearRpc()
    await chip.click()
    await sendDlg.locator('.id-send-picked-target.has-target').waitFor()
    await p.waitForTimeout(500)
    assert.match(await sendDlg.locator('.id-send-picked-target').innerText(), new RegExp(restoreTarget.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal(await chip.getAttribute('aria-pressed'), 'true', app + ' 点击的收件箱 chip 标记为已选中')
    assert.equal((await getRpc()).filter((r) => r.op === 'sendStart').length, 0, app + ' 点击收件箱 chip 不触发上传（仍需最终确认）')
    assert.ok(await sendDlg.locator('button.id-send-primary').isDisabled(), app + ' 未选文件时确认发送仍禁用')

    // 在窄屏前先把弹窗布局截一张（桌面亮色）；同时注入内存 File 完成确认发送。
    const chipFileName = `收件箱快捷确认-${app}.txt`
    const chipFileBytes = Buffer.from(`Folio 快捷收件箱测试 · ${app}\n确认后才发送，测试夹具内存投递。\n`, 'utf8')
    await frame().locator('input.id-send-input-files').setInputFiles({ name: chipFileName, mimeType: 'text/plain', buffer: chipFileBytes })
    await sendDlg.locator('.id-send-file-name').getByText(chipFileName, { exact: true }).waitFor()
    await frame().waitForFunction(() => !document.querySelector('dialog.id-send-dialog[open] button.id-send-primary')?.disabled)
    await shot('02-send-inbox-chip.png')
    await sendDlg.locator('button.id-send-primary').click()
    await sendDlg.waitFor({ state: 'detached', timeout: 20000 })
    await fl.locator('.id-lib-task-name').getByText(chipFileName, { exact: true }).waitFor({ state: 'visible' })
    const starts = (await getRpc()).filter((r) => r.op === 'sendStart')
    assert.equal(starts.length, 1, app + ' sendStart 仅提交一次')
    assert.equal(starts[0].ok, true, app + ' sendStart 执行成功')
    assert.equal(starts[0].to, restoreTarget.device, app + ' sendStart.to 为所选收件箱所属设备')
    assert.equal(starts[0].target, restoreTarget.path, app + ' sendStart.target 为所选收件箱相对路径')
    stepOk('3. 管理收件箱（权限视图、移除、只读拦截、pickOnly 设置）与发送弹窗收件箱快捷目标确认投递')

    // ---- 4. 开关提醒（替身模拟，绝不调本机授权/通知） ----
    cfg = await openConfig()
    const switchBtn = cfg.locator('button.fq-switch[role="switch"]')
    await switchBtn.waitFor()
    assert.equal(await switchBtn.getAttribute('aria-checked'), 'false', app + ' 提醒开关初始为关闭')
    const spyBefore = await getSpy()
    assert.equal(spyBefore.nativePermCalls, 0, app + ' 开启前未请求原生权限')
    assert.equal(spyBefore.browserPermRequests, 0, app + ' 开启前未请求浏览器通知权限')

    await frame().evaluate(() => window.__wrapInvokeNow?.())
    await switchBtn.click()
    await frame().waitForFunction(() => document.querySelector('dialog.folio-config[open] button.fq-switch')?.getAttribute('aria-checked') === 'true')
    const spyEnabled = await getSpy()
    if (app === 'mac' || app === 'windows') {
      assert.equal(spyEnabled.nativePermCalls, 1, app + ' 桌面端开启时调用一次原生 notification_permission（替身拦截）')
      assert.equal(spyEnabled.browserPermRequests, 0, app + ' 原生已授权时不再调用浏览器 Notification.requestPermission')
    } else {
      assert.equal(spyEnabled.nativePermCalls, 0, app + ' 网页端不调用原生权限命令')
      assert.equal(spyEnabled.browserPermRequests, 1, app + ' 网页端开启时请求一次 Notification 权限（替身模拟）')
    }

    // 模拟一条投递完成事件并触发任务变化检查（alerts.js 800ms 防抖 + 异步检查）。
    await frame().evaluate(() => {
      window.isletFixtureOptions({ simulateEvent: { device: 'dev-nas', path: '影音库/机密文件名-不可泄漏-7788.txt', received: true } })
      window.dispatchEvent(new Event('folio-tasks-changed'))
    })
    await frame().waitForFunction((isDesktop) => {
      const s = window.__sysSpy
      return isDesktop ? s.nativeNotifyCalls.length >= 1 : s.browserNotifications.length >= 1
    }, app === 'mac' || app === 'windows', { timeout: 8000 })
    const spyAfterEvent = await getSpy()
    const noticePayloads = app === 'mac' || app === 'windows'
      ? spyAfterEvent.nativeNotifyCalls.map((c) => c.title || c.body || '')
        .concat(spyAfterEvent.nativeNotifyCalls.map((c) => c.body || ''))
      : spyAfterEvent.browserNotifications.map((n) => n.title + ' ' + n.body)
    const joinedNotice = JSON.stringify(spyAfterEvent.nativeNotifyCalls) + JSON.stringify(spyAfterEvent.browserNotifications)
    assert.ok(noticePayloads.length > 0, app + ' 开启后事件触发通知替身')
    assert.ok(!joinedNotice.includes('机密文件名-不可泄漏-7788') && !joinedNotice.includes('影音库/'), app + ' 通知正文不含敏感文件名或路径：' + joinedNotice)
    assert.equal(spyAfterEvent.blockedNativeClipCalls, 0, app + ' 提醒流程未触碰任何原生剪贴板')

    await switchBtn.click()
    await frame().waitForFunction(() => document.querySelector('dialog.folio-config[open] button.fq-switch')?.getAttribute('aria-checked') === 'false')
    const countAtOff = (await getSpy()).nativeNotifyCalls.length + (await getSpy()).browserNotifications.length
    await frame().evaluate(() => {
      window.isletFixtureOptions({ simulateEvent: { device: 'dev-nas', path: '影音库/关闭后事件-99.txt', received: true } })
      window.dispatchEvent(new Event('folio-tasks-changed'))
    })
    await p.waitForTimeout(1800)
    const spyAfterOff = await getSpy()
    assert.equal(
      spyAfterOff.nativeNotifyCalls.length + spyAfterOff.browserNotifications.length,
      countAtOff,
      app + ' 关闭提醒后不再发出通知',
    )
    // 校验原始原生桥未收到任何 notification_permission / notify_transfer（全部被替身拦截）。
    const nativeBridgeCalls = await frame().evaluate(() =>
      (Array.isArray(window.calls) ? window.calls : []).map((c) => c.cmd),
    )
    assert.ok(!nativeBridgeCalls.includes('notification_permission') && !nativeBridgeCalls.includes('notify_transfer'), app + ' 原生 fixture 未收到通知授权/发送调用')
    // 暗色主题下管理弹窗截图（明暗覆盖之一），随后恢复亮色。
    await p.locator('[data-mode="dark"]').click()
    await p.waitForTimeout(350)
    assert.equal(await frame().evaluate(() => document.documentElement.dataset.theme), 'dark', app + ' 深色模式生效')
    await shot('03-config-dark.png')
    await p.locator('[data-mode="light"]').click()
    await p.waitForTimeout(300)
    assert.equal(await frame().evaluate(() => document.documentElement.dataset.theme), 'light', app + ' 恢复浅色模式生效')
    await closeConfig()
    stepOk('4. 提醒开关（替身权限/通知拦截、隐私脱敏文案、关闭后静默）与深色模式截图')

    // ---- 5. 手动剪贴板输入发送 / 收件箱（全程替身，绝不接触真剪贴板） ----
    await clearRpc()
    await fl.locator('button.folio-clipboard').click()
    const clipDlg = fl.locator('dialog.id-clip-dialog[open]')
    await clipDlg.waitFor({ state: 'visible' })
    await p.waitForTimeout(500)
    const targetSelect = clipDlg.locator('select.id-clip-target-select')
    assert.equal(await targetSelect.inputValue(), '', app + ' 剪贴板弹窗打开时不自动选择接收目标')
    assert.equal((await getSpy()).clipboardReads, 0, app + ' 剪贴板弹窗打开时不自动读取系统剪贴板')

    // 未选目标直接发送文字被拒绝且不发 clipPut。
    await clipDlg.locator('textarea.id-clip-textarea').fill('未选目标不应发送')
    await clipDlg.locator('[data-action="put"]').click()
    await p.waitForTimeout(300)
    assert.match(await clipDlg.locator('.id-clip-status').innerText(), /选择接收设备/)
    assert.equal((await getRpc()).filter((r) => r.op === 'clipPut').length, 0, app + ' 未选接收目标时 clipPut 次数为 0')

    // 点击「粘贴」按钮读取替身剪贴板（绝不碰真实系统剪贴板）。
    await clipDlg.locator('textarea.id-clip-textarea').fill('')
    await clipDlg.locator('[data-action="paste"]').click()
    await frame().waitForFunction(() => document.querySelector('dialog.id-clip-dialog[open] textarea.id-clip-textarea')?.value?.startsWith('替身'))
    assert.equal((await getSpy()).clipboardReads, 1, app + ' 「粘贴」按钮读取的是内存替身')

    // 合成 paste 事件（模拟用户手动 Ctrl+V，不调用 navigator.clipboard.read）。
    const manualText = `手动剪贴板输入 · ${app} · <纯文本> & "引号" 🚀`
    await clipDlg.locator('textarea.id-clip-textarea').fill('')
    await clipDlg.locator('textarea.id-clip-textarea').evaluate((ta, text) => {
      const dt = new DataTransfer()
      dt.setData('text/plain', text)
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      ta.dispatchEvent(ev)
    }, manualText)
    await frame().waitForFunction((expected) => document.querySelector('dialog.id-clip-dialog[open] textarea.id-clip-textarea')?.value === expected, manualText)
    assert.equal((await getSpy()).clipboardReads, 1, app + ' 合成 Ctrl+V paste 事件不额外调用剪贴板 read API')

    const targetOptions = await targetSelect.locator('option').evaluateAll((opts) => opts.map((o) => ({ value: o.value, label: o.textContent })).filter((o) => o.value))
    assert.ok(targetOptions.length > 0, app + ' 剪贴板目标下拉提供可选设备')
    // 优先选在线可投递设备（排除离线标记）。
    const chosenTarget = targetOptions.find((o) => !o.label.includes('离线')) || targetOptions[0]
    await targetSelect.selectOption(chosenTarget.value)
    await clipDlg.locator('[data-action="put"]').click()
    await frame().waitForFunction(() => document.querySelector('dialog.id-clip-dialog[open] .id-clip-status')?.textContent === '已发送')
    const clipPutRpc = (await getRpc()).filter((r) => r.op === 'clipPut' && r.ok)
    assert.equal(clipPutRpc.length, 1, app + ' clipPut 仅发送一次')
    assert.equal(clipPutRpc[0].to, chosenTarget.value, app + ' clipPut.to 为用户明确选择的接收设备')
    assert.equal(clipPutRpc[0].type, 'text', app + ' clipPut.type 为 text')
    assert.equal(Buffer.from(clipPutRpc[0].body, 'base64').toString('utf8'), manualText, app + ' clipPut.body base64 解码后字节与手动输入完全一致')

    // 预置一条其他设备发来的收件箱消息，再切到「收件箱」页签查看、复制替身、删除。
    // 中心与 Linux 网页 clipList.self 为 @+32hex 会话临时代号，每次投递取当前最新代号；
    // 模拟其他会话发送后恢复 context:null / desktop:null / admin:null 回到本平台默认视角（会话别名保持不变）。
    const peerText = `来自家庭 NAS 的收件箱消息 · ${app} · 仅限15分钟`
    await frame().evaluate(({ peerText, app }) => {
      window.isletFixtureOptions({ context: null, desktop: null, admin: null })
      const mySelf = window.isletLibraryFixture({ op: 'clipList' }).self
      if (app === 'center' || app === 'linux') {
        if (!/^@[0-9a-f]{32}$/.test(mySelf)) throw new Error(app + ' 网页 clipList.self 应为 @+32hex，实际 ' + mySelf)
      }
      // 模拟另一台设备本人桌面会话发来剪贴板（context:'viewer:dev-nas' 使发送方 sender.name 为设备名）。
      window.isletFixtureOptions({ context: 'viewer:dev-nas' })
      window.isletLibraryFixture({
        op: 'clipPut',
        to: mySelf,
        type: 'text',
        body: btoa(unescape(encodeURIComponent(peerText))),
      })
      window.isletFixtureOptions({ context: null, desktop: null, admin: null })
      const afterClip = window.isletLibraryFixture({ op: 'clipList' })
      if (afterClip.self !== mySelf || !afterClip.items.some((it) => it.name === '家庭 NAS')) {
        throw new Error(app + ' 恢复默认视角后未在最新 clipList.self 收到模拟来件')
      }
    }, { peerText, app })

    await clipDlg.locator('[data-action="tab-inbox"]').click()
    await clipDlg.locator('.id-clip-item[data-type="text"]').first().waitFor({ state: 'visible' })
    const inboxCard = clipDlg.locator('.id-clip-item[data-type="text"]').filter({ hasText: '家庭 NAS' }).first()
    await inboxCard.locator('[data-action="item-view"]').click()
    await inboxCard.locator('textarea.id-clip-item-text').waitFor({ state: 'visible' })
    assert.equal(await inboxCard.locator('textarea.id-clip-item-text').inputValue(), peerText, app + ' 收件箱 clipGet 查看内容与发送字节一致')
    await inboxCard.locator('[data-action="item-copy"]').click()
    await p.waitForTimeout(400)
    assert.ok((await getSpy()).clipboardWrites.length >= 1, app + ' 复制收件箱内容调用 clipboard.writeText 替身')
    await shot('04-clipboard-inbox.png')
    const itemId = await inboxCard.getAttribute('data-id')
    await inboxCard.locator('[data-action="item-drop"]').click()
    await inboxCard.waitFor({ state: 'detached' })
    const clipRpcAll = (await getRpc()).filter((r) => ['clipGet', 'clipDrop'].includes(r.op) && r.ok)
    assert.ok(clipRpcAll.some((r) => r.op === 'clipGet' && r.id === itemId), app + ' 收到 clipGet RPC 且 id 对应')
    assert.ok(clipRpcAll.some((r) => r.op === 'clipDrop' && r.id === itemId), app + ' 收到 clipDrop RPC 且 id 对应')
    await clipDlg.locator('.id-clip-close').click()
    await clipDlg.waitFor({ state: 'detached' })
    stepOk('5. 手动剪贴板输入发送 / 收件箱查看复制删除（全程替身、零真剪贴板访问）')

    // ---- 6. 320px 窄屏零横向溢出与主要布局截图 ----
    // 先回到文件夹视图（已知最紧凑的主布局），再收窄到 320。
    await fl.locator('button.folio-pin').filter({ hasText: travelPin.title }).first().click()
    await libTitle(travelPin.title).waitFor({ state: 'visible' })
    await setInnerWidth(NARROW_WIDTH, 780)
    assert.equal(await frame().evaluate(() => innerWidth), NARROW_WIDTH, app + ' 320 视口宽度已生效')

    // 侧栏/快捷入口在 320 下可见（Linux 展开 .node-quick 弹出层；中心打开导航抽屉）。
    if (app === 'linux') {
      await fl_ensureQuickVisible()
      await frame().waitForFunction(() => {
        const q = document.querySelector('.folio-quick')
        return q && q.getBoundingClientRect().width > 0
      })
      await assertNoOverflow('320px 快捷弹出层', '.node-quick', NARROW_WIDTH)
      await shot('05-quick-320')
    } else if (app === 'center') {
      await fl_ensureQuickVisible()
      await assertNoOverflow('320px 侧栏快捷区', 'aside.sidebar', NARROW_WIDTH)
      await shot('05-quick-320')
      // 抽屉保持展开时直接点击抽屉内可见的管理按钮打开弹窗，验证真实抽屉内快捷入口。
    } else {
      await assertNoOverflow('320px 侧栏快捷区', '.folio-quick', NARROW_WIDTH)
      await shot('05-quick-320')
    }

    // 窄屏下收件箱与通知弹窗无横向溢出。
    await fl_ensureQuickVisible()
    await openConfig()
    await assertNoOverflow('320px 收件箱与通知弹窗', 'dialog.folio-config[open]', NARROW_WIDTH)
    await shot('06-config-320')
    await closeConfig()
    await closeCenterDrawerIfOpen()

    // 窄屏下剪贴板弹窗无横向溢出。
    await fl_ensureQuickVisible()
    await clickQuickControl('button.folio-clipboard')
    const clipN = fl.locator('dialog.id-clip-dialog[open]')
    await clipN.waitFor({ state: 'visible' })
    await p.waitForTimeout(300)
    assert.equal(await frame().evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, app + ' 320 剪贴板弹窗页面无横向溢出')
    const clipRect = await clipN.evaluate((d) => {
      const r = d.getBoundingClientRect()
      return { left: r.left, right: r.right, vw: innerWidth }
    })
    assert.ok(clipRect.left >= -1 && clipRect.right <= NARROW_WIDTH + 1, app + ' 320 剪贴板弹窗完整在视口内：' + JSON.stringify(clipRect))
    await shot('07-clipboard-320')
    await clipN.locator('.id-clip-close').click()
    await clipN.waitFor({ state: 'detached' })

    // 窄屏下 pickOnly 常用位置选择弹窗无横向溢出。
    await restoreShellSize()
    await fl.locator('.folio-pin-add').click()
    const pinN = fl.locator('dialog.id-send-dialog[data-pick-only="pin"][open]')
    await pinN.waitFor({ state: 'visible' })
    await setInnerWidth(NARROW_WIDTH, 780)
    assert.equal(await frame().evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, app + ' 320 添加常用位置弹窗页面无横向溢出')
    const pinRect = await pinN.evaluate((d) => {
      const r = d.getBoundingClientRect()
      return { left: r.left, right: r.right, vw: innerWidth }
    })
    assert.ok(pinRect.left >= -1 && pinRect.right <= NARROW_WIDTH + 1, app + ' 320 添加常用位置弹窗完整在视口内：' + JSON.stringify(pinRect))
    await shot('08-pick-pin-320')
    await pinN.locator('button[aria-label="关闭发送窗口"]').click()
    await pinN.waitFor({ state: 'detached' })
    await restoreShellSize()
    await p.locator('[data-mode="dark"]').click()
    await p.waitForTimeout(300)
    await shot('09-library-dark')
    await p.locator('[data-mode="light"]').click()
    stepOk('6. 320px 窄屏快捷入口与主要弹窗零横向溢出、深浅色主要布局截图')

    // 平台级汇总断言：零外网、零下载/弹窗、零报错。
    assert.deepEqual(networkRequests, [], `${app} 存在外部网络请求：${networkRequests.join(', ')}`)
    assert.deepEqual(issues, [], `${app} 存在 pageerror/console.error/弹窗/下载：\n${issues.join('\n')}`)
    stepOk('7. 零外网请求、零下载/意外弹窗、零 pageerror / console.error')
  } catch (err) {
    platformReport.error = String(err?.stack || err)
    try {
      await shot('99-failure.png').catch(() => {})
    } catch {}
    throw err
  } finally {
    platformReport.issues = issues.slice()
    platformReport.networkRequests = networkRequests.slice()
    for (const issue of issues) allPlatformIssues.push(app + ': ' + issue)
    await context.close()
  }
}

try {
  for (const app of PLATFORMS) {
    const reportRef = results.find((r) => r.app === app) || null
    const t0 = Date.now()
    try {
      await runPlatform(app)
      // runPlatform 内部已将摘要项放入 results（失败时也会保留并补 ok:false）。
      const entry = results.find((r) => r.app === app && r.ms == null)
      if (entry) {
        entry.ok = true
        entry.ms = Date.now() - t0
      }
      console.log(`PASS [${app}] 快捷入口全流程通过 (${((Date.now() - t0) / 1000).toFixed(1)}s)`)
    } catch (err) {
      const msg = String(err?.message || err)
      const entry = results.find((r) => r.app === app && r.ms == null)
      if (entry) {
        entry.ok = false
        entry.error = msg
        entry.ms = Date.now() - t0
      } else if (!results.some((r) => r.app === app)) {
        results.push({ app, ok: false, error: msg, ms: Date.now() - t0 })
      }
      console.error(`FAIL [${app}]: ${msg}`)
    }
    void reportRef
  }

  const report = {
    at: new Date().toISOString(),
    previewPath: isolatedDir ? '<isolated-temp-preview>' : previewPath.split('/').pop(),
    order: PLATFORMS,
    passed: results.filter((r) => r.ok).map((r) => r.app),
    failed: results.filter((r) => !r.ok).map((r) => ({ app: r.app, error: r.error || '未知错误' })),
    issues: allPlatformIssues,
    steps: Object.fromEntries(results.map((r) => [r.app, r.steps || []])),
    screenshots: shotDir,
  }
  writeFileSync(join(shotDir, 'quick-report.json'), JSON.stringify(report, null, 2))

  if (report.failed.length || allPlatformIssues.length) {
    throw new Error(
      `快捷入口测试未全部通过（${report.passed.length}/${PLATFORMS.length}）：\n` +
        report.failed.map((f) => `[${f.app}] ${f.error}`).join('\n\n'),
    )
  }
  console.log('PASS 全部四端快捷入口：常用位置/固定增删/收件箱管理/提醒替身/剪贴板替身/明暗与320px布局/零外网零报错')
  console.log('Screenshots and report saved in ' + shotDir)
} finally {
  await browser.close()
}
