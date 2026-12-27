// Standalone browser acceptance test for shared library view.
// Run with: node windows/tests/library-view.mjs
// Uses a local ephemeral HTTP fixture and synthetic data only; never touches real files or services.
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.resolve(__dirname, '../ui')
const BUILD_DIR = process.env.SHOT_DIR || path.resolve(__dirname, '../../build/libraryui')

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    'playwright-core',
    pathToFileURL(path.resolve(__dirname, '../../macos/desktop/ui/node_modules/playwright-core/index.mjs')).href,
  ].filter(Boolean)
  for (const spec of candidates) {
    try {
      return await import(spec)
    } catch {
      /* try next */
    }
  }
  throw new Error('playwright-core not found')
}

const HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light" data-mode="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/stylekit.css">
  <link rel="stylesheet" href="/library.css">
  <style>
    html, body { margin: 0; height: 100%; overflow: hidden; background: var(--paper); }
    #app { height: 100vh; display: flex; flex-direction: column; }
  </style>
</head>
<body>
  <div id="app"></div>
  <script type="module">
    import { mountLibrary } from '/library.js'
    import { initStyle, setStyle } from '/stylekit.js'
    window.setTheme = (m) => setStyle(m)
    initStyle()

    const now = Date.now()
    const iso = (minsAgo) => new Date(now - minsAgo * 60000).toISOString()
    const DEVICES = [
      { device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: '', dir: true, size: 0, modified: iso(30), online: true, last: iso(4), writable: true, starred: false },
      { device: 'dev-mac', name: 'MacBook Pro', label: 'Mac (本机)', path: '', dir: true, size: 0, modified: iso(60), online: true, last: iso(2), writable: true, starred: false },
      { device: 'dev-old', name: '旧台式机', label: '书房电脑', path: '', dir: true, size: 0, modified: iso(5000), online: false, last: iso(3600), writable: false, starred: false },
    ]
    const ITEMS = [
      { device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: '目录仓库', dir: true, size: 0, modified: iso(20), online: true, last: iso(4), writable: false, starred: false },
      { device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: 'docs', dir: true, size: 0, modified: iso(20), online: true, last: iso(4), writable: true, starred: true },
      { device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: 'photos', dir: true, size: 0, modified: iso(90), online: true, last: iso(4), writable: true, starred: false },
      { device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: 'readonly-share', dir: true, size: 0, modified: iso(40), online: true, last: iso(4), writable: false, starred: false },
      { device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: 'docs/设计稿 v3.pdf', dir: false, size: 2457600, modified: iso(18), online: true, last: iso(4), writable: true, starred: true, visited: iso(12) },
      { device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: 'photos/海岛日落.png', dir: false, size: 4294967, modified: iso(200), online: true, last: iso(4), writable: true, starred: false, visited: iso(65) },
      { device: 'dev-mac', name: 'Mac (本机)', label: 'Mac (本机)', path: '工作/季度总结.docx', dir: false, size: 88411, modified: iso(32), online: true, last: iso(2), writable: true, starred: true, visited: iso(5) },
      { device: 'dev-mac', name: 'Mac (本机)', label: 'Mac (本机)', path: '影视/演示视频.mp4', dir: false, size: 188743680, modified: iso(320), online: true, last: iso(2), writable: true, starred: false },
      { device: 'dev-mac', name: 'Mac (本机)', label: 'Mac (本机)', path: '备份/归档.zip', dir: false, size: 73400320, modified: iso(900), online: true, last: iso(2), writable: false, starred: false },
      { device: 'dev-old', name: '书房电脑', label: '书房电脑', path: '旧资料', dir: true, size: 0, modified: iso(6000), online: false, last: iso(3600), writable: false, starred: false },
      { device: 'dev-old', name: '书房电脑', label: '书房电脑', path: '旧资料/老照片归档.zip', dir: false, size: 52428800, modified: iso(6000), online: false, last: iso(3600), writable: false, starred: false },
    ]
    for (let i = 0; i < 125; i++) {
      ITEMS.push({
        device: i % 2 ? 'dev-nas' : 'dev-mac', name: i % 2 ? '家庭 NAS' : 'Mac (本机)',
        label: i % 2 ? '家庭 NAS' : 'Mac (本机)',
        path: 'bulk/report-' + String(i).padStart(3, '0') + '.txt',
        dir: false, size: 1200 + i * 13, modified: iso(300 + i), online: true, last: iso(4), writable: true, starred: false,
      })
    }
    const childrenMap = {
      '': {
        'dev-nas': ITEMS.filter((x) => x.device === 'dev-nas' && !x.path.includes('/')),
        'dev-mac': [
          { device: 'dev-mac', name: 'Mac (本机)', label: 'Mac (本机)', path: '工作', dir: true, size: 0, modified: iso(20), online: true, last: iso(2), writable: true, starred: false },
          { device: 'dev-mac', name: 'Mac (本机)', label: 'Mac (本机)', path: '影视', dir: true, size: 0, modified: iso(20), online: true, last: iso(2), writable: false, starred: false },
          { device: 'dev-mac', name: 'Mac (本机)', label: 'Mac (本机)', path: '备份', dir: true, size: 0, modified: iso(20), online: true, last: iso(2), writable: true, starred: false },
        ],
        'dev-old': ITEMS.filter((x) => x.device === 'dev-old' && !x.path.includes('/')),
      },
      'docs': {
        'dev-nas': ITEMS.filter((x) => x.path.startsWith('docs/') && !x.path.slice(5).includes('/')),
      },
      'readonly-share': {
        'dev-nas': [
          { device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: 'readonly-share/内层可写', dir: true, size: 0, modified: iso(40), online: true, last: iso(4), writable: true, starred: false },
          { device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: 'readonly-share/说明.txt', dir: false, size: 4096, modified: iso(40), online: true, last: iso(4), writable: false, starred: false },
        ],
      },
      '影视': {
        'dev-mac': [
          { device: 'dev-mac', name: 'Mac (本机)', label: 'Mac (本机)', path: '影视/成片', dir: true, size: 0, modified: iso(40), online: true, last: iso(2), writable: true, starred: false },
        ],
      },
    }

    for (let i = 0; i < 130; i++) {
      ITEMS.push({
        device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS',
        path: '目录仓库/folder-' + String(i + 1).padStart(3, '0'),
        dir: true, size: 0, modified: iso(10), online: true, last: iso(1),
        writable: i === 60, // only the 61st folder is writable, plus none others (strict)
      })
    }
    let tasks = [
      { id: 't-cross-1', name: '设计稿 v3.pdf', source: '家庭 NAS / docs', target: 'Mac (本机) / 工作', state: 'running', bytes: 1258291, total: 2457600, speed: 1048576, message: '', created: iso(1), files: 1, completed: 0 },
      { id: 't-cross-2', name: '老照片归档.zip', source: '书房电脑', target: '家庭 NAS', state: 'failed', bytes: 0, total: 52428800, speed: 0, message: '源设备离线，连接超时', created: iso(20), files: 1, completed: 0 },
      { id: 't-cross-3', name: '归档.zip', source: 'Mac (本机)', target: '家庭 NAS / backups', state: 'done', bytes: 73400320, total: 73400320, speed: 0, message: '', created: iso(50) },
    ]
    let localTasksList = [
      { id: 'l-1', name: '海岛日落.png', source: '家庭 NAS / photos', target: '下载', state: 'paused', bytes: 2147483, total: 4294967, speed: 0, message: '', created: iso(2) },
    ]

    const logs = []
    let failOps = []
    let searchDelayMs = 0
    window.__logs = logs
    window.__failOps = failOps
    window.__setSearchDelay = (ms) => { searchDelayMs = ms }

    window.__opts = {
      call: async (req) => {
        logs.push(JSON.parse(JSON.stringify(req)))
        if (failOps.includes(req.op)) {
          failOps.splice(failOps.indexOf(req.op), 1)
          throw new Error('模拟接口暂时不可用')
        }
        if (searchDelayMs && req.op === 'search') await new Promise((r) => setTimeout(r, searchDelayMs))
        if (window.__forceNoTransfer && (req.op === 'search' || req.op === 'list' || req.op === 'saved' || req.op === 'recent')) {
          return { items: [], total: 0, devices: DEVICES, canTransfer: false }
        }
        if (req.op === 'search') {
          const q = (req.q || '').toLowerCase()
          if (!q && req.type === 'all' && !req.device) {
            return { items: [], total: 0, devices: DEVICES, scanning: false, partial: false, canTransfer: true }
          }
          let matched = ITEMS.filter((e) => {
            if (q && !(e.path.split('/').pop() || e.name).toLowerCase().includes(q)) return false
            if (req.device && e.device !== req.device) return false
            if (req.type === 'folder' && !e.dir) return false
            if (req.type === 'document' && (e.dir || !/\\.(pdf|docx|txt)$/.test(e.path))) return false
            if (req.type === 'image' && (e.dir || !/\\.(png|jpg)$/.test(e.path))) return false
            return true
          })
          const total = matched.length
          return { items: matched.slice(req.offset || 0, (req.offset || 0) + 60), total, devices: DEVICES, scanning: false, partial: false, canTransfer: true }
        }
        if (req.op === 'list') {
          let src = (childrenMap[req.path] && childrenMap[req.path][req.device])
          if (!req.device && !req.path) {
            src = DEVICES
          } else if (!src) {
            const prefix = req.path ? req.path + '/' : ''
            src = ITEMS.filter((x) => x.device === req.device && x.path.startsWith(prefix) && x.path.slice(prefix.length).length > 0 && !x.path.slice(prefix.length).includes('/'))
            // Allow testing picker pagination on path 'many-folders' with 135 folders
            if (req.path === 'many-folders') {
              src = Array.from({ length: 135 }, (_, idx) => ({
                device: req.device, name: req.device, label: req.device,
                path: 'many-folders/子目录' + String(idx + 1).padStart(3, '0'),
                dir: true, size: 0, modified: iso(10), online: true, last: iso(1), writable: idx === 60 || idx < 5,
              }))
            }
          }
          return { items: src.slice(req.offset || 0, (req.offset || 0) + 60), total: src.length, devices: DEVICES, scanning: false, partial: false, canTransfer: true }
        }
        if (req.op === 'saved') {
          const s = ITEMS.filter((x) => x.starred)
          return { items: s.slice(req.offset || 0, (req.offset || 0) + 60), total: s.length, devices: DEVICES, canTransfer: true }
        }
        if (req.op === 'recent') {
          const s = ITEMS.filter((x) => x.visited)
          return { items: s.slice(req.offset || 0, (req.offset || 0) + 60), total: s.length, devices: DEVICES, canTransfer: true }
        }
        if (req.op === 'star') {
          const hit = ITEMS.find((x) => x.device === req.device && x.path === req.path)
          if (hit) hit.starred = req.enabled
          return { ok: true }
        }
        if (req.op === 'clearRecent') {
          for (const x of ITEMS) delete x.visited
          return { ok: true }
        }
        if (req.op === 'visit') return { ok: true }
        if (req.op === 'index') return { ok: true }
        if (req.op === 'describe') {
          const hit = ITEMS.find((x) => x.device === req.device && x.path === req.path)
          if (hit) return { item: hit, canTransfer: true }
          const root = DEVICES.find((d) => d.device === req.device && req.path === '')
          if (root) return { item: root, canTransfer: true }
          if (req.path.startsWith('many-folders/子目录')) {
            const idx = Number(req.path.slice(-3)) - 1
            return { item: { device: req.device, label: root?.label, path: req.path, dir: true, online: true, writable: idx === 60 || idx < 5 }, canTransfer: true }
          }
          return { item: { device: req.device, label: root?.label, path: req.path, dir: true, online: true, writable: req.path !== 'readonly-share' && req.path !== '只读空目录' }, canTransfer: true }
        }
        if (req.op === 'copy') {
          const t = { id: 'copy-' + Date.now(), name: req.items.length + ' 项批量复制', source: '所选来源', target: req.to + ' / ' + req.target, state: 'queued', bytes: 0, total: 1024 * 1024, speed: 0, message: '', created: new Date().toISOString() }
          tasks.unshift(t)
          return { tasks: [t] }
        }
        if (req.op === 'tasks') return { tasks: tasks.map((t) => ({ ...t })) }
        if (req.op === 'control') {
          const t = tasks.find((x) => x.id === req.id)
          if (t) {
            if (req.action === 'pause') t.state = 'paused'
            if (req.action === 'resume' || req.action === 'retry') t.state = 'running'
            if (req.action === 'cancel') t.state = 'canceled'
            if (req.action === 'dismiss') tasks = tasks.filter((x) => x.id !== req.id)
          }
          return { ok: true }
        }
        return { ok: true }
      },
      local: async (req) => {
        logs.push({ local: true, ...req })
        if (req.op === 'control') {
          const t = localTasksList.find((x) => x.id === req.id)
          if (t) {
            if (req.action === 'pause') t.state = 'paused'
            if (req.action === 'resume') t.state = 'running'
            if (req.action === 'cancel') t.state = 'canceled'
            if (req.action === 'dismiss') localTasksList = localTasksList.filter((x) => x.id !== req.id)
          }
          return { ok: true }
        }
        return { tasks: localTasksList.map((t) => ({ ...t })) }
      },
      open: (entry) => { window.__lastOpened = entry },
      reveal: (entry) => { window.__lastRevealed = entry },
      download: async (entries) => { window.__lastDownload = entries; return true },
    }

    window.__mount = (extra = {}) => {
      if (window.__cleanup) window.__cleanup()
      window.__cleanup = mountLibrary(document.getElementById('app'), { ...window.__opts, ...extra })
      return true
    }
    window.__cleanupAll = () => { if (window.__cleanup) window.__cleanup(); window.__cleanup = null }
    window.__mount({ tab: 'search' })
  </script>
</body>
</html>`

function startServer() {
  const mime = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8' }
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(HTML)
        return
      }
      if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return }
      const name = path.basename(url.pathname)
      if (['stylekit.css', 'stylekit.js', 'library.js', 'library.css'].includes(name)) {
        const body = await readFile(path.join(UI_DIR, name))
        res.writeHead(200, { 'content-type': mime[path.extname(name)] || 'application/octet-stream' })
        res.end(body)
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

const assert = (cond, msg) => {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`)
}

async function main() {
  const { chromium } = await loadPlaywright()
  const { server, port } = await startServer()
  await mkdir(BUILD_DIR, { recursive: true })
  const execPath = process.env.TEST_BROWSER || process.env.EDGE_PATH || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  const browser = await chromium.launch({ executablePath: execPath, headless: true })
  const errors = []
  try {
    const context = await browser.newContext({ viewport: { width: 1180, height: 780 }, deviceScaleFactor: 2 })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(String(e)))
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib .id-lib-device-row')

    // 1. Default landing: all device indexes via list (no empty search), incl offline + last index time
    assert(await page.locator('.id-lib-device-row').count() === 3, '3 device index rows expected')
    const initOps = await page.evaluate(() => window.__logs.map((l) => l.op + ':' + (l.q ?? '')))
    assert(!initOps.some((x) => x.startsWith('search:')), `initial load must not call search with empty q: ${initOps}`)
    assert(!initOps.some((x) => x.startsWith('index:')), 'opening search must not scan devices')
    const manual = page.locator('[data-action="refresh-index"]')
    assert((await manual.getAttribute('title')).includes('所有设备'), 'manual refresh explains its scope')
    await manual.click()
    await page.waitForFunction(() => window.__logs.some(l => l.op === 'index' && !l.device))
    await page.waitForTimeout(700)
    assert(await page.evaluate(() => window.__logs.filter(l => l.op === 'index').length) === 1, 'one click starts one scan')
    const offlineText = await page.locator('.id-lib-device-row[data-device-id="dev-old"]').innerText()
    assert(offlineText.includes('离线') && offlineText.includes('上次索引'), 'offline device shows status and last index time')
    await page.screenshot({ path: path.join(BUILD_DIR, 'light.png') })
    // Also capture a search results view in light mode for richer review
    await page.fill('.id-lib-search-input', '设计')
    await page.press('.id-lib-search-input', 'Enter')
    await page.waitForSelector('.id-lib-row')
    await page.screenshot({ path: path.join(BUILD_DIR, 'search-light.png') })
    await page.evaluate(() => { document.querySelector('.id-lib-search-input').value = ''; })
    await page.press('.id-lib-search-input', 'Enter')
    await page.waitForSelector('.id-lib-device-row')

    // 2. Click into index folder & back
    await page.click('.id-lib-device-row[data-device-id="dev-nas"]')
    await page.waitForSelector('.id-lib-row')
    assert(await page.locator('.id-lib-row').count() >= 3, 'folder list populated')
    assert((await manual.getAttribute('title')).includes('这台设备'), 'folder view refreshes just one device')
    await manual.click()
    await page.waitForFunction(() => window.__logs.some(l => l.op === 'index' && l.device === 'dev-nas'))
    await page.waitForTimeout(700)
    // offline folder browsing
    await page.click('.id-lib-crumb:has-text("全部设备")')
    await page.waitForSelector('.id-lib-device-row')
    await page.click('.id-lib-device-row[data-device-id="dev-old"]')
    await page.waitForSelector('.id-lib-row')
    assert(await manual.isDisabled(), 'offline retains cache without an automatic scan')
    assert(await page.locator('.id-lib-banner, .id-lib-pill:has-text("离线只读索引")').count() >= 1, 'offline readonly notice')
    await page.locator('.id-lib-row .id-lib-name-btn').first().click()
    await page.waitForSelector('.id-lib-row [data-action="download-one"], .id-lib-row')
    await page.waitForFunction(() => document.querySelector('.id-lib-panel')?.getAttribute('aria-busy') === 'false')
    await page.waitForFunction(() => document.querySelectorAll('.id-lib-row').length > 0 && document.querySelector('.id-lib-name-text')?.textContent.includes('老照片'))
    const offlineFile = page.locator('.id-lib-row').nth(0)
    await offlineFile.locator('.id-lib-name-btn').click()
    await page.waitForTimeout(100)
    assert(await page.evaluate(() => !window.__lastOpened), 'offline file open forbidden')
    assert(await offlineFile.locator('input[type=checkbox]').isDisabled(), 'offline checkbox disabled')
    assert(await offlineFile.locator('.id-lib-row-dl').isDisabled(), 'offline download disabled')

    const searchNow = async (text, extra = {}) => {
      await page.evaluate(({ t, x }) => {
        const i = document.querySelector('.id-lib-search-input')
        i.value = t
        i.dispatchEvent(new Event('input', { bubbles: true }))
      }, { t: text, x: extra })
      if (extra.enter !== false) {
        await page.press('.id-lib-search-input', 'Enter')
      }
      await page.waitForTimeout(120)
      await page.waitForFunction(() => document.querySelector('.id-lib-panel')?.getAttribute('aria-busy') === 'false')
    }
    // 3. Search debounce + filters + pagination + XSS-safe rendering
    await page.click('.id-lib-crumb:has-text("全部设备")')
    await page.waitForSelector('.id-lib-device-row')
    await page.evaluate(() => { window.__logs.length = 0 })
    await page.click('.id-lib-search-input')
    await page.keyboard.type('report', { delay: 30 })
    await page.waitForTimeout(450)
    const searchCalls = await page.evaluate(() => window.__logs.filter((l) => l.op === 'search').map((l) => l.q))
    assert(searchCalls.length === 1 && searchCalls[0] === 'report', `debounce expected 1 search call, got ${JSON.stringify(searchCalls)}`)
    assert(await page.locator('.id-lib-row').count() === 60, 'page size 60 rows')
    await page.click('[data-action="page-next"]')
    await page.waitForTimeout(200)
    assert(await page.evaluate(() => window.__logs.filter((l) => l.op === 'search').some((l) => l.offset === 60)), 'page-next sends offset=60')
    // filter type image
    await page.selectOption('.id-lib-type-select', 'image')
    await searchNow('')
    assert(await page.locator('.id-lib-row').count() === 1, 'image filter yields 1 image row (海岛日落.png)')
    await page.selectOption('.id-lib-type-select', 'all')
    await page.selectOption('.id-lib-device-select', 'dev-old')
    await page.evaluate(() => { const i = document.querySelector('.id-lib-search-input'); i.value = ''; })
    await page.keyboard.press('Enter')
    await page.waitForTimeout(200)
    // XSS string check
    await page.fill('.id-lib-search-input', '<img src=x onerror=window.__xss=1>')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(200)
    assert(await page.evaluate(() => !window.__xss && document.querySelectorAll('.id-lib img[src=x]').length === 0), 'no HTML injection')

    // 4. Star / saved tab
    await searchNow('', {})
    await page.selectOption('.id-lib-device-select', '')
    await page.waitForTimeout(150)
    await searchNow('季度')
    await page.locator('.id-lib-row [data-action="star"]').first().click()
    await page.waitForTimeout(100)
    await page.click('[data-tab-target="saved"]')
    await page.waitForTimeout(200)
    assert(await page.locator('.id-lib-row').count() >= 2, 'saved tab lists starred items')

    // 5. Recent tab clear history
    await page.click('[data-tab-target="recent"]')
    await page.waitForSelector('.id-lib-row')
    await page.click('[data-action="clear-recent"]')
    await page.waitForSelector('dialog.id-lib-dialog[open]')
    await page.click('dialog.id-lib-dialog button:has-text("取消")')
    await page.waitForTimeout(100)
    assert(await page.locator('dialog.id-lib-dialog[open]').count() === 0, 'cancel closes confirm modal')
    await page.click('[data-action="clear-recent"]')
    await page.click('dialog.id-lib-dialog button:has-text("清空")')
    await page.waitForTimeout(200)
    assert(await page.locator('.id-lib-state-title').innerText() === '暂无最近访问记录', 'recent cleared')

    // 6. Multi-select + copy picker (drill, writable-only, failure retry, copy op payload)
    await page.click('[data-tab-target="search"]')
    await searchNow('设计稿')
    await page.locator('.id-lib-row input[type=checkbox]').first().check()
    await searchNow('海岛')
    await page.locator('.id-lib-row input[type=checkbox]').first().check()
    await page.fill('.id-lib-search-input', '工作')
    // Check a folder from Mac via search q=''
    await page.selectOption('.id-lib-type-select', 'folder')
    await searchNow('readonly')
    await page.locator('.id-lib-row input[type=checkbox]').first().check()
    assert(await page.locator('.id-lib-batch-count').innerText() === '已选 3 项', '3 items selected across searches')
    await page.click('[data-action="batch-copy"]')
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] .id-lib-picker-row')
    // Drill readonly-share -> inner writable folder
    await page.click('.id-lib-picker-crumb:has-text("Mac")', { timeout: 1500 }).catch(() => {})
    // Switch device to 家庭 NAS via picker select
    await page.selectOption('.id-lib-picker-device', 'dev-mac')
    await page.waitForSelector('.id-lib-picker-row[data-picker-path="影视"]')
    // 影视 itself is read-only -> no choose-target button; drill into it to find writable 成片
    const roRow = page.locator('.id-lib-picker-row[data-picker-path="影视"]')
    assert(await roRow.locator('[data-action="pick-folder"]').count() === 0, 'read-only folder has no choose-target button')
    await roRow.locator('.id-lib-picker-drill').click()
    await page.waitForSelector('.id-lib-picker-row[data-picker-path="影视/成片"]')
    await page.click('.id-lib-picker-row[data-picker-path="影视/成片"] [data-action="pick-folder"]')
    assert(await page.locator('.id-lib-picker-target.has-target').count() === 1, 'target selected')

    // Inject failure once on copy -> verify error + retry preserves target
    await page.evaluate(() => window.__failOps.push('copy'))
    await page.click('[data-action="confirm-copy"]')
    await page.waitForSelector('.id-lib-picker-status:not([hidden])')
    assert(await page.locator('dialog.id-lib-picker-dialog[open]').count() === 1, 'dialog stays open on failure')
    await page.click('[data-action="confirm-copy"]')
    await page.waitForSelector('[data-tab-target="transfers"].is-active')
    const copyLog = await page.evaluate(() => window.__logs.filter((l) => l.op === 'copy'))
    assert(copyLog.length === 2, 'copy attempted twice (fail + retry)')
    assert(copyLog[1].to === 'dev-mac' && copyLog[1].target === '影视/成片', `copy to/target correct: ${JSON.stringify(copyLog[1])}`)
    for (const it of copyLog[1].items) {
      assert(Object.keys(it).sort().join(',') === 'device,path', 'copy items contain only device and path')
    }
    assert(await page.evaluate(() => !document.querySelector('dialog[open]')), 'picker closed after success')

    // 7. Transfers merge cross + local, real progress & controls
    await page.waitForSelector('.id-lib-task')
    const taskCount = await page.locator('.id-lib-task').count()
    assert(taskCount >= 5, `merged tasks expected >=5 got ${taskCount}`)
    const crossCard = page.locator('.id-lib-task[data-task-id="t-cross-1"]')
    assert((await crossCard.innerText()).includes('跨设备') && (await crossCard.innerText()).includes('MB/s'), 'cross task shows speed')
    await crossCard.locator('button:has-text("暂停")').click()
    await page.waitForTimeout(200)
    assert((await crossCard.getAttribute('class')).includes('state-paused'), 'pause works')
    const localCard = page.locator('.id-lib-task[data-task-id="l-1"]')
    assert((await localCard.innerText()).includes('本机下载'), 'local task labeled')
    await localCard.locator('button:has-text("继续")').click()
    await page.waitForTimeout(200)
    assert(await page.evaluate(() => window.__logs.some((l) => l.local && l.op === 'control' && l.action === 'resume')), 'local resume routed via opts.local')

    // A local upload can switch routes or enter the final handoff without
    // changing its byte count. The controls must follow that transition.
    await page.evaluate(() => {
      window.__priorLocal = window.__opts.local
      window.__sending = { id:'send-local-1', name:'local.txt', delivery:true, persistent:true, route:'lan',
        state:'running', source:'本机', target:'NAS', bytes:20, total:20, created:new Date().toISOString() }
      window.__opts.local = async () => ({tasks:[{...window.__sending}]})
      window.__mount({tab:'transfers'})
    })
    const outgoing=page.locator('.id-lib-task[data-task-id="send-local-1"]')
    await outgoing.getByText(/局域网直传/).waitFor()
    assert((await outgoing.innerText()).includes('重启后可恢复'), 'snapshot is persistent')
    assert(await outgoing.getByRole('button',{name:'取消'}).count()===1, 'upload is initially cancelable')
    await page.evaluate(() => { window.__sending.frozen=true })
    await page.click('[data-action="tasks-refresh"]')
    await outgoing.getByText(/正在提交/).waitFor()
    assert(await outgoing.locator('button').count()===0,'final handoff cannot show pause or cancel')
    // Peer status can lag behind the finalization flag by one poll.
    for (const state of ['paused', 'failed']) {
      await page.evaluate(s => { window.__sending.state = s }, state)
      await page.click('[data-action="tasks-refresh"]')
      await outgoing.getByText(/正在提交/).waitFor()
      assert(await outgoing.locator('button').count() === 0, 'frozen tasks cannot be resumed, retried or dismissed')
    }
    await page.evaluate(() => { Object.assign(window.__sending,{frozen:false,reselect:true,state:'failed',message:'请重新选择文件'}) })
    await page.click('[data-action="tasks-refresh"]')
    await outgoing.getByText('请重新选择文件').waitFor()
    assert(await outgoing.getByRole('button',{name:'重试'}).count()===0,'revoked uploads cannot be retried')
    assert(await outgoing.getByRole('button',{name:'移除'}).count()===1,'revoked uploads can be removed')
    assert(!(await outgoing.innerText()).includes('重启后可恢复'), 'no misleading persistence status')
    await page.evaluate(() => {window.__opts.local=window.__priorLocal})

    // 8. opts.folder / opts.query / opts.selection entry points
    await page.evaluate(() => window.__mount({ folder: { device: 'dev-nas', path: 'docs' } }))
    await page.waitForSelector('.id-lib-breadcrumbs:not([hidden]) .id-lib-crumb.is-current')
    assert(await page.locator('.id-lib-breadcrumbs .id-lib-crumb.is-current').innerText() === 'docs', 'opts.folder opens index directory')

    await page.evaluate(() => window.__mount({ query: '季度' }))
    await page.waitForFunction(() => document.querySelector('.id-lib-search-input').value === '季度')
    await page.waitForSelector('.id-lib-row')
    assert((await page.locator('.id-lib-name-text').first().innerText()).includes('季度'), 'opts.query searches')

    await page.evaluate(() => window.__mount({ selection: [{ device: 'dev-nas', path: 'docs/设计稿 v3.pdf', name: '设计稿 v3.pdf', dir: false, online: true }] }))
    await page.waitForSelector('dialog.id-lib-picker-dialog[open]')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(100)
    assert(await page.locator('dialog[open]').count() === 0, 'Escape closes picker and restores focus')

    // 9. Failure retry on list/search
    await page.evaluate(() => { window.__failOps.push('saved'); window.__mount({ tab: 'saved' }) })
    await page.waitForSelector('[data-action="retry-view"]')
    await page.click('[data-action="retry-view"]')
    await page.waitForSelector('.id-lib-row')
    assert(await page.locator('.id-lib-row').count() > 0, 'retry recovers failed view')

    // 9b. Regression issue #1: failed search/list must clear misleading old rows,
    // selected items and result count, and recover via retry.
    await page.evaluate(() => {
      window.__searchFailOnce = false
      const orig = window.__opts.call
      window.__orig9b = orig
      window.__opts.call = async (req) => {
        if (window.__searchFailOnce && req.op === 'search') {
          window.__searchFailOnce = false
          throw new Error('索引服务暂时断开')
        }
        return orig(req)
      }
    })
    await page.evaluate(() => window.__mount({ tab: 'search', query: '设计稿' }))
    await page.waitForSelector('.id-lib-row')
    await page.locator('.id-lib-row input[type=checkbox]').first().check()
    assert(await page.locator('.id-lib-batch-count').innerText() === '已选 1 项', 'precondition: 1 selected before failed search')
    await page.evaluate(() => { window.__searchFailOnce = true })
    await page.fill('.id-lib-search-input', '季度')
    await page.press('.id-lib-search-input', 'Enter')
    await page.waitForSelector('[data-state="load-error"]')
    assert(await page.locator('.id-lib-row').count() === 0, 'failed search must not keep stale rows')
    assert(await page.locator('.id-lib-batch:not([hidden])').count() === 0, 'failed search must clear selection batch bar')
    assert(!(await page.locator('.id-lib-subtitle').innerText()).includes('项结果'), 'failed search subtitle must not show stale count')
    assert((await page.locator('[data-state="load-error"]').innerText()).includes('索引服务暂时断开'), 'error message shown in panel')
    await page.click('[data-action="retry-view"]')
    await page.waitForSelector('.id-lib-row')
    assert((await page.locator('.id-lib-name-text').first().innerText()).includes('季度'), 'search retry loads the new query results')
    await page.evaluate(() => { window.__opts.call = window.__orig9b })

    // Folder list failure also clears rows and selection instead of showing them under a new crumb
    await page.evaluate(() => {
      const base = window.__opts.call
      window.__baseListCall = base
      window.__opts.call = async (req) => {
        if (req.op === 'list' && window.__failListPath !== null && req.path === window.__failListPath) {
          throw new Error('目录读取超时')
        }
        return base(req)
      }
      window.__failListPath = null
    })
    await page.evaluate(() => window.__mount({ tab: 'search', folder: { device: 'dev-nas', path: '' } }))
    await page.waitForSelector('.id-lib-row')
    await page.locator('.id-lib-row input[type=checkbox]').first().check()
    await page.evaluate(() => { window.__failListPath = 'docs' })
    await page.locator('.id-lib-row .id-lib-name-btn').filter({ hasText: 'docs' }).first().click()
    await page.waitForSelector('[data-state="load-error"]')
    assert(await page.locator('.id-lib-row').count() === 0 && await page.locator('.id-lib-batch:not([hidden])').count() === 0, 'failed folder navigation clears stale root rows and selection')
    await page.evaluate(() => { window.__failListPath = null })
    await page.click('[data-action="retry-view"]')
    await page.waitForSelector('.id-lib-row')
    await page.evaluate(() => { window.__opts.call = window.__baseListCall })

    // 9c. Regression issue #2: non-revocation permission/path errors keep picker, target and selection;
    // only confirmed canTransfer:false closes picker as revoked.
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib-device-row')
    const copyFailSel = [{ device: 'dev-nas', path: 'docs/设计稿 v3.pdf', name: '家庭 NAS', label: '家庭 NAS', dir: false, size: 1024, online: true, writable: true, starred: false }]
    await page.evaluate(() => {
      window.__copyFailMode = 'dir-perm'
      const base = window.__opts.call
      window.__restoreCall = base
      window.__opts.call = async (req) => {
        if (req.op === 'copy') {
          if (window.__copyFailMode === 'dir-perm') throw new Error('没有写入目标或复制权限，或设备为只读')
          if (window.__copyFailMode === 'revoked') throw new Error('请在中心的设备管理中单独开启客户端跨设备复制授权')
        }
        if (window.__copyFailMode === 'revoked' && req.op === 'describe') {
          return { item: { device: req.device, path: req.path, dir: true, online: true, writable: true }, canTransfer: false }
        }
        return base(req)
      }
    })
    await page.evaluate((sel) => window.__mount({ tab: 'search', query: '设计稿', selection: sel }), copyFailSel)
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] [data-action="pick-folder"]')
    await page.locator('dialog [data-action="pick-folder"]').first().click()
    await page.click('[data-action="confirm-copy"]')
    await page.waitForSelector('.id-lib-picker-status:not([hidden])')
    await page.waitForFunction(() => !document.querySelector('[data-action="confirm-copy"]')?.disabled)
    assert(await page.locator('dialog.id-lib-picker-dialog[open]').count() === 1, 'directory permission error must NOT close picker')
    assert(await page.locator('.id-lib-picker-target.has-target').count() === 1, 'target directory kept on non-auth error')
    assert(!(await page.locator('.id-lib-banner').innerText()).includes('权限已关闭') && !(await page.locator('.id-lib-banner').innerText()).includes('已被收回'), 'no false revocation banner')
    // Real revocation confirmed via describe -> closes picker and updates canTransfer
    await page.evaluate(() => { window.__copyFailMode = 'revoked' })
    await page.click('[data-action="confirm-copy"]')
    await page.waitForFunction(() => document.querySelectorAll('dialog[open]').length === 0)
    assert((await page.locator('.id-lib-banner:not([hidden])').innerText()).includes('复制权限'), 'confirmed revocation shows revocation banner')
    await page.evaluate(() => {
      window.__copyFailMode = ''
      window.__opts.call = window.__restoreCall
    })

    // 9d. Regression issue #4: star buttons prevent concurrent duplicate requests and reconcile on failure.
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib-device-row')
    await page.evaluate(() => window.__mount({ query: '海岛日落' }))
    await page.evaluate(() => {
      window.__starDeferred = []
      window.__starCalls = 0
      const base = window.__opts.call
      window.__starBaseCall = base
      window.__opts.call = (req) => {
        if (req.op === 'star') {
          window.__starCalls += 1
          if (window.__starPersistAndFail) {
            return Promise.resolve(base(req)).then(() => { throw new Error('网络超时但服务端已执行') })
          }
          return new Promise((resolve) => window.__starDeferred.push(resolve))
        }
        return base(req)
      }
      window.__mount({ query: '海岛日落' })
    })
    await page.waitForSelector('[data-action="star"]:not([disabled])')
    await page.waitForFunction(() => document.querySelector('[data-action="star"]')?.getAttribute('aria-pressed') === 'false')
    await page.locator('[data-action="star"]').click()
    await page.waitForTimeout(50)
    assert(await page.locator('[data-action="star"]').isDisabled(), 'star button disabled while star request in flight')
    // Force a second programmatic click attempt while pending -> ignored by guard
    await page.evaluate(() => { document.querySelector('[data-action="star"]').click() })
    assert(await page.evaluate(() => window.__starCalls) === 1, 'no concurrent duplicate star request sent')
    await page.evaluate(() => { window.__starDeferred.shift()({ ok: true }) })
    await page.waitForFunction(() => !document.querySelector('[data-action="star"]')?.disabled)
    assert(await page.locator('[data-action="star"]').getAttribute('aria-pressed') === 'true', 'star becomes starred after success')

    // Ambiguous failure where server actually applied the star but response rejects: UI reconciles with server truth
    await page.evaluate(() => { window.__starPersistAndFail = true })
    await page.locator('[data-action="star"]').click() // currently starred -> unstar attempted, server persists unstar or errors
    await page.waitForFunction(() => document.querySelector('.id-lib-banner:not([hidden])')?.textContent.includes('收藏操作失败'))
    const reconciled = await page.evaluate(async () => {
      const saved = await window.__starBaseCall({ op: 'saved', offset: 0 })
      const onServer = saved.items.some((x) => x.path === 'photos/海岛日落.png')
      return { onServer, ui: document.querySelector('[data-action="star"]').getAttribute('aria-pressed') === 'true', banner: document.querySelector('.id-lib-banner')?.textContent }
    })
    assert(reconciled.ui === reconciled.onServer, `star UI reconciles with server truth after failure: ${JSON.stringify(reconciled)}`)

    // 9e. Regression issue #3: local task polling failure surfaces stale/non-realtime notice and recovers.
    await page.evaluate(() => {
      window.__failLocalTasks = false
      window.__origLocal = window.__opts.local
      window.__opts.local = async (req) => {
        if (req.op === 'tasks' && window.__failLocalTasks) throw new Error('本机下载服务已断开')
        return window.__origLocal(req)
      }
    })
    await page.evaluate(() => window.__mount({ tab: 'transfers' }))
    await page.waitForSelector('.id-lib-task[data-task-id="l-1"]')
    await page.evaluate(() => { window.__failLocalTasks = true })
    await page.click('[data-action="tasks-refresh"]')
    await page.waitForSelector('.id-lib-inline-warn[data-kind="local"]')
    const localWarnText = await page.locator('.id-lib-inline-warn[data-kind="local"]').innerText()
    assert(localWarnText.includes('本机下载服务已断开') && localWarnText.includes('非实时'), `local failure notice shown: ${localWarnText}`)
    const localCardStale = page.locator('.id-lib-task[data-task-id="l-1"]')
    assert(await localCardStale.evaluate((el) => el.classList.contains('is-stale')), 'local card marked stale')
    assert(await localCardStale.locator('button:has-text("暂停"), button:has-text("继续"), button:has-text("取消")').count() === 0, 'stale local card hides misleading control buttons')
    assert((await localCardStale.innerText()).includes('状态未更新'), 'stale local card labeled non-realtime')
    await page.evaluate(() => { window.__failLocalTasks = false })
    await page.locator('[data-action="retry-local-tasks"]').first().click()
    await page.waitForFunction(() => !document.querySelector('.id-lib-inline-warn[data-kind="local"]') && !document.querySelector('.id-lib-task[data-task-id="l-1"]')?.classList.contains('is-stale'))
    assert(await localCardStale.locator('button').count() > 0, 'local card recovers controls after retry')

    // 9f. Regression issue #5: scan polling failure auto-retries, recovers and stops on cleanup.
    await page.evaluate(() => {
      let calls = 0
      const base = window.__opts.call
      window.__scanCalls = () => calls
      window.__opts.call = async (req) => {
        if (req.op === 'search') {
          calls += 1
          if (calls === 2) throw new Error('扫描轮询瞬时抖动')
          return {
            items: [{ device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: 'docs/设计稿 v3.pdf', dir: false, size: 10, modified: new Date().toISOString(), online: true, last: new Date().toISOString(), writable: true, starred: false }],
            total: 1, devices: [], scanning: calls < 4, partial: calls < 4, canTransfer: true,
          }
        }
        return base(req)
      }
    })
    await page.evaluate(() => { window.__mount({ tab: 'search', query: '设计稿' }) })
    // First call succeeds scanning=true; 2.8s poll fails (#2); ~1.8s retry succeeds (#3); next poll finishes (#4)
    await page.waitForFunction(() => window.__scanCalls() >= 4, null, { timeout: 12000 })
    await page.waitForFunction(() => !document.querySelector('.id-lib')?.textContent.includes('扫描中'), null, { timeout: 4000 })
    assert(await page.locator('.id-lib-banner:not([hidden])').count() === 0, 'scan failure banner cleared after recovery')
    await page.evaluate(() => { window.__cleanupAll() })
    const scanCallsAtClean = await page.evaluate(() => window.__scanCalls())
    await page.waitForTimeout(3200)
    assert(await page.evaluate(() => window.__scanCalls()) === scanCallsAtClean, 'scan retry timer stops after cleanup')
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib-device-row')

    // 10. Host global CSS pollution simulation (separate assertion, then remove before clean screenshots)
    await page.evaluate(() => {
      const st = document.createElement('style')
      st.id = 'sim-host-global'
      st.textContent = `
        input, select, textarea { width: 100%; min-height: 40px; padding: 10px 12px; border: 1px solid #cbd5de; border-radius: 10px; background: #fff; }
        input:focus, select:focus { border-color: teal; box-shadow: 0 0 0 3px rgba(0,128,128,.3); }
        button { min-height: 38px; padding: 8px 14px; border: 1px solid #ccc; background: #eee; font-size: 15px; }
        h2 { font-size: 24px; margin-top: 0.83em; margin-bottom: 0.83em; }
        svg { display: block; flex: none; width: 24px; height: 24px; }
      `
      document.head.append(st)
      window.__mount({ query: 'pdf' })
    })
    await page.waitForSelector('.id-lib-row')
    const searchBoxH = await page.locator('.id-lib-search').evaluate((el) => el.getBoundingClientRect().height)
    assert(searchBoxH <= 36, `host global input CSS leaked into search box height: ${searchBoxH}`)
    const clearBtnW = await page.locator('.id-lib-search-clear').evaluate((el) => el.getBoundingClientRect().width)
    assert(clearBtnW <= 30, `host global button CSS leaked into search clear button width: ${clearBtnW}`)
    await page.evaluate(() => document.getElementById('sim-host-global').remove())

    await page.evaluate(() => { window.setTheme('dark'); window.__mount({ query: 'pdf' }) })
    await page.waitForSelector('.id-lib-row')
    await page.waitForTimeout(150)
    await page.screenshot({ path: path.join(BUILD_DIR, 'dark.png') })

    // 10b. Full Entry callbacks & canTransfer=false hint
    await page.evaluate(() => window.__mount({ query: '季度' }))
    await page.waitForSelector('.id-lib-row')
    await page.locator('.id-lib-row .id-lib-name-btn').first().click()
    await page.waitForTimeout(100)
    const openedArg = await page.evaluate(() => window.__lastOpened)
    assert(openedArg && openedArg.device && openedArg.label === 'Mac (本机)' && openedArg.path === '工作/季度总结.docx' && openedArg.name === 'Mac (本机)', `opts.open must receive full Entry: ${JSON.stringify(openedArg)}`)
    await page.locator('.id-lib-row input[type=checkbox]').first().check()
    await page.click('[data-action="batch-download"]')
    await page.waitForTimeout(100)
    const dlArg = await page.evaluate(() => window.__lastDownload)
    assert(Array.isArray(dlArg) && dlArg[0].label === 'Mac (本机)' && dlArg[0].path === '工作/季度总结.docx' && 'modified' in dlArg[0], `opts.download must receive full Entry[]: ${JSON.stringify(dlArg)}`)

    // Picker pagination: load 60 items per page; verify the 61st folder (bulk/folder-061) can be loaded and selected.
    await page.evaluate(() => window.__mount({ selection: [{ device: 'dev-mac', path: '影视/演示视频.mp4', name: 'Mac (本机)', label: 'Mac (本机)', dir: false, size: 1024, modified: '2026-12-27T01:00:00Z', online: true, last: '2026-12-27T01:00:00Z', writable: true, starred: false }] }))
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] .id-lib-picker-row')
    await page.selectOption('.id-lib-picker-device', 'dev-nas')
    await page.waitForSelector('.id-lib-picker-row[data-picker-path="目录仓库"]')
    await page.click('.id-lib-picker-row[data-picker-path="目录仓库"] .id-lib-picker-drill')
    await page.waitForSelector('[data-action="picker-load-more"]:not([disabled])')
    await page.click('[data-action="picker-load-more"]')
    await page.waitForFunction(() => document.querySelectorAll('.id-lib-picker-row').length >= 61)
    const f61 = page.locator('.id-lib-picker-row[data-picker-path="目录仓库/folder-061"]')
    assert(await f61.count() === 1, '61st folder loaded after load-more')
    assert(await f61.locator('[data-action="pick-folder"]').count() === 1, '61st writable folder can be chosen as target')
    await f61.locator('[data-action="pick-folder"]').click()
    // Strict server-side writable re-check on confirm
    await page.click('[data-action="confirm-copy"]')
    await page.waitForSelector('[data-tab-target="transfers"].is-active')

    // Keyboard arrow navigation on tabs
    await page.click('[data-tab-target="search"]')
    await page.waitForTimeout(150)
    await page.focus('[data-tab-target="search"]')
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(200)
    assert(await page.getAttribute('[data-tab-target="saved"]', 'aria-selected') === 'true', 'ArrowDown moves tab selection')

    // 10c. Selection authorization gating:
    // A) opts.selection with canTransfer=false -> never opens picker, shows permission banner.
    // B) opts.selection with describe failing -> never opens picker, shows retry banner; retry after permission granted opens picker.
    // C) opts.selection slow describe -> does not open until server returns canTransfer=true; cleanup cancels pending open.
    // D) Open picker then navigate/search returns canTransfer=false -> picker closes automatically and copy is blocked.
    const selFixture = [{ device: 'dev-nas', path: 'docs/设计稿 v3.pdf', name: '家庭 NAS', label: '家庭 NAS', dir: false, size: 1024, modified: '2026-12-27T01:00:00Z', online: true, last: '2026-12-27T01:00:00Z', writable: true, starred: false }]

    // A: canTransfer false
    await page.evaluate(() => {
      const orig = window.__opts.call
      window.__origDescribeCall = orig
      window.__opts.call = async (req) => {
        if (req.op === 'describe') return { item: { device: req.device, label: '家庭 NAS', path: req.path, dir: false, online: true, writable: false }, canTransfer: false }
        const r = await orig(req)
        if (r && Array.isArray(r.items)) r.canTransfer = false
        return r
      }
      window.__mount({ selection: [{ device: 'dev-nas', path: 'docs/设计稿 v3.pdf', name: '家庭 NAS', label: '家庭 NAS', dir: false, size: 1024, modified: '2026-12-27T01:00:00Z', online: true, last: '2026-12-27T01:00:00Z', writable: true, starred: false }] })
    })
    await page.waitForSelector('.id-lib-banner:not([hidden])')
    await page.waitForTimeout(300)
    assert(await page.locator('dialog.id-lib-picker-dialog[open]').count() === 0, 'selection with canTransfer=false must not open picker')
    assert((await page.locator('.id-lib-banner').innerText()).includes('跨设备复制'), `permission banner shown for canTransfer=false, actual: ${await page.locator('.id-lib-banner').innerText()}`)

    // B: describe fails once then succeeds -> no flash dialog, retry banner opens picker after retry
    await page.evaluate(() => {
      window.__probeFailOnce = 1
      window.__opts.call = async (req) => {
        if (req.op === 'describe') {
          if (window.__probeFailOnce > 0) { window.__probeFailOnce -= 1; throw new Error('模拟权限查询网络失败') }
          return { item: { device: req.device, label: '家庭 NAS', path: req.path, dir: false, online: true, writable: true }, canTransfer: true }
        }
        const r = await orig(req)
        if (r && Array.isArray(r.items)) r.canTransfer = true
        return r
      }
    })
    await page.evaluate((sel) => window.__mount({ selection: sel }), selFixture)
    await page.waitForSelector('.id-lib-banner:not([hidden])')
    await page.waitForTimeout(250)
    assert(await page.locator('dialog.id-lib-picker-dialog[open]').count() === 0, 'picker must not flash open when permission probe fails')
    await page.click('.id-lib-banner [data-action="banner-retry"]')
    await page.waitForSelector('dialog.id-lib-picker-dialog[open]')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(100)

    // C: slow describe -> picker stays closed until response; cleanup cancels pending auto-open
    await page.evaluate(() => {
      window.__resolveSlowProbe = null
      window.__opts.call = (req) => {
        if (req.op === 'describe') {
          return new Promise((resolve) => { window.__resolveSlowProbe = resolve })
        }
        return Promise.resolve({ items: [], total: 0, devices: [], canTransfer: false })
      }
      window.__mount({ selection: [{ device: 'dev-nas', path: 'docs/设计稿 v3.pdf', name: '家庭 NAS', label: '家庭 NAS', dir: false, size: 1024, online: true }] })
    })
    await page.waitForTimeout(200)
    assert(await page.locator('dialog.id-lib-picker-dialog[open]').count() === 0, 'picker not open before slow probe resolves')
    await page.evaluate((sel) => window.__mount({ selection: sel }), selFixture)
    await page.evaluate((sel) => {
      // Resolve previous stale promise first (should be ignored), then current one.
      window.__resolveSlowProbe?.({ item: {}, canTransfer: false })
    })
    await page.evaluate(() => window.__cleanupAll())
    await page.waitForTimeout(150)
    assert(await page.locator('dialog[open]').count() === 0 && await page.locator('.id-lib').count() === 0, 'cleanup cancels pending selection auto-open')

    // D: Open picker with canTransfer=true, then navigation triggers loadView returning canTransfer=false -> auto closes
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib-device-row')
    await page.evaluate(() => window.__mount({ query: 'pdf', selection: [{ device: 'dev-nas', path: 'docs/设计稿 v3.pdf', name: '家庭 NAS', label: '家庭 NAS', dir: false, size: 1024, modified: '2026-12-27T01:00:00Z', online: true, last: '2026-12-27T01:00:00Z', writable: true, starred: false }] }))
    await page.waitForSelector('dialog.id-lib-picker-dialog[open]')
    // Simulate permission revocation on subsequent server response, and trigger navigation via search tab
    await page.evaluate(() => {
      window.__forceNoTransfer = true
      document.querySelector('[data-tab-target="transfers"]').click()
    })
    await page.waitForTimeout(150)
    await page.evaluate(() => { document.querySelector('[data-tab-target="search"]').click() })
    await page.waitForFunction(() => document.querySelectorAll('dialog[open]').length === 0)
    assert(await page.locator('[data-tab-target="search"]').getAttribute('aria-selected') === 'true', 'navigated back to search after revocation')
    assert((await page.locator('.id-lib-banner:not([hidden])').innerText()).includes('复制'), 'revocation banner shown')
    // Ensure copy stays forbidden while canTransfer=false, then restore
    await page.evaluate(() => { window.__forceNoTransfer = false })

    // 10d. Copy target race regressions (immutable target snapshot & locked batch retries).
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib-device-row')
    // R1: Peer repro — folder-060 and folder-061 both writable; confirm folder-061, then attempt to pick folder-060 10ms into slow describe.
    await page.evaluate(() => {
      const orig = window.__opts.call
      window.__raceCalls = []
      window.__raceCopy = []
      window.__raceDescribe = []
      window.__slowDescMs = 50
      window.__opts.call = async (req) => {
        window.__raceCalls.push(JSON.parse(JSON.stringify(req)))
        if (req.op === 'describe' && req.path.startsWith('目录仓库/folder-')) {
          window.__raceDescribe.push({ ...req })
          await new Promise((r) => setTimeout(r, window.__slowDescMs))
          return { item: { device: req.device, label: '家庭 NAS', path: req.path, dir: true, online: true, writable: true }, canTransfer: true }
        }
        if (req.op === 'copy') {
          window.__raceCopy.push(JSON.parse(JSON.stringify(req)))
          const t = { id: 'race-' + window.__raceCopy.length, name: '复制', source: 's', target: req.target, state: 'queued', bytes: 0, total: 10, speed: 0, message: '', created: new Date().toISOString() }
          return { tasks: [t] }
        }
        const r = await orig(req)
        if (req.op === 'list' && Array.isArray(r?.items)) {
          for (const it of r.items) {
            if (it.path === '目录仓库/folder-060' || it.path === '目录仓库/folder-061') it.writable = true
          }
        }
        return r
      }
      window.__mount({ selection: [{ device: 'dev-mac', path: '影视/演示视频.mp4', name: 'Mac (本机)', label: 'Mac (本机)', dir: false, size: 1024, online: true, writable: true }] })
    })
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] .id-lib-picker-row')
    await page.selectOption('.id-lib-picker-device', 'dev-nas')
    await page.waitForSelector('.id-lib-picker-row[data-picker-path="目录仓库"]')
    await page.click('.id-lib-picker-row[data-picker-path="目录仓库"] .id-lib-picker-drill')
    await page.waitForSelector('[data-action="picker-load-more"]:not([disabled])')
    await page.click('[data-action="picker-load-more"]')
    await page.waitForFunction(() => document.querySelectorAll('.id-lib-picker-row').length >= 61)
    await page.click('.id-lib-picker-row[data-picker-path="目录仓库/folder-060"] [data-action="pick-folder"]')
    await page.click('.id-lib-picker-row[data-picker-path="目录仓库/folder-061"] [data-action="pick-folder"]')
    // Make folder-060 pick button visible/enabled check right before confirm
    assert(await page.locator('.id-lib-picker-row[data-picker-path="目录仓库/folder-060"] [data-action="pick-folder"]').isEnabled(), 'precondition: folder-060 pick enabled before confirm')
    await page.click('[data-action="confirm-copy"]')
    await page.waitForTimeout(10) // 10ms into 50ms describe verification
    // Attempt to click folder-060 pick button and navigate via drill/device select while submitting
    await page.evaluate(() => {
      const b60 = document.querySelector('.id-lib-picker-row[data-picker-path="目录仓库/folder-060"] [data-action="pick-folder"]')
      b60?.click()
      document.querySelector('.id-lib-picker-row[data-picker-path="目录仓库/folder-060"] .id-lib-picker-drill')?.click()
    })
    assert(await page.locator('.id-lib-picker-row[data-picker-path="目录仓库/folder-060"] [data-action="pick-folder"]').isDisabled(), 'folder-060 pick disabled during submit')
    assert(await page.locator('.id-lib-picker-device').isDisabled(), 'device select disabled during submit')
    await page.waitForSelector('[data-tab-target="transfers"].is-active')
    const r1 = await page.evaluate(() => ({ copy: window.__raceCopy, desc: window.__raceDescribe }))
    assert(r1.copy.length === 1 && r1.copy[0].target === '目录仓库/folder-061' && r1.copy[0].to === 'dev-nas', `copy must go to folder-061, got: ${JSON.stringify(r1.copy)}`)
    assert(r1.desc.every((d) => d.path === '目录仓库/folder-061'), 'describe verify also uses captured target folder-061')

    // R2: Double-click on confirm during slow verification must submit only one copy batch.
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib-device-row')
    await page.evaluate(() => {
      const orig = window.__opts.call
      window.__raceCopy = []
      window.__opts.call = async (req) => {
        if (req.op === 'describe' && req.path === 'docs') {
          await new Promise((r) => setTimeout(r, 60))
          return { item: { device: req.device, path: 'docs', dir: true, online: true, writable: true }, canTransfer: true }
        }
        if (req.op === 'copy') {
          window.__raceCopy.push(JSON.parse(JSON.stringify(req)))
          await new Promise((r) => setTimeout(r, 60))
          return { tasks: [{ id: 'dc1', name: 'c', source: 's', target: req.target, state: 'queued', bytes: 0, total: 1, speed: 0, message: '', created: new Date().toISOString() }] }
        }
        return orig(req)
      }
      window.__mount({ query: 'pdf', selection: [{ device: 'dev-nas', path: 'docs/设计稿 v3.pdf', name: '家庭 NAS', label: '家庭 NAS', dir: false, size: 1024, online: true, writable: true }] })
    })
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] [data-action="pick-folder"]')
    await page.click('dialog [data-action="pick-folder"][data-path="docs"]')
    await page.evaluate(() => {
      const btn = document.querySelector('[data-action="confirm-copy"]')
      btn.click()
      btn.click()
      btn.click()
    })
    await page.waitForSelector('[data-tab-target="transfers"].is-active')
    assert(await page.evaluate(() => window.__raceCopy.length) === 1, 'triple click on confirm sends only 1 copy request')

    // R3: Cancel during slow describe and cleanup during in-flight copy never dispatch unsent copy batches.
    const makeBigSelection = () => Array.from({ length: 130 }, (_, i) => ({
      device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: `目录仓库/folder-${String(i + 1).padStart(3, '0')}`,
      dir: true, size: 0, online: true, writable: true, starred: false,
    }))
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib-device-row')
    await page.evaluate((sel) => {
      const orig = window.__opts.call
      window.__raceCopy = []
      window.__cancelDescribe = false
      window.__opts.call = async (req) => {
        if (req.op === 'describe' && req.path === 'docs' && window.__cancelDescribe) {
          await new Promise((r) => setTimeout(r, 100))
          return { item: { device: req.device, path: 'docs', dir: true, online: true, writable: true }, canTransfer: true }
        }
        if (req.op === 'describe' && req.device === 'dev-nas' && req.path.startsWith('目录仓库/folder-')) {
          return { item: { device: req.device, path: req.path, dir: true, online: true, writable: false }, canTransfer: true }
        }
        if (req.op === 'copy') {
          window.__raceCopy.push(JSON.parse(JSON.stringify(req)))
          await new Promise((r) => setTimeout(r, 120))
          return { tasks: [] }
        }
        return orig(req)
      }
      window.__mount({ selection: sel })
    }, makeBigSelection())
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] [data-action="pick-folder"]')
    await page.selectOption('.id-lib-picker-device', 'dev-nas')
    await page.waitForSelector('dialog [data-action="pick-folder"][data-path="docs"]')
    await page.click('dialog [data-action="pick-folder"][data-path="docs"]')
    await page.evaluate(() => {
      window.__cancelDescribe = true
      document.querySelector('[data-action="confirm-copy"]').click()
    })
    await page.waitForTimeout(20) // inside slow describe
    await page.click('[data-action="cancel-copy-picker"]')
    await page.waitForTimeout(250) // past describe completion + would-be batch dispatch
    assert(await page.locator('dialog[open]').count() === 0, 'cancel closes dialog during slow describe')
    assert(await page.evaluate(() => window.__raceCopy.length) === 0, 'no copy request sent after cancel during slow describe')

    // Cancel while batch 1 copy is in flight: batch 2 must never be sent.
    await page.evaluate(() => {
      window.__cancelDescribe = false
      window.__mount({ selection: [] })
    })
    await page.evaluate((sel) => window.__mount({ selection: sel }), makeBigSelection())
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] [data-action="pick-folder"]')
    await page.selectOption('.id-lib-picker-device', 'dev-nas')
    await page.waitForSelector('dialog [data-action="pick-folder"][data-path="docs"]')
    await page.click('dialog [data-action="pick-folder"][data-path="docs"]')
    await page.click('[data-action="confirm-copy"]')
    await page.waitForFunction(() => window.__raceCopy.length === 1) // batch 1 in flight (120ms delay)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(350)
    assert(await page.evaluate(() => window.__raceCopy.length) === 1, 'batch 2 not sent when dialog closed during batch 1')

    // Cleanup while slow describe is pending must also prevent any copy request.
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib-device-row')
    await page.evaluate((sel) => {
      const orig = window.__opts.call
      window.__raceCopy = []
      window.__opts.call = async (req) => {
        if (req.op === 'describe' && req.path === 'docs') {
          await new Promise((r) => setTimeout(r, 80))
          return { item: { device: req.device, path: 'docs', dir: true, online: true, writable: true }, canTransfer: true }
        }
        if (req.op === 'copy') { window.__raceCopy.push(JSON.parse(JSON.stringify(req))); return { tasks: [] } }
        return orig(req)
      }
      window.__mount({ selection: sel })
    }, makeBigSelection())
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] [data-action="pick-folder"]')
    await page.selectOption('.id-lib-picker-device', 'dev-nas')
    await page.waitForSelector('dialog [data-action="pick-folder"][data-path="docs"]')
    await page.click('dialog [data-action="pick-folder"][data-path="docs"]')
    await page.click('[data-action="confirm-copy"]')
    await page.waitForTimeout(15)
    await page.evaluate(() => window.__cleanupAll())
    await page.waitForTimeout(250)
    assert(await page.evaluate(() => window.__raceCopy.length) === 0 && await page.locator('dialog').count() === 0, 'cleanup during describe prevents copy and removes dialog')

    // R4: Partial batch failure -> retry locks target, never resends batch 1, reports remaining count, completes only remaining batch.
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib-device-row')
    await page.evaluate((sel) => {
      const orig = window.__opts.call
      window.__copyPayloads = []
      window.__failBatch2Once = true
      window.__opts.call = async (req) => {
        if (req.op === 'describe' && req.path === 'docs') {
          return { item: { device: req.device, path: 'docs', dir: true, online: true, writable: true }, canTransfer: true }
        }
        if (req.op === 'describe' && req.device === 'dev-nas' && req.path.startsWith('目录仓库/folder-')) {
          return { item: { device: req.device, path: req.path, dir: true, online: true, writable: false }, canTransfer: true }
        }
        if (req.op === 'copy') {
          window.__copyPayloads.push(JSON.parse(JSON.stringify(req)))
          if (req.items.length === 30 && window.__failBatch2Once) {
            window.__failBatch2Once = false
            throw new Error('目标磁盘暂时写入失败')
          }
          return { tasks: [{ id: 'pt-' + window.__copyPayloads.length, name: 'c', source: 's', target: req.target, state: 'queued', bytes: 0, total: 1, speed: 0, message: '', created: new Date().toISOString() }] }
        }
        return orig(req)
      }
      window.__mount({ selection: sel })
    }, makeBigSelection())
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] [data-action="pick-folder"]')
    await page.selectOption('.id-lib-picker-device', 'dev-nas')
    await page.waitForSelector('dialog [data-action="pick-folder"][data-path="docs"]')
    await page.click('dialog [data-action="pick-folder"][data-path="docs"]')
    await page.click('[data-action="confirm-copy"]')
    await page.waitForSelector('.id-lib-picker-status:not([hidden])')
    await page.waitForFunction(() => !document.querySelector('[data-action="confirm-copy"]')?.disabled)
    assert(await page.locator('dialog.id-lib-picker-dialog[open]').count() === 1, 'partial failure keeps picker open')
    assert(await page.locator('dialog [data-action="pick-folder"]:not([disabled])').count() === 0, 'target pick buttons stay locked after partial submit')
    assert(await page.locator('.id-lib-picker-device').isDisabled(), 'device select stays locked after partial submit')
    assert(await page.locator('.id-lib-use-current').isDisabled(), 'use-current stays locked after partial submit')
    // Attempt programmatic pick of another folder after partial failure
    await page.evaluate(() => document.querySelector('dialog [data-action="pick-folder"][data-path="photos"]')?.click())
    const partialUi = await page.evaluate(() => ({
      targetText: document.querySelector('.id-lib-picker-target')?.textContent,
      confirmText: document.querySelector('[data-action="confirm-copy"]')?.textContent,
      status: document.querySelector('.id-lib-picker-status')?.textContent,
    }))
    assert(partialUi.targetText.includes('docs') && partialUi.targetText.includes('目标已锁定'), `target locked to docs: ${JSON.stringify(partialUi)}`)
    assert(partialUi.status.includes('剩余 30 项') && partialUi.confirmText.includes('剩余 1 批'), `remaining count shown: ${JSON.stringify(partialUi)}`)
    await page.click('[data-action="confirm-copy"]')
    await page.waitForSelector('[data-tab-target="transfers"].is-active')
    const partialCopy = await page.evaluate(() => window.__copyPayloads)
    assert(partialCopy.length === 3, `expected batch1, failed batch2, retried batch2 = 3 copy calls, got ${partialCopy.length}`)
    assert(partialCopy[0].items.length === 100 && partialCopy[1].items.length === 30 && partialCopy[2].items.length === 30, 'batch sizes 100, 30, 30 (batch 1 never resent)')
    assert(JSON.stringify(partialCopy[1]) === JSON.stringify(partialCopy[2]), 'retried remaining batch uses identical target and refs')
    assert(partialCopy.every((c) => c.to === 'dev-nas' && c.target === 'docs'), 'all partial batches went to locked target docs')

    // R5: Failure before any task submitted still supports switching target (and keeps ordinary permission error open).
    await page.goto(`http://127.0.0.1:${port}/`)
    await page.waitForSelector('.id-lib-device-row')
    await page.evaluate(() => {
      const orig = window.__opts.call
      window.__raceCopy = []
      window.__denyDirOnce = true
      window.__opts.call = async (req) => {
        if (req.op === 'copy') {
          window.__raceCopy.push(JSON.parse(JSON.stringify(req)))
          if (window.__denyDirOnce) {
            window.__denyDirOnce = false
            throw new Error('没有写入目标或复制权限，或设备为只读')
          }
          return { tasks: [{ id: 'sw1', name: 'c', source: 's', target: req.target, state: 'queued', bytes: 0, total: 1, speed: 0, message: '', created: new Date().toISOString() }] }
        }
        return orig(req)
      }
      window.__mount({ query: 'pdf', selection: [{ device: 'dev-nas', path: 'docs/设计稿 v3.pdf', name: '家庭 NAS', label: '家庭 NAS', dir: false, size: 1024, online: true, writable: true }] })
    })
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] [data-action="pick-folder"]')
    await page.click('dialog [data-action="pick-folder"][data-path="docs"]')
    await page.click('[data-action="confirm-copy"]')
    await page.waitForSelector('.id-lib-picker-status:not([hidden])')
    await page.waitForFunction(() => !document.querySelector('[data-action="confirm-copy"]')?.disabled)
    assert(await page.locator('dialog.id-lib-picker-dialog[open]').count() === 1, 'ordinary permission error still keeps dialog open')
    assert(await page.locator('dialog [data-action="pick-folder"]:not([disabled])').count() > 0, 'pick buttons re-enabled when 0 batches submitted')
    await page.click('dialog [data-action="pick-folder"][data-path="photos"]')
    assert((await page.locator('.id-lib-picker-target').innerText()).includes('photos'), 'target switched to photos after failed first attempt')
    await page.click('[data-action="confirm-copy"]')
    await page.waitForSelector('[data-tab-target="transfers"].is-active')
    const switchedCopy = await page.evaluate(() => window.__raceCopy)
    assert(switchedCopy.length === 2 && switchedCopy[1].target === 'photos' && switchedCopy[1].to === 'dev-nas', `second attempt goes to newly chosen photos: ${JSON.stringify(switchedCopy)}`)

    // 11. Narrow 320px responsiveness: light & dark + transfer screenshots for review
    await page.evaluate(() => window.setTheme('light'))
    await page.setViewportSize({ width: 320, height: 720 })
    await page.evaluate(() => window.__mount({ tab: 'search' }))
    await page.waitForSelector('.id-lib-device-row')
    await page.waitForTimeout(200)
    const overflow = await page.evaluate(() => {
      const mainR = document.querySelector('.id-lib-main').getBoundingClientRect()
      const railR = document.querySelector('.id-lib-rail').getBoundingClientRect()
      return { doc: document.documentElement.scrollWidth, win: window.innerWidth, mainH: mainR.height, mainY: mainR.y, railH: railR.height }
    })
    assert(overflow.doc <= 320, `320px horizontal overflow: ${JSON.stringify(overflow)}`)
    assert(overflow.mainH > 400 && overflow.railH < 80 && overflow.mainY < 80, `320px main panel collapsed: ${JSON.stringify(overflow)}`)
    // Simulate host container CSS hiding internal rail on mobile: main still fits, tabs remain reachable via host
    const hideRailTag = await page.addStyleTag({ content: '#app .id-lib .id-lib-rail { display: none !important; }' })
    await page.waitForTimeout(100)
    const noRail = await page.evaluate(() => { const r = document.querySelector('.id-lib-main').getBoundingClientRect(); return { y: r.y, h: r.height, scrollW: document.documentElement.scrollWidth } })
    assert(noRail.y < 10 && noRail.h > 650 && noRail.scrollW <= 320, `main with hidden rail invalid: ${JSON.stringify(noRail)}`)
    await hideRailTag.evaluate((el) => el.remove())
    await page.screenshot({ path: path.join(BUILD_DIR, 'mobile-light.png') })
    // Mobile search result screenshot (dark)
    await page.evaluate(() => { window.setTheme('dark') })
    await page.fill('.id-lib-search-input', 'pdf')
    await page.press('.id-lib-search-input', 'Enter')
    await page.waitForSelector('.id-lib-row')
    await page.waitForTimeout(200)
    const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth)
    assert(overflow2 <= 320, `320px list horizontal overflow: ${overflow2}`)
    await page.screenshot({ path: path.join(BUILD_DIR, 'mobile-dark.png') })

    // Picker screenshot at desktop dark
    await page.setViewportSize({ width: 1180, height: 780 })
    await page.evaluate(() => {
      window.__mount({ selection: [{ device: 'dev-nas', path: 'docs/设计稿 v3.pdf', name: '设计稿 v3.pdf', dir: false, online: true }] })
    })
    await page.waitForSelector('dialog.id-lib-picker-dialog[open] .id-lib-picker-row')
    await page.waitForTimeout(150)
    await page.screenshot({ path: path.join(BUILD_DIR, 'picker-dark.png') })

    // Transfers light screenshot
    await page.keyboard.press('Escape')
    await page.evaluate(() => { window.setTheme('light'); window.__mount({ tab: 'transfers' }) })
    await page.waitForSelector('.id-lib-task')
    await page.waitForTimeout(150)
    await page.screenshot({ path: path.join(BUILD_DIR, 'transfers-light.png') })

    // 12. Cleanup destroys DOM, dialogs, and stops polling
    await page.evaluate(() => { window.__mount({ tab: 'transfers' }); window.__cleanup() })
    await page.waitForTimeout(50)
    assert(await page.evaluate(() => !document.querySelector('.id-lib') && !document.querySelector('dialog[open]')), 'cleanup removes UI and dialogs')
    const countAfterClean = await page.evaluate(() => window.__logs.length)
    await page.waitForTimeout(3200)
    const countLater = await page.evaluate(() => window.__logs.length)
    assert(countLater === countAfterClean, `polling continues after cleanup: ${countAfterClean} -> ${countLater}`)

    assert(errors.length === 0, `console/page errors: ${errors.join(' | ')}`)
    console.log('ALL LIBRARY VIEW TESTS PASSED')
    console.log(`Screenshots saved under ${BUILD_DIR}`)
  } finally {
    await browser.close()
    server.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
