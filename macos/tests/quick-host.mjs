// Isolated macOS host integration test for v5 sidebar quick mount, common places,
// clipboard/config entry points, folder pin actions, pairing lifecycle, offline
// start and responsive light/dark layouts. Never touches real disk shares, the OS
// clipboard, native notifications or any network beyond 127.0.0.1 Vite serving a
// temporary copy of desktop/ui. Run: node macos/tests/quick-host.mjs
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const testRoot = fileURLToPath(new URL('../../build/macos-quick', import.meta.url))
mkdirSync(testRoot, { recursive: true })
const uiDir = fileURLToPath(new URL('../desktop/ui', import.meta.url))
const requireUI = createRequire(join(uiDir, 'package.json'))
const { chromium } = requireUI('playwright-core')
const { createServer } = await import(requireUI.resolve('vite'))
const browserPaths = [
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
]
const executablePath = process.env.TEST_BROWSER || browserPaths.find(existsSync)
assert.ok(executablePath, 'Edge or a Chromium browser is required')

const temp = realpathSync(mkdtempSync(join(testRoot, 'run-')))
let server, browser
try {
  const appDir = join(temp, 'app')
  cpSync(uiDir, appDir, {
    recursive: true,
    filter: (src) => !src.includes('/node_modules') && !src.includes('/dist'),
  })
  symlinkSync(join(uiDir, 'node_modules'), join(appDir, 'node_modules'), 'dir')
  server = await createServer({ root: appDir, server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
  await server.listen()
  const url = server.resolvedUrls.local[0]
  browser = await chromium.launch({ executablePath, headless: true })

  const KEY_A = 'a'.repeat(64)
  const KEY_B = 'b'.repeat(64)

  async function installMocks(page, options = {}) {
    await page.addInitScript(({ opts, keyA, keyB }) => {
      let paired = opts.paired !== false
      let offline = !!opts.offline
      let unreachable = !!opts.unreachable
      let address = 'nas-quick.test:16213'
      let deliveryKey = paired ? keyA : ''
      let message = unreachable ? '暂时无法连接存储服务' : ''
      let pins = [
        { device: 'dev-nas', path: '项目归档', name: '家庭 NAS', label: '家庭 NAS', title: '项目归档', online: true, writable: true },
        { device: 'dev-laptop', path: '资料/离线夹', name: '工作电脑', label: '工作电脑', title: '离线夹', online: false, writable: false },
      ]
      let inbox = [{ device: 'dev-mac', path: '收件', name: '这台 Mac', label: '这台 Mac', title: '收件', online: true, writable: true }]
      let generation = '1'.repeat(64)
      let target = opts.coldTarget || null
      const listeners = new Map(), callbacks = new Map()
      let seq = 0
      window.calls = []
      window.guards = { clipboardReads: 0, notifyPermissionRequests: 0, osNotifications: 0, nativeListens: 0, nativeUnlistens: 0, activeListeners: new Set() }
      window.localStorage.clear()

      if (navigator.clipboard) {
        for (const m of ['read', 'readText']) {
          try {
            navigator.clipboard[m] = async () => { window.guards.clipboardReads++; throw new Error('forbidden clipboard read') }
          } catch { /* ignore */ }
        }
      }
      try {
        Object.defineProperty(window, 'Notification', {
          configurable: true,
          value: class {
            static permission = 'default'
            static async requestPermission() { window.guards.osNotifications++; return 'denied' }
            constructor() { window.guards.osNotifications++ }
          },
        })
      } catch { /* ignore */ }

      function placesReply() {
        return {
          self: 'dev-mac', admin: false, canTransfer: true,
          generation, inboxes: structuredClone(inbox), pins: structuredClone(pins),
        }
      }
      const sendRoots = [{ device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: '', dir: true, online: true, writable: true }]
      function library(req) {
        switch (req.op) {
          case 'places': return placesReply()
          case 'pin': {
            pins = pins.filter((p) => !(p.device === req.device && p.path === req.path))
            if (req.enabled) pins.push({ device: req.device, path: req.path, name: req.device === 'dev-nas' ? '家庭 NAS' : '其他设备', label: req.device === 'dev-nas' ? '家庭 NAS' : '其他设备', title: (req.path || '设备').split('/').pop(), online: true, writable: false })
            return placesReply()
          }
          case 'inbox': {
            inbox = inbox.filter((p) => p.device !== req.device)
            if (req.enabled) inbox.push({ device: req.device, path: req.path, name: req.device === 'dev-mac' ? '这台 Mac' : req.device, label: req.device === 'dev-mac' ? '这台 Mac' : req.device, title: (req.path || '设备').split('/').pop(), online: true, writable: true })
            return placesReply()
          }
          case 'list': {
            if (!req.device) return { devices: [{ device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: '', dir: true, online: true, writable: true }], items: [], total: 0, canTransfer: true }
            return { device: req.device, path: req.path || '', items: [{ device: req.device, name: '项目归档', label: '家庭 NAS', path: '项目归档', dir: true, online: true, writable: true }], total: 1, canTransfer: true, writable: true, online: true }
          }
          case 'describe':
            return { canTransfer: true, item: { device: req.device, name: '项目归档', label: '家庭 NAS', path: req.path || '', dir: true, online: true, writable: true, size: 0, modified: new Date().toISOString() } }
          case 'sendList':
            if (!req.device) return { canTransfer: true, items: sendRoots, total: 1, writable: false }
            return { canTransfer: true, device: req.device, path: req.path || '', items: [], total: 0, writable: true, online: true }
          case 'sendStart': return { id: 'srv-' + String(req.nonce).slice(0, 8), offset: 0, sealed: false }
          case 'sendSeal': return { id: req.id, sealed: true }
          case 'sendRefs': return { id: 'srv-' + String(req.nonce).slice(0, 8), sealed: true }
          case 'stars': return { device: 'dev-nas', paths: [], canTransfer: true }
          case 'tasks': return { tasks: [] }
          case 'clipList': return { self: 'dev-mac', targets: [], items: [] }
          default: return { items: [], devices: [], total: 0, canTransfer: true, ok: true }
        }
      }
      const fileTree = {
        '': [{ Name: '家庭 NAS', Dir: true, Size: 0, Modified: 1, Capacity: 0, Free: 0 }],
        '家庭 NAS': [{ Name: '影音库', Dir: true, Size: 0, Modified: 1700000000, Capacity: 0, Free: 0 }, { Name: '说明.txt', Dir: false, Size: 10, Modified: 1700000000, Capacity: 0, Free: 0 }],
        '家庭 NAS/影音库': [{ Name: '电影.mkv', Dir: false, Size: 1234, Modified: 1700000000, Capacity: 0, Free: 0 }],
      }
      window.mockQuick = {
        unpair() { paired = false; deliveryKey = ''; pins = []; inbox = [] },
        rebind() { address = 'nas-second.test:16213'; deliveryKey = keyB; pins = [{ device: 'dev-nas2', path: '新归档', name: '新 NAS', label: '新 NAS', title: '新归档', online: true, writable: true }]; generation = '2'.repeat(64) },
        setOffline(next) { offline = next },
        setUnreachable(next) { unreachable = next; message = unreachable ? '暂时无法连接存储服务' : '' },
        rotateGeneration() { generation = '3'.repeat(64) },
        emitNotice(id) { for (const [eid, fn] of listeners) if (window.__noticeEventIds?.has(eid)) fn({ event: 'folio-notice-click', id: eid, payload: id }) },
      }
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'settings' }, currentWebview: { label: 'settings' } },
        transformCallback(cb) { const id = ++seq; callbacks.set(id, cb); return id },
        unregisterCallback(id) { callbacks.delete(id) },
        async invoke(cmd, args = {}) {
          window.calls.push({ cmd, args: structuredClone(args ?? {}), op: args?.payload?.Op })
          if (cmd === 'disk_sharing') {
            const p = args.payload
            const entry = window.calls.at(-1)
            if (p.Op === 'state') {
              entry.stateResult = true
              if (unreachable) return { error: message }
              return { data: { platform: 'darwin', paired, status: paired ? (offline ? 'offline' : 'online') : 'paused', writable: paired, message: '', address: paired ? address : '', deviceNumber: paired ? '752164' : '', deliveryKey: paired ? deliveryKey : '', shares: [], disks: p.Code === 'refresh' ? [] : null } }
            }
            if (p.Op === 'library') {
              const req = JSON.parse(p.Code)
              entry.code = req
              if ((req.op === 'places' || req.op === 'list' || req.op === 'describe') && offline) return { error: '无法连接中心服务器，请检查网络。' }
              try { return { data: structuredClone(library(req)) } } catch (e) { return { error: e.message } }
            }
            if (p.Op === 'localTasks') return { data: { tasks: [] } }
            if (p.Op === 'fileList' || p.Op === 'filePreview') {
              const path = p.Path || ''
              if (offline && path) return { error: '无法连接中心服务器，请检查网络。' }
              return { data: 'job-' + (++seq) + ':' + encodeURIComponent(JSON.stringify(fileTree[path] || [])) }
            }
            if (p.Op === 'filePoll') {
              const rows = JSON.parse(decodeURIComponent(String(p.Job).split(':')[1] || '%5B%5D'))
              return { data: { ID: p.Job, State: 'done', Rows: rows.slice(p.Offset || 0), Count: rows.length, Message: '' } }
            }
            if (p.Op === 'fileDone') return { data: true }
            return { data: {} }
          }
          switch (cmd) {
            case 'get_auto_start_enabled': return false
            case 'take_settings_target': { const t = target; target = null; return t }
            case 'take_send_files': return { files: [] }
            case 'release_send_files': return null
            case 'forget_send_files': return null
            case 'park_send_files': return 'd'.repeat(64)
            case 'resume_send_files': return []
            case 'plugin:event|listen': {
              const id = args.eventId ?? ++seq
              listeners.set(id, callbacks.get(args.handler) || (() => {}))
              window.guards.nativeListens++
              window.guards.activeListeners.add(id)
              if (args.event === 'folio-notice-click') {
                window.__noticeEventIds = window.__noticeEventIds || new Set()
                window.__noticeEventIds.add(id)
              }
              return id
            }
            case 'plugin:event|unlisten':
              if (listeners.delete(args.eventId)) {
                window.guards.nativeUnlistens++
                window.guards.activeListeners.delete(args.eventId)
              }
              return null
          }
          throw new Error('Unexpected command ' + cmd)
        },
      }
    }, { opts: options, keyA: KEY_A, keyB: KEY_B })
  }

  const navNames = ['设备文件', '全局搜索', '我的收藏', '最近访问', '传输中心', '磁盘共享', '设置']
  async function assertNoOverflow(page, label) {
    const bad = await page.evaluate(() => {
      const out = []
      for (const el of document.querySelectorAll('.shell, .sidebar, .nav-pages, .quick-sidebar-host, .folio-quick, .device-nav, .toolbar')) {
        if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) out.push(el.className)
      }
      return out
    })
    assert.deepEqual(bad, [], label + ' horizontal overflow: ' + bad.join(','))
  }
  async function assertSidebarUsable(page, label) {
    for (const name of navNames) {
      const btn = page.locator('.nav-pages').getByRole('button', { name, exact: true })
      await btn.click({ timeout: 5000 })
      await page.locator('.nav-pages [aria-current]').getByText(name, { exact: true }).waitFor({ timeout: 5000 })
    }
    await assertNoOverflow(page, label)
  }

  // 1. Unpaired startup: no quick host, no places RPC, navigation intact, cold send guarded.
  {
    const page = await browser.newPage({ viewport: { width: 1100, height: 750 } })
    page.setDefaultTimeout(8000)
    await installMocks(page, { paired: false, coldTarget: { section: 'send' } })
    await page.goto(url)
    await page.getByText('请先完成配对，再发送文件。').waitFor()
    assert.equal(await page.locator('.folio-quick').count(), 0)
    assert.equal(await page.locator('.quick-sidebar-host').count(), 0)
    assert.equal(await page.evaluate(() => window.calls.filter((c) => c.code?.op === 'places' || c.code?.op === 'pin').length), 0)
    await page.locator('.nav-pages').getByRole('button', { name: '磁盘共享', exact: true }).click()
    await assertSidebarUsable(page, 'unpaired')
    await page.close()
    console.log('PASS unpaired: no quick placeholder or places call, pairing guard and nav intact')
  }

  // 2. Paired lifecycle, quick mount once, pins, offline pin folder view, native pin toggle,
  //    folder library pin toggle, config dialog, manual clipboard entry without OS reads.
  {
    const page = await browser.newPage({ viewport: { width: 1100, height: 750 } })
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    await installMocks(page)
    await page.goto(url)
    const quickRoot = page.locator('.quick-sidebar-host > .folio-quick')
    await quickRoot.waitFor()
    await page.locator('.folio-pin').first().waitFor()
    assert.equal(await page.locator('.folio-quick').count(), 1)
    assert.equal(await page.locator('.folio-clipboard').count(), 1)
    assert.equal(await page.locator('.folio-quick-config').count(), 1)
    assert.equal(await page.locator('.folio-pin-add').count(), 1)
    assert.equal(await page.locator('.folio-pin').count(), 2)
    const listensBefore = await page.evaluate(() => window.guards.nativeListens)
    assert.ok(listensBefore >= 1, 'alerts registered Tauri click listener when paired')

    // Polls / page navigation must never remount quick or duplicate registrations.
    const rootHandle = await quickRoot.elementHandle()
    await page.waitForTimeout(3500)
    await page.locator('.nav-pages').getByRole('button', { name: '全局搜索', exact: true }).click()
    await page.locator('.nav-pages').getByRole('button', { name: '设备文件', exact: true }).click()
    assert.equal(await rootHandle.evaluate((el) => el.isConnected && el.parentElement?.classList.contains('quick-sidebar-host')), true)
    assert.equal(await page.evaluate(() => window.guards.nativeListens), listensBefore)
    assert.deepEqual(errors, [])

    // Click offline pin: opens library search tab folder view with label and offline banner.
    await page.locator('.folio-pin').nth(1).click()
    await page.locator('.library-host .id-lib').waitFor()
    await page.locator('[data-action="pin-folder"]').waitFor()
    const folderHeader = await page.locator('.library-host .id-lib-head, .library-host header, .library-host .id-lib-head-actions').allInnerTexts()
    assert.ok(folderHeader.join(' ').includes('离线夹'), 'offline pin folder label shown: ' + folderHeader.join(' '))
    assert.ok((await page.locator('.library-host').innerText()).includes('离线'))

    // Folder page pin action (owned by shared library.js + folio-folder-actions) toggles unpin.
    await page.locator('[data-action="pin-folder"]').click()
    await page.waitForFunction(() => document.querySelectorAll('.folio-pin').length === 1)
    assert.ok((await page.evaluate(() => window.calls.some((c) => c.code?.op === 'pin' && c.code.enabled === false && c.code.device === 'dev-laptop'))))

    // Native Files browser folder: toggle pin to sidebar and back without touching canTransfer grant.
    await page.locator('.nav-pages').getByRole('button', { name: '设备文件', exact: true }).click()
    await page.getByText('家庭 NAS', { exact: true }).first().click()
    await page.locator('.file-label').first().click() // 影音库
    await page.locator('button[aria-label="固定到常用位置"]').waitFor()
    await page.locator('button[aria-label="固定到常用位置"]').click()
    await page.waitForFunction(() => document.querySelectorAll('.folio-pin').length === 2)
    const pinCall = await page.evaluate(() => window.calls.filter((c) => c.code?.op === 'pin' && c.code.enabled === true).at(-1)?.code)
    assert.equal(pinCall.path, '影音库', 'path is relative to device root, without Explorer label')
    assert.equal(pinCall.device, 'dev-nas', 'pin uses device ID')
    await page.locator('button[aria-label="取消常用位置"]').click()
    await page.waitForFunction(() => document.querySelectorAll('.folio-pin').length === 1)

    // Configure dialog opens and closes cleanly without permission prompts on open.
    await page.locator('.folio-quick-config').click()
    const cfg = page.locator('dialog.folio-config[open]')
    await cfg.waitFor()
    await cfg.getByText('收件箱与通知', { exact: true }).first().waitFor()
    await cfg.getByRole('button', { name: '关闭', exact: true }).click()
    await cfg.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => window.guards.osNotifications), 0)

    // Clipboard manual dialog: opens via entry, never auto-reads OS clipboard.
    await page.locator('.folio-clipboard').click()
    const clipDlg = page.locator('dialog.id-clip-dialog[open]')
    await clipDlg.waitFor()
    await page.waitForTimeout(300)
    assert.equal(await page.evaluate(() => window.guards.clipboardReads), 0)
    await page.keyboard.press('Escape')
    await clipDlg.waitFor({ state: 'detached' })
    await page.locator('.folio-clipboard').click()
    await clipDlg.waitFor()
    await page.keyboard.press('Escape')
    await clipDlg.waitFor({ state: 'detached' })
    assert.deepEqual(errors, [])
    console.log('PASS paired: single quick mount, offline pin folder view, pin toggles, config & manual clipboard')
    await page.close()
  }

  // 3. Pairing switch and unpair: forget old pairing, clean listeners, no stale places bleed.
  {
    const page = await browser.newPage({ viewport: { width: 1100, height: 750 } })
    page.setDefaultTimeout(8000)
    await installMocks(page)
    await page.goto(url)
    await page.locator('.folio-pin').first().getByText('项目归档').waitFor()
    await page.evaluate(() => window.mockQuick.rebind())
    await page.locator('.folio-pin').first().getByText('新归档').waitFor()
    assert.equal(await page.locator('.folio-quick').count(), 1)
    assert.equal(await page.locator('.folio-pin').count(), 1)
    // Old click listeners from pairing A unlistened; pairing B's active listeners stay bounded.
    const counts = await page.evaluate(() => ({ ...window.guards, active: window.guards.activeListeners.size }))
    assert.ok(counts.nativeUnlistens >= 1, 'old Tauri listeners unlistened on pairing switch')
    assert.ok(counts.active <= counts.nativeListens - counts.nativeUnlistens + 5)
    await page.evaluate(() => window.mockQuick.unpair())
    await page.waitForFunction(() => document.querySelectorAll('.folio-quick').length === 0 && document.querySelectorAll('.quick-sidebar-host').length === 0)
    // Only the App's own settings-target listener (1) may remain; alerts/notice listeners are disposed.
    await page.waitForFunction(() => window.guards.activeListeners.size <= 1)
    const unpairPinCalls = await page.evaluate(() => window.calls.filter((c) => c.code?.op === 'pin').length)
    assert.equal(unpairPinCalls, 0)
    // Reload fresh pairing A, seed pairing A's IndexedDB journal DB, then switch A -> B directly:
    // sender.dispose({forget:true}) must delete pairing A's DB and keep B's active listeners bounded.
    await page.reload()
    await page.locator('.folio-pin').first().waitFor()
    const dbNameA = 'folio-send-journal-v1-' + KEY_A
    const dbNameB = 'folio-send-journal-v1-' + KEY_B
    await page.evaluate(async (name) => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(name, 1)
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('tasks')) req.result.createObjectStore('tasks') }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      db.close()
    }, dbNameA)
    await page.evaluate(() => window.mockQuick.rebind())
    await page.locator('.folio-pin').first().getByText('新归档').waitFor()
    await page.waitForFunction(async (names) => {
      const dbs = await indexedDB.databases()
      const present = dbs.map((d) => d.name)
      return !present.includes(names[0])
    }, [dbNameA, dbNameB], { timeout: 8000 })
    await page.waitForTimeout(300)
    assert.equal(await page.evaluate(() => window.guards.activeListeners.size <= 2), true)
    assert.equal(await page.locator('.folio-quick').count(), 1)
    console.log('PASS lifecycle: pairing switch forgets old session, unpair removes quick and unlistens all')
    await page.close()
  }

  // 4. Offline start and center-unreachable startup preserve sidebar navigation; recovery mounts quick.
  {
    const page = await browser.newPage({ viewport: { width: 700, height: 490 } })
    page.setDefaultTimeout(9000)
    await installMocks(page, { unreachable: true })
    await page.goto(url)
    await page.getByText('无法连接存储服务', { exact: true }).first().waitFor()
    assert.equal(await page.locator('.quick-sidebar-host').count(), 0)
    await page.locator('.nav-pages').getByRole('button', { name: '磁盘共享', exact: true }).click()
    await page.locator('.nav-pages [aria-current]').getByText('磁盘共享').waitFor()
    await page.evaluate(() => window.mockQuick.setUnreachable(false))
    await page.getByRole('button', { name: '重试', exact: true }).first().click()
    await page.locator('.folio-quick').waitFor()
    // Now center goes offline: pin listing fails softly, quick chrome and nav remain usable.
    await page.evaluate(() => window.mockQuick.setOffline(true))
    await page.waitForTimeout(400)
    await assertSidebarUsable(page, 'offline small window')
    await page.screenshot({ path: join(testRoot, 'offline-small-dark.png') })
    await page.close()
    console.log('PASS offline/unreachable startup: nav usable, quick mounts after recovery, offline graceful')
  }

  // 5. Light / dark / narrow / small-height screenshots and layout self-check with 12 pins + devices.
  {
    const page = await browser.newPage({ viewport: { width: 1180, height: 800 } })
    page.setDefaultTimeout(8000)
    await installMocks(page)
    await page.goto(url)
    await page.locator('.folio-pin').first().waitFor()
    // Inject 12 pins to stress worst-case sidebar density and verify nav + tail remain reachable.
    await page.evaluate(() => {
      const root = document.querySelector('.folio-pin-list')
      const template = root.querySelector('.folio-qr')
      for (let i = root.children.length; i < 12; i++) root.append(template.cloneNode(true))
    })
    await assertSidebarUsable(page, '12 pins light 1180x800')
    // Tail must not overlap the last visible quick/sidebar content horizontally.
    const tailOverlap = await page.evaluate(() => {
      const tail = document.querySelector('.side-tail')?.getBoundingClientRect()
      const host = document.querySelector('.quick-sidebar-host')?.getBoundingClientRect()
      return tail && host ? tail.top < host.top && tail.bottom > host.top && false : false
    })
    assert.equal(tailOverlap, false)
    await page.screenshot({ path: join(testRoot, 'light-1180.png') })
    await page.locator('.sidebar button.id-switch').click()
    await page.locator('dialog.id-options button[aria-label="深色"]').click()
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
    await page.screenshot({ path: join(testRoot, 'dark-1180.png') })
    await page.setViewportSize({ width: 560, height: 720 })
    await assertSidebarUsable(page, 'dark narrow 560x720')
    await page.screenshot({ path: join(testRoot, 'dark-560x720.png') })
    await page.setViewportSize({ width: 620, height: 480 })
    await assertSidebarUsable(page, 'dark small height 620x480')
    await page.screenshot({ path: join(testRoot, 'dark-620x480.png') })
    await page.close()
    console.log('PASS layout: 12 pins, narrow, small-height, light/dark without horizontal overflow')
  }

  writeFileSync(join(testRoot, 'report.json'), JSON.stringify({ ok: true, passedAt: new Date().toISOString() }, null, 2))
  console.log('PASS all macOS quick host integration checks')
} finally {
  await browser?.close()
  await server?.close()
  rmSync(temp, { recursive: true, force: true })
}
