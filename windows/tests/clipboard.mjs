// Isolated acceptance test for clipboard.js + clipboard.css (contract v5.4).
// Run at the repository root with node windows/tests/clipboard.mjs
// Uses real local Microsoft Edge via playwright-core, an ephemeral 127.0.0.1
// static server for windows/ui, and in-memory clipboard/call mocks.
// Never touches the real OS clipboard, real disk shares, user files or network.

import http from 'node:http'
import path from 'node:path'
import { readFile, mkdir, writeFile, rm } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.resolve(__dirname, '../ui')
const REPO_DIR = path.resolve(__dirname, '../..')
const TMP_ROOT = path.join(REPO_DIR, 'build', 'clipboard')
const ARTIFACT_DIR = process.env.CLIPUI_TMP || path.join(TMP_ROOT, `run-${process.pid}`)
const EDGE_PATH = process.env.BROWSER_PATH || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    pathToFileURL(path.join(REPO_DIR, 'macos/desktop/ui/node_modules/playwright-core/index.mjs')).href,
    pathToFileURL(path.join(__dirname, '../../macos/desktop/ui/node_modules/playwright-core/index.mjs')).href,
    'playwright-core',
  ].filter(Boolean)
  for (const spec of candidates) {
    try { return await import(spec) } catch { /* next */ }
  }
  throw new Error('playwright-core not found')
}

const HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light" data-mode="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <link rel="stylesheet" href="/stylekit.css">
  <link rel="stylesheet" href="/base.css">
  <link rel="stylesheet" href="/clipboard.css">
  <title>Clipboard Isolated Test</title>
</head>
<body>
  <main style="padding:20px">
    <button id="launcher" type="button">剪贴板</button>
  </main>
  <script type="module" src="/boot.js"></script>
</body>
</html>`

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
}

function startServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        if (url.pathname === '/' || url.pathname === '/index.html') {
          res.writeHead(200, {
            'Content-Type': MIME['.html'],
            // Match desktop/webview CSP for images: self + blob:, never data:.
            'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'",
          })
          res.end(HTML)
          return
        }
        if (url.pathname === '/boot.js') {
          res.writeHead(200, { 'Content-Type': MIME['.js'] })
          res.end("import { openClipboard } from '/clipboard.js'\nimport { initStyle } from '/stylekit.js'\ninitStyle()\nwindow.__openClipboard = openClipboard\n")
          return
        }
        if (url.pathname === '/mock-backend.js') {
          res.writeHead(200, { 'Content-Type': MIME['.js'] })
          res.end(BACKEND)
          return
        }
        const name = path.basename(url.pathname)
        if (name !== url.pathname.slice(1) || !['stylekit.css', 'base.css', 'stylekit.js', 'clipboard.css', 'clipboard.js'].includes(name)) {
          res.writeHead(404)
          res.end('not found')
          return
        }
        const data = await readFile(path.join(UI_DIR, name))
        res.writeHead(200, { 'Content-Type': MIME[path.extname(name)] || 'application/octet-stream' })
        res.end(data)
      } catch {
        res.writeHead(500)
        res.end('error')
      }
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

// Installed via addInitScript before any page script: completely in-memory mock
// of navigator.clipboard, execCommand and ClipboardItem. Never touches OS clipboard.
const INIT_MOCK = `
(() => {
  const mem = { text: '', files: [], reads: 0, readTexts: 0, writes: [], writeTexts: [], items: [] }
  window.__mem = mem
  window.__externalRequests = []
  window.__xss = 0
  window.__storageWrites = 0
  window.__createdBlobs = new Set()
  window.__revokedBlobs = new Set()
  const origCreate = URL.createObjectURL.bind(URL)
  const origRevoke = URL.revokeObjectURL.bind(URL)
  URL.createObjectURL = (blob) => {
    const u = origCreate(blob)
    window.__createdBlobs.add(u)
    return u
  }
  URL.revokeObjectURL = (u) => {
    window.__revokedBlobs.add(u)
    return origRevoke(u)
  }
  const origSetItem = Storage.prototype.setItem
  Storage.prototype.setItem = function (...args) {
    window.__storageWrites++
    return origSetItem.apply(this, args)
  }

  class FakeClipboardItem {
    constructor(map) { this.map = map }
    get types() { return Object.keys(this.map) }
    getType(t) { return Promise.resolve(this.map[t]) }
  }
  window.ClipboardItem = FakeClipboardItem

  const fakeClipboard = {
    read: async () => {
      mem.reads++
      if (mem.readError) throw new Error('clipboard read denied')
      return mem.items
    },
    readText: async () => {
      mem.readTexts++
      if (mem.readError) throw new Error('clipboard read denied')
      return mem.text
    },
    write: async (items) => {
      mem.writes.push(items)
      for (const item of items || []) {
        for (const t of item.types || []) {
          if (t === 'text/plain') {
            const b = await item.getType(t)
            mem.text = await b.text()
          }
        }
      }
    },
    writeText: async (text) => {
      mem.writeTexts.push(text)
      mem.text = text
    },
  }
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    get() { return window.__disableClipboardApi ? undefined : fakeClipboard },
  })
  document.execCommand = (cmd) => {
    if (cmd === 'copy') {
      const sel = window.getSelection()
      if (sel && sel.toString()) {
        mem.writeTexts.push(sel.toString())
        mem.text = sel.toString()
        return true
      }
      const active = document.activeElement
      if (active && typeof active.value === 'string' && active.selectionStart !== active.selectionEnd) {
        const slice = active.value.slice(active.selectionStart, active.selectionEnd)
        mem.writeTexts.push(slice)
        mem.text = slice
        return true
      }
    }
    return false
  }
})()
`

// In-page mock backend implementing contract 4 over an in-memory map.
const BACKEND = `
window.__setupBackend = (cfg = {}) => {
  const calls = []
  const sends = []
  const notifies = []
  let closeCount = 0
  let seq = 0
  const store = new Map()
  const order = []
  const nowIso = () => new Date().toISOString()
  const expIso = () => new Date(Date.now() + 15 * 60000).toISOString()
  const b64 = (bytes) => {
    let s = ''
    for (const b of bytes) s += String.fromCharCode(b)
    return btoa(s)
  }
  const seed = (id, type, textOrBytes, from) => {
    const bytes = type === 'text' ? new TextEncoder().encode(textOrBytes) : Uint8Array.from(atob(textOrBytes), (c) => c.charCodeAt(0))
    store.set(id, { type, body: b64(bytes), bytes })
    order.unshift({ id, type, size: bytes.length, name: from || '书房电脑', created: nowIso(), expires: expIso() })
  }
  for (const s of cfg.seed || []) seed(s.id, s.type, s.body, s.name)
  const state = { calls, sends, notifies, store, order, selfId: cfg.selfId || '', get closeCount() { return closeCount } }
  window.__b = state
  state.bumpClose = () => { closeCount++ }

  state.call = async (req) => {
    if (window.__preCallHook) await window.__preCallHook(req)
    const previewBody = typeof req.body === 'string' ? req.body.slice(0, 32) : undefined
    calls.push({ ...req, body: previewBody })
    state.rawBodies = state.rawBodies || []
    if (req.op === 'clipPut') state.rawBodies.push(req.body)
    if (state.failOps && state.failOps[req.op]) throw new Error(state.failOps[req.op])
    if (req.op === 'clipList') {
      const now = Date.now()
      return {
        self: state.selfId || 'dev-self',
        targets: state.targets || [
          { device: 'dev-peer', name: '客厅书匣', online: true },
          { device: 'dev-off', name: '离线设备', online: false },
        ],
        items: order.filter((it) => !it.expires || Date.parse(it.expires) > now).slice(0, 20),
      }
    }
    if (req.op === 'clipPut') {
      const bytes = Uint8Array.from(atob(req.body), (c) => c.charCodeAt(0))
      const id = 'sent-' + (++seq)
      store.set(id, { type: req.type, body: req.body, bytes })
      order.unshift({ id, type: req.type, size: bytes.length, name: '本机设备', created: nowIso(), expires: expIso() })
      return { ok: true }
    }
    if (req.op === 'clipGet') {
      const entry = store.get(req.id)
      if (!entry) throw new Error('not found')
      return { type: entry.type, body: entry.body }
    }
    if (req.op === 'clipDrop') {
      store.delete(req.id)
      const idx = order.findIndex((it) => it.id === req.id)
      if (idx >= 0) order.splice(idx, 1)
      return { ok: true }
    }
    throw new Error('unexpected op ' + req.op)
  }
  state.send = (options) => {
    // Record dialog state at the exact moment send() is invoked.
    const openDialogs = Array.from(document.querySelectorAll('dialog.id-clip-dialog')).length
    const entries = (options && options.initial || []).map((it) => ({
      hasFile: !!(it.file && typeof it.file.slice === 'function'),
      path: it.path,
      size: it.size,
      matchesSize: it.file ? it.file.size === it.size : false,
      keys: Object.keys(it).sort(),
    }))
    sends.push({ initialCount: options?.initial?.length || 0, openDialogs, entries })
  }
  state.notify = (msg, kind) => { notifies.push(String(msg)) }
  state.open = () => {
    window.__lastClose = window.__openClipboard({
      call: state.call,
      send: state.send,
      notify: state.notify,
      onClose: state.bumpClose,
    })
    return typeof window.__lastClose
  }
  return state.open()
}

window.__dispatchPaste = (targetSelector, spec) => {
  const target = document.querySelector(targetSelector) || document
  const dt = new DataTransfer()
  if (spec.text != null) dt.setData('text/plain', spec.text)
  for (const f of spec.files || []) {
    const bytes = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))
    dt.items.add(new File([bytes], f.name, { type: f.type }))
  }
  const evt = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })
  return target.dispatchEvent(evt)
}

window.__setMemoryImage = (b64, mime = 'image/png') => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
  const blob = new Blob([bytes], { type: mime })
  window.__mem.text = ''
  window.__mem.items = [new window.ClipboardItem({ [mime]: blob })]
  window.__mem.files = [new File([bytes], 'clip-image.' + (mime === 'image/jpeg' ? 'jpg' : 'png'), { type: mime })]
}
window.__setMemoryFiles = (list) => {
  const files = list.map((f) => new File([Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))], f.name, { type: f.type }))
  window.__mem.text = ''
  window.__mem.items = []
  window.__mem.files = files
}
window.__setMemoryText = (text) => {
  const blob = new Blob([text], { type: 'text/plain' })
  window.__mem.text = text
  window.__mem.files = []
  window.__mem.items = [new window.ClipboardItem({ 'text/plain': blob })]
}
`

// Generate a real small PNG in-page via canvas (real browser encoder output).
async function makePngBase64(page, w = 32, h = 24, color = '#2864e9') {
  return page.evaluate(async ({ w, h, color }) => {
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = color
    ctx.fillRect(0, 0, w, h)
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'))
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let s = ''
    for (const b of bytes) s += String.fromCharCode(b)
    return btoa(s)
  }, { w, h, color })
}

// A structurally valid JPEG header (dimensions decodable) is not enough for Go's
// full decoder, so for tests use a real JPEG encoded by Edge canvas too.
async function makeJpegBase64(page, w = 24, h = 18) {
  return page.evaluate(async ({ w, h }) => {
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    canvas.getContext('2d').fillRect(0, 0, w, h)
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9))
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let s = ''
    for (const b of bytes) s += String.fromCharCode(b)
    return btoa(s)
  }, { w, h })
}

async function main() {
  await mkdir(ARTIFACT_DIR, { recursive: true })
  const { chromium } = await loadPlaywright()
  const { server, port } = await startServer()
  const origin = `http://127.0.0.1:${port}`
  const browser = await chromium.launch({ executablePath: EDGE_PATH, headless: true, args: ['--no-sandbox'] })
  const context = await browser.newContext({ viewport: { width: 960, height: 800 }, acceptDownloads: true })
  // Note: we never grant clipboard-read or clipboard-write permissions.
  await context.addInitScript(INIT_MOCK)

  const results = []
  async function run(name, fn) {
    try {
      await fn()
      results.push({ name, ok: true })
      console.log(`PASS  ${name}`)
    } catch (err) {
      results.push({ name, ok: false, error: err.message })
      console.error(`FAIL  ${name}\n      ${err.stack || err.message}`)
    }
  }
  const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assertion failed') }
  const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms))

  async function freshPage(theme = 'light') {
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    page.__errors = []
    page.__external = []
    page.on('pageerror', (e) => page.__errors.push(e.message))
    page.on('request', (req) => {
      const u = req.url()
      if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:')) page.__external.push(u)
    })
    await page.goto(origin + '/')
    await page.waitForFunction(() => typeof window.__openClipboard === 'function')
    await page.evaluate(async (t) => {
      await import('/stylekit.js').then((m) => m.setStyle(t))
    }, theme)
    await page.addScriptTag({ url: '/mock-backend.js' })
    return page
  }

  await run('同步返回 close 函数并打开全新模态窗，仅手动 clipList，不自动读取剪贴板或持久化', async () => {
    const page = await freshPage()
    const ret = await page.evaluate(async () => {
      const lsBefore = localStorage.length
      const ssBefore = sessionStorage.length
      const writesBefore = window.__storageWrites
      const type = window.__setupBackend()
      await new Promise((r) => setTimeout(r, 100))
      return {
        type,
        dialogCount: document.querySelectorAll('dialog.id-clip-dialog').length,
        modalOpen: document.querySelector('dialog.id-clip-dialog')?.open === true,
        reads: window.__mem.reads,
        readTexts: window.__mem.readTexts,
        textareaValue: document.querySelector('.id-clip-textarea').value,
        lsDelta: localStorage.length - lsBefore,
        ssDelta: sessionStorage.length - ssBefore,
        storageWrites: window.__storageWrites - writesBefore,
      }
    })
    assert(ret.type === 'function', 'openClipboard must synchronously return close function')
    assert(ret.dialogCount === 1 && ret.modalOpen, 'one open modal dialog expected')
    assert(ret.reads === 0 && ret.readTexts === 0, 'clipboard must never be read automatically')
    assert(ret.textareaValue === '', 'draft textarea must start empty')
    assert(ret.lsDelta === 0 && ret.ssDelta === 0 && ret.storageWrites === 0, 'must not write persistent storage')
    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  await run('手动粘贴按钮粘贴文字/图片、手动输入粘贴区不覆盖已有文字', async () => {
    const page = await freshPage()
    await page.evaluate(() => window.__setupBackend())
    const png = await makePngBase64(page)
    // 1. paste button reads in-memory text and appends/inserts without overwriting existing draft
    await page.fill('.id-clip-textarea', '已有内容|')
    await page.evaluate(() => window.__setMemoryText('新文字'))
    await page.click('[data-action="paste"]')
    await settle()
    const val = await page.inputValue('.id-clip-textarea')
    assert(val.includes('已有内容') && val.includes('新文字'), `expected merged text, got ${val}`)

    // 2. image from paste button -> preview shown, copyable, not auto-sent
    await page.evaluate((b64) => window.__setMemoryImage(b64, 'image/png'), png)
    await page.click('[data-action="paste"]')
    await settle(150)
    const preview = await page.evaluate(() => ({
      hidden: document.querySelector('.id-clip-preview').hidden,
      src: document.querySelector('.id-clip-preview-img').src,
      naturalWidth: document.querySelector('.id-clip-preview-img').naturalWidth,
      meta: document.querySelector('.id-clip-preview-meta').textContent,
    }))
    assert(!preview.hidden && preview.src.startsWith('blob:') && preview.naturalWidth > 0, 'image preview must be visible via blob: URL and load under CSP')
    assert(preview.meta.includes('PNG'), 'preview should show PNG meta')

    // copy preview image via 复制图片 button -> writes to in-memory clipboard
    await page.click('[data-action="copy-preview-image"]')
    await settle()
    const writes = await page.evaluate(() => window.__mem.writes.length)
    assert(writes >= 1, 'copy image should write to Clipboard API when available')
    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  await run('clipPut 契约参数、明确选目标（不自动默认/@center）、文本64KiB边界', async () => {
    const page = await freshPage()
    await page.evaluate(() => window.__setupBackend({ selfId: '@31a72b89abcdef0123456789abcdef' }))
    await settle()
    // self badge must show @ alias tail
    assert(await page.locator('.id-clip-self-code').isVisible(), 'self badge visible for @ alias')
    assert((await page.locator('.id-clip-self-code').textContent()).includes('31a72b'), 'self badge shows self.slice(1,7)')

    // No default selection, no @center option, cannot send before explicit target choice
    assert(await page.inputValue('.id-clip-target-select') === '', 'target must start unselected')
    const optionValues = await page.$$eval('.id-clip-target-select option', (opts) => opts.map((o) => o.value))
    assert(!optionValues.includes('@center'), 'must not offer @center target')
    await page.fill('.id-clip-textarea', '机密口令-不得出现在通知里-🚀')
    await page.click('[data-action="put"]')
    await settle(100)
    assert(await page.evaluate(() => window.__b.calls.filter((c) => c.op === 'clipPut').length) === 0, 'must NOT send clipPut without explicit target')
    assert(await page.isVisible('.id-clip-target-guide'), 'unselected guide shown')

    // Select specific target explicitly
    await page.selectOption('.id-clip-target-select', 'dev-peer')
    await page.click('[data-action="put"]')
    await settle(150)
    let info = await page.evaluate(() => ({
      ops: window.__b.calls,
      value: document.querySelector('.id-clip-textarea').value,
      notifies: window.__b.notifies,
      status: document.querySelector('.id-clip-status').textContent,
    }))
    const put = info.ops.find((c) => c.op === 'clipPut')
    assert(put && put.to === 'dev-peer' && put.type === 'text' && typeof put.body === 'string', 'clipPut fields must be to/type/body')
    const decoded = await page.evaluate((b64) => new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))), await page.evaluate(() => window.__b.rawBodies[0]))
    assert(decoded === '机密口令-不得出现在通知里-🚀', 'clipPut body must be exact base64 of UTF-8 text')
    assert(info.value === '', 'draft cleared after successful put')
    assert(info.notifies.every((n) => !n.includes('机密口令')), 'notify must never include sensitive content')
    assert(!info.status.includes('机密口令'), 'status line must not echo sensitive content')

    // Exact 64 KiB accepted; 64 KiB + 1 rejected without clipPut
    const before = await page.evaluate(() => window.__b.rawBodies.length)
    await page.evaluate(() => { document.querySelector('.id-clip-textarea').value = 'a'.repeat(65536); document.querySelector('.id-clip-textarea').dispatchEvent(new Event('input')) })
    await page.click('[data-action="put"]')
    await settle(150)
    const afterExact = await page.evaluate(() => window.__b.rawBodies.length)
    assert(afterExact === before + 1, '64 KiB text should be sent')

    await page.evaluate(() => { document.querySelector('.id-clip-textarea').value = 'a'.repeat(65537); document.querySelector('.id-clip-textarea').dispatchEvent(new Event('input')) })
    await page.click('[data-action="put"]')
    await settle(150)
    const afterOver = await page.evaluate(() => window.__b.rawBodies.length)
    assert(afterOver === afterExact, '64 KiB + 1 text must be rejected client-side')
    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  await run('发送图片：粘贴 PNG/JPEG 预览并 clipPut image/png / image/jpeg', async () => {
    const page = await freshPage()
    await page.evaluate(() => window.__setupBackend())
    await settle(80)
    await page.selectOption('.id-clip-target-select', 'dev-peer')
    const jpg = await makeJpegBase64(page)
    await page.evaluate((b64) => {
      window.__dispatchPaste('.id-clip-textarea', { files: [{ name: 'shot.jpg', type: 'image/jpeg', b64 }] })
    }, jpg)
    await settle(150)
    assert(await page.isVisible('.id-clip-preview'), 'JPEG preview visible after paste event')
    await page.click('[data-action="put"]')
    await settle(150)
    const put = await page.evaluate(() => window.__b.calls.filter((c) => c.op === 'clipPut').pop())
    assert(put && put.type === 'image/jpeg', 'JPEG clipPut must use image/jpeg')
    await page.close()
  })

  await run('Ctrl+V 合成事件粘贴文字、图片，超过700KB图片与文件先关闭剪贴板再 send({initial})', async () => {
    const page = await freshPage()
    const orderCheck = await page.evaluate(() => {
      let closeAtSend = false
      window.__setupBackend()
      // Instrument onClose order via send mock override below
      return typeof window.__lastClose
    })
    assert(orderCheck === 'function')
    const png = await makePngBase64(page)

    // Synthetic Ctrl+V text paste event
    const notCanceledText = await page.evaluate(() => window.__dispatchPaste('.id-clip-textarea', { text: '<img src=x onerror="window.__xss=1">你好' }))
    assert(notCanceledText === false, 'paste event must be preventDefaulted by handler')
    await settle(80)
    assert((await page.inputValue('.id-clip-textarea')).includes('<img src=x onerror="window.__xss=1">你好'), 'text pasted as plain text')

    // Normal image via paste event -> staged preview, not send dialog
    await page.evaluate((b64) => window.__dispatchPaste('.id-clip-textarea', { files: [{ name: 'a.png', type: 'image/png', b64 }] }), png)
    await settle(120)
    assert(await page.isVisible('.id-clip-preview'), 'small image paste should preview')
    assert((await page.evaluate(() => window.__b.sends.length)) === 0, 'small image must not go to send dialog')

    // Large image (>700 KiB) -> close clipboard first then send({initial})
    const bigB64 = Buffer.alloc(701 * 1024, 0x41).toString('base64')
    await page.evaluate((b64) => window.__dispatchPaste('.id-clip-dialog', { files: [{ name: 'huge.png', type: 'image/png', b64 }] }), bigB64)
    await settle(150)
    const large = await page.evaluate(() => ({
      sends: window.__b.sends,
      dialogs: document.querySelectorAll('dialog.id-clip-dialog').length,
      closeCount: window.__b.closeCount,
    }))
    assert(large.sends.length === 1, 'large image must trigger one send() call')
    assert(large.sends[0].openDialogs === 0, 'clipboard modal must already be closed/removed before send()')
    assert(large.closeCount === 1, 'onClose must have fired before send()')
    const ent = large.sends[0].entries[0]
    assert(ent.hasFile && ent.matchesSize && ent.size === 701 * 1024, 'send initial item needs {path,size,file}')
    assert(JSON.stringify(ent.keys) === JSON.stringify(['file', 'path', 'size']), `initial entry keys must be {path,size,file}, got ${JSON.stringify(ent.keys)}`)
    assert(!ent.path.startsWith('.'), 'file path must not start with dot')
    assert(large.dialogs === 0, 'no clipboard dialog left')

    // Non-image file via file picker -> send dialog
    await page.evaluate(() => window.__openClipboard({ call: window.__b.call, send: window.__b.send, notify: window.__b.notify }))
    const txtB64 = Buffer.from('hello file body').toString('base64')
    await page.locator('.id-clip-file-input').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(txtB64, 'base64') })
    await settle(120)
    const fileSend = await page.evaluate(() => window.__b.sends)
    assert(fileSend.length === 2 && fileSend[1].entries[0].path === 'notes.txt' && fileSend[1].openDialogs === 0, 'file input must hand off to send')

    // Non-image file via paste -> send dialog
    await page.evaluate(() => window.__openClipboard({ call: window.__b.call, send: window.__b.send }))
    await page.evaluate((b64) => window.__dispatchPaste('.id-clip-textarea', { files: [{ name: 'doc.pdf', type: 'application/pdf', b64 }] }), txtB64)
    await settle(120)
    const pdfSend = await page.evaluate(() => window.__b.sends)
    assert(pdfSend.length === 3 && pdfSend[2].entries[0].path === 'doc.pdf', 'pasted PDF must hand off to send')

    // Confirm handed File really carries bytes in browser
    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  await run('收件箱选项卡：查看文字/图片、复制、删除与过期错误处理', async () => {
    const page = await freshPage()
    const png = await makePngBase64(page)
    await page.evaluate(({ png }) => window.__setupBackend({
      seed: [
        { id: 'm1', type: 'text', body: '收到的机密 <b>不可解析HTML</b>', name: '<script>window.__xss=3</script>设备A' },
        { id: 'm2', type: 'image/png', body: png, name: '手机' },
      ],
    }), { png })
    await settle(120)
    await page.click('[data-action="tab-inbox"]')
    await settle(120)
    const cards = await page.locator('.id-clip-item').count()
    assert(cards === 2, 'two inbox cards expected')
    assert((await page.evaluate(() => window.__xss)) === 0, 'XSS payload must not execute')
    const cardText = await page.locator('.id-clip-item[data-id="m1"] .id-clip-item-sender').textContent()
    assert(cardText.includes('<script>'), 'device name rendered as plain textContent')
    assert((await page.evaluate(() => document.querySelectorAll('.id-clip-item img[src="x"]').length)) === 0, 'no HTML concatenation')

    // Before clicking 查看/复制, clipGet not called yet
    assert(await page.evaluate(() => window.__b.calls.filter((c) => c.op === 'clipGet').length) === 0, 'inbox must not prefetch bodies automatically')

    await page.click('.id-clip-item[data-id="m1"] [data-action="item-view"]')
    await settle(120)
    const taVal = await page.locator('.id-clip-item[data-id="m1"] .id-clip-item-text').inputValue()
    assert(taVal === '收到的机密 <b>不可解析HTML</b>', 'viewed text must be exact')

    await page.click('.id-clip-item[data-id="m1"] [data-action="item-copy"]')
    await settle(120)
    const memText = await page.evaluate(() => window.__mem.text)
    assert(memText === '收到的机密 <b>不可解析HTML</b>', 'copy must write exact text to in-memory clipboard')

    // Image view + save download
    await page.click('.id-clip-item[data-id="m2"] [data-action="item-view"]')
    await settle(120)
    const src = await page.locator('.id-clip-item[data-id="m2"] .id-clip-item-img').getAttribute('src')
    assert(src.startsWith('blob:'), 'image detail uses blob: URL allowed by CSP')
    const dlPromise = page.waitForEvent('download', { timeout: 5000 })
    await page.click('.id-clip-item[data-id="m2"] [data-action="save-image"]')
    const dl = await dlPromise
    assert(dl.suggestedFilename().endsWith('.png'), 'save image downloads a .png file')
    const dlPath = path.join(ARTIFACT_DIR, 'downloaded-test.png')
    await dl.saveAs(dlPath)
    const saved = await readFile(dlPath)
    assert(Buffer.compare(saved, Buffer.from(png, 'base64')) === 0, 'downloaded PNG bytes must match original')

    // Drop item
    await page.click('.id-clip-item[data-id="m1"] [data-action="item-drop"]')
    await settle(120)
    assert(await page.locator('.id-clip-item[data-id="m1"]').count() === 0, 'dropped item removed from list')
    assert(await page.evaluate(() => window.__b.calls.some((c) => c.op === 'clipDrop' && c.id === 'm1')), 'clipDrop called')

    // Missing/expired body error on a not-yet-cached item
    await page.evaluate(() => {
      window.__b.order.push({ id: 'gone', type: 'text', size: 4, name: '旧设备', created: new Date().toISOString(), expires: new Date(Date.now() + 1000).toISOString() })
    })
    await page.click('[data-action="refresh-inbox"]')
    await settle(100)
    await page.click('.id-clip-item[data-id="gone"] [data-action="item-copy"]')
    await settle(120)
    assert((await page.locator('.id-clip-status').textContent()).includes('过期'), 'expired error shown without content')
    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  await run('普通 HTTP 无 Clipboard API：Ctrl+V 粘贴、Ctrl+C 复制降级与保存图片', async () => {
    const page = await freshPage()
    await page.evaluate(() => {
      window.__disableClipboardApi = true // simulates plain non-secure HTTP context
      window.__setupBackend({ seed: [{ id: 't1', type: 'text', body: 'HTTP文字复制内容', name: '电脑B' }] })
    })
    await settle(120)
    // 粘贴按钮 falls back to Ctrl+V hint without throwing
    await page.click('[data-action="paste"]')
    await settle(60)
    const hint = await page.locator('.id-clip-status').textContent()
    assert(hint.includes('Ctrl+V'), 'paste button should hint Ctrl+V when API missing')

    // Ctrl+V event still pastes text
    await page.evaluate(() => window.__dispatchPaste('.id-clip-textarea', { text: '键盘粘贴文字' }))
    assert((await page.inputValue('.id-clip-textarea')).includes('键盘粘贴文字'))

    // 复制 button uses selection + execCommand fallback
    await page.click('[data-action="copy-draft"]')
    await settle(60)
    assert(await page.evaluate(() => window.__mem.text.includes('键盘粘贴文字')), 'execCommand copy fallback must copy text')

    // Inbox copy button when Clipboard API missing -> selection + execCommand
    await page.click('[data-action="tab-inbox"]')
    await settle(120)
    await page.click('.id-clip-item[data-id="t1"] [data-action="item-copy"]')
    await settle(120)
    assert(await page.evaluate(() => window.__mem.text === 'HTTP文字复制内容'), 'inbox copy fallback must copy text via selection')

    // Image copy fallback when Clipboard API missing -> selection hint or execCommand, plus save image works
    const png = await makePngBase64(page)
    await page.evaluate((b64) => {
      window.__b.store.set('img1', { type: 'image/png', body: b64, bytes: Uint8Array.from(atob(b64), c => c.charCodeAt(0)) })
      window.__b.order.push({ id: 'img1', type: 'image/png', size: 100, name: '电脑C', created: new Date().toISOString(), expires: new Date(Date.now() + 900000).toISOString() })
      return true
    }, png)
    await page.click('[data-action="refresh-inbox"]')
    await settle(100)
    await page.click('.id-clip-item[data-id="img1"] [data-action="item-copy"]')
    await settle(150)
    const imgStatus = await page.locator('.id-clip-status').textContent()
    assert(imgStatus.includes('Ctrl+C') || imgStatus.includes('已复制'), `image copy fallback status unexpected: ${imgStatus}`)
    const dlPromise = page.waitForEvent('download', { timeout: 5000 })
    await page.click('.id-clip-item[data-id="img1"] [data-action="item-save"]')
    const dl = await dlPromise
    assert(dl.suggestedFilename().endsWith('.png'), 'save image fallback works without Clipboard API')
    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  await run('不拼 HTML / 不外连 / 无 URL 注入：文本中的 http(s) 链接不生成可点外链', async () => {
    const page = await freshPage()
    await page.evaluate(() => window.__setupBackend({ seed: [{ id: 'u1', type: 'text', body: 'https://evil.example.com/track?token=secret', name: 'X' }] }))
    await settle(100)
    await page.click('[data-action="tab-inbox"]')
    await settle(100)
    await page.click('.id-clip-item[data-id="u1"] [data-action="item-view"]')
    await settle(100)
    const anchors = await page.evaluate(() => Array.from(document.querySelectorAll('.id-clip-dialog a')).map((a) => a.href))
    assert(anchors.every((h) => h.startsWith('blob:') || h.startsWith(location.origin)), 'only local blob: download links allowed, got ' + anchors.join(','))
    assert(page.__external.length === 0, 'external requests attempted: ' + page.__external.join(','))
    await page.close()
  })

  await run('关闭清理函数幂等、Esc/遮罩关闭回调一次、重复打开替换旧窗口、无残留监听器报错', async () => {
    const page = await freshPage()
    await page.evaluate(() => window.__setupBackend())
    await page.evaluate(() => { window.__c1 = window.__lastClose })
    // close() twice -> onClose once, DOM removed
    const r1 = await page.evaluate(() => {
      window.__c1()
      window.__c1()
      return { dialogs: document.querySelectorAll('dialog.id-clip-dialog').length, closes: window.__b.closeCount }
    })
    assert(r1.dialogs === 0 && r1.closes === 1, `cleanup failed: ${JSON.stringify(r1)}`)

    // Esc closes
    await page.evaluate(() => window.__setupBackend())
    await page.keyboard.press('Escape')
    await settle(60)
    assert(await page.locator('dialog.id-clip-dialog').count() === 0, 'Esc must close modal')

    // Re-open replaces previous, calling close on stale handle does not close new dialog
    await page.evaluate(() => { window.__setupBackend() })
    const staleTest = await page.evaluate(() => {
      const firstClose = window.__lastClose
      window.__setupBackend()
      firstClose()
      return document.querySelectorAll('dialog.id-clip-dialog').length
    })
    assert(staleTest === 1, 'stale close handle must not close newer instance')
    await page.evaluate(() => window.__lastClose())
    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  await run('无目标时给出跨设备复制/15分钟会话引导，Blob URL 替换与 close 时全部回收', async () => {
    const page = await freshPage()
    await page.evaluate(() => {
      window.__setupBackend({ selfId: '@aaaaaaaa11bbbbbb22cccccc33dddddd' })
    })
    await settle(100)
    // Simulate empty targets from backend
    await page.evaluate(() => { window.__b.targets = []; return true })
    await page.click('[data-action="refresh-targets"]')
    await settle(120)
    assert(await page.isVisible('.id-clip-target-guide'), 'empty-target guide must be visible')
    const guideText = await page.locator('.id-clip-target-guide').textContent()
    assert(guideText.includes('跨设备复制') && guideText.includes('15 分钟'), 'guide mentions permission and 15-min session binding')
    assert((await page.locator('.id-clip-self-code').textContent()).includes('aaaaaa'), 'self alias tail shown')
    // Attempting send without target must not emit clipPut
    await page.fill('.id-clip-textarea', '不应发出')
    await page.click('[data-action="put"]')
    await settle(60)
    assert(await page.evaluate(() => window.__b.calls.filter((c) => c.op === 'clipPut').length) === 0, 'no clipPut without target')

    // Blob URL lifecycle: stage image 1, replace with image 2 (old URL revoked), close modal (remaining URLs revoked)
    const png1 = await makePngBase64(page, 20, 20, '#2864e9')
    const png2 = await makePngBase64(page, 30, 20, '#d04040')
    await page.evaluate((b64) => window.__dispatchPaste('.id-clip-textarea', { files: [{ name: '1.png', type: 'image/png', b64 }] }), png1)
    await settle(120)
    const url1 = await page.getAttribute('.id-clip-preview-img', 'src')
    assert(url1.startsWith('blob:'), 'preview 1 uses blob URL')

    await page.evaluate((b64) => window.__dispatchPaste('.id-clip-textarea', { files: [{ name: '2.png', type: 'image/png', b64 }] }), png2)
    await settle(120)
    const url2 = await page.getAttribute('.id-clip-preview-img', 'src')
    assert(url2 !== url1 && url2.startsWith('blob:'), 'preview 2 uses distinct blob URL')
    const revokedAfterReplace = await page.evaluate((u) => window.__revokedBlobs.has(u), url1)
    assert(revokedAfterReplace, 'replaced preview URL must be revoked immediately')

    // Open inbox image detail so an entry URL exists, then close modal and check all live URLs revoked
    await page.evaluate(({ png }) => {
      window.__b.targets = [{ device: 'dev-peer', name: '客厅书匣', online: true }]
      window.__b.store.set('liveimg', { type: 'image/png', body: png, bytes: Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) })
      window.__b.order.push({ id: 'liveimg', type: 'image/png', size: 100, name: 'A', created: new Date().toISOString(), expires: new Date(Date.now() + 900000).toISOString() })
    }, { png: png1 })
    await page.click('[data-action="tab-inbox"]')
    await settle(100)
    await page.click('.id-clip-item[data-id="liveimg"] [data-action="item-view"]')
    await settle(100)
    const itemSrc = await page.getAttribute('.id-clip-item[data-id="liveimg"] .id-clip-item-img', 'src')
    await page.click('[data-action="close"]')
    await settle(60)
    const leaked = await page.evaluate(([u2, ui]) => [u2, ui].filter((u) => !window.__revokedBlobs.has(u)), [url2, itemSrc])
    assert(leaked.length === 0, `unrevoked blob URLs after close: ${leaked.length}`)
    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  await run('fake clock：25秒自动刷新条目不变时保留展开详情与操作焦点（含中心离线）', async () => {
    const page = await freshPage()
    await page.clock.install({ time: Date.now() })
    await page.evaluate(() => {
      window.__setupBackend({
        seed: [
          { id: 'k1', type: 'text', body: '刷新前正在阅读的正文', name: '设备A' },
          { id: 'k2', type: 'text', body: '第二条', name: '设备B' },
        ],
      })
    })
    await settle(100)
    await page.click('[data-action="tab-inbox"]')
    await settle(120)
    await page.click('.id-clip-item[data-id="k1"] [data-action="item-view"]')
    await settle(120)
    await page.focus('.id-clip-item[data-id="k1"] [data-action="item-copy"]')

    const before = await page.evaluate(() => ({
      open: document.querySelector('.id-clip-item[data-id="k1"]').dataset.open,
      active: document.activeElement?.dataset?.action,
      nodeCount: document.querySelectorAll('.id-clip-item').length,
    }))
    assert(before.open === 'true' && before.active === 'item-copy', 'precondition: card open and focus on copy button')

    // Advance 25s with center reachable; same items should not collapse or drop focus.
    await page.clock.fastForward(25000)
    await settle(120)
    const afterRefresh = await page.evaluate(() => ({
      open: document.querySelector('.id-clip-item[data-id="k1"]').dataset.open,
      active: document.activeElement?.dataset?.action,
      taValue: document.querySelector('.id-clip-item[data-id="k1"] .id-clip-item-text')?.value,
    }))
    assert(afterRefresh.open === 'true' && afterRefresh.taValue === '刷新前正在阅读的正文', '25s refresh must keep detail open with content')
    assert(afterRefresh.active === 'item-copy', 'focus on action button must survive 25s refresh')

    // Now simulate center offline on next periodic tick: item stays, focus stays, error banner non-destructive.
    await page.evaluate(() => { window.__b.failOps = { clipList: '模拟中心离线' } })
    await page.clock.fastForward(25000)
    await settle(120)
    const afterOffline = await page.evaluate(() => ({
      open: document.querySelector('.id-clip-item[data-id="k1"]')?.dataset.open,
      active: document.activeElement?.dataset?.action,
      cards: document.querySelectorAll('.id-clip-item').length,
    }))
    assert(afterOffline.open === 'true' && afterOffline.cards === 2 && afterOffline.active === 'item-copy', 'offline refresh must not collapse cards or steal focus')

    // Reorder items so k2 comes before k1: node identity, open detail and focus on k1's button must survive.
    await page.evaluate(() => { window.__b.failOps = {}; window.__b.order.sort((a, b) => b.id.localeCompare(a.id)) })
    await page.evaluate(() => { document.querySelector('[data-action="refresh-inbox"]').click() })
    await settle(120)
    const orderInfo = await page.evaluate(() => ({
      firstId: document.querySelector('.id-clip-item')?.dataset.id,
      open: document.querySelector('.id-clip-item[data-id="k1"]')?.dataset.open,
      active: document.activeElement?.dataset?.action,
    }))
    assert(orderInfo.firstId === 'k2' && orderInfo.open === 'true' && orderInfo.active === 'item-copy', `reordering keeps open detail and focus: ${JSON.stringify(orderInfo)}`)

    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  await run('到期清扫：中心离线且切到发送页也清除正文/回收图片URL并禁复制保存；无expires兼容', async () => {
    const page = await freshPage()
    await page.clock.install({ time: new Date('2026-12-27T08:00:00Z').getTime() })
    const png = await makePngBase64(page)
    await page.evaluate(({ png }) => {
      const now = Date.now()
      const short = new Date(now + 5000).toISOString()
      window.__setupBackend({
        seed: [
          { id: 'imgExp', type: 'image/png', body: png, name: '设备图' },
        ],
      })
      // Override expiry to 5s from fake now for image, and add short-lived text + no-expires legacy item
      window.__b.order.find((it) => it.id === 'imgExp').expires = short
      const tBytes = new TextEncoder().encode('五秒后过期的文字')
      let bin = ''; for (const b of tBytes) bin += String.fromCharCode(b)
      window.__b.store.set('txtExp', { type: 'text', body: btoa(bin), bytes: tBytes })
      window.__b.order.unshift({ id: 'txtExp', type: 'text', size: tBytes.length, name: '设备T', created: new Date(now).toISOString(), expires: short })
      window.__b.store.set('legacyNoExp', { type: 'text', body: window.__b.store.get('txtExp').body, bytes: tBytes })
      window.__b.order.push({ id: 'legacyNoExp', type: 'text', size: tBytes.length, name: '旧版无过期' }) // no expires
    }, { png })
    await settle(100)
    await page.click('[data-action="tab-inbox"]')
    await settle(120)

    // Load detail + blob URL for image, detail for short text
    await page.click('.id-clip-item[data-id="imgExp"] [data-action="item-view"]')
    await page.click('.id-clip-item[data-id="txtExp"] [data-action="item-view"]')
    await settle(150)
    const imgUrl = await page.getAttribute('.id-clip-item[data-id="imgExp"] .id-clip-item-img', 'src')
    assert(imgUrl && imgUrl.startsWith('blob:'), 'image detail loaded with blob URL')
    const liveDetailSrc = imgUrl

    // Switch to compose tab (background inbox) and simulate center offline (clipList fails)
    await page.click('[data-action="tab-compose"]')
    await page.evaluate(() => { window.__b.failOps = { clipList: '中心离线' } })

    // Advance fake clock past expires (5s expiry + 1s sweep interval -> 7s) without loadList succeeding.
    await page.clock.fastForward(7000)
    await settle(150)

    const afterExpiry = await page.evaluate(() => ({
      imgDetailHtml: document.querySelector('.id-clip-item[data-id="imgExp"] .id-clip-item-detail').childNodes.length,
      txtDetailHtml: document.querySelector('.id-clip-item[data-id="txtExp"] .id-clip-item-detail').childNodes.length,
      imgCopyDisabled: document.querySelector('.id-clip-item[data-id="imgExp"] [data-action="item-copy"]').disabled,
      imgSaveDisabled: document.querySelector('.id-clip-item[data-id="imgExp"] [data-action="item-save"]').disabled,
      txtCopyDisabled: document.querySelector('.id-clip-item[data-id="txtExp"] [data-action="item-copy"]').disabled,
      legacyDisabled: document.querySelector('.id-clip-item[data-id="legacyNoExp"] [data-action="item-copy"]').disabled,
    }))
    const stillLive = await page.evaluate((u) => ({ revoked: window.__revokedBlobs.has(u) }), liveDetailSrc)
    assert(stillLive.revoked, 'expired image object URL must be revoked even when offline and on compose tab')
    assert(afterExpiry.imgDetailHtml === 0 && afterExpiry.txtDetailHtml === 0, 'expired detail DOM content must be cleared')
    assert(afterExpiry.imgCopyDisabled && afterExpiry.imgSaveDisabled && afterExpiry.txtCopyDisabled, 'expired items must have copy/save disabled')
    assert(!afterExpiry.legacyDisabled, 'legacy item without expires must stay usable')
    // cached plaintext in DOM/memory for expired text is gone
    assert(await page.locator('.id-clip-item-text', { hasText: '五秒后过期的文字' }).count() === 0, 'expired text must not remain in DOM')

    // Attempt quick-save via stale reference / legacy copy still works; expired cannot copy or save.
    const writesBefore = await page.evaluate(() => window.__mem.writes.length + window.__mem.writeTexts.length)
    await page.click('.id-clip-item[data-id="imgExp"] [data-action="item-copy"]').catch(() => {})
    await settle(60)
    const writesAfter = await page.evaluate(() => window.__mem.writes.length + window.__mem.writeTexts.length)
    assert(writesAfter === writesBefore, 'expired item must not write to clipboard')

    // Legacy item without expires can still be viewed and copied after time passes.
    await page.click('[data-action="tab-inbox"]')
    await page.click('.id-clip-item[data-id="legacyNoExp"] [data-action="item-view"]')
    await settle(120)
    assert(await page.locator('.id-clip-item[data-id="legacyNoExp"] .id-clip-item-text').inputValue() === '五秒后过期的文字', 'no-expires legacy fixture text remains readable')

    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  await run('慢 clipGet 竞态：弹窗关闭、删除或到期后迟到响应不写回缓存、不复制、不生成 URL', async () => {
    const page = await freshPage()
    await page.clock.install({ time: new Date('2026-12-27T08:10:00Z').getTime() })
    const png = await makePngBase64(page)
    await page.evaluate(({ png }) => {
      window.__gates = {}
      window.__preCallHook = async (req) => {
        if (req.op === 'clipGet' && window.__gates[req.id]) {
          const g = window.__gates[req.id]
          delete window.__gates[req.id]
          await g
        }
      }
      window.__setupBackend({
        seed: [
          { id: 'slowImg', type: 'image/png', body: png, name: '图片机' },
          { id: 'slowTxt', type: 'text', body: '慢返回的敏感文字', name: '文字机' },
          { id: 'slowDel', type: 'text', body: '慢返回后被删除', name: '文字机2' },
        ],
      })
      window.__gate = (id) => {
        let release
        const p = new Promise((r) => { release = r })
        window.__gates[id] = p
        return release
      }
    }, { png })
    await settle(100)
    await page.click('[data-action="tab-inbox"]')
    await settle(120)

    // Case A: slow image clipGet, close modal while pending -> no Blob URL created for detail, no writeback.
    await page.evaluate(() => { window.__releaseA = window.__gate('slowImg') })
    const createdBeforeA = await page.evaluate(() => window.__createdBlobs.size)
    const writesBeforeA = await page.evaluate(() => window.__mem.writes.length)
    await page.click('.id-clip-item[data-id="slowImg"] [data-action="item-copy"]', { noWaitAfter: true })
    await settle(50)
    await page.evaluate(() => window.__lastClose())
    await page.evaluate(() => window.__releaseA())
    await settle(150)
    const afterA = await page.evaluate(([b0, w0]) => ({
      blobDelta: window.__createdBlobs.size - b0,
      writeDelta: window.__mem.writes.length - w0,
      dialogCount: document.querySelectorAll('dialog.id-clip-dialog').length,
    }), [createdBeforeA, writesBeforeA])
    assert(afterA.dialogCount === 0 && afterA.blobDelta === 0 && afterA.writeDelta === 0, `closed modal must ignore slow get result: ${JSON.stringify(afterA)}`)

    // Case B: slow text clipGet, then user deletes item while pending -> response ignored, nothing copied.
    await page.evaluate(() => { window.__setupBackend({ seed: [{ id: 'slowDel', type: 'text', body: '慢返回后被删除', name: 'N' }, { id: 'slowTxt', type: 'text', body: '慢返回后已过期', name: 'N2' }] }); })
    await settle(100)
    await page.click('[data-action="tab-inbox"]')
    await settle(100)
    await page.evaluate(() => { window.__releaseB = window.__gate('slowDel') })
    await page.click('.id-clip-item[data-id="slowDel"] [data-action="item-view"]', { noWaitAfter: true })
    await settle(50)
    const writesBeforeB = await page.evaluate(() => window.__mem.writes.length + window.__mem.writeTexts.length)
    // Start copy too while the same slow get is pending, then delete.
    await page.click('.id-clip-item[data-id="slowDel"] [data-action="item-copy"]', { noWaitAfter: true })
    await settle(30)
    await page.evaluate(() => { window.__b.store.delete('slowDel'); window.__b.failOps = { clipDrop: '已过期404' } })
    await page.click('.id-clip-item[data-id="slowDel"] [data-action="item-drop"]')
    await settle(80)
    await page.evaluate(() => window.__releaseB())
    await settle(120)
    const afterB = await page.evaluate((w0) => ({
      writeDelta: window.__mem.writes.length + window.__mem.writeTexts.length - w0,
      detailChildren: document.querySelector('.id-clip-item[data-id="slowDel"] .id-clip-item-detail')?.childNodes.length ?? 0,
    }), writesBeforeB)
    assert(afterB.writeDelta === 0, 'copy started before delete must NOT copy once clipDrop fails/item invalidated')

    // Case C: slow clipGet where message expires before response returns -> no writeback, no URL, no copy.
    const png2 = await makePngBase64(page, 20, 20, '#112233')
    await page.evaluate(({ png }) => {
      window.__b.failOps = {}
      window.__b.store.set('slowExp', { type: 'image/png', body: png, bytes: Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) })
      window.__b.order.unshift({ id: 'slowExp', type: 'image/png', size: 100, name: 'E', created: new Date().toISOString(), expires: new Date(Date.now() + 4000).toISOString() })
    }, { png: png2 })
    await page.click('[data-action="refresh-inbox"]')
    await settle(80)
    await page.evaluate(() => { window.__releaseC = window.__gate('slowExp') })
    const blobsBeforeC = await page.evaluate(() => window.__createdBlobs.size)
    await page.click('.id-clip-item[data-id="slowExp"] [data-action="item-copy"]', { noWaitAfter: true })
    await settle(50)
    // Advance past expiry (4s expiry + sweep at 5s) -> invalidates epoch before slow get resolves
    await page.clock.fastForward(6000)
    await settle(50)
    await page.evaluate(() => window.__releaseC())
    await settle(120)
    const afterC = await page.evaluate(([b0]) => ({
      newBlobCount: window.__createdBlobs.size - b0,
    }), [blobsBeforeC])
    assert(afterC.newBlobCount === 0, 'expired before slow get resolves must not create any object URL')

    assert(page.__errors.length === 0, page.__errors.join('; '))
    await page.close()
  })

  for (const theme of ['light', 'dark']) {
    await run(`适配 320px 宽度与 ${theme} 深浅主题（无横向溢出、按钮可见）`, async () => {
      const page = await freshPage(theme)
      await page.setViewportSize({ width: 320, height: 680 })
      const png = await makePngBase64(page, 64, 40)
      await page.evaluate(({ png }) => {
        window.__setupBackend({
          seed: [
            { id: 'a1', type: 'text', body: '窄屏测试文本 https://example.invalid/path?long=123456789012345678901234567890', name: '很长的发送设备名字示例一二三四五' },
            { id: 'a2', type: 'image/png', body: png, name: '另一台设备' },
          ],
        })
      }, { png })
      await page.setViewportSize({ width: 320, height: 680 })
      await settle(150)
      for (const step of ['compose', 'inbox']) {
        if (step === 'inbox') {
          await page.click('[data-action="tab-inbox"]')
          await settle(100)
          await page.click('.id-clip-item[data-id="a2"] [data-action="item-view"]')
          await settle(100)
        }
        const metrics = await page.evaluate(() => {
          const d = document.querySelector('dialog.id-clip-dialog').getBoundingClientRect()
          const overflowBtns = Array.from(document.querySelectorAll('dialog.id-clip-dialog button, dialog.id-clip-dialog select'))
            .filter((el) => el.getClientRects().length > 0)
            .filter((el) => {
              const r = el.getBoundingClientRect()
              return r.left < -0.5 || r.right > window.innerWidth + 0.5
            }).length
          return { left: d.left, right: d.right, w: d.width, vw: window.innerWidth, docScroll: document.documentElement.scrollWidth, overflowBtns, theme: document.documentElement.dataset.theme }
        })
        assert(metrics.theme === theme, `theme should be ${theme}`)
        assert(metrics.left >= -0.5 && metrics.right <= 320.5, `dialog out of 320 viewport: ${JSON.stringify(metrics)}`)
        assert(metrics.docScroll <= 320, `document horizontal scroll: ${metrics.docScroll}`)
        assert(metrics.overflowBtns === 0, `${metrics.overflowBtns} buttons overflow viewport`)
        await page.screenshot({ path: path.join(ARTIFACT_DIR, `clip-320-${theme}-${step}.png`) })
      }
      assert(page.__external.length === 0, 'external network requests: ' + page.__external.join(','))
      assert(page.__errors.length === 0, page.__errors.join('; '))
      await page.close()
    })
  }

  await browser.close()
  server.close()

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} passed. Artifacts: ${ARTIFACT_DIR}`)
  await writeFile(path.join(ARTIFACT_DIR, 'report.json'), JSON.stringify(results, null, 2))
  process.exit(failed.length ? 1 : 0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
