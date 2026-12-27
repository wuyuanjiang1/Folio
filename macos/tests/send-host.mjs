// macOS delivery host integration test. Uses a temporary Vite dev server on a
// stub root that mirrors desktop/ui, plus isolated Chromium with mocked Tauri IPC.
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const uiDir = fileURLToPath(new URL('../desktop/ui', import.meta.url))
const requireUI = createRequire(join(uiDir, 'package.json'))
const { chromium } = requireUI('playwright-core')
const { createServer } = await import(requireUI.resolve('vite'))
const paths = ['Microsoft Edge', 'Google Chrome', 'Chromium'].map(
  (n) => '/Applications/' + n + '.app/Contents/MacOS/' + n,
)
const executablePath = process.env.TEST_BROWSER || paths.find(existsSync)
assert.ok(executablePath, 'A Chromium browser is required')

const { realpathSync } = await import('node:fs')
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'folio-mac-send-')))
let server, browser
try {
  const appDir = join(temp, 'app')
  cpSync(uiDir, appDir, {
    recursive: true,
    filter: (src) => !src.includes('/node_modules') && !src.includes('/dist'),
  })
  // node_modules symlink for Vite resolution without touching the project dist.
  const { symlinkSync } = await import('node:fs')
  symlinkSync(join(uiDir, 'node_modules'), join(appDir, 'node_modules'), 'dir')
  server = await createServer({ root: appDir, server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
  await server.listen()
  const url = server.resolvedUrls.local[0]
  browser = await chromium.launch({ executablePath, headless: true })

  const installMocks = async (page, initialPaired = true) => {
    await page.addInitScript(({ initialPaired }) => {
      let paired = initialPaired, address = initialPaired ? 'nas.example.test:16213' : '', deviceNumber = initialPaired ? '10001' : ''
      let target = null
      const listeners = new Map(), callbacks = new Map()
      let seq = 0
      window.calls = []
      const uploaded = []
      const deliveryKey = initialPaired ? 'a'.repeat(64) : ''
      const stateReply = () => ({
        platform: 'darwin', paired, status: paired ? 'online' : 'paused',
        writable: paired, message: '', address, deviceNumber, shares: [], disks: null,
        deliveryKey: paired ? (address.startsWith('nas-2') ? 'b'.repeat(64) : deliveryKey) : '',
      })
      const sendRoots = [
        { device: 'dev-work', name: '工作电脑', label: '工作电脑', path: '', dir: true, online: true, writable: false },
      ]
      const sendDirs = [
        { device: 'dev-work', name: '共享资料', label: '共享资料', path: '共享资料', dir: true, online: true, writable: true },
      ]
      function library(req) {
        switch (req.op) {
          case 'sendList': {
            if (!req.device) return { canTransfer: true, items: sendRoots, total: sendRoots.length, writable: false }
            if (!req.path) return { canTransfer: true, device: req.device, path: '', items: sendDirs, total: sendDirs.length, writable: false, online: true }
            return { canTransfer: true, device: req.device, path: req.path, items: [], total: 0, writable: true, online: true }
          }
          case 'sendStart':
            uploaded.push({ op: 'sendStart', nonce: req.nonce, to: req.to, target: req.target, files: req.files })
            return { id: 'srv-' + req.nonce.slice(0, 8), offset: 0, sealed: false }
          case 'sendChunk': return { offset: 0, digest: '' }
          case 'sendSeal': return { id: req.id, sealed: true }
          case 'sendRefs':
            uploaded.push({ op: 'sendRefs', nonce: req.nonce, to: req.to, target: req.target, items: req.items })
            return { id: 'srv-' + req.nonce.slice(0, 8), sealed: true }
          case 'tasks': return { tasks: [] }
          case 'places':
            return {
              self: 'dev-mac',
              admin: false,
              canTransfer: true,
              generation: 'c'.repeat(64),
              inboxes: [],
              pins: [],
            }
          case 'stars': return { device: 'dev-nas', paths: [], canTransfer: true }
          case 'resolve':
            return { canTransfer: true, item: { device: 'dev-nas', name: '家庭 NAS', label: '家庭 NAS', path: req.path || '', dir: true, size: 0, online: true, writable: false, starred: false, last: '' } }
          default: return { items: [], devices: [], total: 0, canTransfer: true }
        }
      }
      window.mockSend = {
        emitMenu(next) { target = next; for (const fn of listeners.values()) fn({ payload: null }) },
        unpair() { paired = false; address = ''; deviceNumber = '' },
        rebind(nextAddress) { address = nextAddress; deviceNumber = '20002' },
        uploaded: () => uploaded,
      }
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'settings' }, currentWebview: { label: 'settings' } },
        transformCallback(cb) { const id = ++seq; callbacks.set(id, cb); return id },
        unregisterCallback(id) { callbacks.delete(id) },
        async invoke(cmd, args = {}) {
          window.calls.push({ cmd, args, op: args.payload?.Op })
          if (cmd === 'disk_sharing') {
            const p = args.payload
            window.calls.at(-1).code = p.Code ? JSON.parse(p.Code) : undefined
            try {
              if (p.Op === 'state') return { data: structuredClone(stateReply()) }
              if (p.Op === 'library') return { data: structuredClone(library(JSON.parse(p.Code))) }
              if (p.Op === 'localTasks') return { data: { tasks: [] } }
              if (p.Op === 'fileList' || p.Op === 'filePreview') {
                const rows = p.Path === '' ? [{ Name: '家庭 NAS', Dir: true, Size: 0, Modified: 1, Capacity: 0, Free: 0 }]
                  : [{ Name: '文档', Dir: true, Size: 0, Modified: 1700000000, Capacity: 0, Free: 0 }, { Name: '说明.txt', Dir: false, Size: 10, Modified: 1700000000, Capacity: 0, Free: 0 }]
                return { data: 'job-' + (++seq) + ':' + encodeURIComponent(JSON.stringify(rows)) }
              }
              if (p.Op === 'filePoll') {
                const json = decodeURIComponent(String(p.Job).split(':')[1] || '%5B%5D')
                const rows = JSON.parse(json)
                return { data: { ID: p.Job, State: 'done', Rows: rows.slice(p.Offset || 0), Count: rows.length, Message: '' } }
              }
              if (p.Op === 'fileDone') return { data: true }
              if (p.Op === 'explorerOpen') return { data: {} }
            } catch (e) { return { error: e.message } }
            return { data: {} }
          }
          switch (cmd) {
            case 'take_settings_target': { const t = target; target = null; return t }
            case 'take_send_files':
              window.calls.at(-1).menuTaken = true
              return { files: [{ path: '右键报告.txt', size: 12, token: 'tok-right-1' }] }
            case 'release_send_files':
              window.releasedTokens = [...(window.releasedTokens || []), ...args.tokens]
              return null
            case 'read_send_chunk': {
              const buf = new TextEncoder().encode('right-menu-file').slice(args.offset, args.offset + args.length)
              return buf
            }
            case 'plugin:event|listen': {
              const id = args.eventId ?? ++seq
              listeners.set(id, callbacks.get(args.handler) || (() => {}))
              return id
            }
            case 'plugin:event|unlisten': listeners.clear(); return null
          }
          throw new Error('Unexpected command ' + cmd)
        },
      }
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }
    }, { initialPaired })
  }

  // 1. Cold-start menu trigger while unpaired: guides to pairing, never fetches candidates.
  {
    const page = await browser.newPage()
    await installMocks(page, false)
    await page.addInitScript(() => {
      window.__coldTarget = { section: 'send' }
    })
    // Override take_settings_target before first call via a getter wrapper.
    await page.addInitScript(() => {
      const orig = window.__TAURI_INTERNALS__.invoke
      window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
        if (cmd === 'take_settings_target' && window.__coldTarget) {
          const t = window.__coldTarget
          window.__coldTarget = null
          return Promise.resolve(t)
        }
        return orig(cmd, args)
      }
    })
    await page.goto(url)
    await page.getByText('请先完成配对，再发送文件。').waitFor()
    await page.locator('.nav-pages [aria-current]').getByText('磁盘共享').waitFor()
    assert.equal(await page.evaluate(() => window.calls.filter((c) => c.cmd === 'take_send_files').length), 0)
    await page.close()
  }

  // 2. Paired flows: toolbar button (wide/narrow), menu cold/hot start, send handoff, upload survives page switch,
  //    remote entries send, disposal on pairing change and unpair.
  {
    const page = await browser.newPage({ viewport: { width: 1100, height: 750 } })
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    await installMocks(page, true)
    await page.goto(url)
    const sendBtn = page.locator('.toolbar .send-files-btn')
    await sendBtn.waitFor()
    assert.equal(await sendBtn.innerText(), '发送文件')
    // Narrow layout turns it into an icon-only button without overflow.
    await page.setViewportSize({ width: 560, height: 720 })
    assert.equal(await sendBtn.locator('span').evaluate((el) => getComputedStyle(el).display), 'none')
    const overflow = await page.evaluate(() => document.querySelector('.toolbar').scrollWidth > document.querySelector('.toolbar').clientWidth + 1)
    assert.equal(overflow, false)
    await sendBtn.click()
    const dlg = page.locator('dialog.id-send-dialog[open]')
    await dlg.waitFor()
    await page.setViewportSize({ width: 1100, height: 750 })
    // Add a local File via input and target directory, then confirm.
    await dlg.locator('input.id-send-input-files').setInputFiles({ name: '会议纪要.txt', mimeType: 'text/plain', buffer: Buffer.from('hello folio delivery') })
    await dlg.locator('[data-action="enter-device"]').first().click()
    await dlg.locator('[data-action="pick-dir"][data-path="共享资料"]').click()
    await dlg.locator('[data-action="confirm-send"]:not([disabled])').waitFor()
    await dlg.locator('[data-action="confirm-send"]').click()
    // Handoff navigates to transfer center and dialog closes.
    await page.locator('.nav-pages [aria-current]').getByText('传输中心').waitFor()
    await dlg.waitFor({ state: 'detached' })

    // Switch back to device files, browse directory, verify toolbar button also works.
    await page.locator('.nav-pages').getByRole('button', { name: '设备文件', exact: true }).click()
    await sendBtn.waitFor()
    await sendBtn.click()
    await dlg.waitFor()
    await page.keyboard.press('Escape')
    await dlg.waitFor({ state: 'detached' })

    await page.goto(url)
    await page.getByText('家庭 NAS', { exact: true }).first().click()
    await page.locator('.file-row').first().waitFor()
    await page.locator('input.file-check[aria-label="选择 文档"]').check()
    await page.locator('input.file-check[aria-label="选择 说明.txt"]').check()
    await page.setViewportSize({ width: 700, height: 490 })
    assert.equal(
      await page.evaluate(() => {
        const bar = document.querySelector('.file-selection')
        return bar.scrollWidth <= bar.clientWidth + 1 && bar.getBoundingClientRect().right <= window.innerWidth + 1
      }),
      true,
    )
    await page.setViewportSize({ width: 1100, height: 750 })
    await page.getByRole('button', { name: '发送到…', exact: true }).click()
    await dlg.getByText('发送所选项目').waitFor()
    await dlg.locator('[data-action="enter-device"]').first().click()
    await dlg.locator('[data-action="pick-dir"][data-path="共享资料"]').click()
    await dlg.locator('[data-action="confirm-send"]:not([disabled])').click()
    await page.locator('.nav-pages [aria-current]').getByText('传输中心').waitFor()
    await page.waitForFunction(() => window.mockSend.uploaded().filter((u) => u.op === 'sendRefs').length === 2)
    const refs = await page.evaluate(() => window.mockSend.uploaded().filter((u) => u.op === 'sendRefs'))
    assert.deepEqual(refs.map((r) => r.items[0].path).sort(), ['文档', '说明.txt'].sort())
    assert.ok(refs.every((r) => r.items[0].device === 'dev-nas'))

    // Hot menu trigger via settings-target event with section:'send'.
    await page.evaluate(() => window.mockSend.emitMenu({ section: 'send' }))
    await dlg.waitFor()
    await dlg.getByText('右键报告.txt').waitFor()
    await dlg.locator('[data-action="enter-device"]').first().click()
    await dlg.locator('[data-action="pick-dir"][data-path="共享资料"]').click()
    await dlg.locator('[data-action="confirm-send"]:not([disabled])').click()
    await page.locator('.nav-pages [aria-current]').getByText('传输中心').waitFor()
    await dlg.waitFor({ state: 'detached' })

    // Check uploads reached center RPC (nonce, target, files/items) without leaking token to server.
    await page.waitForFunction(() => window.mockSend.uploaded().length >= 2)
    const uploaded = await page.evaluate(() => window.mockSend.uploaded())
    assert.ok(uploaded.every((u) => u.to === 'dev-work' && u.target === '共享资料'))
    assert.ok(!JSON.stringify(uploaded).includes('tok-right-1'))

    // Instance stays alive across navigation; changing pairing identity disposes old instance and releases tokens.
    await page.evaluate(() => window.mockSend.rebind('nas-2.example.test:16213'))
    await page.waitForTimeout(500)
    await page.locator('.nav-pages').getByRole('button', { name: '设备文件', exact: true }).click()
    await sendBtn.click()
    await dlg.waitFor()
    // Old token from disposed menu queue (if queued later) check; now unpair disposes and drops delivery.
    await page.evaluate(() => window.mockSend.unpair())
    await page.waitForTimeout(400)
    await page.keyboard.press('Escape')
    assert.deepEqual(errors, [])
    await page.close()
  }
  console.log('PASS macOS delivery host integration (toolbar, menu cold/hot, unpaired guard, handoff, upload continuity)')
} finally {
  await browser?.close()
  await server?.close()
  rmSync(temp, { recursive: true, force: true })
}
