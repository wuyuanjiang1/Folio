// Offline browser regression for the Linux console's four library pages using
// center/cmd/link-node/web + library-fixture.js + node-fixture.js.
// Starts its own local static server on http://127.0.0.1, uses playwright-core + Edge,
// and also runs the existing node-login.mjs suite at the end.
//
// Usage:
//   node center/tests/node-library.mjs
// Optional env:
//   PLAYWRIGHT_CORE  path to playwright-core index.mjs
//   EDGE_PATH        path to Microsoft Edge binary
//   SHOT_DIR         directory for screenshots (optional)
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zlib from 'node:zlib'

const here = path.dirname(fileURLToPath(import.meta.url))
const webRoot = path.resolve(here, '../cmd/link-node/web')
const repoRoot = path.resolve(here, '../..')
const fixturePaths = [
  path.join(here, 'library-fixture.js'),
  path.join(here, 'node-fixture.js'),
]

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    path.join(repoRoot, 'macos/desktop/ui/node_modules/playwright-core/index.mjs'),
    'playwright-core',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      const mod = await import(candidate.startsWith('/') ? pathToFileURL(candidate).href : candidate)
      return mod.default || mod
    } catch {
      // try next
    }
  }
  throw new Error('playwright-core not found; set PLAYWRIGHT_CORE')
}

function findEdge() {
  if (process.env.EDGE_PATH && fs.existsSync(process.env.EDGE_PATH)) return process.env.EDGE_PATH
  if (process.env.TEST_BROWSER && fs.existsSync(process.env.TEST_BROWSER)) return process.env.TEST_BROWSER
  const candidates = [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/opt/microsoft/msedge/microsoft-edge',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
  return candidates.find((p) => fs.existsSync(p))
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

function startServer() {
  const hits = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    hits.push(url.pathname)
    if (url.pathname.startsWith('/api/')) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unexpected real API network request' }))
      return
    }
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    const rel = url.pathname === '/' || url.pathname === '/index.html'
      ? 'index.html'
      : decodeURIComponent(url.pathname).replace(/^\/+/, '')
    const file = path.resolve(webRoot, rel)
    if (!file.startsWith(webRoot + path.sep) && file !== path.join(webRoot, 'index.html')) {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-store',
      })
      res.end(fs.readFileSync(file))
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, baseURL: `http://127.0.0.1:${server.address().port}`, hits }))
  })
}

// In-memory save picker so browser-downloads writes into window.__savedFiles instead of disk.
const savePickerStub = () => {
  window.__savedFiles = []
  window.showSaveFilePicker = async (opts) => ({
    name: opts.suggestedName,
    async createWritable() {
      const parts = []
      let pos = 0
      return {
        async write(data) {
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer())
          parts.push({ pos, bytes })
          pos += bytes.length
        },
        async seek(n) { pos = n },
        async truncate() {},
        async close() {
          const size = parts.reduce((m, p) => Math.max(m, p.pos + p.bytes.length), 0)
          const all = new Uint8Array(size)
          for (const p of parts) all.set(p.bytes, p.pos)
          window.__savedFiles.push({ name: opts.suggestedName, size, bytes: Array.from(all) })
        },
        async abort() {},
      }
    },
  })
}

// Minimal ZIP reader for entries stored by browser-downloads (supports stored + deflate).
function unzipEntries(bytes) {
  const buf = Buffer.from(bytes)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  assert.ok(eocd >= 0, 'valid ZIP EOCD record found')
  const count = buf.readUInt16LE(eocd + 10)
  let ptr = buf.readUInt32LE(eocd + 16)
  const out = []
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50, 'central directory header signature')
    const method = buf.readUInt16LE(ptr + 10)
    const compressedSize = buf.readUInt32LE(ptr + 20)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const localOffset = buf.readUInt32LE(ptr + 42)
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8')
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, 'local header signature')
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const raw = buf.subarray(dataStart, dataStart + compressedSize)
    const content = method === 0 ? Buffer.from(raw) : method === 8 ? zlib.inflateRawSync(raw) : (() => { throw new Error('unexpected method ' + method) })()
    out.push({ name, content })
    ptr += 46 + nameLen + extraLen + commentLen
  }
  return out
}

function resolveShotDir() {
  if (process.env.SHOT_DIR) {
    fs.mkdirSync(process.env.SHOT_DIR, { recursive: true })
    return process.env.SHOT_DIR
  }
  return ''
}

async function runLibraryTests() {
  const { chromium } = await loadPlaywright()
  const { server, baseURL, hits } = await startServer()
  const executablePath = findEdge()
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    channel: executablePath ? undefined : 'msedge',
  })
  const shotDir = resolveShotDir()
  const results = []
  const failures = []
  const allPageErrors = []
  const allExternal = []

  async function test(name, fn) {
    try {
      await fn()
      results.push(`PASS ${name}`)
      console.log(`PASS ${name}`)
    } catch (err) {
      const detail = String(err?.message || err).split('\n').slice(0, 5).join(' | ')
      results.push(`FAIL ${name}: ${detail}`)
      failures.push({ name, error: String(err?.stack || err) })
      console.error(`FAIL ${name}: ${detail}`)
    }
  }

  async function newSession(query = '', options = {}) {
    const context = await browser.newContext({
      colorScheme: options.colorScheme || 'light',
      viewport: options.viewport || { width: 1150, height: 850 },
      acceptDownloads: true,
    })
    await context.addInitScript({ path: fixturePaths[0] })
    await context.addInitScript({ path: fixturePaths[1] })
    await context.addInitScript(savePickerStub)
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    const externalRequests = []
    const pageErrors = []
    page.on('pageerror', (err) => { pageErrors.push(String(err)); allPageErrors.push(String(err)) })
    page.on('request', (req) => {
      const u = req.url()
      if (/^https?:/.test(u) && !u.startsWith(baseURL + '/')) {
        externalRequests.push(u)
        allExternal.push(u)
      }
    })
    await page.goto(baseURL + '/' + query)
    return { context, page, externalRequests, pageErrors }
  }

  async function doLogin(page) {
    await page.getByRole('heading', { name: '登录共享管理' }).waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const vals = [...document.querySelectorAll('input')].map((i) => i.value)
      return vals.includes('admin') && vals.includes('islet-demo')
    }, null, { timeout: 3000 }).catch(() => {})
    const user = page.getByLabel('用户名', { exact: true })
    const pass = page.locator('form input[type="password"]').first()
    if ((await user.inputValue()) !== 'admin') await user.fill('admin')
    if (!(await pass.inputValue())) await pass.fill('islet-demo')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('button', { name: '退出登录', exact: true }).waitFor({ state: 'visible' })
    await page.getByRole('group', { name: '/home/islet 本机权限' }).waitFor({ state: 'visible' })
  }

  async function goNav(page, id, title) {
    await page.locator(`.navigation [data-focus="nav-${id}"]`).click()
    await page.waitForFunction((expected) => {
      const active = document.querySelector('.nav-link[aria-current="page"]')
      return active?.getAttribute('aria-label') === expected
    }, title || ({ search: '全局搜索', saved: '我的收藏', recent: '最近访问', transfers: '传输中心', shares: '目录共享' })[id])
    await page.locator('.node-files .id-lib, .screen').first().waitFor({ state: 'visible' })
  }

  async function waitSearchIdle(page) {
    await page.waitForFunction(() => !document.querySelector('.id-lib-skeleton-row'), null, { timeout: 8000 })
  }

  async function assertNoHorizontalOverflow(page, label) {
    const info = await page.evaluate(() => {
      const docW = document.documentElement.scrollWidth
      const winW = window.innerWidth
      const outliers = [...document.querySelectorAll('main, .id-lib, .id-lib-panel, .navigation')]
        .filter((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 0 && (r.right > winW + 2 || r.left < -2)
        })
        .map((el) => `${el.tagName}.${el.className}`)
      return { docW, winW, outliers }
    })
    assert.ok(info.docW <= info.winW + 1, `${label}: document width ${info.docW} exceeds viewport ${info.winW}`)
    assert.deepEqual(info.outliers, [], `${label}: overflowing containers ${info.outliers.join(', ')}`)
  }

  async function shot(page, name) {
    if (!shotDir) return
    await page.screenshot({ path: path.join(shotDir, name) })
  }

  async function switchTheme(page, label) {
    await page.getByRole('button', { name: '切换外观' }).click()
    await page.locator('dialog.id-options').getByRole('button', { name: label, exact: true }).click()
    await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected,
      label === '深色' ? 'dark' : 'light')
  }

  // Minimal fake writable handle reuse across tests.
  function savedFiles(page) {
    return page.evaluate(() => window.__savedFiles.map((f) => ({ name: f.name, size: f.size, bytes: f.bytes })))
  }

  try {
    await test('login -> four library entries & navigation state, unauthenticated /api/library rejected', async () => {
      const { context, page, externalRequests, pageErrors } = await newSession()
      try {
        // Before login, library API must be rejected by fixture auth (and needs X-Islet-Node header).
        const unauth = await page.evaluate(async () => {
          const r = await fetch('/api/library', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'X-Islet-Node': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify({ op: 'search', q: 'Linux', offset: 0 }),
          })
          return r.status
        })
        assert.equal(unauth, 401)

        await doLogin(page)
        for (const [id, title] of [
          ['search', '全局搜索'],
          ['saved', '我的收藏'],
          ['recent', '最近访问'],
          ['transfers', '传输中心'],
        ]) {
          await goNav(page, id, title)
          await waitSearchIdle(page)
          assert.equal(await page.locator('.id-lib-title').innerText(), title)
          assert.equal(await page.locator('.navigation .nav-link[aria-current="page"]').count(), 1)
          await assertNoHorizontalOverflow(page, title)
        }
        assert.deepEqual(externalRequests, [])
        assert.deepEqual(pageErrors, [])
      } finally {
        await context.close()
      }
    })

    await test('目录共享草稿在资料库与运行状态切页后保留', async () => {
      const { context, page, externalRequests } = await newSession()
      try {
        await doLogin(page)
        const group = page.getByRole('group', { name: '/home/islet 本机权限' })
        const rwBtn = group.getByRole('button', { name: '读写', exact: true })
        await rwBtn.click()
        assert.equal(await rwBtn.getAttribute('aria-pressed'), 'true')
        await page.waitForFunction(() => {
          const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '保存更改')
          return b && !b.disabled
        })

        await goNav(page, 'search')
        await goNav(page, 'recent')
        await goNav(page, 'connection', '运行状态')
        await goNav(page, 'shares', '目录共享')
        assert.equal(await rwBtn.getAttribute('aria-pressed'), 'true', 'draft mode must survive route switches')
        assert.match(await page.locator('.footer.actions, footer.actions').innerText(), /待保存/)
        // Discard draft cleanly so later logout tests are unaffected.
        await page.getByRole('button', { name: '撤销修改', exact: true }).click()
        await page.waitForFunction(() => {
          const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '保存更改')
          return b && b.disabled
        })
        assert.deepEqual(externalRequests, [])
      } finally {
        await context.close()
      }
    })

    await test('全局搜索：关键词、类型筛选、设备筛选与分页', async () => {
      const { context, page, externalRequests } = await newSession()
      try {
        await doLogin(page)
        await goNav(page, 'search')
        await waitSearchIdle(page)
        // Home shows 5 device roots including offline 书房电脑.
        assert.equal(await page.locator('.id-lib-device-row').count(), 5)
        assert.ok(await page.locator('.id-lib-device-row.is-offline', { hasText: '书房电脑' }).count() === 1)

        const input = page.getByLabel('搜索文件名')
        await input.fill('Linux')
        await waitSearchIdle(page)
        await page.waitForFunction(() => document.querySelectorAll('[data-entry-key]').length >= 2)
        const names = await page.locator('[data-entry-key] .id-lib-name-text').allInnerTexts()
        assert.ok(names.some((n) => n.includes('Linux 使用笔记.txt')), `Linux search results: ${names.join(',')}`)

        // Type filter document vs image.
        await input.fill('说明.txt')
        await page.getByLabel('按类型筛选').selectOption('image')
        await waitSearchIdle(page)
        await page.getByText('未找到匹配项目').waitFor()
        await page.getByLabel('按类型筛选').selectOption('document')
        await page.waitForFunction(() => document.querySelectorAll('[data-entry-key]').length > 0)
        assert.ok((await page.locator('[data-entry-key]').count()) > 0)

        // Device filter narrows to Ubuntu Server (本机).
        await page.getByLabel('按类型筛选').selectOption('all')
        await page.getByLabel('按设备筛选').selectOption('dev-ubuntu')
        await page.waitForTimeout(350)
        await waitSearchIdle(page)
        const devLabels = await page.locator('[data-entry-key] .id-lib-dev-name').allInnerTexts()
        assert.ok(devLabels.length > 0 && devLabels.every((t) => t.includes('Ubuntu Server')), `device labels: ${devLabels}`)

        // Pagination on broad '.' query (165 index entries, 60 per page).
        await page.getByLabel('按设备筛选').selectOption('')
        await input.fill('.')
        await page.waitForFunction(() => document.querySelector('.id-lib-pager')?.textContent?.includes('第 1 /'))
        const firstPageKeys = await page.locator('[data-entry-key]').evaluateAll((els) => els.map((e) => e.dataset.entryKey))
        assert.equal(firstPageKeys.length, 60)
        await page.locator('.id-lib-pager').getByRole('button', { name: '下一页' }).click()
        await page.waitForFunction((prev) =>
          document.querySelector('.id-lib-pager')?.textContent?.includes('第 2 /') &&
          document.querySelectorAll('[data-entry-key]')[0]?.dataset.entryKey !== prev,
        firstPageKeys[0])
        const secondPageKeys = await page.locator('[data-entry-key]').evaluateAll((els) => els.map((e) => e.dataset.entryKey))
        assert.equal(secondPageKeys.length, 60)
        assert.notDeepEqual(firstPageKeys, secondPageKeys)
        await shot(page, 'search-page2-light-1150.png')
        assert.deepEqual(externalRequests, [])
      } finally {
        await context.close()
      }
    })

    await test('离线目录可浏览索引但禁止预览与传输', async () => {
      const { context, page, externalRequests } = await newSession()
      try {
        await doLogin(page)
        await goNav(page, 'search')
        await waitSearchIdle(page)
        await page.locator('.id-lib-device-row.is-offline', { hasText: '书房电脑' }).click()
        await page.locator('[data-entry-key]').first().waitFor()
        await page.locator('[data-entry-key] .id-lib-name-btn', { hasText: '工作盘' }).click()
        await page.getByText('离线只读索引').waitFor()
        assert.ok(await page.locator('.id-lib-breadcrumbs').innerText().then((t) => t.includes('书房电脑') && t.includes('工作盘')))

        await page.waitForFunction(() => document.querySelectorAll('.id-lib-row').length === 9)
        const rows = page.locator('.id-lib-row')
        assert.equal(await rows.count(), 9)
        assert.equal(await page.locator('.id-lib-row .id-lib-check:disabled').count(), 9)
        assert.equal(await page.locator('button[data-action="download-one"]:not([disabled])').count(), 0)

        // Opening an offline file shows offline notice and never opens preview dialog.
        await page.locator('.id-lib-row', { hasText: '说明.txt' }).first().locator('.id-lib-name-btn').click()
        await page.waitForTimeout(250)
        assert.equal(await page.locator('dialog.node-preview[open]').count(), 0)
        await shot(page, 'offline-folder-light-1150.png')
        await assertNoHorizontalOverflow(page, 'offline folder')
        assert.deepEqual(externalRequests, [])
      } finally {
        await context.close()
      }
    })

    await test('访问记录与收藏切换（含我的收藏/最近访问页联动）', async () => {
      const { context, page, externalRequests } = await newSession()
      try {
        await doLogin(page)
        await goNav(page, 'recent')
        await page.waitForSelector('[data-entry-key]')
        const beforeRecent = await page.locator('[data-entry-key] .id-lib-name-text').allInnerTexts()
        assert.ok(beforeRecent.includes('项目周报.md') || beforeRecent.length >= 3)
        // Fixture seeds 4 recent records; 说明.txt + 海岸日落.png + 旅行纪录片.mp4 (+项目周报.md if visited within page window).
        assert.ok(beforeRecent.includes('海岸日落.png'))

        await goNav(page, 'search')
        const input = page.getByLabel('搜索文件名')
        await input.fill('Linux 部署手册.md')
        await page.waitForSelector('[data-entry-key]')
        const targetRow = page.locator('.id-lib-row', { hasText: 'Linux 部署手册.md' }).first()
        await targetRow.getByRole('button', { name: '加入收藏' }).click()
        await targetRow.getByRole('button', { name: '取消收藏' }).waitFor()

        // Open the file -> visit op recorded, appears first in recent.
        await targetRow.locator('.id-lib-name-btn').click()
        await page.waitForSelector('dialog.node-preview[open] pre')
        await page.locator('dialog.node-preview [aria-label="关闭预览"]').click()
        await page.waitForSelector('dialog.node-preview', { state: 'detached' })

        await goNav(page, 'saved')
        await page.waitForSelector('[data-entry-key]')
        const savedText = await page.locator('.id-lib-panel').innerText()
        assert.ok(savedText.includes('Linux 部署手册.md') && savedText.includes('说明.txt'), `saved list: ${savedText.slice(0, 200)}`)
        await shot(page, 'saved-light-1150.png')

        // Unstar from saved list removes it there.
        const savedRow = page.locator('.id-lib-row', { hasText: 'Linux 部署手册.md' }).first()
        await savedRow.getByRole('button', { name: '取消收藏' }).click()
        await page.waitForFunction(() => ![...document.querySelectorAll('.id-lib-row')].some((r) => r.textContent.includes('Linux 部署手册.md')))

        await goNav(page, 'recent')
        await page.waitForSelector('[data-entry-key]')
        const recentNames = await page.locator('[data-entry-key] .id-lib-name-text').allInnerTexts()
        assert.equal(recentNames[0], 'Linux 部署手册.md', `most recent item first: ${recentNames.join(', ')}`)
        await shot(page, 'recent-light-1150.png')
        assert.deepEqual(externalRequests, [])
      } finally {
        await context.close()
      }
    })

    await test('文本预览：UTF-8 与 <标签> 按纯文本显示、关闭后无残留', async () => {
      const { context, page, externalRequests } = await newSession()
      try {
        await doLogin(page)
        await goNav(page, 'search')
        await page.getByLabel('搜索文件名').fill('影音库 说明.txt')
        // Search matches basename only, so use 说明.txt and pick NAS row.
        await page.getByLabel('搜索文件名').fill('说明.txt')
        await page.waitForSelector('[data-entry-key]')
        await page.locator('.id-lib-row', { hasText: '说明.txt' })
          .filter({ hasText: '家庭 NAS' })
          .first()
          .locator('.id-lib-name-btn')
          .click()
        const dlg = page.locator('dialog.node-preview[open]')
        await dlg.locator('pre').waitFor()
        const text = await dlg.locator('pre').innerText()
        assert.ok(text.includes('书匣 · 文件预览') && text.includes('<示例标签> 应当以纯文本显示。'), `preview text: ${text}`)
        assert.equal(await dlg.locator('pre script, pre .tag, pre *').count(), 0, 'tags must not be parsed as HTML')
        assert.ok((await dlg.innerText()).includes('下载到本机'))
        await shot(page, 'preview-text-light-1150.png')
        await dlg.getByRole('button', { name: '下载到本机', exact: true }).click()
        // Download from preview closes dialog and navigates to transfers page.
        await page.waitForFunction(() =>
          document.querySelector('.navigation [data-focus="nav-transfers"]')?.getAttribute('aria-current') === 'page')
        await page.waitForFunction(() => window.__savedFiles.length >= 1)
        const files = await savedFiles(page)
        assert.equal(files.length, 1)
        assert.equal(files[0].name, '说明.txt')
        assert.ok(Buffer.from(files[0].bytes).toString('utf8').includes('<示例标签> 应当以纯文本显示。'))
        assert.deepEqual(externalRequests, [])
      } finally {
        await context.close()
      }
    })

    await test('跨设备批量复制目标选择与传输中心暂停/继续/重试', async () => {
      const { context, page, externalRequests } = await newSession()
      try {
        await doLogin(page)
        await goNav(page, 'search')
        await page.getByLabel('搜索文件名').fill('说明.txt')
        await page.waitForSelector('.id-lib-check:not([disabled])')

        // Select two specific online files via aria-label (stable across re-renders).
        await page.locator('input[aria-label="选择 说明.txt"]').nth(0).check()
        const inboxCb = page.locator('input[aria-label="选择 投递说明.txt"]').first()
        if (await inboxCb.count()) await inboxCb.check()
        else await page.locator('.id-lib-check:not([disabled])').nth(1).check()
        await page.locator('.id-lib-batch-count').waitFor()
        const selectedLabel = await page.locator('.id-lib-batch-count').innerText()
        const selectedCount = Number(selectedLabel.match(/\d+/)?.[0] || 0)
        assert.ok(selectedCount >= 2 && selectedCount <= 3, `batch count: ${selectedLabel}`)

        const copyBtn = page.locator('button[data-action="batch-copy"]')
        await page.waitForFunction(() => !document.querySelector('button[data-action="batch-copy"]')?.disabled)
        await copyBtn.click()
        const picker = page.locator('dialog.id-lib-picker-dialog[open]')
        await picker.waitFor()

        // Pick a read-only directory first: 只读 tag present and no 选择此目录 button.
        await picker.locator('select[aria-label="目标设备"]').selectOption('dev-work')
        await page.waitForTimeout(350)
        const roRow = picker.locator('.id-lib-picker-row', { hasText: '项目归档' }).first()
        if (await roRow.count()) {
          assert.ok((await roRow.innerText()).includes('只读'))
        }

        // Switch to Ubuntu Server -> 共享资料 is writable.
        await picker.locator('select[aria-label="目标设备"]').selectOption('dev-ubuntu')
        await picker.locator('button[data-action="pick-folder"][data-path="共享资料"]').click()
        await picker.locator('.id-lib-picker-target').filter({ hasText: '目标：' }).waitFor()
        await shot(page, 'copy-picker-light-1150.png')
        await picker.getByRole('button', { name: '确认复制', exact: true }).click()
        await page.waitForSelector('dialog.id-lib-picker-dialog', { state: 'detached' })

        // After confirm, library switches to transfers and nav marks 传输中心.
        await page.waitForFunction(() =>
          document.querySelector('.navigation [data-focus="nav-transfers"]')?.getAttribute('aria-current') === 'page')
        await page.locator('.id-lib-chip[data-filter="cross"]').click()
        await page.waitForTimeout(300)
        const panelText = await page.locator('.id-lib-panel').innerText()
        assert.ok(panelText.includes('共享资料'), `cross copy target appears in transfers: ${panelText.slice(0, 300)}`)

        // Pause a running copy task, then resume; verify state classes update.
        const runningCard = page.locator('.id-lib-task.state-running').first()
        if (await runningCard.count()) {
          await runningCard.getByRole('button', { name: '暂停', exact: true }).click()
          await page.waitForTimeout(400)
          // Fixture pause/resume works through control op; verify at least one paused card exists.
          assert.ok((await page.locator('.id-lib-task.state-paused').count()) >= 1)
          const resumeBtn = page.locator('.id-lib-task.state-paused').first().getByRole('button', { name: '继续', exact: true })
          await resumeBtn.click()
          await page.waitForTimeout(400)
        }

        // Retry seeded failed task (归档备份.zip).
        const failedCard = page.locator('.id-lib-task.state-failed', { hasText: '归档备份.zip' }).first()
        if (await failedCard.count()) {
          await failedCard.getByRole('button', { name: '重试', exact: true }).click()
          await page.waitForTimeout(400)
        }
        await shot(page, 'transfers-cross-light-1150.png')
        assert.deepEqual(externalRequests, [])
      } finally {
        await context.close()
      }
    })

    await test('本机下载（批量 ZIP 与本机任务页签）与最小示例字节校验', async () => {
      const { context, page, externalRequests } = await newSession()
      try {
        await doLogin(page)
        await goNav(page, 'search')
        // Two tiny Linux text files -> real ZIP download to memory sink, never touches user disk.
        await page.getByLabel('搜索文件名').fill('Linux')
        await page.waitForFunction(() => document.querySelectorAll('.id-lib-check:not([disabled])').length >= 2)
        await page.locator('input[aria-label="选择 Linux 使用笔记.txt"]').check()
        await page.locator('input[aria-label="选择 Linux 部署手册.md"]').check()
        assert.equal(await page.locator('.id-lib-batch-count').innerText(), '已选 2 项')
        await page.locator('button[data-action="batch-download"]').click()
        await page.waitForFunction(() => window.__savedFiles.length >= 1, null, { timeout: 15000 })
        const files = await savedFiles(page)
        assert.ok(files[0].name.endsWith('.zip'), `batch download is zip: ${files[0].name}`)
        const entries = unzipEntries(files[0].bytes)
        const nonDir = entries.filter((e) => !e.name.endsWith('/'))
        assert.equal(nonDir.length, 2, `zip entry names: ${entries.map((e) => e.name).join(', ')}`)
        const joined = nonDir.map((e) => e.content.toString('utf8')).join('\n')
        assert.ok(joined.includes('在 link-node 中管理书匣共享'), 'ZIP contains real note content')
        assert.ok(joined.includes('# Linux 部署手册'), 'ZIP contains real manual content')

        await goNav(page, 'transfers')
        await page.locator('.id-lib-chip[data-filter="local"]').click()
        await page.waitForTimeout(300)
        const localText = await page.locator('.id-lib-panel').innerText()
        assert.ok(localText.includes('本机下载') && localText.includes('Linux'), `local transfers: ${localText.slice(0, 250)}`)
        await shot(page, 'transfers-local-light-1150.png')
        assert.deepEqual(externalRequests, [])
      } finally {
        await context.close()
      }
    })

    await test('明暗模式切换在资料库、预览和传输页生效', async () => {
      const { context, page, externalRequests } = await newSession('', { colorScheme: 'light' })
      try {
        await doLogin(page)
        await goNav(page, 'search')
        await page.getByLabel('搜索文件名').fill('Linux')
        await page.waitForSelector('[data-entry-key]')
        await switchTheme(page, '深色')
        assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark')
        const darkBg = await page.evaluate(() => getComputedStyle(document.querySelector('.id-lib')).backgroundColor)
        await shot(page, 'search-dark-1150.png')

        // Open text preview in dark mode.
        await page.locator('.id-lib-row', { hasText: 'Linux 使用笔记.txt' }).first().locator('.id-lib-name-btn').click()
        await page.locator('dialog.node-preview[open] pre').waitFor()
        await shot(page, 'preview-dark-1150.png')
        await page.locator('dialog.node-preview [aria-label="关闭预览"]').click()
        await page.waitForSelector('dialog.node-preview', { state: 'detached' })

        await goNav(page, 'transfers')
        await page.waitForTimeout(350)
        await shot(page, 'transfers-dark-1150.png')
        assert.notEqual(darkBg, 'rgba(0, 0, 0, 0)')

        await switchTheme(page, '浅色')
        assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light')
        await goNav(page, 'search')
        await page.getByLabel('搜索文件名').fill('Linux')
        await page.waitForSelector('[data-entry-key]')
        await shot(page, 'search-light-1150.png')
        assert.deepEqual(externalRequests, [])
      } finally {
        await context.close()
      }
    })

    await test('320 与 1150 宽度下各资料库页面无横向溢出且复制弹窗适配窄屏', async () => {
      for (const width of [320, 1150]) {
        const { context, page, externalRequests, pageErrors: pageErrorsLocal } = await newSession('', { viewport: { width, height: 760 } })
        try {
          await doLogin(page)
          await assertNoHorizontalOverflow(page, `shares-${width}`)
          for (const [id, title] of [
            ['search', '全局搜索'],
            ['saved', '我的收藏'],
            ['recent', '最近访问'],
            ['transfers', '传输中心'],
          ]) {
            await goNav(page, id, title)
            await page.waitForTimeout(450)
            await assertNoHorizontalOverflow(page, `${id}-${width}`)
            if (width === 320) await shot(page, `${id}-light-320.png`)
          }

          // Picker modal fits inside narrow viewport.
          await goNav(page, 'search')
          await page.getByLabel('搜索文件名').fill('Linux 使用笔记')
          await page.waitForSelector('.id-lib-row .id-lib-check:not([disabled])')
          await page.locator('.id-lib-row .id-lib-check:not([disabled])').first().check()
          await page.waitForFunction(() => !document.querySelector('button[data-action="batch-copy"]')?.disabled)
          await page.locator('button[data-action="batch-copy"]').click()
          const picker = page.locator('dialog.id-lib-picker-dialog[open]')
          await picker.waitFor()
          await page.waitForTimeout(300)
          const rect = await picker.evaluate((el) => {
            const r = el.getBoundingClientRect()
            return { left: r.left, right: r.right, width: r.width }
          })
          assert.ok(rect.left >= 0 && rect.right <= width + 1, `picker ${JSON.stringify(rect)} fits ${width}px`)
          await assertNoHorizontalOverflow(page, `picker-${width}`)
          if (width === 320) await shot(page, 'picker-light-320.png')
          await picker.getByRole('button', { name: '取消', exact: true }).click()
          await page.waitForSelector('dialog.id-lib-picker-dialog', { state: 'detached' })

          // Regression: canceling the copy picker must restore the batch copy button immediately.
          await page.waitForFunction(() => {
            const b = document.querySelector('button[data-action="batch-copy"]')
            return b && !b.disabled && b.textContent.includes('跨设备复制')
          }, null, { timeout: 5000 })
          assert.equal(await page.locator('.id-lib-copy-hint').count(), 0, 'no stuck authorization hint after cancel')

          if (width === 320) {
            // Modal dialogs block background controls, so close picker before switching theme.
            await switchTheme(page, '深色')
            await page.locator('button[data-action="batch-copy"]').click()
            await page.locator('dialog.id-lib-picker-dialog[open]').waitFor()
            await page.waitForTimeout(250)
            await shot(page, 'picker-dark-320.png')
            await page.locator('dialog.id-lib-picker-dialog').getByRole('button', { name: '取消', exact: true }).click()
            await page.waitForSelector('dialog.id-lib-picker-dialog', { state: 'detached' })
            await switchTheme(page, '浅色')
          }

          if (width === 320) {
            await switchTheme(page, '深色')
            await goNav(page, 'saved')
            await page.waitForSelector('[data-entry-key]')
            await shot(page, 'saved-dark-320.png')
            await assertNoHorizontalOverflow(page, 'saved-dark-320')
            await switchTheme(page, '浅色')
          }
          assert.deepEqual(externalRequests, [])
          assert.deepEqual(pageErrorsLocal, [])
        } finally {
          await context.close()
        }
      }
    })

    await test('会话到期（共享页、资料库页、传输页自动检测）回登录页并可重新登录', async () => {
      const { context, page, externalRequests } = await newSession()
      try {
        // A. Expire on shares page -> 刷新 button triggers 401 -> login view -> re-login.
        await doLogin(page)
        await page.evaluate(() => window.fixture.expire())
        await page.getByRole('button', { name: '刷新', exact: true }).click()
        await page.getByRole('heading', { name: '登录共享管理' }).waitFor()
        assert.deepEqual(await page.evaluate(() => window.fixture.demo && {
          tokenStored: Boolean(localStorage.getItem('token') || sessionStorage.getItem('token')),
        }), { tokenStored: false })
        await doLogin(page)

        // B. Expire on search page -> 更新索引 triggers /api/library 401 -> login view -> re-login.
        // (更新索引 button appears in search results / folder view, not on the device-home view.)
        await goNav(page, 'search')
        await page.getByLabel('搜索文件名').fill('Linux')
        await page.waitForSelector('[data-entry-key]')
        await page.getByRole('button', { name: '更新索引', exact: true }).waitFor({ state: 'visible' })
        await page.evaluate(() => window.fixture.expire())
        await page.getByRole('button', { name: '更新索引', exact: true }).click()
        await page.getByRole('heading', { name: '登录共享管理' }).waitFor()
        assert.equal(await page.locator('.node-files').count(), 0, 'library host removed after session expiry')
        await shot(page, 'session-expired-login-1150.png')
        await doLogin(page)

        // C. Expire on transfers page -> online/visibility recheck triggers session 401 -> login view.
        await goNav(page, 'transfers')
        await page.evaluate(() => {
          window.fixture.expire()
          window.dispatchEvent(new Event('online'))
        })
        await page.getByRole('heading', { name: '登录共享管理' }).waitFor()
        await doLogin(page)
        assert.deepEqual(externalRequests, [])
      } finally {
        await context.close()
      }
    })

    await test('全程零未捕获异常、零真实 /api 请求与零外部网络请求', async () => {
      const apiHits = hits.filter((p) => p.startsWith('/api/'))
      assert.deepEqual(apiHits, [], `fixture intercepted every /api call, got HTTP hits: ${apiHits.join(', ')}`)
      assert.deepEqual(allExternal, [], `no external requests: ${allExternal.join(', ')}`)
      assert.deepEqual(allPageErrors, [], `no uncaught page errors: ${allPageErrors.join(' | ')}`)
    })
  } finally {
    await browser.close()
    server.close()
  }

  if (failures.length) {
    process.exitCode = 1
    return false
  }
  return true
}

async function run() {
  const ok = await runLibraryTests()
  // Reuse existing login regression suite (guarded so its main block does not auto-run on import).
  process.env.ISLET_NODE_LIBRARY_RUN = '1'
  const loginMod = await import('./node-login.mjs')
  if (typeof loginMod.run === 'function') {
    try {
      await loginMod.run()
    } catch (err) {
      console.error('node-login suite failed:', err)
      process.exitCode = 1
    }
  }
  if (!ok) process.exitCode = 1
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  run().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
