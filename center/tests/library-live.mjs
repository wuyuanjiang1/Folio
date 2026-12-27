#!/usr/bin/env node
// 真实中心生产内嵌网页 + 真实 /api/library 的浏览器实测（不使用 mock、不访问外网）。
//
// 用法：
//   node center/tests/library-live.mjs \
//     [--nas /path/to/islet] \
//     [--playwright-core /path/to/playwright-core/index.mjs] \
//     [--browser /path/to/Microsoft Edge]
//
// 亦支持环境变量：
//   ISLET_NAS / NAS_BINARY  —— 中心测试二进制（默认使用 center/islet）
//   PLAYWRIGHT_CORE         —— playwright-core 模块路径（默认 macos/desktop/ui/node_modules 等）
//   TEST_BROWSER           —— Edge/Chromium 可执行文件路径（默认本机 Microsoft Edge）
//   ISLET_BROWSER_TMP      —— 临时根目录的父目录（须为普通非隐藏短目录，默认仓库目录）
//   KEEP_BROWSER_TMP=1     —— 调试时保留临时目录（默认无论成功失败均关闭中心并删除临时目录）
//
// 覆盖：真实登录页登录、索引就绪、搜索、星标（收藏页）、访问（最近访问页）、
// 跨设备复制到可写目录（只读目标不可选/被拒、目标字节逐一比对、不覆盖同名文件）、
// 传输页状态与清理、浏览器目录打包下载（真实 ZIP 字节与 CRC32 校验）、
// 退出登录后 Cookie 与 sessionStorage 清理及 /api/library 401、普通测试用户不可访问中心库。
//
// 只操作临时普通目录 ITbrowserXXXXXX 下的合成文件与测试用户；仅监听 127.0.0.1。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

const argv = process.argv.slice(2);
function flagValue(name) {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  if (i + 1 >= argv.length) throw new Error(`missing value for ${name}`);
  return argv[i + 1];
}
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: node library-live.mjs [--nas ISLET] [--playwright-core PATH] [--browser EDGE_PATH]');
  process.exit(0);
}

function isNonHiddenDir(dir) {
  const st = fs.lstatSync(dir);
  return st.isDirectory() && !st.isSymbolicLink() && !path.basename(dir).startsWith('.');
}

function defaultScratchParent() {
  const envParent = process.env.ISLET_BROWSER_TMP;
  if (envParent) return path.resolve(envParent);
  // Avoid hidden or protected directory components in synthetic shares.
  if (isNonHiddenDir(repoRoot)) return repoRoot;
  const cwd = process.cwd();
  if (isNonHiddenDir(cwd)) return cwd;
  return os.tmpdir();
}

function resolveNas() {
  const explicit = flagValue('--nas') || process.env.ISLET_NAS || process.env.NAS_BINARY;
  const candidates = [
    explicit,
    path.join(repoRoot, 'center/islet'),
    path.join(here, 'islet'),
  ].filter(Boolean);
  for (const c of candidates) {
    const p = path.resolve(c);
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`islet binary not found; pass --nas <path> or ISLET_NAS. Tried: ${candidates.join(', ')}`);
}

function resolvePlaywrightEntry() {
  const explicit = flagValue('--playwright-core') || process.env.PLAYWRIGHT_CORE;
  const roots = [
    explicit,
    path.join(repoRoot, 'macos/desktop/ui/node_modules/playwright-core'),
  ].filter(Boolean);
  for (const r of roots) {
    if (!r) continue;
    if (fs.existsSync(r) && fs.statSync(r).isDirectory()) {
      const pkg = path.join(r, 'index.mjs');
      const idx = path.join(r, 'index.js');
      if (fs.existsSync(pkg)) return pathToFileURL(pkg).href;
      if (fs.existsSync(idx)) return pathToFileURL(idx).href;
    } else if (fs.existsSync(r)) {
      return pathToFileURL(path.resolve(r)).href;
    }
  }
  return 'playwright-core';
}

function resolveBrowser() {
  const explicit = flagValue('--browser') || process.env.TEST_BROWSER;
  const candidates = [
    explicit,
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error(`browser executable not found; set TEST_BROWSER. Tried: ${candidates.join(', ')}`);
}

async function loadPlaywright() {
  const spec = resolvePlaywrightEntry();
  const mod = await import(spec);
  return mod.chromium || mod.default?.chromium || mod.default;
}

// ---------- Independent ZIP reader + CRC32 (validates real downloaded bytes) ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let b = 0; b < 8; b++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function parseZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'ZIP EOCD record missing');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    assert.equal(buf.readUInt32LE(loc), 0x07064b50, 'ZIP64 locator magic');
    const z64 = Number(buf.readBigUInt64LE(loc + 8));
    cdSize = Number(buf.readBigUInt64LE(z64 + 40));
    cdOffset = Number(buf.readBigUInt64LE(z64 + 48));
  }
  const files = new Map();
  const dirs = new Set();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central directory header');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    assert.ok(flags & 0x0800, 'UTF-8 flag');
    assert.equal(method, 0, 'STORE method');
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    assert.ok(!name.startsWith('/') && !name.includes('\\') && !name.split('/').includes('..'), `unsafe zip path ${name}`);
    p += 46 + nameLen + extraLen + commentLen;

    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, 'local file header');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const lName = buf.subarray(localOff + 30, localOff + 30 + lNameLen).toString('utf8');
    assert.equal(lName, name, 'local header name matches central directory');
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    assert.equal(uncompSize, compSize, `size mismatch ${name}`);
    assert.equal(crc32(data), crc, `CRC32 mismatch ${name}`);
    if (name.endsWith('/')) dirs.add(name);
    else {
      assert.ok(!files.has(name), `duplicate zip entry ${name}`);
      files.set(name, data);
    }
  }
  assert.equal(p, cdOffset + cdSize, 'central directory exact size');
  return { files, dirs, entryCount: count };
}

// ---------- Minimal HTTP client with cookie jar for API verification ----------

function makeHttpClient(baseUrl) {
  const origin = new URL(baseUrl);
  let cookie = '';
  async function request(method, urlPath, body, expectStatus) {
    const headers = { 'X-Islet': '1' };
    if (cookie) headers.Cookie = cookie;
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(new URL(urlPath, origin), {
      method, headers, body: payload, redirect: 'manual',
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0];
      if (pair.startsWith('islet_sid=')) {
        cookie = pair === 'islet_sid=' || pair === 'islet_sid=""' ? '' : pair;
        if (/Max-Age=0/.test(setCookie)) cookie = '';
      }
    }
    const text = await res.text();
    if (expectStatus !== undefined) assert.equal(res.status, expectStatus, `${method} ${urlPath}: ${text.slice(0, 160)}`);
    return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
  }
  return {
    get: (p, s = 200) => request('GET', p, undefined, s),
    post: (p, b = {}, s = 200) => request('POST', p, b, s),
    clearCookie: () => { cookie = ''; },
    cookie: () => cookie,
  };
}

// ---------- Temporary directory + Python wrapper process management ----------

class LiveHarness {
  constructor(nas, scratchParent) {
    this.nas = nas;
    this.scratchParent = scratchParent;
    this.root = null;
    this.child = null;
    this.meta = null;
    this.stdout = '';
    this.stderr = '';
  }

  async start() {
    // Reserve a fresh non-hidden ITbrowserXXXXXX directory from Node so cleanup owns it
    // from the very first byte written (even if Python setup fails midway).
    this.root = fs.mkdtempSync(path.join(this.scratchParent, 'ITbrowser'));
    // Prefix must be ITbrowser + 6 random chars; mkdtemp already appends 6 chars.
    assert.match(path.basename(this.root), /^ITbrowser[A-Za-z0-9]{6}$/);
    assert.ok(isNonHiddenDir(this.root));

    const script = path.join(here, 'library_live.py');
    this.child = spawn('python3', [
      '-B', script, '--nas', this.nas, '--root', this.root,
    ], {
      cwd: this.root,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
        TMPDIR: this.root,
        TEMP: this.root,
        TMP: this.root,
        HOME: this.root,
        LANG: process.env.LANG || 'en_US.UTF-8',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    const firstLine = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`library_live.py startup timeout: ${this.stderr}\n${stdoutBuf}`)), 30000);
      this.child.stdout.on('data', (chunk) => {
        this.stdout += chunk.toString('utf8');
        stdoutBuf += chunk.toString('utf8');
        const nl = stdoutBuf.indexOf('\n');
        if (nl !== -1) {
          clearTimeout(timer);
          resolve(stdoutBuf.slice(0, nl));
        }
      });
      this.child.stderr.on('data', (chunk) => { this.stderr += chunk.toString('utf8'); });
      this.child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`library_live.py exited early (${code}): ${this.stderr}\n${stdoutBuf}`));
      });
    }).catch(async (err) => {
      await this.stop();
      throw err;
    });

    this.meta = JSON.parse(firstLine);
    return this;
  }

  async stop() {
    if (this.child && this.child.exitCode === null) {
      const child = this.child;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* gone */ }
          resolve();
        }, 10000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        try { child.kill('SIGTERM'); } catch { resolve(); }
      });
    }
    this.child = null;
  }

  async dispose() {
    await this.stop();
    this.cleanupSync();
  }

  cleanupSync() {
    const keep = process.env.KEEP_BROWSER_TMP === '1' || process.env.KEEP_BROWSER_TMP === 'true';
    if (this.root && !keep) {
      // Safety: only ever remove the exact ITbrowserXXXXXX scratch dir we created.
      assert.match(path.basename(this.root), /^ITbrowser[A-Za-z0-9]{6}$/);
      assert.equal(path.dirname(this.root), path.resolve(this.scratchParent));
      fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

// ---------- Test helpers ----------

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

async function waitUntil(fn, predicate, label, timeoutMs = 20000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (predicate(last)) return last;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 500)}`);
    await new Promise(r => setTimeout(r, intervalMs));
  }
}

async function rowByText(scope, text) {
  const rows = scope.locator('.id-lib-row');
  const names = await rows.locator('.id-lib-name-text').allInnerTexts().catch(() => []);
  const idx = names.findIndex(name => name.trim() === text);
  return idx === -1 ? null : rows.nth(idx);
}

async function clickLibraryNav(page, tabLabel) {
  const btn = page.locator('.sidebar .nav-library', { hasText: tabLabel });
  await btn.waitFor({ state: 'visible', timeout: 10000 });
  await btn.click();
}

async function main() {
  const nas = resolveNas();
  const scratchParent = path.resolve(defaultScratchParent());
  if (!isNonHiddenDir(scratchParent)) {
    throw new Error(`scratch parent must be a non-hidden directory: ${scratchParent}`);
  }

  const chromium = await loadPlaywright();
  const executablePath = resolveBrowser();

  const harness = new LiveHarness(nas, scratchParent);
  activeHarness = harness;
  let browser = null;
  const startedAt = Date.now();
  const step = (msg) => console.log(`[library-live +${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${msg}`);

  try {
    await harness.start();
    const { url, login, fixtures } = harness.meta;
    step(`temporary center ready at ${url} (scratch ${harness.root})`);

    // Pre-login API check: unauthenticated /api/library must be rejected.
    const preAuth = await fetch(`${url}/api/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Islet': '1' },
      body: JSON.stringify({ op: 'search', q: fixtures.reportName, offset: 0 }),
    });
    assert.equal(preAuth.status, 401, 'unauthenticated /api/library must return 401');

    // Second isolated HTTP session to create a non-admin synthetic test user and verify
    // ordinary users cannot use the admin-only center library.
    const apiAdmin = makeHttpClient(url);
    await apiAdmin.post('/api/login', login);
    const memberPassword = crypto.randomBytes(24).toString('hex');
    await apiAdmin.post('/api/users', { name: 'livemember', password: memberPassword, admin: false });
    const apiMember = makeHttpClient(url);
    await apiMember.post('/api/login', { name: 'livemember', password: memberPassword });
    await apiMember.post('/api/library', { op: 'search', q: '报告' }, 403);

    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'],
    });
    const context = await browser.newContext({
      acceptDownloads: true,
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });

    // Guard against any external network traffic: only the center's own loopback origin is allowed.
    const externalRequests = [];
    await context.route('**/*', (route) => {
      const u = route.request().url();
      if (u.startsWith(url) || u.startsWith('blob:') || u.startsWith('data:')) return route.continue();
      externalRequests.push(u);
      return route.abort('blockedbyclient');
    });

    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));
    // Record every /api/library request/response so we verify the UI actually hit the real API.
    const libraryCalls = [];
    page.on('response', (res) => {
      if (res.url() === `${url}/api/library`) {
        libraryCalls.push({ status: res.status(), req: res.request().postDataJSON?.() || res.request().postData() });
      }
    });

    step('open production embedded center page and verify unauthenticated session API');
    const navRes = await page.goto(url, { waitUntil: 'domcontentloaded' });
    assert.equal(navRes.status(), 200);
    assert.match(navRes.headers()['content-type'] || '', /text\/html/);
    assert.ok(await page.evaluate(() => window.__mockLibrary === undefined));

    // Production login form renders without any mocks.
    await page.locator('input[name="username"]').waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('input[name="username"]').fill(login.name);
    await page.locator('input[name="password"]').fill(login.password);
    await page.locator('form button[type="submit"]').click();

    // Wrong-password behavior check first? We already logged in; verify session works.
    await page.locator('.sidebar .nav-library').first().waitFor({ state: 'visible', timeout: 15000 });
    const session = await (await fetch(`${url}/api/session`, { headers: { Cookie: (await context.cookies(url)).map(c => `${c.name}=${c.value}`).join('; ') } })).json();
    assert.equal(session.data.name, login.name);
    assert.equal(session.data.admin, true);

    step('open 全局搜索 tab and verify real /api/library list/search');
    await clickLibraryNav(page, '全局搜索');
    await page.locator('.id-lib').waitFor({ state: 'visible', timeout: 10000 });
    const hashAfterNav = await page.evaluate(() => location.hash);
    assert.equal(hashAfterNav, '#/library/search');

    // Device index home shows the three online synthetic devices.
    await page.locator('.id-lib-device-row').first().waitFor({ state: 'visible', timeout: 15000 });
    await waitUntil(
      async () => page.locator('.id-lib-device-row').count(),
      (n) => n >= 3,
      'three online device rows on search home',
    );

    const searchInput = page.locator('.id-lib-search-input');
    await searchInput.fill(fixtures.reportName);
    await searchInput.press('Enter');
    const reportRow = await waitUntil(
      async () => (await rowByText(page.locator('.id-lib'), fixtures.reportName)),
      (r) => r !== null,
      'search row for 报告.txt',
    );
    await page.locator('.id-lib-name-text', { hasText: fixtures.reportName }).first().waitFor();

    // Filter by device label / type using the UI select to verify type filter works.
    await page.locator('.id-lib-type-select').selectOption('document');
    await page.locator('.id-lib-name-text', { hasText: fixtures.reportName }).first().waitFor({ timeout: 10000 });

    step('star (收藏) the report via star button and verify 我的收藏 tab');
    const starBtn = reportRow.locator('[data-action="star"]');
    await starBtn.waitFor({ state: 'visible' });
    assert.equal(await starBtn.getAttribute('aria-pressed'), 'false');
    await starBtn.click();
    await waitUntil(
      async () => {
        const r = await rowByText(page.locator('.id-lib'), fixtures.reportName);
        return r ? await r.locator('[data-action="star"]').getAttribute('aria-pressed') : null;
      },
      (v) => v === 'true',
      'star button toggled on',
    );
    // Verify server persisted star via real API before navigating.
    const savedCheck = await apiAdmin.post('/api/library', { op: 'saved', offset: 0 });
    assert.ok(savedCheck.json.data.items.some(it => it.device === 'alpha' && it.path === fixtures.reportRel && it.starred));

    await clickLibraryNav(page, '我的收藏');
    await page.locator('.sidebar .nav-library[aria-current="page"]', { hasText: '我的收藏' }).waitFor();
    await waitUntil(
      async () => (await rowByText(page.locator('#id-lib-panel-saved'), fixtures.reportName)),
      (r) => r !== null,
      '报告.txt in saved tab',
    );

    step('visit (访问) the file via row open -> device page -> back to library, verify 最近访问');
    // Return to search and click a folder name to trigger visit + host open into folder view.
    // Opening a file via opts.open reveals it in the device browser; we test both.
    await clickLibraryNav(page, '全局搜索');
    await page.locator('.id-lib-search-input').fill(fixtures.reportName);
    await page.locator('.id-lib-search-input').press('Enter');
    const rowForOpen = await waitUntil(
      async () => rowByText(page.locator('#id-lib-panel-search'), fixtures.reportName),
      Boolean,
      'search row before opening',
    );
    await rowForOpen.locator('.id-lib-name-btn').click();
    // opts.open in main.js reveals the file in the device view (#/d/<token>/资料) and opens real preview.
    await waitUntil(
      () => page.evaluate(() => location.hash),
      (h) => h.startsWith('#/d/'),
      'hash navigation to device view after opening file',
    );
    const previewDlg = page.locator('dialog.modal[open]');
    await previewDlg.waitFor({ state: 'visible', timeout: 10000 });
    const previewArea = previewDlg.locator('textarea');
    await waitUntil(async () => previewArea.inputValue(), v => v.length > 0, 'preview textarea loaded from real device');
    assert.equal(await previewArea.inputValue(), (await import('node:fs')).readFileSync(path.join(harness.root, 'alpha', fixtures.reportRel), 'utf8'));
    await previewDlg.locator('button', { hasText: '关闭' }).click();
    await previewDlg.waitFor({ state: 'detached', timeout: 5000 });

    // Visit API is fired asynchronously; confirm it reached the server.
    const recentCheck = await waitUntil(
      async () => (await apiAdmin.post('/api/library', { op: 'recent', offset: 0 })).json.data,
      (d) => d.items.some(it => it.path === fixtures.reportRel && Boolean(it.visited)),
      'visit recorded in recent list',
    );
    assert.ok(recentCheck.items.find(it => it.path === fixtures.reportRel).visited);

    // Navigate back via sidebar into 最近访问 and confirm the row is present, then clear history via UI.
    await clickLibraryNav(page, '最近访问');
    await waitUntil(
      async () => rowByText(page.locator('#id-lib-panel-recent'), fixtures.reportName),
      Boolean,
      '报告.txt in recent tab',
    );

    // Also visit a second file via real library visit API so recent has 2 items to clear,
    // then verify clearRecent button clears them all and preserves stars.
    await apiAdmin.post('/api/library', { op: 'visit', device: 'alpha', path: fixtures.binRel });
    await clickLibraryNav(page, '全局搜索');
    await page.locator('.id-lib-search-input').fill(fixtures.binName);
    await page.locator('.id-lib-search-input').press('Enter');
    await waitUntil(
      async () => rowByText(page.locator('#id-lib-panel-search'), fixtures.binName),
      Boolean,
      '说明书.bin in search results',
    );
    await clickLibraryNav(page, '最近访问');
    await waitUntil(async () => (await page.locator('#id-lib-panel-recent .id-lib-row').count()), n => n >= 2, 'two recent items');
    await page.locator('button[data-action="clear-recent"]').waitFor({ state: 'visible' });
    // Clear recent using the header button and confirm modal.
    await page.locator('button[data-action="clear-recent"]').click();
    const confirmDlg = page.locator('dialog.id-lib-dialog');
    await confirmDlg.waitFor({ state: 'visible', timeout: 5000 });
    await confirmDlg.locator('button', { hasText: /^清空$/ }).click();
    await waitUntil(
      async () => (await apiAdmin.post('/api/library', { op: 'recent', offset: 0 })).json.data.total,
      (t) => t === 0,
      'server recent list cleared via UI',
    );
    // Re-visit report once so we verify recent works after clearing too.
    await apiAdmin.post('/api/library', { op: 'visit', device: 'alpha', path: fixtures.reportRel });
    assert.equal((await apiAdmin.post('/api/library', { op: 'recent' })).json.data.total, 1);

    step('cross-device copy through UI to writable folder on 家庭 NAS, verify exact bytes and no-overwrite');
    await clickLibraryNav(page, '全局搜索');
    await page.locator('.id-lib-search-input').fill('');
    await page.locator('.id-lib-search-input').press('Enter');

    // Search for a unique multi-item selection: select 报告.txt and 说明书.bin? Picker copies into same target;
    // we select 报告.txt via its checkbox, plus verify read-only folder cannot be picked in the picker.
    await page.locator('.id-lib-search-input').fill(fixtures.reportName);
    await page.locator('.id-lib-search-input').press('Enter');
    const copyRow = await waitUntil(async () => rowByText(page.locator('#id-lib-panel-search'), fixtures.reportName), Boolean, 'copy source row');
    await copyRow.locator('input[type="checkbox"]').check();

    const batchCopyBtn = page.locator('button[data-action="batch-copy"]');
    await batchCopyBtn.waitFor({ state: 'visible', timeout: 5000 });
    await waitUntil(async () => batchCopyBtn.isEnabled(), Boolean, 'batch copy button enabled (canTransfer true)');
    await batchCopyBtn.click();

    const picker = page.locator('dialog.id-lib-picker-dialog');
    await picker.waitFor({ state: 'visible', timeout: 10000 });
    // Verify read-only device label appears marked （只读） in target device dropdown.
    const deviceSel = picker.locator('.id-lib-picker-device');
    await waitUntil(async () => (await deviceSel.locator('option').allTextContents()).length, n => n >= 3, 'picker device options loaded');
    const options = await deviceSel.locator('option').allTextContents();
    assert.ok(options.some(t => t.includes('只读')), `read-only label marked in picker: ${JSON.stringify(options)}`);

    // Select 家庭 NAS (beta) and drill into 收件 subfolder; verify 选择此目录 enables 确认复制.
    const betaOpt = deviceSel.locator('option', { hasText: '家庭 NAS' });
    const betaVal = await betaOpt.getAttribute('value');
    assert.equal(betaVal, 'beta');
    await deviceSel.selectOption(betaVal);
    await picker.locator('.id-lib-picker-row', { hasText: '收件' }).first().waitFor({ timeout: 10000 });

    // First verify server rejects copy into read-only device root via API (defense in depth).
    const roCopy = await apiAdmin.post('/api/library', {
      op: 'copy', items: [{ device: 'alpha', path: fixtures.reportRel }], to: 'ro', target: '',
    }, 403);
    assert.ok(roCopy.json.error, 'read-only copy rejection returns Chinese error');

    // Navigate picker into 收件 using drill button.
    await picker.locator('.id-lib-picker-row[data-picker-path="收件"] .id-lib-picker-drill').click();
    await picker.locator('.id-lib-use-current').waitFor();
    await waitUntil(async () => picker.locator('.id-lib-use-current').isEnabled(), Boolean, '当前目录可写: 收件');
    await picker.locator('[data-action="use-current"]').click();

    // Verify real copy is submitted when clicking 确认复制.
    const copyRespPromise = page.waitForResponse((r) => r.url() === `${url}/api/library` && r.request().postData()?.includes('"op":"copy"'), { timeout: 15000 });
    await picker.locator('[data-action="confirm-copy"]').click();
    const copyResp = await copyRespPromise;
    assert.equal(copyResp.status(), 200, `UI copy failed: ${await copyResp.text()}`);
    await picker.waitFor({ state: 'detached', timeout: 10000 });

    // Submitting automatically switches to transfers tab; verify hash + task card.
    await waitUntil(() => page.evaluate(() => location.hash), h => h === '#/library/transfers', 'switched to transfers tab');

    // Verify destination bytes from real filesystem and cross-device SHA-256.
    const destFile = path.join(harness.root, 'beta', '收件', fixtures.reportName);
    const wantBytes = fs.readFileSync(path.join(harness.root, 'alpha', fixtures.reportRel));
    await waitUntil(() => fs.existsSync(destFile) && fs.readFileSync(destFile).equals(wantBytes), Boolean, 'copied file bytes verified on disk');
    const copied = fs.readFileSync(destFile);
    assert.equal(copied.length, wantBytes.length);
    assert.equal(sha256(copied), sha256(wantBytes));
    assert.ok(copied.equals(wantBytes));

    // Copy task visible on transfers page with done status and real progress bar.
    const taskCard = await waitUntil(
      async () => {
        const cards = page.locator('.id-lib-task');
        for (let i = 0; i < await cards.count(); i++) {
          const c = cards.nth(i);
          if ((await c.locator('.id-lib-task-name').innerText()).trim() === fixtures.reportName) return c;
        }
        return null;
      },
      Boolean,
      'copy task card on transfers page',
    );
    await waitUntil(async () => taskCard.locator('[data-state]').getAttribute('data-state'), s => s === 'done', 'task card state done');
    assert.equal(await taskCard.locator('[role="progressbar"]').getAttribute('aria-valuenow'), '100');

    // Switch filter chips (跨设备复制) and verify count >= 1.
    await page.locator('.id-lib-task-filters button[data-filter="cross"]').click();
    await page.locator('.id-lib-task').first().waitFor({ state: 'visible' });

    // Test no-overwrite: submit the same copy again via API and assert the duplicate-name task fails
    // with the no-overwrite message and the destination file's exact bytes remain untouched.
    const repeat = await apiAdmin.post('/api/library', {
      op: 'copy', items: [{ device: 'alpha', path: fixtures.reportRel }], to: 'beta', target: '收件',
    });
    assert.equal(repeat.status, 200, 'repeat submission accepted into queue before no-overwrite check');
    const taskIds = (repeat.json.data.tasks || []).map(t => t.id);
    const settledRepeat = await waitUntil(
      async () => (await apiAdmin.post('/api/library', { op: 'tasks' })).json.data.tasks.filter(t => taskIds.includes(t.id)),
      ts => ts.length === taskIds.length && ts.every(t => ['done', 'failed', 'canceled'].includes(t.state)),
      'repeat copy settles',
    );
    assert.ok(settledRepeat.every(t => t.state === 'failed' && t.message.includes('同名')), `no-overwrite task fails cleanly: ${JSON.stringify(settledRepeat)}`);
    assert.ok(fs.readFileSync(destFile).equals(wantBytes), 'existing target was not overwritten');

    // Clean finished & failed tasks via the transfers tab buttons.
    await page.locator('[data-action="tasks-refresh"]').click();
    const cleanFailedBtn = page.locator('button', { hasText: '清理失败任务' });
    await cleanFailedBtn.waitFor({ state: 'visible', timeout: 5000 });
    await cleanFailedBtn.click();
    await waitUntil(
      async () => (await apiAdmin.post('/api/library', { op: 'tasks' })).json.data.tasks.filter(t => t.state === 'failed').length,
      n => n === 0,
      'failed tasks dismissed via transfers page',
    );
    await page.locator('[data-action="tasks-refresh"]').click();
    const cleanBtn = page.locator('[data-action="dismiss-done"]');
    if (await cleanBtn.count()) {
      await cleanBtn.first().click();
    }
    await waitUntil(
      async () => (await apiAdmin.post('/api/library', { op: 'tasks' })).json.data.tasks.length,
      n => n === 0,
      'all tasks dismissed via transfers page',
    );
    await page.locator('.id-lib-state-title', { hasText: '暂无传输任务' }).waitFor({ state: 'visible', timeout: 10000 });

    step('optional real browser directory ZIP download (打包字节与 CRC 校验)');
    // Use real UI batch selection on folder 资料 to invoke browser download (ZIP packaging + real read API).
    await clickLibraryNav(page, '全局搜索');
    // Open device home (清空搜索词 button) to reach 资料 folder browsing, or search 子目录? Selecting the folder row directly:
    await page.locator('.id-lib-search-clear').click().catch(() => {});
    await searchInput.fill('');
    await searchInput.press('Enter');
    await page.locator('.id-lib-device-row[data-device-id="alpha"]').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.id-lib-device-row[data-device-id="alpha"]').click();
    const folderRow = await waitUntil(async () => rowByText(page.locator('#id-lib-panel-search'), '资料'), Boolean, '资料 folder row');
    await folderRow.locator('input[type="checkbox"]').check();
    await page.locator('button[data-action="batch-download"]').waitFor({ state: 'visible' });
    // Headless Chromium on a loopback secure context exposes window.showSaveFilePicker, which would
    // pop an interactive native macOS save sheet. Disable only that native dialog entry point so the
    // production browser-downloads.js fallback path (IndexedDB staging + Blob anchor download) runs.
    await page.evaluate(() => {
      Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });
    });

    let download;
    const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
    await page.locator('button[data-action="batch-download"]').click();
    try {
      download = await downloadPromise;
    } catch (dlErr) {
      const diag = await page.evaluate(async () => {
        const r = await fetch('/api/library', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Islet': '1' },
          body: JSON.stringify({ op: 'tasks' }),
        }).catch(() => null);
        return {
          toasts: [...document.querySelectorAll('.id-lib-toast, .toast, .download-notice')].map(e => e.textContent),
          banner: document.querySelector('.id-lib-banner')?.textContent,
          picker: typeof window.showSaveFilePicker,
          tasks: r ? await r.text() : null,
        };
      });
      console.error('[zip-download diagnostics]', JSON.stringify(diag, null, 2));
      throw dlErr;
    }
    const zipPath = path.join(harness.root, 'downloads', download.suggestedFilename());
    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    await download.saveAs(zipPath);
    assert.ok(download.suggestedFilename().endsWith('.zip'), `expected zip download, got ${download.suggestedFilename()}`);
    const verified = libraryCalls.filter(({ status, req }) =>
      status === 200 && req.op === 'read' && req.path === fixtures.binRel && req.verify === true);
    assert.deepEqual(verified.map(({ req }) => [req.offset, req.length]),
      [[0, 1 << 20], [1 << 20, 1 << 20], [2 << 20, 7]], 'recheck all 3 source chunks before publishing ZIP');
    const zipBuf = fs.readFileSync(zipPath);
    const zip = parseZip(zipBuf);
    // Folder root 资料 contains 报告.txt, 说明书.bin, 说明.txt? (renamed) and 子目录/{内层笔记.txt,空文件.txt}.
    const expectedEntries = new Map();
    for (const rel of ['报告.txt', '说明书.bin', '子目录/内层笔记.txt', '子目录/空文件.txt']) {
      expectedEntries.set(`资料/${rel}`, fs.readFileSync(path.join(harness.root, 'alpha', '资料', rel)));
    }
    assert.equal(zip.files.size, expectedEntries.size, `zip file count ${[...zip.files.keys()]}`);
    for (const [rel, content] of expectedEntries) {
      const got = zip.files.get(rel);
      assert.ok(got, `zip contains ${rel}`);
      assert.ok(got.equals(content), `zip byte-for-byte match ${rel} (${got.length} vs ${content.length})`);
    }
    assert.ok(zip.dirs.has('资料/') && zip.dirs.has('资料/子目录/'), `zip directory entries: ${[...zip.dirs]}`);

    // Clean local download tasks from transfers view as well.
    await clickLibraryNav(page, '传输中心');
    await page.locator('.id-lib-task').first().waitFor({ state: 'visible', timeout: 10000 });
    const cleanLocal = page.locator('button', { hasText: '清理已完成' });
    if (await cleanLocal.count()) {
      await cleanLocal.first().click();
      await waitUntil(async () => page.locator('.id-lib-task').count(), n => n === 0, 'local tasks cleared', 15000).catch(() => {});
    }

    step('verify non-admin browser session sees 403 on /api/library');
    const memberContext = await browser.newContext({ locale: 'zh-CN' });
    const memberPage = await memberContext.newPage();
    await memberPage.goto(url, { waitUntil: 'domcontentloaded' });
    await memberPage.locator('input[name="username"]').fill('livemember');
    await memberPage.locator('input[name="password"]').fill(memberPassword);
    await memberPage.locator('form button[type="submit"]').click();
    await memberPage.locator('.nav-profile').waitFor({ state: 'visible', timeout: 10000 });
    const memberStatus = await memberPage.evaluate(async () => {
      const r = await fetch('/api/library', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Islet': '1' },
        body: JSON.stringify({ op: 'search', q: '报告' }),
      });
      return r.status;
    });
    assert.equal(memberStatus, 403);
    await memberContext.close();

    step('logout via UI and verify sessionStorage, dialogs, cookie and /api/library 401 cleanup');
    // Navigate back to library tab to ensure library DOM is mounted before logout.
    await clickLibraryNav(page, '全局搜索');
    await page.locator('.id-lib').waitFor({ state: 'visible' });
    // Generate a route token in sessionStorage by opening device view earlier (or verify islet_routes key cleared).
    await page.locator('.nav-profile').click();
    const profileDlg = page.locator('dialog').filter({ hasText: '退出登录' });
    await profileDlg.waitFor({ state: 'visible', timeout: 5000 });
    const sessionCookieBefore = (await context.cookies(url)).find(c => c.name === 'islet_sid');
    assert.ok(sessionCookieBefore && sessionCookieBefore.value, 'session cookie present before logout');
    const oldSid = sessionCookieBefore.value;

    await profileDlg.locator('button', { hasText: '退出登录' }).click();
    await page.locator('input[name="username"]').waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await page.locator('.id-lib').count(), 0, 'library DOM removed after logout');
    assert.equal(await page.locator('dialog[open]').count(), 0, 'no open dialogs remain after logout');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('islet_routes')), null, 'sessionStorage route tokens cleared');
    assert.equal(await page.evaluate(() => location.hash), '', 'route hash cleaned on logout');
    const cookiesAfter = await context.cookies(url);
    assert.ok(!cookiesAfter.some(c => c.name === 'islet_sid' && c.value === oldSid), 'old islet_sid cookie cleared');

    // Old session token must be invalid on the server even if replayed directly.
    const replay = await fetch(`${url}/api/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Islet': '1', Cookie: `islet_sid=${oldSid}` },
      body: JSON.stringify({ op: 'tasks' }),
    });
    assert.equal(replay.status, 401, 'replayed pre-logout session cookie rejected with 401');
    const replaySession = await fetch(`${url}/api/session`, { headers: { Cookie: `islet_sid=${oldSid}` } });
    assert.equal(replaySession.status, 401, 'replayed session cookie rejected on /api/session');

    // Page-origin fetch now has no valid cookie: /api/library must return 401.
    const pageApiStatus = await page.evaluate(async () => {
      const r = await fetch('/api/library', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Islet': '1' },
        body: JSON.stringify({ op: 'search', q: '报告' }),
      });
      return r.status;
    });
    assert.equal(pageApiStatus, 401);

    // Re-login and verify saved star survived, proving persistence to real accounts.db.
    await page.locator('input[name="username"]').fill(login.name);
    await page.locator('input[name="password"]').fill(login.password);
    await page.locator('form button[type="submit"]').click();
    await page.locator('.nav-profile').waitFor({ state: 'visible', timeout: 10000 });
    const savedAfter = await apiAdmin.post('/api/library', { op: 'saved', offset: 0 });
    // apiAdmin's own session is still active; verify via page's fresh session instead:
    const pageSaved = await page.evaluate(async () => {
      const r = await fetch('/api/library', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Islet': '1' },
        body: JSON.stringify({ op: 'saved', offset: 0 }),
      });
      const j = await r.json();
      return j.data;
    });
    assert.ok(pageSaved.items.some(it => it.path === fixtures.reportRel && it.starred), 'star persisted across re-login');

    assert.equal(externalRequests.length, 0, `unexpected external requests: ${externalRequests.join(', ')}`);
    assert.equal(pageErrors.length, 0, `uncaught browser page errors: ${pageErrors.join('\n')}`);
    assert.ok(libraryCalls.some(c => c.status === 200), 'real /api/library returned 200 responses during UI test');

    step(`ALL PASS library-live (center ${url}, ${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
  } catch (err) {
    console.error('[library-live FAILED]', err && err.stack || err);
    if (harness.stderr) console.error('[library_live stderr]\n' + harness.stderr.slice(-2000));
    if (harness.root) {
      const logPath = path.join(harness.root, 'output.log');
      if (fs.existsSync(logPath)) {
        const text = fs.readFileSync(logPath, 'utf8');
        console.error('[center output.log tail]\n' + text.slice(-3000));
      }
    }
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    await harness.dispose();
  }
}

// Synchronous fallback so SIGINT/SIGTERM also terminate the temporary center and remove
// ITbrowserXXXXXX instead of leaking a running loopback service or temp files.
let activeHarness = null;
let signalHandled = false;
function briefWait(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}
function cleanupOnSignal(sig) {
  if (signalHandled) return;
  signalHandled = true;
  const h = activeHarness;
  if (h) {
    if (h.child && h.child.exitCode === null) {
      try { h.child.kill('SIGTERM'); } catch { /* ignore */ }
      briefWait(300);
      if (h.child.exitCode === null) {
        try { h.child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
    try { h.cleanupSync(); } catch (e) { console.error(e); }
  }
  process.exit(sig === 'SIGINT' ? 130 : 143);
}
process.on('SIGINT', () => cleanupOnSignal('SIGINT'));
process.on('SIGTERM', () => cleanupOnSignal('SIGTERM'));

main();
