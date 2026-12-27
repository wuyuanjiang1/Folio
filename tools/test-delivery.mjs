// Folio 文件投递：四端单 HTML 离线预览的独立 Edge 回归（无任何真实网络 / 真实用户文件）。
//
// 测试入口（与 tools/test-preview.mjs 一致）：
//   node tools/test-delivery.mjs [预览HTML路径或目录] [截图目录]
//   环境变量：TEST_BROWSER（默认 Microsoft Edge）、PREVIEW_SCREENSHOT_DIR（默认 <预览目录>/delivery-screenshots）
//
// 可选隔离构建（不改动仓库 dist / build / node_modules）：
//   node tools/test-delivery.mjs --build <临时工作目录> [截图目录]
//   当 tools/library-fixture.js 具备 sendList 时，把工具与夹具复制到临时 repo，
//   用 Vite 将 macos/desktop/ui 构建到临时 outDir（node_modules 只读复用，cache 写入临时目录），
//   再调用隔离副本里的 tools/preview.mjs 生成四端 HTML 并执行回归。适合仓库内 Mac dist 尚未重编译时自测。
//
// 覆盖范围（mac / windows / linux / center）：
//   1. 传输中心「发送文件」→ 通过隐藏 file input 注入内存文本 File（不读任何真实用户文件）→
//      选择离线可写目标（若夹具 sendList 提供离线目标，否则退回在线可写目录）→ 复核 sendList → 确认发送。
//   2. 验证弹窗关闭并跳回传输中心；sendStart/sendChunk/sendSeal 协议参数、分块大小、nonce 与无原生 token 泄漏；
//      中心任务卡片（delivery）跟踪、文件投递筛选、暂停/继续（control pause/resume）；若夹具支持上线开关，
//      令离线接收端上线并核对状态变为已送达且目标文件字节与原 File 完全一致。
//   3. 320px 窄屏下再次完成「选择文件→选目标→确认发送→任务跟踪」并检查弹窗与页面无横向溢出。
//   4. 全程拦截并断言零 http/https/ws 等真实网络请求、无下载与弹窗、无 pageerror/console.error，
//      预览文件与生成物不包含真实用户目录/临时目录等敏感环境路径。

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
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const requireUI = createRequire(join(root, 'macos/desktop/ui/package.json'))
const { chromium } = requireUI('playwright-core')

const args = process.argv.slice(2)
let isolatedDir = ''
let positional = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--help' || args[i] === '-h') {
    console.log(
      'Usage:\n  node tools/test-delivery.mjs [预览HTML或目录] [截图目录]\n' +
        '  node tools/test-delivery.mjs --build <隔离临时目录> [截图目录]',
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

async function buildIsolatedPreview(workDir) {
  workDir = resolve(workDir)
  mkdirSync(workDir, { recursive: true })
  const fixtureSrc = readFileSync(join(root, 'tools/library-fixture.js'), 'utf8')
  if (!fixtureSrc.includes('sendList')) {
    throw new Error('tools/library-fixture.js 尚未具备 sendList；夹具未就绪，无法生成可投递预览。')
  }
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

  // 隔离副本的 esbuild 解析入口（preview.mjs 从 <repo>/macos/desktop/ui/package.json 解析 esbuild）。
  const realMacUI = join(root, 'macos/desktop/ui')
  const isoMacUI = join(repo, 'macos/desktop/ui')
  mkdirSync(isoMacUI, { recursive: true })
  cpSync(join(realMacUI, 'package.json'), join(isoMacUI, 'package.json'))
  if (!existsSync(join(isoMacUI, 'node_modules'))) {
    symlinkSync(join(realMacUI, 'node_modules'), join(isoMacUI, 'node_modules'), 'dir')
  }

  // Mac 必须构建到临时 outDir，且 sourcemap cache 指向临时目录，不写仓库 dist 或 node_modules。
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
    { cwd: repo, encoding: 'utf8' },
  )
  if (r.status !== 0) {
    throw new Error('隔离 preview.mjs 构建失败：' + (r.stderr || r.stdout))
  }
  console.log('Isolated preview built: ' + r.stdout.trim())
  return join(outDir, '四端交互预览.html')
}

let previewPath
let shotArg = positional[1]
if (isolatedDir) {
  previewPath = await buildIsolatedPreview(isolatedDir)
} else {
  previewPath = resolve(positional[0] || join(root, 'build/preview/四端交互预览.html'))
  if (previewPath.endsWith('/') || (existsSync(previewPath) && statSync(previewPath).isDirectory())) {
    previewPath = join(previewPath, '四端交互预览.html')
  }
}
const shotDir = resolve(
  shotArg ||
    process.env.PREVIEW_SCREENSHOT_DIR ||
    join(dirname(previewPath), 'delivery-screenshots'),
)
mkdirSync(shotDir, { recursive: true })

// 预览产物卫生检查：不得内嵌本机真实环境路径、用户名或临时目录。
const htmlText = readFileSync(previewPath, 'utf8')
for (const [label, needle] of [
  ['用户主目录', homedir()],
  ['工作区绝对路径', root],
  ['系统临时目录', tmpdir()],
  ['macOS 随机临时目录', '/var/folders/'],
  ['本机用户名', (() => { const u = userInfo().username; return u && u.length >= 3 ? u : '' })()],
]) {
  if (needle) assert.ok(!htmlText.includes(needle), `预览文件包含${label}（敏感环境信息）`)
}
assert.ok(htmlText.includes('id-send-dialog'), '预览 HTML 未包含发送窗口组件（Mac dist 可能未重编译；可用 --build 隔离构建）')

const browser = await chromium.launch({
  executablePath:
    process.env.TEST_BROWSER || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  headless: true,
})

const SUPPORTED_MIN_WIDTH = 320

try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 950 },
    acceptDownloads: false,
  })
  const networkRequests = new Set()
  const issues = []
  await context.route('**/*', (route) => {
    const url = route.request().url()
    if (/^(file|data|blob|about):/i.test(url)) return route.continue()
    return route.abort('blockedbyclient')
  })
  const p = await context.newPage()
  p.setDefaultTimeout(15000)
  p.on('pageerror', (e) => issues.push('pageerror: ' + String(e).slice(0, 240)))
  p.on('console', (m) => {
    if (m.type() === 'error') issues.push('console: ' + m.text().slice(0, 200))
  })
  p.on('request', (r) => {
    const u = r.url()
    if (!/^(file|data|blob|about):/i.test(u)) networkRequests.add(u)
  })
  p.on('download', (d) => {
    issues.push('unexpected download: ' + d.suggestedFilename())
    d.cancel().catch(() => {})
  })
  await p.goto(pathToFileURL(previewPath).href)
  // srcdoc iframe 会触发 context 'page' 事件；在跳转完成后才检查非 iframe 的意外弹窗。
  context.on('page', (extra) => {
    if (extra !== p) {
      issues.push('unexpected popup: ' + extra.url())
      extra.close().catch(() => {})
    }
  })

  const frame = () => p.frames().find((f) => f.parentFrame() === p.mainFrame()) || p.frames()[1]
  const screen = () => p.frameLocator('iframe')
  const navBar = () => screen().locator('nav').first()
  const libTitle = (title) =>
    screen().locator('.id-lib-title').getByText(title, { exact: true })
  const transfersSendBtn = () =>
    screen().locator('.id-lib').getByRole('button', { name: '发送文件', exact: true })

  async function selectApp(app) {
    await p.locator('[data-app=' + app + ']').click()
    if (app === 'linux' || app === 'center') {
      const pass = screen().getByLabel('密码', { exact: true })
      const visible = await pass
        .waitFor({ state: 'visible', timeout: 3500 })
        .then(() => true)
        .catch(() => false)
      if (visible) {
        await screen().getByLabel('用户名', { exact: true }).fill('admin')
        await pass.fill(app === 'linux' ? 'islet-demo' : 'offline-test')
        await screen().getByRole('button', { name: '登录', exact: true }).click()
      }
    }
    await navBar().getByRole('button', { name: '传输中心', exact: true }).waitFor()
  }

  async function openTransfers(app) {
    const titleVisible = await libTitle('传输中心').isVisible().catch(() => false)
    if (!titleVisible) {
      const navBtn = navBar().getByRole('button', { name: '传输中心', exact: true })
      if (await navBtn.isVisible().catch(() => false)) {
        await navBtn.click()
      } else {
        // 极窄屏侧边栏收起时，先恢复宽度完成导航，再按测试要求收窄。
        await restoreShellSize()
        await navBtn.click()
      }
    }
    await libTitle('传输中心').waitFor()
    await transfersSendBtn().waitFor({ state: 'visible' })
    // 传输中心「发送文件」直达按钮，不用设备文件页工具栏里的同名入口。
    assert.equal(await transfersSendBtn().count(), 1, app + ' 传输中心发送文件按钮唯一')
  }

  async function fixtureInfo(app) {
    return frame().evaluate(() => {
      if (typeof window.isletLibraryFixture !== 'function') {
        return { ok: false, error: '预览未加载 isletLibraryFixture' }
      }
      try {
        const res = window.isletLibraryFixture({ op: 'sendList', device: '', path: '', offset: 0 })
        return { ok: true, canTransfer: res?.canTransfer !== false, total: res?.total ?? (res?.items || []).length }
      } catch (e) {
        return { ok: false, error: String(e?.message || e) }
      }
    }).then((info) => {
      assert.ok(
        info.ok,
        `${app} 夹具 sendList 不可用（${info.error}）：请先用具备 sendList 的 tools/library-fixture.js 重新生成预览，或用 --build 隔离构建`,
      )
      assert.equal(info.canTransfer, true, app + ' 模拟授权 canTransfer 应为 true')
      return info
    })
  }

  // 只读探测 sendList，找出离线可写目标（优先离线设备下的可写子目录），若无则退回在线可写目录。
  async function findTarget() {
    return frame().evaluate(() => {
      const q = (device, path) =>
        window.isletLibraryFixture({ op: 'sendList', device, path, offset: 0 })
      const roots = q('', '').items || []
      const pickInDevice = (dev, wantOffline) => {
        const d = q(dev.device, '')
        if (d.canTransfer === false) return null
        const child = (d.items || []).find((e) => e.dir && e.writable)
        if (child) return { device: dev.device, deviceLabel: dev.name || dev.label, path: child.path, offline: wantOffline }
        if (d.writable) return { device: dev.device, deviceLabel: dev.name || dev.label, path: '', offline: wantOffline }
        return null
      }
      for (const dev of roots.filter((d) => d.online === false)) {
        const found = pickInDevice(dev, true)
        if (found) return found
      }
      for (const dev of roots.filter((d) => d.online !== false)) {
        const found = pickInDevice(dev, false)
        if (found) return found
      }
      return null
    })
  }

  async function installSpy() {
    await frame().evaluate(() => {
      window.__deliveryRpc = []
      if (window.__deliverySpyInstalled || typeof window.isletLibraryFixture !== 'function') return
      window.__deliverySpyInstalled = true
      const orig = window.isletLibraryFixture
      window.isletLibraryFixture = function (req) {
        const rec = { op: req?.op }
        if (req?.op === 'sendStart') {
          rec.to = req.to
          rec.target = req.target
          rec.nonce = req.nonce
          rec.files = (req.files || []).map((f) => ({
            path: f.path,
            size: f.size,
            dir: f.dir,
            keys: Object.keys(f).sort(),
          }))
        } else if (req?.op === 'sendChunk') {
          rec.id = req.id
          rec.offset = req.offset
          const clean = String(req.body || '').replace(/=+$/, '')
          rec.byteLength = Math.floor((clean.length * 3) / 4)
        } else if (req?.op === 'sendSeal' || req?.op === 'sendAbort') {
          rec.id = req.id
        } else if (req?.op === 'sendRefs') {
          rec.to = req.to
          rec.target = req.target
          rec.itemsCount = Array.isArray(req.items) ? req.items.length : 0
        } else if (req?.op === 'control') {
          rec.id = req.id
          rec.action = req.action
        } else if (req?.op === 'sendList') {
          rec.device = req.device
          rec.path = req.path
        }
        try {
          const out = orig.apply(this, arguments)
          rec.ok = true
          if (out && typeof out.id === 'string' && ['sendStart', 'sendSeal', 'sendRefs'].includes(rec.op)) {
            rec.resultId = out.id
          }
          window.__deliveryRpc.push(rec)
          return out
        } catch (e) {
          rec.ok = false
          rec.error = String(e?.message || e).slice(0, 160)
          window.__deliveryRpc.push(rec)
          throw e
        }
      }
    })
  }

  const rpcLog = () => frame().evaluate(() => window.__deliveryRpc || [])
  const clearRpcLog = () => frame().evaluate(() => { window.__deliveryRpc = [] })

  async function chooseTargetInDialog(dlg, target) {
    await dlg.locator('select.id-send-device-select').selectOption(target.device)
    if (target.path) {
      const pickBtn = dlg.locator(
        `[data-action="pick-dir"][data-path=${JSON.stringify(target.path)}]`,
      )
      await pickBtn.first().waitFor({ state: 'visible' })
      await pickBtn.first().click()
    } else {
      const rootBtn = dlg.locator('.id-send-dir-statusbar button')
      await rootBtn.waitFor({ state: 'visible' })
      await rootBtn.click()
    }
    await dlg.locator('.id-send-picked-target.has-target').waitFor({ state: 'visible' })
    await frame().waitForFunction(() => {
      const b = document.querySelector('dialog.id-send-dialog button.id-send-primary')
      return Boolean(b && !b.disabled)
    })
    const summary = await dlg.locator('.id-send-picked-target').innerText()
    assert.ok(summary.includes('投递到：'), '已确认目标位置：' + summary)
    if (target.offline) {
      assert.ok(/离线/.test(summary), '离线目标在弹窗中明确标注离线：' + summary)
    }
    return summary
  }

  const overflowCheck = async (narrowW) =>
    frame().evaluate((w) => {
      const d = document.querySelector('dialog.id-send-dialog[open]')
      const docScroll = document.documentElement.scrollWidth
      const dRect = d ? d.getBoundingClientRect() : null
      const keyOffenders = []
      if (d) {
        for (const sel of [
          'select.id-send-device-select',
          '.id-send-files',
          '.id-send-dir-list',
          'button.id-send-primary',
        ]) {
          const el = d.querySelector(sel)
          if (!el) continue
          const r = el.getBoundingClientRect()
          if (r.width > 0 && (r.left < -1 || r.right > innerWidth + 1)) {
            keyOffenders.push([sel, Math.round(r.left), Math.round(r.right)])
          }
        }
      }
      return {
        vw: innerWidth,
        expected: w,
        docScroll,
        dialog: dRect
          ? { left: Math.round(dRect.left), right: Math.round(dRect.right), width: Math.round(dRect.width) }
          : null,
        keyOffenders,
      }
    }, narrowW).then((m) => {
      assert.equal(m.vw, narrowW, '内层视口宽度确为窄屏 ' + narrowW)
      assert.ok(m.docScroll <= narrowW + 1, `窄屏页面无横向溢出：scrollWidth=${m.docScroll} > ${narrowW}`)
      if (m.dialog) {
        assert.ok(m.dialog.left >= -1 && m.dialog.right <= narrowW + 1, '发送弹窗完整落在窄屏视口内')
      }
      assert.deepEqual(m.keyOffenders, [], '窄屏关键控件不超出视口')
    })

  async function setInnerWidth(w, height = 760) {
    await p.evaluate(({ w, height }) => {
      const fr = document.querySelector('iframe')
      fr.width = String(w)
      fr.height = String(height)
      fr.style.transform = 'none'
      fr.parentElement.style.width = w + 'px'
      fr.parentElement.style.height = height + 'px'
    }, { w, height })
    await frame().evaluate(() => window.dispatchEvent(new Event('resize')))
    await p.waitForTimeout(150)
  }

  async function restoreShellSize() {
    await p.evaluate(() => {
      const fr = document.querySelector('iframe')
      fr.removeAttribute('style')
      fr.parentElement.removeAttribute('style')
      window.dispatchEvent(new Event('resize'))
    })
    await p.waitForTimeout(120)
  }

  async function tryBringOnline(device) {
    return frame().evaluate((devId) => {
      if (typeof window.isletFixtureOptions !== 'function') return false
      try {
        window.isletFixtureOptions({ device: devId, online: true })
        const res = window.isletLibraryFixture({ op: 'sendList', device: devId, path: '', offset: 0 })
        return res?.online === true
      } catch {
        return false
      }
    }, device)
  }

  async function readDeliveredBytes(device, relPath, expectedSize) {
    return frame().evaluate(({ dev, path, size }) => {
      const res = window.isletLibraryFixture({ op: 'read', device: dev, path, size })
      const bin = atob(res.body)
      const out = new Array(bin.length)
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
      return { bytes: out, size: res.size }
    }, { dev: device, path: relPath, size: expectedSize })
  }

  const shot = (name) =>
    p.locator('iframe').screenshot({ path: join(shotDir, name), animations: 'disabled' })

  async function runPlatform(app) {
    await selectApp(app)
    await openTransfers(app)
    await fixtureInfo(app)
    await installSpy()

    const target = await findTarget()
    assert.ok(target, app + ' 夹具至少提供一个可写投递目标')

    // ---- 第 1 轮：桌面宽度，传输中心 → 发送文件 → 内存文本 File → 离线接收目标 → 提交与跟踪 ----
    const fileName1 = `投递样本-${app}-离线.txt`
    const text1 =
      `Folio 书匣离线投递隔离测试 · ${app} · 批次1\n` +
      '中文内容、English words、emoji 🚀 与 <标签>&"引号"\n' +
      '仅用于内存 File 投递，不读取或写入任何真实用户文件。\n'
    const expected1 = Buffer.from(text1, 'utf8')

    await transfersSendBtn().click()
    const dlg = screen().locator('dialog.id-send-dialog[open]')
    await dlg.waitFor({ state: 'visible' })
    assert.equal(await screen().locator('dialog.id-send-dialog[open]').count(), 1, app + ' 仅一个发送弹窗')
    assert.equal(await dlg.getAttribute('aria-label'), '发送文件')
    assert.ok((await dlg.locator('.id-send-policy').innerText()).trim().length > 0, '展示投递规则说明')

    await frame()
      .locator('input.id-send-input-files')
      .setInputFiles({ name: fileName1, mimeType: 'text/plain', buffer: expected1 })
    await dlg.locator('.id-send-file-name').getByText(fileName1, { exact: true }).waitFor()

    const summary = await chooseTargetInDialog(dlg, target)
    console.log(`[${app}] target:`, target.device, target.path, target.offline ? '(离线)' : '(在线)', '|', summary.trim())

    await clearRpcLog()
    await shot(`${app}-1-send-dialog.png`)
    await dlg.locator('button.id-send-primary').click()
    await screen().locator('dialog.id-send-dialog').waitFor({ state: 'detached' })

    // onSent 接受后跳转回传输中心并展示任务卡片。
    await libTitle('传输中心').waitFor()
    await transfersSendBtn().waitFor({ state: 'visible' })
    const cardFor = (name) =>
      screen()
        .locator('.id-lib-task')
        .filter({ has: screen().locator('.id-lib-task-name').getByText(name, { exact: true }) })
        .first()
    const card1 = cardFor(fileName1)
    await card1.waitFor({ state: 'visible' })
    assert.equal(await cardFor(fileName1).count(), 1, app + ' 同名任务不重复出现')

    // 「文件投递」筛选 chip 能筛出该任务。
    const deliveryChip = screen().locator('.id-lib-task-filters [data-filter="delivery"]')
    await deliveryChip.waitFor({ state: 'visible' })
    assert.match(await deliveryChip.innerText(), /文件投递 [1-9]\d*/, app + ' 文件投递筛选计数')
    await deliveryChip.click()
    await card1.waitFor({ state: 'visible' })

    // 等本机上传 seal 并交接中心任务（标签从「本机发送」转为「中心投递」）。
    await card1.locator('.id-lib-tag').getByText('中心投递', { exact: true }).waitFor({ timeout: 20000 })
    const taskId = await card1.getAttribute('data-task-id')
    assert.ok(taskId && !taskId.startsWith('send-local-'), app + ' 已转交中心任务，taskId=' + taskId)
    assert.ok((await card1.getAttribute('data-delivery')) !== null, '任务卡片标记 delivery')

    // 离线目标在上线前应处于等待投递，而非立即写入完成。
    const fixtureTasks = await frame().evaluate(() =>
      window.isletLibraryFixture({ op: 'tasks' }).tasks.filter((t) => t.delivery),
    )
    const centerTask1 = fixtureTasks.find((t) => t.id === taskId)
    assert.ok(centerTask1, app + ' 中心 tasks 包含该 delivery 任务')
    assert.equal(centerTask1.total, expected1.length, app + ' 中心任务总字节数准确')
    assert.ok(centerTask1.name.includes(fileName1), '中心任务名称对应源文件')

    if (target.offline) {
      const state = await card1.locator('.id-lib-pill').getAttribute('data-state')
      assert.ok(
        ['waiting', 'queued', 'running'].includes(state),
        `${app} 接收端离线时任务处于等待/排队状态（实际 ${state}）`,
      )
      assert.equal(centerTask1.state, 'waiting', '夹具中心任务记录为等待上线')
    }

    // 任务控制：暂停 → 已暂停 → 继续（走中心 control 接口，id 非 send-local-）。
    await card1.getByRole('button', { name: '暂停', exact: true }).click()
    await card1.locator('.id-lib-pill[data-state="paused"]').waitFor()
    await card1.getByRole('button', { name: '继续', exact: true }).click()
    await frame()
      .waitForFunction((name) => {
        const cards = [...document.querySelectorAll('.id-lib-task')]
        const c = cards.find((x) => x.querySelector('.id-lib-task-name')?.textContent === name)
        return c && c.querySelector('.id-lib-pill')?.dataset.state !== 'paused'
      }, fileName1)
      .catch(async () => {
        for (let i = 0; i < 30; i++) {
          if ((await card1.locator('.id-lib-pill').getAttribute('data-state')) !== 'paused') return
          await p.waitForTimeout(200)
        }
      })
    assert.notEqual(await card1.locator('.id-lib-pill').getAttribute('data-state'), 'paused', '继续后离开暂停态')

    let trackingNote = ''
    const broughtOnline = target.offline ? await tryBringOnline(target.device) : true
    if (broughtOnline) {
      await screen().locator('.id-lib').getByRole('button', { name: '刷新', exact: true }).click()
      await card1.locator('.id-lib-pill[data-state="done"]').waitFor({ timeout: 20000 })
      assert.equal((await card1.locator('.id-lib-pill').innerText()).trim(), '已送达')
      const relPath = target.path ? `${target.path}/${fileName1}` : fileName1
      const back = await readDeliveredBytes(target.device, relPath, expected1.length)
      assert.deepEqual(Buffer.from(back.bytes), expected1, app + ' 接收目标文件字节与原 File 完全一致')
      trackingNote = target.offline ? '离线排队→上线自动投递→字节校验一致' : '在线投递完成→字节校验一致'
    } else {
      trackingNote = '离线排队与暂停/继续已验证（夹具未提供上线开关，未触发上线）'
    }
    await shot(`${app}-2-delivery-tracking.png`)

    // RPC 协议核对：sendStart 参数、无 token 字段、sendChunk 分块上限与偏移连续、sendSeal 交接。
    const logs1 = (await rpcLog()).filter((r) =>
      ['sendStart', 'sendChunk', 'sendSeal', 'sendRefs', 'sendAbort', 'control'].includes(r.op),
    )
    const starts = logs1.filter((r) => r.op === 'sendStart' && r.files?.some((f) => f.path === fileName1))
    assert.equal(starts.length, 1, app + ' sendStart 仅提交一次（双击/重入防护）')
    const st = starts[0]
    assert.equal(st.ok, true, app + ' sendStart 成功')
    assert.equal(st.to, target.device, 'sendStart.to 为接收设备 ID')
    assert.equal(st.target, target.path, 'sendStart.target 为所选目录相对路径')
    assert.match(st.nonce, /^[0-9a-f]{32}$/, 'nonce 为 16 字节小写 hex')
    assert.equal(st.files.length, 1)
    assert.equal(st.files[0].size, expected1.length)
    assert.equal(st.files[0].dir, false)
    assert.deepEqual(st.files[0].keys, ['dir', 'path', 'size'], '清单不携带原生 token 等额外字段')

    const startIdx = logs1.indexOf(st)
    const sealIdx = logs1.findIndex((r, i) => i > startIdx && r.op === 'sendSeal' && r.id === st.resultId)
    assert.ok(sealIdx > startIdx && logs1[sealIdx].ok, app + ' sendSeal 对已 sendStart 的任务幂等交接成功')
    const chunks = logs1.slice(startIdx + 1, sealIdx).filter((r) => r.op === 'sendChunk' && r.id === st.resultId)
    let cursor = 0
    for (const c of chunks) {
      assert.equal(c.offset, cursor, 'sendChunk offset 连续无空洞')
      assert.ok(c.byteLength > 0 && c.byteLength <= 768 * 1024, '单块不超过 768 KiB')
      cursor += c.byteLength
    }
    assert.equal(cursor, expected1.length, '分块字节总和等于文件大小')
    assert.equal(logs1.filter((r) => r.op === 'sendRefs').length, 0, '本机 File 不走 sendRefs')
    assert.ok(
      logs1.some((r) => r.op === 'control' && r.id === taskId && r.action === 'pause') &&
        logs1.some((r) => r.op === 'control' && r.id === taskId && r.action === 'resume'),
      '暂停/继续通过中心 control(id, action) 下发',
    )

    // 原生 token 不被误用：手动选择 File 不应调用原生分块读取命令，服务端也不见本机绝对路径。
    const hostLeak = await frame().evaluate((homeDir) => {
      const calls = Array.isArray(window.calls) ? window.calls : []
      const badCmds = calls
        .map((c) => c.cmd)
        .filter((c) => c === 'read_send_chunk' || c === 'take_send_files')
      return { badCmds, hasHome: homeDir ? JSON.stringify(calls).includes(homeDir) : false }
    }, homedir())
    assert.deepEqual(hostLeak.badCmds, [], '浏览器 File 不经原生 token 读取')
    assert.equal(hostLeak.hasHome, false, '请求载荷不含真实用户目录')

    // ---- 第 2 轮：窄屏（320px 或实际支持最小宽度）完整提交流程与布局检查 ----
    await setInnerWidth(SUPPORTED_MIN_WIDTH)
    await openTransfers(app)
    await transfersSendBtn().click()
    const dlgN = screen().locator('dialog.id-send-dialog[open]')
    await dlgN.waitFor({ state: 'visible' })
    await overflowCheck(SUPPORTED_MIN_WIDTH)

    const fileName2 = `投递样本-${app}-窄屏.txt`
    const expected2 = Buffer.from(`窄屏 ${SUPPORTED_MIN_WIDTH}px 投递测试 · ${app}\n第二行内容。\n`, 'utf8')
    await frame()
      .locator('input.id-send-input-files')
      .setInputFiles({ name: fileName2, mimeType: 'text/plain', buffer: expected2 })
    await dlgN.locator('.id-send-file-name').getByText(fileName2, { exact: true }).waitFor()
    const narrowTarget = await findTarget()
    assert.ok(narrowTarget, app + ' 窄屏下仍有可写目标')
    await chooseTargetInDialog(dlgN, narrowTarget)
    await overflowCheck(SUPPORTED_MIN_WIDTH)
    await shot(`${app}-3-send-320.png`)

    await dlgN.locator('button.id-send-primary').click()
    await screen().locator('dialog.id-send-dialog').waitFor({ state: 'detached' })
    await libTitle('传输中心').waitFor()
    await cardFor(fileName2).waitFor({ state: 'visible' })
    const card2 = cardFor(fileName2)
    await card2.locator('.id-lib-tag').getByText('中心投递', { exact: true }).waitFor({ timeout: 20000 })
    await overflowCheck(SUPPORTED_MIN_WIDTH)
    await shot(`${app}-4-tracking-320.png`)

    await restoreShellSize()
    console.log(`PASS ${app}: ${trackingNote}；sendList/sendStart/sendChunk/sendSeal/control 协议与窄屏 ${SUPPORTED_MIN_WIDTH}px 通过`)
  }

  for (const app of ['mac', 'windows', 'linux', 'center']) {
    await runPlatform(app)
  }

  assert.deepEqual([...networkRequests], [], '无真实 HTTP/网络请求')
  assert.deepEqual(issues, [], '无浏览器报错、意外弹窗或下载')
  console.log('PASS 全部四端：零外部网络、零下载/弹窗、零浏览器报错')
  console.log('Screenshots saved in ' + shotDir)
} finally {
  await browser.close()
}
