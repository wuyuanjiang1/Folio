// browser-downloads.js 独立浏览器回归测试（无外部依赖，使用本地 playwright-core + Edge）。
// 覆盖：真实字节、多页目录遍历、嵌套与空目录 ZIP（含独立解析与 CRC 校验）、重名不覆盖、路径穿越拒绝、
// 零字节验证、断线断点自动重试、失败手动重试、暂停/继续、取消、流式 picker 模式、无外部网络流量、登出 dispose 清理。
// 运行：PLAYWRIGHT_CORE=/path/to/playwright-core node center/tests/browser-downloads.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const webRoot = path.resolve(here, '../internal/httpui/web');
const tempBase = process.env.WEBDOWN_TEST_TMP || os.tmpdir();

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// 独立解析我们的 STORE ZIP（含 bit3 data descriptor），不依赖生产代码中的任何函数。
function parseZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'ZIP 缺少 EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  let centralOffset = buf.readUInt32LE(eocd + 16);
  let cdSize = buf.readUInt32LE(eocd + 12);
  if (count === 0xffff || cdSize === 0xffffffff || centralOffset === 0xffffffff) {
    const loc = eocd - 20;
    assert.equal(buf.readUInt32LE(loc), 0x07064b50);
    const z64 = Number(buf.readBigUInt64LE(loc + 8));
    centralOffset = Number(buf.readBigUInt64LE(z64 + 48));
    cdSize = Number(buf.readBigUInt64LE(z64 + 40));
  }
  const entries = new Map();
  let p = centralOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central header magic');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    assert.ok(flags & 0x0800, 'UTF-8 flag set');
    assert.equal(method, 0, 'STORE method');
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    // 安全审查：ZIP 内不应有绝对路径或 .. 目录段
    assert.ok(!name.startsWith('/') && !name.includes('\\') && !name.split('/').some(s => s === '..'),
      `ZIP 路径不安全: ${name}`);
    p += 46 + nameLen + extraLen + commentLen;

    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, 'local header magic');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const lName = buf.subarray(localOff + 30, localOff + 30 + lNameLen).toString('utf8');
    assert.equal(lName, name, 'local/central filename match');
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    assert.equal(uncompSize, compSize);
    assert.equal(crc32(data), crc, `CRC 校验失败: ${name}`);
    // data descriptor
    assert.equal(buf.readUInt32LE(dataStart + compSize), 0x08074b50, 'data descriptor magic');
    assert.equal(buf.readUInt32LE(dataStart + compSize + 4), crc);
    assert.equal(buf.readUInt32LE(dataStart + compSize + 8), compSize);
    assert.ok(!entries.has(name), `重复 ZIP 条目: ${name}`);
    entries.set(name, { data, isDir: name.endsWith('/'), crc, localOff });
  }
  assert.equal(p, centralOffset + cdSize, 'central directory size exact');
  return entries;
}

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    path.join(repoRoot, 'macos/desktop/ui/node_modules/playwright-core/index.mjs'),
    'playwright-core'
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      return await import(c.startsWith('/') ? pathToFileURL(c).href : c);
    } catch { /* next */ }
  }
  throw new Error('playwright-core not found; set PLAYWRIGHT_CORE');
}

function findEdge() {
  if (process.env.EDGE_PATH) return process.env.EDGE_PATH;
  if (process.env.TEST_BROWSER) return process.env.TEST_BROWSER;
  const mac = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  if (fs.existsSync(mac)) return mac;
  return undefined;
}

function makeBinary(len, seed = 7) {
  const out = Buffer.alloc(len);
  let x = seed >>> 0;
  for (let i = 0; i < len; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    out[i] = (x & 0xff) ^ (i & 0x3f);
  }
  return out;
}

async function run() {
  fs.mkdirSync(tempBase, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(tempBase, 'run-'));
  const { chromium } = await loadPlaywright();
  const externalRequests = [];
  const originRequests = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    originRequests.push(url.pathname);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>webdown regression</title><script type="module">import { createBrowserDownloads } from "/browser-downloads.js"; window.createBrowserDownloads = createBrowserDownloads;</script>');
      return;
    }
    if (url.pathname === '/browser-downloads.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(path.join(webRoot, 'browser-downloads.js')));
      return;
    }
    if (url.pathname === '/library-fixture.js') {
      const fp = path.resolve(here, '../../tools/library-fixture.js');
      if (fs.existsSync(fp)) {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        res.end(fs.readFileSync(fp));
        return;
      }
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${server.address().port}`;

  const browser = await chromium.launch({
    executablePath: findEdge(),
    headless: true,
    channel: findEdge() ? undefined : 'msedge'
  });

  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  let page;
  const pageErrors = [];
  let originPort;

  async function openHarness(mode = 'fallback') {
    page = await browser.newPage({ acceptDownloads: true });
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('request', (r) => {
      if (!r.url().startsWith(baseURL)) externalRequests.push(r.url());
    });
    await page.route('**/*', async (route) => {
      const url = route.request().url();
      if (!url.startsWith(baseURL)) {
        externalRequests.push(url);
        await route.abort('blockedbyclient');
        return;
      }
      await route.continue();
    });
    await page.goto(baseURL + '/');
    await page.waitForFunction(() => typeof window.createBrowserDownloads === 'function');
    await page.evaluate((m) => {
      // 显式选择模式：fallback = 强制无 picker（模拟普通 HTTP 内网）；picker = 模拟 File System Access 目标句柄
      window.__pickerFiles = new Map();
      window.__pickerOps = [];
      if (m === 'fallback') {
        Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });
      } else {
        window.showSaveFilePicker = async (opts) => {
          window.__pickerOps.push({ type: 'pick', suggestedName: opts.suggestedName });
          const chunks = [];
          let pos = 0;
          let totalLen = 0;
          let aborted = false;
          let closed = false;
          const name = (window.__pickerSuggestedName || opts.suggestedName || 'file');
          const handle = {
            name,
            async createWritable(wopts) {
              window.__pickerOps.push({ type: 'open', keepExisting: !!wopts?.keepExistingData });
              const existing = window.__pickerFiles.get(name);
              if (wopts?.keepExistingData && existing) {
                chunks.length = 0;
                chunks.push(new Uint8Array(existing));
                pos = existing.length;
              } else {
                chunks.length = 0;
                pos = 0;
              }
              const state = { aborted: false, closed: false };
              const record = { state, chunks, get pos() { return pos; }, set pos(v) { pos = v; } };
              window.__pickerOps.push({ type: 'writable-state', state });
              return {
                async write(data) {
                  const u = data instanceof Uint8Array ? data : new Uint8Array(data);
                  const arr = chunks[pos];
                  if (arr && arr.length === u.length) {
                    chunks[pos] = new Uint8Array(u);
                  } else {
                    // 稀疏覆盖写入支持
                    const merged = new Uint8Array(Math.max(chunks.reduce((a, c) => a + c.length, 0), pos + u.length));
                    let off = 0;
                    for (const c of chunks) { merged.set(c, off); off += c.length; }
                    merged.set(u, pos);
                    chunks.length = 0;
                    chunks.push(merged);
                  }
                  pos += u.length;
                },
                async seek(n) { pos = n; },
                async truncate(n) {
                  const all = concatChunks(chunks).subarray(0, n);
                  chunks.length = 0;
                  if (all.length) chunks.push(all);
                },
                async close() {
                  state.closed = true;
                  const all = concatChunks(chunks);
                  window.__pickerFiles.set(name, new Uint8Array(all));
                  window.__pickerOps.push({ type: 'close', bytes: all.length });
                },
                async abort() {
                  state.aborted = true;
                  aborted = true;
                  window.__pickerOps.push({ type: 'abort' });
                }
              };
            }
          };
          function concatChunks(list) {
            const len = list.reduce((a, c) => a + c.length, 0);
            const out = new Uint8Array(len);
            let o = 0;
            for (const c of list) { out.set(c, o); o += c.length; }
            return out;
          }
          void totalLen; void aborted; void closed;
          return handle;
        };
      }

      window.__net = {
        files: new Map(), // key "dev|path" -> {bytes:Uint8Array, modified, dir}
        dirs: new Map(), // key "dev|dirPath" -> children path list override
        readCalls: [],
        verifyCalls: [],
        childrenCalls: [],
        failRule: null, // function({device,path,offset,length,op}) -> throw string or sleep
        delayReadMs: 0,
        callLog: []
      };
      window.__saved = [];
      window.__notifications = [];
      const origCreateObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = function (blob) {
        window.__saved.push(blob);
        return origCreateObjectURL(blob);
      };
      // 给 Blob 附上测试字节读取辅助
      window.__blobBytes = async (blob) => {
        const ab = await blob.arrayBuffer();
        return Array.from(new Uint8Array(ab));
      };

      const sha256Hex = async (u8) => {
        const h = await crypto.subtle.digest('SHA-256', u8);
        return Array.from(new Uint8Array(h), b => b.toString(16).padStart(2, '0')).join('');
      };
      window.__sha256Hex = sha256Hex;

      window.__call = async (req) => {
        const n = window.__net;
        n.callLog.push({ op: req.op, path: req.path, offset: req.offset });
        if (req.op === 'children') {
          n.childrenCalls.push({ device: req.device, path: req.path, offset: req.offset });
          if (n.failRule) {
            const f = n.failRule({ op: 'children', device: req.device, path: req.path, offset: req.offset });
            if (f) {
              if (f.sleep) await new Promise(r => setTimeout(r, f.sleep));
              if (f.error) throw new Error(f.error);
            }
          }
          const key = req.device + '|' + (req.path || '');
          let items;
          if (n.dirs.has(key)) {
            items = n.dirs.get(key);
          } else {
            const prefix = req.path ? req.path + '/' : '';
            const seen = new Set();
            items = [];
            for (const [k, v] of n.files) {
              const [d, p] = k.split('|');
              if (d !== req.device) continue;
              if (!p.startsWith(prefix)) continue;
              const rest = p.slice(prefix.length);
              if (!rest) continue;
              const slash = rest.indexOf('/');
              if (slash < 0) {
                if (v.dir) items.push({ device: d, path: p, name: rest, dir: true, size: 0, modified: v.modified, online: true });
                else items.push({ device: d, path: p, name: rest, dir: false, size: v.bytes.length, modified: v.modified, online: true });
              } else {
                const sub = rest.slice(0, slash);
                const subPath = prefix + sub;
                if (!seen.has(subPath)) {
                  seen.add(subPath);
                  items.push({ device: d, path: subPath, name: sub, dir: true, size: 0, modified: v.modified, online: true });
                }
              }
            }
          }
          const total = items.length;
          return { items: items.slice(req.offset || 0, (req.offset || 0) + 60), total };
        }
        if (req.op === 'read') {
          if (req.verify === true) {
            n.verifyCalls.push({ device: req.device, path: req.path, offset: req.offset, length: req.length, modified: req.modified, size: req.size });
            if (n.delayReadMs) await new Promise(r => setTimeout(r, Math.min(40, n.delayReadMs)));
          } else {
            n.readCalls.push({ device: req.device, path: req.path, offset: req.offset, length: req.length, modified: req.modified, size: req.size });
          }
          if (req.verify !== true && n.delayReadMs) await new Promise(r => setTimeout(r, n.delayReadMs));
          if (n.failRule) {
            const f = n.failRule({ op: 'read', verify: !!req.verify, device: req.device, path: req.path, offset: req.offset, length: req.length });
            if (f) {
              if (f.sleep) await new Promise(r => setTimeout(r, f.sleep));
              if (f.error) throw new Error(f.error);
            }
          }
          // n.versionOverrides 支持模拟同大小同修改时间但底层内容已被替换：不改变 rec.modified / rec.size
          const rec = (n.currentBytesFor && n.currentBytesFor(req)) || n.files.get(req.device + '|' + req.path);
          if (!rec) throw new Error('文件不存在');
          if (req.size !== rec.bytes.length) throw new Error('文件大小已变化');
          if (req.modified && req.modified !== rec.modified) throw new Error('文件版本已变化');
          if (rec.deny) throw new Error('无权限读取该文件');
          const end = Math.min(rec.bytes.length, req.offset + Math.min(1048576, req.length));
          const slice = req.offset >= rec.bytes.length ? new Uint8Array(0) : rec.bytes.subarray(req.offset, end);
          if (rec.noDigest) {
            if (req.verify === true) return { size: rec.bytes.length }; // 缺失 digest
            let b0 = '';
            for (let i = 0; i < slice.length; i++) b0 += String.fromCharCode(slice[i]);
            return { body: btoa(b0), size: rec.bytes.length };
          }
          const digest = await sha256Hex(slice);
          if (req.verify === true) return { size: rec.bytes.length, digest };
          let bin = '';
          for (let i = 0; i < slice.length; i++) bin += String.fromCharCode(slice[i]);
          return { body: btoa(bin), size: rec.bytes.length, digest };
        }
        throw new Error('unexpected op ' + req.op);
      };

      window.__newSession = (opts = {}) => {
        const mgr = window.createBrowserDownloads({
          call: window.__call,
          notify: (m, kind) => { window.__notifications.push({ m, kind }); },
          retryBaseMs: opts.retryBaseMs || 40
        });
        window.__mgr = mgr;
        return true;
      };

      window.__putFile = (dev, p, bytesInput, modified = '2026-12-20T10:00:00Z') => {
        let u8;
        if (typeof bytesInput === 'string') {
          const bin = atob(bytesInput);
          u8 = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        } else {
          u8 = new Uint8Array(bytesInput);
        }
        window.__net.files.set(dev + '|' + p, { bytes: u8, modified });
      };

      window.__waitState = async (taskId, wantStates, timeoutMs = 15000) => {
        const start = Date.now();
        const want = new Set(Array.isArray(wantStates) ? wantStates : [wantStates]);
        while (Date.now() - start < timeoutMs) {
          const r = await window.__mgr.local({ op: 'tasks' });
          const t = r.tasks.find(x => x.id === taskId);
          if (!t) return null;
          if (want.has(t.state)) return t;
          await new Promise(r2 => setTimeout(r2, 30));
        }
        const r = await window.__mgr.local({ op: 'tasks' });
        throw new Error('超时等待状态 ' + [...want].join(',') + '，当前：' + JSON.stringify(r.tasks.find(x => x.id === taskId)));
      };
      window.__newSession();
    }, mode);
  }

  async function closeHarness() {
    if (page) {
      try {
        await page.evaluate(() => { if (window.__mgr) window.__mgr.dispose(); });
      } catch { /* ignore */ }
      await page.close();
      page = null;
    }
  }

  for (const mode of ['missing', 'short', 'cancel']) {
    test('IndexedDB 暂存读取异常或取消时不会提交文件（' + mode + '）', async () => {
      await openHarness('fallback');
      try {
        const out = await page.evaluate(async (mode) => {
          const original = IDBObjectStore.prototype.get;
          let taskId;
          IDBObjectStore.prototype.get = function (key) {
            const req = original.call(this, key);
            if (this.name === 'chunks') {
              req.addEventListener('success', () => {
                if (mode === 'cancel') {
                  void window.__mgr.local({ op: 'control', id: taskId, action: 'cancel' });
                } else {
                  Object.defineProperty(req, 'result', { value: mode === 'missing' ? null : new Uint8Array([42]) });
                }
              });
            }
            return req;
          };
          window.__putFile('nas', 'test.bin', [3, 4, 5, 6]);
          await window.__mgr.download([{device:'nas', path:'test.bin', size:4, online:true, modified:'2026-12-20T10:00:00Z'}]);
          taskId = (await window.__mgr.local({op:'tasks'})).tasks[0].id;
          const t = await window.__waitState(taskId, ['failed', 'done', 'canceled']);
          await new Promise(resolve => setTimeout(resolve, 30));
          return {state: t.state, message: t.message, saves: window.__saved.length};
        }, mode);
        assert.equal(out.state, mode === 'cancel' ? 'canceled' : 'failed');
        if (mode !== 'cancel') assert.match(out.message, /暂存|临时存储/);
        assert.equal(out.saves, 0);
      } finally {
        await closeHarness();
      }
    });
  }

  test('普通 HTTP 无 picker：单文件多 MB 真实字节、分块边界与 Blob 下载保存', async () => {
    await openHarness('fallback');
    try {
      const size = 2 * 1048576 + 12345; // 跨越 2 个 1MiB 分块 + 尾部
      const bytes = makeBinary(size, 123);
      const dlPromise = page.waitForEvent('download', { timeout: 20000 });
      await page.evaluate(async (b64) => {
        window.__putFile('dev1', 'docs/电影剪辑.bin', b64);
        const fileSize = window.__net.files.get('dev1|docs/电影剪辑.bin').bytes.length;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', name: 'NAS', path: 'docs/电影剪辑.bin', dir: false, size: fileSize, modified: '2026-12-20T10:00:00Z', online: true }]);
      }, bytes.toString('base64'));
      const dl = await dlPromise;
      const savePath = path.join(tmpDir, dl.suggestedFilename());
      await dl.saveAs(savePath);
      const onDisk = fs.readFileSync(savePath);
      assert.equal(dl.suggestedFilename(), '电影剪辑.bin');
      assert.equal(onDisk.length, size);
      assert.ok(onDisk.equals(bytes), '下载落盘字节与源文件完全一致');

      const meta = await page.evaluate(async (fileSize) => {
        const done = await window.__waitState((await window.__mgr.local({ op: 'tasks' })).tasks[0].id, 'done');
        const calls = window.__net.readCalls.map(c => ({ offset: c.offset, length: c.length }));
        const verifyCall = window.__net.readCalls.find(c => c.offset === fileSize - 12345);
        return { done, calls, lastOffset: verifyCall?.offset };
      }, size);
      assert.equal(meta.done.state, 'done');
      assert.equal(meta.done.total, size);
      assert.equal(meta.done.bytes, size);
      assert.deepEqual(meta.calls, [
        { offset: 0, length: 1048576 },
        { offset: 1048576, length: 1048576 },
        { offset: 2097152, length: 12345 }
      ]);
      assert.ok(meta.done.speed >= 0);
    } finally { await closeHarness(); }
  });

  test('零字节文件验证（成功 + 版本不匹配拒绝保存）', async () => {
    await openHarness('fallback');
    try {
      const r = await page.evaluate(async () => {
        window.__putFile('dev1', 'empty.txt', []);
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'empty.txt', dir: false, size: 0, modified: '2026-12-20T10:00:00Z', online: true }]);
        const tasks = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const t = await window.__waitState(tasks[0].id, 'done');
        const calls = window.__net.readCalls.map(c => ({ offset: c.offset, length: c.length }));

        // 第二个零字节：modified 与存储不一致 -> 必须失败且不保存
        window.__net.files.set('dev1|empty2.txt', { bytes: new Uint8Array(0), modified: '2026-12-21T00:00:00Z' });
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'empty2.txt', dir: false, size: 0, modified: '2026-12-20T10:00:00Z', online: true }]);
        const tasks2 = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const t2 = await window.__waitState(tasks2[1].id, 'failed');
        return { t, calls, t2, savedCount: window.__saved.length };
      });
      assert.equal(r.t.state, 'done');
      assert.equal(r.t.total, 0);
      assert.equal(r.t.bytes, 0);
      assert.equal(r.calls.length, 1);
      assert.deepEqual(r.calls[0], { offset: 0, length: 1 });
      assert.equal(r.t2.state, 'failed');
      assert.match(r.t2.message, /版本|变化/);
      assert.equal(r.savedCount, 1, '仅第一个验证成功的空文件触发保存');
    } finally { await closeHarness(); }
  });

  test('嵌套目录、空目录、>60 分页、多文件 ZIP 层级/重名与独立 CRC 校验', async () => {
    await openHarness('fallback');
    try {
      const dlPromise = page.waitForEvent('download', { timeout: 25000 });
      // 构造：根目录下选中 folderA（含嵌套子目录、空目录、130 个分页文件）+ 另一个设备的同名文件 + 两个同名不同内容顶层文件
      const setup = await page.evaluate(async () => {
        const n = window.__net;
        const enc = new TextEncoder();
        const mk = (dev, p, content, dir = false) => {
          n.files.set(dev + '|' + p, { bytes: enc.encode(content), modified: '2026-12-19T12:00:00Z', dir });
        };
        mk('dev1', 'album', '', true);
        mk('dev1', 'album/empty-sub', '', true);
        mk('dev1', 'album/deep', '', true);
        mk('dev1', 'album/deep/空文件夹', '', true);
        mk('dev1', 'album/deep/中文 空格.txt', '深层内容-α');
        for (let i = 0; i < 130; i++) {
          mk('dev1', `album/page_${String(i).padStart(3, '0')}.txt`, 'file-content-' + i);
        }
        mk('dev2', 'other/报告.pdf', 'from-device-2');
        mk('dev2', '报告.pdf', 'top-level-dup-2');
        const sel = [
          { device: 'dev1', label: 'NAS', path: 'album', dir: true, size: 0, modified: '2026-12-19T12:00:00Z', online: true },
          { device: 'dev2', label: '电脑', path: '报告.pdf', dir: false, size: 15, modified: '2026-12-19T12:00:00Z', online: true }
        ];
        void window.__mgr.download(sel);
        return true;
      });
      assert.ok(setup);
      const dl = await dlPromise;
      const zipPath = path.join(tmpDir, dl.suggestedFilename());
      await dl.saveAs(zipPath);
      const zipBuf = fs.readFileSync(zipPath);
      const entries = parseZip(zipBuf);

      // 目录条目（含空目录）齐全
      assert.ok(entries.has('album/'), '根目录条目');
      assert.ok(entries.has('album/empty-sub/'), '空子目录保留');
      assert.ok(entries.has('album/deep/空文件夹/'), '深层空目录保留');
      assert.equal(entries.get('album/deep/中文 空格.txt').data.toString(), '深层内容-α');
      assert.equal(entries.get('报告.pdf').data.toString(), 'top-level-dup-2');
      for (let i = 0; i < 130; i++) {
        const e = entries.get(`album/page_${String(i).padStart(3, '0')}.txt`);
        assert.ok(e, `分页文件 ${i} 存在`);
        assert.equal(e.data.toString(), 'file-content-' + i);
      }
      // 分页偏移 0, 60, 120 均被查询
      const childOffsets = await page.evaluate(() => window.__net.childrenCalls.filter(c => c.path === 'album').map(c => c.offset));
      assert.deepEqual(childOffsets, [0, 60, 120]);

      // 用系统 Python zipfile 做第三方交叉验证（若可用）
      try {
        execFileSync('python3', ['-c',
          'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(len(z.namelist()))',
          zipPath
        ], { stdio: 'pipe' });
      } catch (err) {
        // python3 不存在时 parseZip 已完整验证；若存在且校验失败则抛出真实错误
        if (err && err.code === 'ENOENT') return;
        if (String(err.message).includes('ENOENT')) return;
        throw err;
      }
    } finally { await closeHarness(); }
  });

  test('多文件同名禁止覆盖 + 恶意路径穿越拒绝', async () => {
    await openHarness('fallback');
    try {
      // 1) 两个不同目录但同名的文件一起下载 -> ZIP 内条目名唯一且不覆盖
      const dlP = page.waitForEvent('download');
      await page.evaluate(() => {
        window.__putFile('dev1', 'a/same.txt', [65, 65]);
        window.__putFile('dev1', 'b/same.txt', [66, 66]);
        void window.__mgr.download([
          { device: 'dev1', label: 'NAS', path: 'a/same.txt', dir: false, size: 2, modified: '2026-12-20T10:00:00Z', online: true },
          { device: 'dev1', label: 'NAS', path: 'b/same.txt', dir: false, size: 2, modified: '2026-12-20T10:00:00Z', online: true }
        ]);
      });
      const dl = await dlP;
      const zipPath = path.join(tmpDir, dl.suggestedFilename());
      await dl.saveAs(zipPath);
      const entries = parseZip(fs.readFileSync(zipPath));
      assert.equal(entries.size, 2);
      const contents = [...entries.values()].map(e => e.data.toString()).sort();
      assert.deepEqual(contents, ['AA', 'BB']);

      // 2) 输入路径穿越：不允许任何 read 请求发出
      const traversal = await page.evaluate(async () => {
        window.__net.readCalls.length = 0;
        let err1 = null;
        try {
          await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: '../secret.txt', dir: false, size: 10, modified: '2026-12-20T10:00:00Z', online: true }]);
        } catch (e) { err1 = e.message; }
        let err2 = null;
        try {
          await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'ok/../../escape.txt', dir: false, size: 10, modified: '2026-12-20T10:00:00Z', online: true }]);
        } catch (e) { err2 = e.message; }

        // 3) 目录 children 返回 ../ 越界子项 -> 打包任务 failed，不保存 ZIP
        window.__net.dirs.set('dev1|bad-dir', [
          { device: 'dev1', path: '../outside.txt', dir: false, size: 3, modified: '2026-12-20T10:00:00Z', online: true }
        ]);
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'bad-dir', dir: true, size: 0, modified: '2026-12-20T10:00:00Z', online: true }]);
        const tasks = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const failedTask = tasks[tasks.length - 1];
        const t = await window.__waitState(failedTask.id, 'failed');
        return { err1, err2, t, readCountAfterTraversal: window.__net.readCalls.filter(c => c.path.includes('..')).length };
      });
      assert.ok(traversal.err1 && /非法|路径/.test(traversal.err1), traversal.err1);
      assert.ok(traversal.err2 && /非法|路径|穿越/.test(traversal.err2), traversal.err2);
      assert.match(traversal.t.message, /路径|越界|目录/);
      assert.equal(traversal.readCountAfterTraversal, 0);
    } finally { await closeHarness(); }
  });

  test('目录无权限显式报错，不触发错误下载', async () => {
    await openHarness('fallback');
    try {
      const res = await page.evaluate(async () => {
        window.__net.failRule = ({ op, path }) => {
          if (op === 'children' && path === 'private') return { error: '无权限访问该目录' };
          return null;
        };
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'private', dir: true, size: 0, modified: '2026-12-20T10:00:00Z', online: true }]);
        const tasks = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const t = await window.__waitState(tasks[0].id, 'failed');
        window.__net.failRule = null;
        return { t, saved: window.__saved.length };
      });
      assert.equal(res.t.state, 'failed');
      assert.match(res.t.message, /private/);
      assert.match(res.t.message, /无权限/);
      assert.equal(res.saved, 0);
    } finally { await closeHarness(); }
  });

  test('断线自动重试保留已读断点（不重复拉取已读字节）', async () => {
    await openHarness('fallback');
    try {
      const size = 3 * 1048576; // 3 MiB，3 个 chunk
      const bytes = makeBinary(size, 999);
      const dlP = page.waitForEvent('download', { timeout: 20000 });
      await page.evaluate((b64) => {
        window.__putFile('dev1', 'big.dat', b64);
        const fileSize = window.__net.files.get('dev1|big.dat').bytes.length;
        let dropped = false;
        window.__net.failRule = ({ offset }) => {
          if (!dropped && offset === 1048576) {
            dropped = true;
            return { error: '网络连接中断 failed to fetch' };
          }
          return null;
        };
        void window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'big.dat', dir: false, size: fileSize, modified: '2026-12-20T10:00:00Z', online: true }]);
      }, bytes.toString('base64'));
      const dl = await dlP;
      const file = path.join(tmpDir, dl.suggestedFilename());
      await dl.saveAs(file);
      assert.ok(fs.readFileSync(file).equals(bytes), '断线重试后字节完全一致');

      const offsets = await page.evaluate(() => window.__net.readCalls.map(c => c.offset));
      assert.deepEqual(offsets, [0, 1048576, 1048576, 2097152], '断点 offset=1048576 未回退到 0，恢复后重试同一 offset');
    } finally { await closeHarness(); }
  });

  test('失败任务手动 retry 重建流完整重下，已完成任务不重复下载', async () => {
    await openHarness('fallback');
    try {
      const size = 2 * 1048576 + 512;
      const bytes = makeBinary(size, 321);
      const dlP = page.waitForEvent('download', { timeout: 20000 });
      await page.evaluate((b64) => {
        window.__putFile('dev1', 'resume.dat', b64);
        const fileSize = window.__net.files.get('dev1|resume.dat').bytes.length;
        // 非网络类错误超过单次重试后进入 failed
        window.__blockTail = true;
        window.__net.failRule = ({ offset }) => {
          if (window.__blockTail && offset >= 1048576) return { error: '读取响应校验异常' };
          return null;
        };
        void window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'resume.dat', dir: false, size: fileSize, modified: '2026-12-20T10:00:00Z', online: true }]);
      }, bytes.toString('base64'));

      const failedId = await page.evaluate(async () => {
        const tasks = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const t = await window.__waitState(tasks[0].id, 'failed', 20000);
        return t.id;
      });
      // 失败任务手动 retry 按新安全约定从头重建临时流完整重写，绝不拼接旧断点
      await page.evaluate(() => {
        window.__blockTail = false;
        window.__net.readCalls.length = 0;
      });
      await page.evaluate(async (id) => {
        await window.__mgr.local({ op: 'control', id, action: 'retry' });
      }, failedId);
      const dl2 = await dlP; // 只有一次成功保存
      const file = path.join(tmpDir, 'retry-' + dl2.suggestedFilename());
      await dl2.saveAs(file);
      assert.ok(fs.readFileSync(file).equals(bytes));

      const afterRetry = await page.evaluate(async (id) => {
        const offsets = window.__net.readCalls.map(c => c.offset);
        const t = await window.__waitState(id, 'done');
        // 对 done 再次 retry 不应产生新 read
        window.__net.readCalls.length = 0;
        await window.__mgr.local({ op: 'control', id, action: 'retry' });
        await new Promise(r => setTimeout(r, 300));
        const postDoneReads = window.__net.readCalls.length;
        return { offsets, t, postDoneReads };
      }, failedId);
      assert.deepEqual(afterRetry.offsets, [0, 1048576, 2097152], '失败后 retry 重建临时流从头完整重写');
      assert.equal(afterRetry.postDoneReads, 0, '已完成任务 retry 不重复下载');
    } finally { await closeHarness(); }
  });

  test('暂停停止读取、继续保留断点，取消释放资源不再触发保存', async () => {
    await openHarness('fallback');
    try {
      const size = 4 * 1048576;
      const bytes = makeBinary(size, 77);
      const r = await page.evaluate(async (b64) => {
        window.__putFile('dev1', 'pause.bin', b64);
        const fileSize = window.__net.files.get('dev1|pause.bin').bytes.length;
        window.__net.delayReadMs = 40;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'pause.bin', dir: false, size: fileSize, modified: '2026-12-20T10:00:00Z', online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
        // 等读到至少 1 个 chunk
        while (true) {
          const t = (await window.__mgr.local({ op: 'tasks' })).tasks[0];
          if (t.bytes >= 1048576) break;
          await new Promise(r2 => setTimeout(r2, 15));
        }
        await window.__mgr.local({ op: 'control', id, action: 'pause' });
        await new Promise(r2 => setTimeout(r2, 120)); // 等待在途 read 收尾
        const p1 = (await window.__mgr.local({ op: 'tasks' })).tasks[0];
        const readCountAtPause = window.__net.readCalls.length;
        await new Promise(r2 => setTimeout(r2, 300));
        const p2 = (await window.__mgr.local({ op: 'tasks' })).tasks[0];
        const readCountAfterWait = window.__net.readCalls.length;
        return { id, p1, p2, readCountAtPause, readCountAfterWait };
      }, bytes.toString('base64'));
      assert.equal(r.p1.state, 'paused');
      assert.equal(r.p2.state, 'paused');
      assert.equal(r.readCountAtPause, r.readCountAfterWait, '暂停期间无新 read 请求');
      const pausedBytes = r.p1.bytes;
      assert.ok(pausedBytes >= 1048576 && pausedBytes < r.p2.total);

      // 恢复并验证完整下载
      const dlP = page.waitForEvent('download', { timeout: 20000 });
      await page.evaluate(async (id) => {
        await window.__mgr.local({ op: 'control', id, action: 'resume' });
      }, r.id);
      const dl = await dlP;
      const file = path.join(tmpDir, dl.suggestedFilename());
      await dl.saveAs(file);
      assert.ok(fs.readFileSync(file).equals(bytes));
      const resumeOffsets = await page.evaluate(() => window.__net.readCalls.map(c => c.offset));
      // 暂停前已发出 0..k 的请求，恢复第一个未完成的 offset 应等于暂停时已完成字节数（允许 <=1 chunk 在途已计入 bytes）
      assert.ok(resumeOffsets.includes(pausedBytes), `恢复包含断点 offset=${pausedBytes}，实际请求: ${JSON.stringify(resumeOffsets.slice(0, 8))}`);

      // 取消测试
      const cRes = await page.evaluate(async (b64) => {
        window.__putFile('dev1', 'cancel.bin', b64);
        const fileSize = window.__net.files.get('dev1|cancel.bin').bytes.length;
        window.__net.delayReadMs = 50;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'cancel.bin', dir: false, size: fileSize, modified: '2026-12-20T10:00:00Z', online: true }]);
        const list = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const id = list[list.length - 1].id;
        await new Promise(r2 => setTimeout(r2, 90));
        await window.__mgr.local({ op: 'control', id, action: 'cancel' });
        const t1 = (await window.__mgr.local({ op: 'tasks' })).tasks.find(t => t.id === id);
        const readCount = window.__net.readCalls.length;
        const savedBefore = window.__saved.length;
        await new Promise(r2 => setTimeout(r2, 400));
        const t2 = (await window.__mgr.local({ op: 'tasks' })).tasks.find(t => t.id === id);
        window.__net.delayReadMs = 0;
        return { t1, t2, noMoreReads: window.__net.readCalls.length === readCount, savedUnchanged: window.__saved.length === savedBefore };
      }, bytes.toString('base64'));
      assert.equal(cRes.t1.state, 'canceled');
      assert.equal(cRes.t2.state, 'canceled');
      assert.ok(cRes.noMoreReads && cRes.savedUnchanged);
    } finally { await closeHarness(); }
  });

  test('File System Access picker 流式写入：暂停续传不重读、取消 abort 句柄', async () => {
    await openHarness('picker');
    try {
      const size = 3 * 1048576 + 4096;
      const bytes = makeBinary(size, 555);
      const dlRes = await page.evaluate(async (b64) => {
        window.__putFile('dev1', 'stream.bin', b64);
        const fileSize = window.__net.files.get('dev1|stream.bin').bytes.length;
        window.__net.delayReadMs = 30;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'stream.bin', dir: false, size: fileSize, modified: '2026-12-20T10:00:00Z', online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
        while (true) {
          const t = (await window.__mgr.local({ op: 'tasks' })).tasks[0];
          if (t.bytes >= 1048576) break;
          await new Promise(r => setTimeout(r, 15));
        }
        await window.__mgr.local({ op: 'control', id, action: 'pause' });
        await new Promise(r => setTimeout(r, 150));
        const paused = (await window.__mgr.local({ op: 'tasks' })).tasks[0];
        window.__net.readCalls.length = 0;
        await window.__mgr.local({ op: 'control', id, action: 'resume' });
        const done = await window.__waitState(id, 'done', 20000);
        window.__net.delayReadMs = 0;
        const saved = window.__pickerFiles.get('stream.bin');
        const out = [];
        for (let i = 0; i < saved.length; i++) out.push(saved[i]);
        return { done, paused, offsets: window.__net.readCalls.map(c => c.offset), out, ops: window.__pickerOps.map(o => o.type) };
      }, bytes.toString('base64'));
      assert.equal(dlRes.done.state, 'done');
      assert.ok(dlRes.out.length === size);
      const outBuf = Buffer.from(dlRes.out);
      assert.ok(outBuf.equals(bytes), 'picker 直接写入文件字节一致');
      assert.ok(!dlRes.offsets.includes(0), `流式恢复不重读 0 偏移: ${JSON.stringify(dlRes.offsets)}`);
      assert.deepEqual(dlRes.ops.filter(x => x === 'close'), ['close'], '句柄正常 close');
      assert.ok(!dlRes.ops.includes('abort'), '成功任务不 abort');

      // 取消 picker 任务 -> abort 被调用
      const cancelRes = await page.evaluate(async (b64) => {
        window.__putFile('dev1', 'stream-cancel.bin', b64);
        const fileSize2 = window.__net.files.get('dev1|stream-cancel.bin').bytes.length;
        window.__net.delayReadMs = 40;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'stream-cancel.bin', dir: false, size: fileSize2, modified: '2026-12-20T10:00:00Z', online: true }]);
        const tasks = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const id = tasks[tasks.length - 1].id;
        await new Promise(r => setTimeout(r, 80));
        await window.__mgr.local({ op: 'control', id, action: 'cancel' });
        await new Promise(r => setTimeout(r, 200));
        window.__net.delayReadMs = 0;
        return window.__pickerOps.map(o => o.type);
      }, bytes.toString('base64'));
      assert.ok(cancelRes.includes('abort'), '取消时调用 writable.abort');
    } finally { await closeHarness(); }
  });

  test('用户取消系统保存对话框（AbortError）返回 null 且不创建任务', async () => {
    await openHarness('fallback');
    try {
      const r = await page.evaluate(async () => {
        window.showSaveFilePicker = async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; };
        window.__putFile('dev1', 'a.txt', [1, 2, 3]);
        const res = await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'a.txt', dir: false, size: 3, modified: '2026-12-20T10:00:00Z', online: true }]);
        const tasks = (await window.__mgr.local({ op: 'tasks' })).tasks;
        return { res, count: tasks.length };
      });
      assert.equal(r.res, null);
      assert.equal(r.count, 0);
    } finally { await closeHarness(); }
  });

  test('登出 dispose：立即中止任务、关闭临时 IndexedDB 并删除库、清空元数据、不串新会话', async () => {
    await openHarness('fallback');
    try {
      const before = await page.evaluate(async () => {
        const arr = new Uint8Array(1048576).fill(7);
        window.__putFile('dev1', 'leak1.bin', arr);
        window.__putFile('dev1', 'leak2.bin', arr);
        window.__net.delayReadMs = 30;
        await window.__mgr.download([
          { device: 'dev1', label: 'NAS', path: 'leak1.bin', dir: false, size: arr.length, modified: '2026-12-20T10:00:00Z', online: true }
        ]);
        await window.__mgr.download([
          { device: 'dev1', label: 'NAS', path: 'leak2.bin', dir: false, size: arr.length, modified: '2026-12-20T10:00:00Z', online: true }
        ]);
        const id1 = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
        await window.__mgr.local({ op: 'control', id: id1, action: 'pause' }); // 至少一个在运行一个在暂停
        await new Promise(r => setTimeout(r, 150));
        // 确认临时 IndexedDB 已存在
        const dbsBefore = (await indexedDB.databases()).map(d => d.name).filter(n => n && n.startsWith('islet-webdl-'));
        return { dbsBefore, count: (await window.__mgr.local({ op: 'tasks' })).tasks.length };
      });
      assert.equal(before.count, 2);
      assert.ok(before.dbsBefore.length >= 1, '临时 IndexedDB 已创建: ' + JSON.stringify(before.dbsBefore));

      await page.evaluate(() => {
        window.__net.readCalls.length = 0;
        window.__mgr.dispose();
        window.__mgr.dispose(); // 幂等
      });
      // 给 IndexedDB 异步删除事务留一点时间完成
      await new Promise(r => setTimeout(r, 250));
      const after = await page.evaluate(async () => {
        const tasks = await window.__mgr.local({ op: 'tasks' });
        const ctrl = await window.__mgr.local({ op: 'control', id: 'anything', action: 'cancel' });
        let downloadErr = null;
        try { await window.__mgr.download([{ device: 'dev1', path: 'x', dir: false, size: 1 }]); } catch (e) { downloadErr = e.message; }
        const dbsAfter = (await indexedDB.databases()).map(d => d.name).filter(n => n && n.startsWith('islet-webdl-'));
        const readsAfterDispose = window.__net.readCalls.length;
        await new Promise(r => setTimeout(r, 200));
        const readsLater = window.__net.readCalls.length;

        // 模拟重新登录（新用户会话）— 不共享任何旧任务或数据库
        window.__newSession();
        const freshTasks = await window.__mgr.local({ op: 'tasks' });
        return { tasks, ctrl, downloadErr, dbsAfter, readsAfterDispose, readsLater, freshTasks };
      });
      assert.deepEqual(after.tasks, { tasks: [] });
      assert.deepEqual(after.ctrl, { ok: false });
      assert.ok(after.downloadErr && /关闭|重新登录/.test(after.downloadErr));
      assert.deepEqual(after.dbsAfter, [], 'dispose 后临时 IndexedDB 已全部删除');
      assert.equal(after.readsAfterDispose, 0);
      assert.equal(after.readsLater, 0, 'dispose 后不再发起任何网络读取');
      assert.deepEqual(after.freshTasks, { tasks: [] }, '新会话任务为空');
      assert.deepEqual(pageErrors, [], '无未捕获页面异常');
    } finally { await closeHarness(); }
  });

  test('单文件同大小同修改时间内容被替换：verify:true 复核不一致，拒绝保存、拒绝盲目 retry', async () => {
    await openHarness('fallback');
    try {
      const size = 2 * 1048576 + 999;
      const v1 = makeBinary(size, 101);
      const v2 = makeBinary(size, 202);
      const r = await page.evaluate(async ({ b1, b2, sz, mod }) => {
        window.__putFile('dev1', 'mutate.bin', b1, mod);
        const v2u8 = Uint8Array.from(atob(b2), c => c.charCodeAt(0));
        // 第 1 块读完后源被替换为 v2（size/modified 完全不变），第 2 块按 v2 读取
        window.__net.currentBytesFor = (req) => {
          if (req.offset >= 1048576 || req.verify) return { bytes: v2u8, modified: mod };
          return null;
        };
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'mutate.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
        const t = await window.__waitState(id, 'failed', 15000);
        const readsBeforeRetry = window.__net.readCalls.length;
        let retryErr = null;
        try { await window.__mgr.local({ op: 'control', id, action: 'retry' }); } catch (e) { retryErr = e.message; }
        await new Promise(r2 => setTimeout(r2, 150));
        const after = (await window.__mgr.local({ op: 'tasks' })).tasks.find(x => x.id === id);
        return {
          t, retryErr, after,
          noNewReads: window.__net.readCalls.length === readsBeforeRetry,
          verifyOffsets: window.__net.verifyCalls.map(c => c.offset),
          saved: window.__saved.length
        };
      }, { b1: v1.toString('base64'), b2: v2.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      assert.equal(r.t.state, 'failed');
      assert.match(r.t.message, /重新选择|变化|摘要/);
      assert.ok(r.verifyOffsets.length > 0, '多块文件完成时发起了 verify:true 复核');
      assert.equal(r.saved, 0, '未触发任何 Blob 保存');
      assert.ok(r.noNewReads && r.retryErr && /重新选择/.test(r.retryErr), '拒绝盲目 retry 拼接旧断点');
      assert.equal(r.after.state, 'failed');
    } finally { await closeHarness(); }
  });

  test('picker 直写遇源变化必须 abort 不 close 不发布（目标已有文件不被破坏）', async () => {
    await openHarness('picker');
    try {
      const size = 2 * 1048576 + 100;
      const v1 = makeBinary(size, 11);
      const v2 = makeBinary(size, 99);
      const r = await page.evaluate(async ({ b1, b2, sz, mod }) => {
        const toU8 = (b) => Uint8Array.from(atob(b), c => c.charCodeAt(0));
        const oldContent = new Uint8Array(sz).fill(0x55);
        window.__pickerFiles.set('protected.bin', oldContent); // 目标位置已存在同名旧文件
        window.__pickerOps.length = 0;
        window.__net.files.set('dev1|protected.bin', { bytes: toU8(b1), modified: mod });
        const v2u8 = toU8(b2);
        window.__net.currentBytesFor = (req) => {
          if (req.verify || req.offset > 0) return { bytes: v2u8, modified: mod };
          return null;
        };
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'protected.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
        const t = await window.__waitState(id, 'failed', 15000);
        await new Promise(r2 => setTimeout(r2, 100));
        const finalFile = window.__pickerFiles.get('protected.bin');
        return { t, ops: window.__pickerOps.map(o => o.type), untouched: finalFile === oldContent || (finalFile && finalFile.every(b => b === 0x55)) };
      }, { b1: v1.toString('base64'), b2: v2.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      assert.equal(r.t.state, 'failed');
      assert.ok(r.ops.includes('abort'), 'picker 调用了 abort: ' + JSON.stringify(r.ops));
      assert.ok(!r.ops.includes('close'), 'picker 绝不 close 发布: ' + JSON.stringify(r.ops));
      assert.ok(r.untouched, '目标位置原有文件保持不变');
    } finally { await closeHarness(); }
  });

  test('ZIP 中多块文件在 descriptor 之前核对摘要，任一文件变化整包不发布', async () => {
    await openHarness('fallback');
    try {
      const bigSize = 2 * 1048576 + 300;
      const bigV1 = makeBinary(bigSize, 31);
      const bigV2 = makeBinary(bigSize, 32);
      const r = await page.evaluate(async ({ b1, b2, sz, mod }) => {
        window.__putFile('dev1', 'zdir/a_small.txt', [65, 66]);
        window.__putFile('dev1', 'zdir/z_big.bin', b1, mod);
        const v2u8 = Uint8Array.from(atob(b2), c => c.charCodeAt(0));
        window.__net.currentBytesFor = (req) => {
          if (req.path === 'zdir/z_big.bin' && (req.verify || req.offset > 0)) return { bytes: v2u8, modified: mod };
          return null;
        };
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'zdir', dir: true, size: 0, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
        const t = await window.__waitState(id, 'failed', 20000);
        return { t, verifyOffsets: window.__net.verifyCalls.map(c => ({ p: c.path, offset: c.offset })), saved: window.__saved.length };
      }, { b1: bigV1.toString('base64'), b2: bigV2.toString('base64'), sz: bigSize, mod: '2026-12-20T10:00:00Z' });
      assert.equal(r.t.state, 'failed');
      assert.match(r.t.message, /变化|摘要|重新选择/);
      assert.equal(r.saved, 0, '失败 ZIP 绝不触发保存');
      assert.deepEqual(r.verifyOffsets, [{ p: 'zdir/z_big.bin', offset: 0 }]);
    } finally { await closeHarness(); }
  });

  test('断线重试源被替换则复核拒绝；暂停恢复源未变则核对成功且字节守恒不计进度', async () => {
    await openHarness('fallback');
    try {
      const size = 3 * 1048576;
      const v1 = makeBinary(size, 71);
      const v2 = makeBinary(size, 72);
      const bad = await page.evaluate(async ({ b1, b2, sz, mod }) => {
        window.__putFile('dev1', 'netmut.bin', b1, mod);
        const v2u8 = Uint8Array.from(atob(b2), c => c.charCodeAt(0));
        let replaced = false;
        window.__net.currentBytesFor = (req) => (replaced ? { bytes: v2u8, modified: mod } : null);
        window.__net.failRule = ({ offset, verify }) => {
          if (!verify && offset === 1048576 && !replaced) {
            replaced = true; // 断线瞬间源被替换
            return { error: '网络连接中断 failed to fetch' };
          }
          return null;
        };
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'netmut.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
        const t = await window.__waitState(id, 'failed', 20000);
        return { t, saved: window.__saved.length };
      }, { b1: v1.toString('base64'), b2: v2.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      assert.equal(bad.t.state, 'failed');
      assert.equal(bad.saved, 0, '断线期间源替换后保存被拒绝');

      const dlP = page.waitForEvent('download', { timeout: 20000 });
      const goodRes = await page.evaluate(async ({ b1, sz, mod }) => {
        window.__net.failRule = null;
        window.__net.currentBytesFor = null;
        window.__net.delayReadMs = 25;
        window.__putFile('dev1', 'netok.bin', b1, mod);
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'netok.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks.slice(-1)[0].id;
        while ((await window.__mgr.local({ op: 'tasks' })).tasks.find(t => t.id === id).bytes < 1048576) {
          await new Promise(r => setTimeout(r, 10));
        }
        await window.__mgr.local({ op: 'control', id, action: 'pause' });
        await new Promise(r => setTimeout(r, 150));
        window.__net.delayReadMs = 0;
        window.__net.verifyCalls.length = 0;
        await window.__mgr.local({ op: 'control', id, action: 'resume' });
        const done = await window.__waitState(id, 'done', 20000);
        return { done, verifyCalls: window.__net.verifyCalls };
      }, { b1: v1.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      const dl = await dlP;
      const out = path.join(tmpDir, dl.suggestedFilename());
      await dl.saveAs(out);
      assert.ok(fs.readFileSync(out).equals(v1), '成功文件字节完全守恒（无重复、无错位）');
      assert.equal(goodRes.done.bytes, size);
      assert.equal(goodRes.done.total, size);
      assert.deepEqual(goodRes.verifyCalls.map(c => c.offset), [0, 1048576, 2097152], '所有 3 个多块均逐一 verify:true 复核');
    } finally { await closeHarness(); }
  });

  test('核对阶段支持暂停继续与取消；verify 请求失败立即终止不发布', async () => {
    await openHarness('picker');
    try {
      const size = 4 * 1048576;
      const v1 = makeBinary(size, 81);
      // 1) 复核阶段暂停再继续 -> 已完成 verify 的块不重查，最终 close 成功
      const okPause = await page.evaluate(async ({ b1, sz, mod }) => {
        window.__putFile('dev1', 'verpause.bin', b1, mod);
        window.__pickerOps.length = 0;
        // 只对第 2 个块 (offset=1048576) 的 verify 增加延时，保证第 1 个块已核对完成
        window.__net.failRule = ({ verify, offset }) => (verify && offset === 1048576 ? { sleep: 300 } : null);
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'verpause.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks.slice(-1)[0].id;
        while (!window.__net.verifyCalls.some(c => c.offset === 1048576)) {
          await new Promise(r => setTimeout(r, 5));
        }
        await window.__mgr.local({ op: 'control', id, action: 'pause' });
        await new Promise(r => setTimeout(r, 360));
        window.__net.verifyCalls.length = 0;
        window.__net.failRule = null;
        await window.__mgr.local({ op: 'control', id, action: 'resume' });
        const done = await window.__waitState(id, 'done', 20000);
        return { done, verifyOffsetsAfterResume: window.__net.verifyCalls.map(c => c.offset), ops: window.__pickerOps.map(o => o.type) };
      }, { b1: v1.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      assert.equal(okPause.done.state, 'done');
      assert.deepEqual(okPause.verifyOffsetsAfterResume, [1048576, 2097152, 3145728], '复核断点保留不重查已核对的块: ' + JSON.stringify(okPause.verifyOffsetsAfterResume));
      assert.ok(okPause.ops.includes('close') && !okPause.ops.includes('abort'));

      // 2) 核对阶段取消 -> 必须 abort picker 不 close
      const rCancel = await page.evaluate(async ({ b1, sz, mod }) => {
        window.__putFile('dev1', 'vercancel.bin', b1, mod);
        window.__net.failRule = ({ verify }) => (verify ? { sleep: 150 } : null);
        window.__pickerOps.length = 0;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'vercancel.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks.slice(-1)[0].id;
        while ((await window.__mgr.local({ op: 'tasks' })).tasks.find(x => x.id === id).state !== 'verifying') {
          await new Promise(r => setTimeout(r, 5));
        }
        await window.__mgr.local({ op: 'control', id, action: 'cancel' });
        await window.__waitState(id, 'canceled');
        await new Promise(r => setTimeout(r, 250));
        window.__net.failRule = null;
        return { ops: window.__pickerOps.map(o => o.type), saved: window.__pickerFiles.has('vercancel.bin') };
      }, { b1: v1.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      assert.ok(rCancel.ops.includes('abort') && !rCancel.ops.includes('close'), '核对取消时 abort 未 close: ' + JSON.stringify(rCancel.ops));
      assert.equal(rCancel.saved, false);

      // 3) verify:true 持续失败（源消失/不可读） -> 最终 failed 且 abort
      const rMissing = await page.evaluate(async ({ b1, sz, mod }) => {
        window.__putFile('dev1', 'vermiss.bin', b1, mod);
        window.__net.failRule = ({ verify }) => (verify ? { error: '摘要服务暂时不可用' } : null);
        window.__pickerOps.length = 0;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'vermiss.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks.slice(-1)[0].id;
        const t = await window.__waitState(id, 'failed', 20000);
        window.__net.failRule = null;
        return { t, ops: window.__pickerOps.map(o => o.type), saved: window.__pickerFiles.has('vermiss.bin') };
      }, { b1: v1.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      assert.equal(rMissing.t.state, 'failed');
      assert.ok(rMissing.ops.includes('abort') && !rMissing.ops.includes('close'), 'verify 失败 abort picker');
      assert.equal(rMissing.saved, false);
    } finally { await closeHarness(); }
  });

  test('digest 兼容性：全程无 digest 旧 fixture 正常下载，中途消失拒绝降级、单块无需重复验证', async () => {
    await openHarness('fallback');
    try {
      const size = 2 * 1048576 + 64;
      const bytes = makeBinary(size, 91);
      const dlP = page.waitForEvent('download', { timeout: 15000 });
      const okRes = await page.evaluate(async ({ b64, sz, mod }) => {
        window.__putFile('dev1', 'legacy.bin', b64, mod);
        window.__net.files.get('dev1|legacy.bin').noDigest = true;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'legacy.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks.slice(-1)[0].id;
        const t = await window.__waitState(id, 'done', 15000);
        return { t, verifyCount: window.__net.verifyCalls.length };
      }, { b64: bytes.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      const dl = await dlP;
      const out = path.join(tmpDir, 'legacy-' + dl.suggestedFilename());
      await dl.saveAs(out);
      assert.ok(fs.readFileSync(out).equals(bytes));
      assert.equal(okRes.verifyCount, 0, '无 digest 旧协议不发起 verify:true');

      // 中途消失：第 1 块有 digest，第 2 块去掉 digest -> 必须失败，不能降级
      const bad = await page.evaluate(async ({ b64, sz, mod }) => {
        window.__putFile('dev1', 'drop-digest.bin', b64, mod);
        const origCall = window.__call;
        window.__call = async (req) => {
          const r = await origCall(req);
          if (req.op === 'read' && !req.verify && req.offset > 0 && req.path === 'drop-digest.bin') delete r.digest;
          return r;
        };
        window.__mgr = window.createBrowserDownloads({ call: window.__call, notify: () => {}, retryBaseMs: 40 });
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'drop-digest.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
        const t = await window.__waitState(id, 'failed', 15000);
        return { t, saved: window.__saved.length };
      }, { b64: bytes.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      assert.equal(bad.t.state, 'failed');
      assert.match(bad.t.message, /摘要.*缺失|降级/);

      // 单块文件不需要二次 verify:true
      const smallOk = await page.evaluate(async () => {
        window.__net.verifyCalls.length = 0;
        window.__putFile('dev1', 'one-chunk.bin', [10, 20, 30]);
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'one-chunk.bin', dir: false, size: 3, modified: '2026-12-20T10:00:00Z', online: true }]);
        const tasks = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const t = await window.__waitState(tasks[tasks.length - 1].id, 'done', 15000);
        return { t, verifyCount: window.__net.verifyCalls.length };
      });
      assert.equal(smallOk.t.state, 'done');
      assert.equal(smallOk.verifyCount, 0, '单块文件不额外验证');
    } finally { await closeHarness(); }
  });

  test('内存 picker 精确语义：首块失败（22字节原文件不被改 0）、第二块失败（不留下 1MiB 半成品）、取消只 abort 不 close', async () => {
    await openHarness('picker');
    try {
      const size = 2 * 1048576 + 500;
      const big = makeBinary(size, 303);
      const r = await page.evaluate(async (b64) => {
        // 精确内存 picker：createWritable 创建空临时缓冲，close 原子提交替换目标文件，abort 丢弃
        window.__exactStore = new Map();
        const events = [];
        window.__closeFail = false;
        window.showSaveFilePicker = async (opts) => ({
          name: opts.suggestedName,
          async createWritable() {
            const temp = new Uint8Array(0);
            let buf = new Uint8Array(0);
            let pos = 0;
            let closed = false;
            let aborted = false;
            const myEvents = { name: opts.suggestedName };
            events.push(myEvents);
            return {
              async write(data) {
                if (closed || aborted) throw new Error('流已关闭或中止');
                const u = data instanceof Uint8Array ? data : new Uint8Array(data);
                const next = new Uint8Array(Math.max(buf.length, pos + u.length));
                next.set(buf, 0);
                next.set(u, pos);
                buf = next;
                pos += u.length;
              },
              async seek(p) { if (closed || aborted) throw new Error('流已关闭'); pos = p; },
              async truncate(n) { const nb = new Uint8Array(n); nb.set(buf.subarray(0, n)); buf = nb; },
              async close() {
                if (closed || aborted) throw new Error('流状态非法');
                closed = true;
                myEvents.result = 'close';
                if (window.__closeFail) throw new Error('模拟磁盘写入失败 close rejected');
                window.__exactStore.set(opts.suggestedName, new Uint8Array(buf));
              },
              async abort() {
                if (closed) return;
                aborted = true;
                myEvents.result = 'abort';
              }
            };
          }
        });

        const bigU8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        const results = {};
        // A) 原文件 22 字节，首次 read 报“文件已变化”
        const orig22 = new TextEncoder().encode('二十二个字节的原有文件内容哦');
        window.__exactStore.set('orig22.bin', orig22);
        window.__putFile('dev1', 'src22.bin', orig22);
        window.__net.failRule = ({ path, offset }) => (path === 'src22.bin' && offset === 0 ? { error: '文件大小已变化' } : null);
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'src22.bin', dir: false, size: orig22.length, modified: '2026-12-20T10:00:00Z', online: true }]);
        const tasksA = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const tA = await window.__waitState(tasksA[0].id, 'failed');
        await new Promise(r2 => setTimeout(r2, 80));
        results.a = { state: tA.state, after: Array.from(window.__exactStore.get('orig22.bin') || []), orig: Array.from(orig22), events: events.map(e => e.result || 'open') };

        // B) 原文件 22 字节，第二块读失败 -> 不能留下 1MiB，原 22 字节不变
        const bName = 'big-dest.bin';
        window.__pickerSuggestedName = bName; // showSaveFilePicker 用 suggestedName，直接用同名文件
        window.__putFile('dev1', bName, bigU8);
        // 预置目标同名 22 字节文件：直接用 src name 对应
        window.__putFile('dev1', 'orig22b.bin', bigU8);
        window.__exactStore.set('orig22b.bin', orig22);
        window.__net.failRule = ({ path, offset }) => (path === 'orig22b.bin' && offset === 1048576 ? { error: '文件大小已变化' } : null);
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'orig22b.bin', dir: false, size: bigU8.length, modified: '2026-12-20T10:00:00Z', online: true }]);
        const tasksB = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const tB = await window.__waitState(tasksB[1].id, 'failed');
        await new Promise(r2 => setTimeout(r2, 80));
        results.b = { state: tB.state, afterLen: window.__exactStore.get('orig22b.bin').length, unchanged: Array.from(window.__exactStore.get('orig22b.bin')).join(',') === Array.from(orig22).join(',') };

        // C) 取消运行中 picker 任务 -> 只 abort，不 close，原文件不变
        window.__putFile('dev1', 'canceldest.bin', bigU8);
        window.__exactStore.set('canceldest.bin', orig22);
        window.__net.delayReadMs = 40;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'canceldest.bin', dir: false, size: bigU8.length, modified: '2026-12-20T10:00:00Z', online: true }]);
        const tasksC = (await window.__mgr.local({ op: 'tasks' })).tasks;
        const idC = tasksC[2].id;
        while ((await window.__mgr.local({ op: 'tasks' })).tasks[2].bytes < 1048576) await new Promise(r2 => setTimeout(r2, 10));
        await window.__mgr.local({ op: 'control', id: idC, action: 'cancel' });
        await window.__waitState(idC, 'canceled');
        await new Promise(r2 => setTimeout(r2, 120));
        window.__net.delayReadMs = 0;
        window.__net.failRule = null;
        results.c = { unchanged: Array.from(window.__exactStore.get('canceldest.bin')).join(',') === Array.from(orig22).join(',') };

        // D) 暂停时保持流不 close，继续后 close 一次并完整写入
        const origD = new Uint8Array(64).fill(0x33);
        window.__putFile('dev1', 'pausedest.bin', bigU8);
        window.__exactStore.set('pausedest.bin', origD);
        window.__net.delayReadMs = 30;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'pausedest.bin', dir: false, size: bigU8.length, modified: '2026-12-20T10:00:00Z', online: true }]);
        const idD = (await window.__mgr.local({ op: 'tasks' })).tasks[3].id;
        while ((await window.__mgr.local({ op: 'tasks' })).tasks[3].bytes < 1048576) await new Promise(r2 => setTimeout(r2, 10));
        await window.__mgr.local({ op: 'control', id: idD, action: 'pause' });
        await new Promise(r => setTimeout(r, 150));
        const duringPauseUnchanged = window.__exactStore.get('pausedest.bin').length === 64 && window.__exactStore.get('pausedest.bin')[0] === 0x33;
        window.__net.delayReadMs = 0;
        await window.__mgr.local({ op: 'control', id: idD, action: 'resume' });
        const tD = await window.__waitState(idD, 'done', 20000);
        const finalD = window.__exactStore.get('pausedest.bin');
        results.d = { state: tD.state, duringPauseUnchanged, match: finalD.length === bigU8.length && finalD.every((v, i) => v === bigU8[i]) };
        return results;
      }, big.toString('base64'));

      assert.equal(r.a.state, 'failed');
      assert.ok(r.a.events.includes('abort') && !r.a.events.includes('close'), '首块失败只 abort 不 close: ' + JSON.stringify(r.a.events));
      assert.deepEqual(r.a.after, r.a.orig, '首块失败后 22 字节原文件未被覆盖成 0 字节');
      assert.equal(r.b.state, 'failed');
      assert.equal(r.b.afterLen, r.b.unchanged ? r.b.afterLen : -1);
      assert.ok(r.b.unchanged, '第二块失败不留下 1MiB 半成品，原文件字节不变');
      assert.ok(r.c.unchanged, '取消不 close 覆盖原文件');
      assert.ok(r.d.duringPauseUnchanged && r.d.state === 'done' && r.d.match, '暂停不 close，继续后完整 close 且字节一致');
    } finally { await closeHarness(); }
  });

  test('picker close() 首次抛错后标记 failed 不标 done，retry 重新建流完整写入+验证+成功 close 才 done', async () => {
    await openHarness('picker');
    try {
      const size = 2 * 1048576 + 321;
      const bytes = makeBinary(size, 505);
      const r = await page.evaluate(async ({ b64, sz, mod }) => {
        const bytesU8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        const origFile = new TextEncoder().encode('原始文件内容保持不动');
        window.__pickerFiles.set('closefail.bin', origFile);
        window.__putFile('dev1', 'closefail.bin', bytesU8, mod);
        const allStreams = [];
        let closeAttempts = 0;
        window.showSaveFilePicker = async () => ({
          name: 'closefail.bin',
          async createWritable() {
            let buf = new Uint8Array(0);
            let pos = 0;
            let closed = false;
            let aborted = false;
            const rec = { writes: 0, closed: false, aborted: false };
            allStreams.push(rec);
            return {
              async write(data) {
                if (closed || aborted) throw new Error('流已结束');
                const u = data instanceof Uint8Array ? data : new Uint8Array(data);
                const nb = new Uint8Array(Math.max(buf.length, pos + u.length));
                nb.set(buf); nb.set(u, pos); buf = nb;
                pos += u.length; rec.writes += u.length;
              },
              async close() {
                if (closed || aborted) throw new Error('重复关闭');
                closed = true; rec.closed = true;
                closeAttempts++;
                if (closeAttempts === 1) throw new Error('模拟 close 设备忙'); // 第一次 close 抛错
                window.__pickerFiles.set('closefail.bin', new Uint8Array(buf)); // 第二次成功提交
              },
              async abort() { aborted = true; rec.aborted = true; }
            };
          }
        });
        window.__pickerOps.length = 0;
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'closefail.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
        const t1 = await window.__waitState(id, 'failed', 15000); // 绝不误报 done
        await new Promise(r2 => setTimeout(r2, 80));
        const afterFirst = {
          state: t1.state,
          streamsCount: allStreams.length,
          origKept: window.__pickerFiles.get('closefail.bin') === origFile
        };
        window.__net.readCalls.length = 0;
        window.__net.verifyCalls.length = 0;
        await window.__mgr.local({ op: 'control', id, action: 'retry' });
        const t2 = await window.__waitState(id, 'done', 20000);
        const finalFile = window.__pickerFiles.get('closefail.bin');
        return {
          afterFirst, t2,
          totalStreams: allStreams.length,
          streamsInfo: allStreams.map(s => ({ writes: s.writes, closed: s.closed, aborted: s.aborted })),
          bodyOffsets: window.__net.readCalls.map(c => c.offset),
          verifyOffsets: window.__net.verifyCalls.map(c => c.offset),
          match: finalFile.length === bytesU8.length && finalFile.every((v, i) => v === bytesU8[i])
        };
      }, { b64: bytes.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      assert.equal(r.afterFirst.state, 'failed', 'close 抛错后必须是 failed');
      assert.ok(r.afterFirst.origKept, '第一次 close 抛错未覆盖原文件');
      assert.equal(r.totalStreams, 2, 'retry 新建了一个全新 writable 流');
      assert.ok(r.streamsInfo[0].closed && !r.streamsInfo[0].aborted || r.streamsInfo[0].aborted);
      assert.equal(r.streamsInfo[0].writes, size, '首次流已写满内容但 close 失败');
      assert.equal(r.streamsInfo[1].writes, size, '第二次流完整从头写入全部字节');
      assert.ok(r.streamsInfo[1].closed && !r.streamsInfo[1].aborted, '第二次流成功 close');
      assert.deepEqual(r.bodyOffsets, [0, 1048576, 2097152], 'retry 重新拉取全部块完整写入');
      assert.deepEqual(r.verifyOffsets, [0, 1048576, 2097152], 'retry 完整执行摘要复核');
      assert.equal(r.t2.state, 'done');
      assert.equal(r.t2.bytes, size);
      assert.ok(r.match, '最终目标文件字节完全正确');
    } finally { await closeHarness(); }
  });


  test('abort 自身抛异常时绝不 fallback 调用 close() 提交半成品', async () => {
    await openHarness('picker');
    try {
      const size = 2 * 1048576;
      const bytes = makeBinary(size, 606);
      const r = await page.evaluate(async ({ b64, sz, mod }) => {
        const bigU8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        const orig = new TextEncoder().encode('原始目标文件绝不被覆盖');
        window.__exactStore = new Map([['abortfail.bin', orig]]);
        const ops = [];
        window.showSaveFilePicker = async () => ({
          name: 'abortfail.bin',
          async createWritable() {
            let buf = new Uint8Array(0), pos = 0, closed = false;
            return {
              async write(d) { const u = new Uint8Array(d); const nb = new Uint8Array(Math.max(buf.length, pos + u.length)); nb.set(buf); nb.set(u, pos); buf = nb; pos += u.length; },
              async close() { closed = true; ops.push('close'); window.__exactStore.set('abortfail.bin', buf); },
              async abort() { ops.push('abort'); throw new Error('模拟 abort 自身抛错'); }
            };
          }
        });
        window.__net.delayReadMs = 30;
        window.__putFile('dev1', 'abortfail-src.bin', bigU8, mod);
        // 输出名与目标同名（直接用 path 源名匹配）：改目标名为源文件名
        window.showSaveFilePicker = async (opts) => ({
          name: opts.suggestedName,
          async createWritable() {
            let buf = new Uint8Array(0), pos = 0;
            return {
              async write(d) { const u = new Uint8Array(d); const nb = new Uint8Array(Math.max(buf.length, pos + u.length)); nb.set(buf); nb.set(u, pos); buf = nb; pos += u.length; },
              async close() { ops.push('close'); window.__exactStore.set(opts.suggestedName, new Uint8Array(buf)); },
              async abort() { ops.push('abort'); throw new Error('模拟 abort 自身抛错'); }
            };
          }
        });
        window.__exactStore.set('abortfail-src.bin', orig);
        await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'abortfail-src.bin', dir: false, size: sz, modified: mod, online: true }]);
        const id = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
        while ((await window.__mgr.local({ op: 'tasks' })).tasks[0].bytes < 1048576) await new Promise(r => setTimeout(r, 10));
        await window.__mgr.local({ op: 'control', id, action: 'cancel' });
        await window.__waitState(id, 'canceled');
        await new Promise(r => setTimeout(r, 120));
        window.__net.delayReadMs = 0;
        const unchanged = window.__exactStore.get('abortfail-src.bin') === orig;
        return { ops, unchanged };
      }, { b64: bytes.toString('base64'), sz: size, mod: '2026-12-20T10:00:00Z' });
      assert.ok(r.ops.includes('abort'), '尝试过 abort');
      assert.ok(!r.ops.includes('close'), 'abort 抛错后绝不能调用 close: ' + JSON.stringify(r.ops));
      assert.ok(r.unchanged, '原目标文件未被覆盖');
    } finally { await closeHarness(); }
  });

  let passed = 0;
  try {
    test('目录分页 revision 一致性：后续页携带 revision、变更时中止防漏文件、无 revision 兼容', async () => {
      await openHarness('fallback');
      try {
        const r = await page.evaluate(async () => {
          const mkItems = (base, count) => Array.from({ length: count }, (_, i) => ({
            device: 'dev1', path: `${base}/f_${base}_${i}.txt`, dir: false, size: 2,
            modified: '2026-12-20T10:00:00Z', online: true
          }));
          for (const it of [...mkItems('okdir', 125), ...mkItems('changedir', 125), ...mkItems('shortdir', 125)]) {
            window.__putFile(it.device, it.path, [1, 2]);
          }
          const origCall = window.__call;
          window.__callsRev = [];
          window.__mode = 'ok';
          window.__call = async (req) => {
            if (req.op === 'children' && req.path) {
              window.__callsRev.push({ path: req.path, offset: req.offset, revision: req.revision });
              const all = mkItems(req.path, req.path === 'okdir' ? 125 : 125);
              if (req.path === 'changedir') {
                const rev = req.offset === 0 ? 'rev-1' : 'rev-2';
                const items = all.slice(req.offset, req.offset + 60);
                return { items, total: 125, revision: rev };
              }
              if (req.path === 'shortdir' && req.offset === 60) {
                return { items: [], total: 125, revision: req.revision || 'rev-s' };
              }
              return { items: all.slice(req.offset, req.offset + 60), total: 125, revision: 'rev-ok' };
            }
            return origCall(req);
          };
          window.__mgr = window.createBrowserDownloads({ call: window.__call, notify: () => {}, retryBaseMs: 40 });
          const out = {};
          for (const [dir, key] of [['okdir', 'ok'], ['changedir', 'changed'], ['shortdir', 'short']]) {
            window.__mode = key;
            await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: dir, dir: true, size: 0, online: true }]);
            const tasks = (await window.__mgr.local({ op: 'tasks' })).tasks;
            const t = await window.__waitState(tasks[tasks.length - 1].id, ['done', 'failed'], 15000);
            out[key] = t;
          }
          return { out, calls: window.__callsRev };
        });
        assert.equal(r.out.ok.state, 'done');
        // okdir 分页请求 offset=0,60,120 + 末尾 offset=0 校验，后续页均带 rev-ok
        const okCalls = r.calls.filter(c => c.path === 'okdir');
        assert.deepEqual(okCalls.map(c => c.offset), [0, 60, 120, 0]);
        assert.deepEqual(okCalls.slice(1).map(c => c.revision), ['rev-ok', 'rev-ok', 'rev-ok']);
        // revision 变化中止
        assert.equal(r.out.changed.state, 'failed');
        assert.match(r.out.changed.message, /发生变化|revision/);
        // 数量不足中止
        assert.equal(r.out.short.state, 'failed');
        assert.match(r.out.short.message, /数量|变化/);
      } finally { await closeHarness(); }
    });

    test('真实共享 fixture（library-fixture.js）目录遍历与打包字节一致', async () => {
      if (!fs.existsSync(path.resolve(here, '../../tools/library-fixture.js'))) return;
      await openHarness('fallback');
      try {
        await page.evaluate(async () => {
          await new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = '/library-fixture.js';
            s.onload = resolve;
            s.onerror = () => reject(new Error('fixture load failed'));
            document.head.appendChild(s);
          });
          window.__fxCall = async (req) => window.isletLibraryFixture(req);
        });
        const dlP = page.waitForEvent('download', { timeout: 25000 });
        await page.evaluate(async () => {
          const res = window.isletLibraryFixture({ op: 'search', q: '旅行照片', offset: 0 });
          const dirs = res.items.filter(e => e.dir);
          const mgr = window.createBrowserDownloads({ call: window.__fxCall, notify: () => {} });
          window.__fxMgr = mgr;
          await mgr.download(dirs.slice(0, 1));
        });
        const dl = await dlP;
        const zipPath = path.join(tmpDir, 'fixture-' + dl.suggestedFilename());
        await dl.saveAs(zipPath);
        const entries = parseZip(fs.readFileSync(zipPath));
        assert.ok(entries.size >= 5, 'fixture 目录展开包含多个条目: ' + [...entries.keys()].join(','));
        const check = await page.evaluate(() => {
          const found = window.isletLibraryFixture({ op: 'search', q: '说明.txt', offset: 0 });
          const out = [];
          for (const it of found.items) {
            if (it.dir || !it.online || !it.path.includes('旅行照片/说明.txt')) continue;
            const r = window.isletLibraryFixture({ op: 'read', device: it.device, path: it.path, modified: it.modified, size: it.size, offset: 0, length: it.size });
            const bin = atob(r.body);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            out.push(Array.from(arr));
          }
          return out;
        });
        let matchedTxt = 0;
        for (const [name, e] of entries) {
          if (!name.endsWith('说明.txt') || e.isDir) continue;
          assert.ok(check.some(a => Buffer.from(a).equals(e.data)), `ZIP 内 ${name} 字节与 fixture read 一致`);
          matchedTxt++;
        }
        assert.ok(matchedTxt >= 1, '至少一个 fixture 说明.txt 被验证');
        await page.evaluate(() => window.__fxMgr.dispose());
      } finally { await closeHarness(); }
    });

    test('取消后 retry 重新完整下载、dismiss 移除任务清理元数据', async () => {
      await openHarness('fallback');
      try {
        const size = 3 * 1048576;
        const bytes = makeBinary(size, 42);
        const r = await page.evaluate(async (b64) => {
          window.__putFile('dev1', 'c-retry.txt', b64);
          const fileSize = window.__net.files.get('dev1|c-retry.txt').bytes.length;
          window.__net.delayReadMs = 40;
          await window.__mgr.download([{ device: 'dev1', label: 'NAS', path: 'c-retry.txt', dir: false, size: fileSize, modified: '2026-12-20T10:00:00Z', online: true }]);
          const id = (await window.__mgr.local({ op: 'tasks' })).tasks[0].id;
          // 等到确认开始读取后再取消
          while ((await window.__mgr.local({ op: 'tasks' })).tasks[0].bytes === 0) {
            await new Promise(r2 => setTimeout(r2, 15));
          }
          await window.__mgr.local({ op: 'control', id, action: 'cancel' });
          await window.__waitState(id, 'canceled');
          window.__net.delayReadMs = 0;
          window.__net.readCalls.length = 0;
          return id;
        }, bytes.toString('base64'));

        const dlP = page.waitForEvent('download', { timeout: 15000 });
        await page.evaluate(async (id) => {
          await window.__mgr.local({ op: 'control', id, action: 'retry' });
        }, r);
        const dl = await dlP;
        const out = path.join(tmpDir, 'c-retry-out.bin');
        await dl.saveAs(out);
        assert.ok(fs.readFileSync(out).equals(bytes), '取消后重试字节一致');
        const offsets = await page.evaluate(() => window.__net.readCalls.map(c => c.offset));
        assert.deepEqual(offsets, [0, 1048576, 2097152], '取消后重试从头读取（原部分临时分块已清理）');

        const dismissed = await page.evaluate(async (id) => {
          await window.__mgr.local({ op: 'control', id, action: 'dismiss' });
          return await window.__mgr.local({ op: 'tasks' });
        }, r);
        assert.deepEqual(dismissed, { tasks: [] });
      } finally { await closeHarness(); }
    });

    for (const t of tests) {
      const start = Date.now();
      try {
        await t.fn();
        passed++;
        console.log(`PASS ${t.name} (${Date.now() - start}ms)`);
      } catch (err) {
        console.error(`FAIL ${t.name}`);
        throw err;
      }
    }
    assert.deepEqual(externalRequests, [], '禁止外部网络请求: ' + externalRequests.join(', '));
    assert.deepEqual(pageErrors, [], '禁止未捕获页面异常: ' + pageErrors.join('; '));
    console.log(`\n全部 ${passed}/${tests.length} 项浏览器下载回归通过，无外部网络请求。`);
  } finally {
    await browser.close();
    server.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
