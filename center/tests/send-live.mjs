#!/usr/bin/env node
// 真实中心生产内嵌网页 + 真实 /api/library 文件投递（sendList/sendStart/sendChunk/sendSeal/sendRefs）
// 浏览器端到端验收（不使用 mock、不访问外网、仅监听并访问临时中心 127.0.0.1）。
//
// 用法：
//   node center/tests/send-live.mjs \
//     [--nas /path/to/islet-web] \
//     [--playwright-core /path/to/playwright-core/index.mjs] \
//     [--browser /path/to/Microsoft Edge] \
//     [--scratch-parent /non-hidden/dir]
//
// 环境变量：
//   ISLET_NAS / ISLET_WEB / NAS_BINARY —— 中心二进制（默认 center/islet）
//   PLAYWRIGHT_CORE                    —— playwright-core 模块路径
//   TEST_BROWSER                       —— Edge 可执行文件（默认本机 Microsoft Edge）
//   ISLET_SEND_SCRATCH                 —— 临时 ITsendXXXXXX 父目录（必须是路径分量不带 '.' 的普通非隐藏目录）
//   KEEP_BROWSER_TMP=1                 —— 调试时保留临时目录（默认成功失败均清理中心与临时目录）
//   SEND_SHOT_DIR                      —— 验收截图保存目录（默认build/sendlive/shots）
//
// 注意：中心后端 AllowedShareRoot 拒绝任何位于 '.' 开头路径分量下的设备根目录，
// 因此设备根目录临时文件夹默认建在非隐藏工作区根目录（ITsendXXXXXX）并在结束时彻底删除。
//
// 覆盖：
//   1. 管理员真实登录页登录 + session 校验；未登录 /api/library 401。
//   2. 传输中心「发送文件」按钮 -> dialog.id-send-dialog：
//      - 选择本机真实多文件（含 >768KiB 跨块二进制、零字节文件）+ webkitdirectory 添加文件夹（含嵌套子文件）；
//      - 同名去重提示、只读目标（只读归档 ro）显示只读且不可选/提交前复核拒绝；
//      - 选择可写目标 beta（家庭 NAS）/收件，确认发送 -> onSent 跳转传输中心 -> 投递进度/状态 -> 真实字节逐一 SHA-256 比对；
//      - 同名不覆盖：预置同名文件保持原字节不变，重发同名任务失败且提示同名。
//   3. NAS 共享来源「发送到…」入口投递：
//      - 文件选择页（#/d/<token>，侧栏 .nav-device 进入 家庭 NAS）多选共享文件，批量栏「发送到…」按钮 -> entries 弹窗（无本机文件选择入口）-> sendRefs -> 目标真实字节比对；
//      - 文件选择页行内「更多操作」菜单保留旧入口「复制到…」（且旧入口弹窗可用后取消）；
//      - 资料库搜索页（.id-lib）勾选 NAS 文件批量栏「发送到…」（data-action="batch-send"）入口投递到 beta 根目录（target=''）；
//      - 同名不覆盖：NAS 同名文件投递到已有同名文件的目标目录，任务失败且原目标字节不变。
//   4. 非管理员拒绝：创建普通用户 livemember，UI 登录后无「传输中心/发送文件」入口，/api/library（sendList / sendStart / sendRefs / copy）均 403，弹窗不存在。
//   5. 旧入口仍在：传输中心筛选 chip（跨设备复制 / 本机下载）、跨设备复制按钮、文件选择页「跨设备复制」「批量下载」均存在。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const buildDir = path.join(repoRoot, 'build');

const argv = process.argv.slice(2);
function flagValue(name) {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  if (i + 1 >= argv.length) throw new Error(`missing value for ${name}`);
  return argv[i + 1];
}
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: node send-live.mjs [--nas islet-web] [--playwright-core path] [--browser Edge] [--scratch-parent non-hidden-dir]');
  process.exit(0);
}

function isNonHiddenPath(dir) {
  const resolved = path.resolve(dir);
  const parts = resolved.split(path.sep).filter(Boolean);
  if (parts.some(p => p.startsWith('.'))) return false;
  const st = fs.lstatSync(resolved);
  return st.isDirectory() && !st.isSymbolicLink();
}

function defaultScratchParent() {
  const envParent = flagValue('--scratch-parent') || process.env.ISLET_SEND_SCRATCH;
  if (envParent) return path.resolve(envParent);
  // AllowedShareRoot rejects hidden path components, so keep ITsendXXXXXX
  // directly under the non-hidden workspace/repo root and remove it on exit.
  if (isNonHiddenPath(repoRoot)) return repoRoot;
  return osTmpdirFallback();
}

function osTmpdirFallback() {
  const cwd = process.cwd();
  if (isNonHiddenPath(cwd)) return cwd;
  throw new Error('No non-hidden scratch parent directory available; pass --scratch-parent');
}

function resolveNas() {
  const explicit = flagValue('--nas') || process.env.ISLET_NAS || process.env.ISLET_WEB || process.env.NAS_BINARY;
  const candidates = [
    explicit,
    path.join(repoRoot, 'center/islet'),
  ].filter(Boolean);
  for (const c of candidates) {
    const p = path.resolve(c);
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`islet binary not found; pass --nas <path>. Tried: ${candidates.join(', ')}`);
}

function resolvePlaywrightEntry() {
  const explicit = flagValue('--playwright-core') || process.env.PLAYWRIGHT_CORE;
  const roots = [
    explicit,
    path.join(repoRoot, 'macos/desktop/ui/node_modules/playwright-core'),
  ].filter(Boolean);
  for (const r of roots) {
    if (fs.existsSync(r) && fs.statSync(r).isDirectory()) {
      const mjs = path.join(r, 'index.mjs');
      const js = path.join(r, 'index.js');
      if (fs.existsSync(mjs)) return pathToFileURL(mjs).href;
      if (fs.existsSync(js)) return pathToFileURL(js).href;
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
  const mod = await import(resolvePlaywrightEntry());
  return mod.chromium || mod.default?.chromium || mod.default;
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function makePayload(size, seed) {
  const buf = Buffer.alloc(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = state >>> 24;
  }
  return buf;
}

async function waitUntil(fn, predicate, label, timeoutMs = 30000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (predicate(last)) return last;
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 600)}`);
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
}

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
    if (expectStatus !== undefined) {
      assert.equal(res.status, expectStatus, `${method} ${urlPath}: ${text.slice(0, 200)}`);
    }
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }
  return {
    get: (p, s = 200) => request('GET', p, undefined, s),
    post: (p, b = {}, s = 200) => request('POST', p, b, s),
  };
}

class SendLiveHarness {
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
    assert.ok(isNonHiddenPath(this.scratchParent), `scratch parent must have no dot-prefixed path component: ${this.scratchParent}`);
    this.root = fs.mkdtempSync(path.join(this.scratchParent, 'ITsend'));
    assert.match(path.basename(this.root), /^ITsend[A-Za-z0-9]{6}$/);
    assert.ok(isNonHiddenPath(this.root));

    const script = path.join(here, 'send_live.py');
    this.child = spawn('python3', ['-B', script, '--nas', this.nas, '--root', this.root], {
      cwd: this.root,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
        TMPDIR: this.root,
        TEMP: this.root,
        TMP: this.root,
        HOME: this.root,
        XDG_CONFIG_HOME: path.join(this.root, 'xdg-config'),
        XDG_CACHE_HOME: path.join(this.root, 'xdg-cache'),
        LANG: process.env.LANG || 'en_US.UTF-8',
        PYTHONDONTWRITEBYTECODE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    const firstLine = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`send_live.py startup timeout: ${this.stderr}\n${stdoutBuf}`)), 45000);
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
        reject(new Error(`send_live.py exited early (${code}): ${this.stderr}\n${stdoutBuf}`));
      });
    }).catch(async (err) => {
      await this.stop();
      throw err;
    });

    this.meta = JSON.parse(firstLine);
    const u = new URL(this.meta.url);
    assert.equal(u.hostname, '127.0.0.1', 'center must listen on 127.0.0.1');
    return this;
  }

  async stop() {
    if (this.child && this.child.exitCode === null) {
      const child = this.child;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* gone */ }
          resolve();
        }, 15000);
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
      assert.match(path.basename(this.root), /^ITsend[A-Za-z0-9]{6}$/);
      assert.equal(path.dirname(this.root), path.resolve(this.scratchParent));
      fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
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

async function openDeviceRoot(page, deviceLabel, deviceId) {
  const nav = page.locator('.sidebar .nav-device', { hasText: deviceLabel });
  await nav.waitFor({ state: 'visible', timeout: 10000 });
  await nav.click();
  await page.locator('.file-row').first().waitFor({ state: 'visible', timeout: 15000 });
  assert.ok(page.url().includes('/#/d/'), `expected device hash route, got ${page.url()}`);
  return page;
}

// Exact-match helper against .file-name-text / .file-link text content.
async function exactFileRow(page, name) {
  const rows = page.locator('.file-row');
  const count = await rows.count();
  for (let i = 0; i < count; i++) {
    const r = rows.nth(i);
    const texts = await r.locator('.file-name-text, .file-link').allInnerTexts().catch(() => []);
    if (texts.some(t => t.trim() === name)) return r;
  }
  return null;
}

async function sendDialogTargetTo(page, dlg, deviceId, folderNameOrNull, targetLabel) {
  const sel = dlg.locator('.id-send-device-select');
  await sel.waitFor({ state: 'visible', timeout: 10000 });
  await waitUntil(async () => (await sel.locator('option').allTextContents()).length, n => n >= 3, 'send target device options loaded');
  await waitUntil(() => sel.isEnabled(), Boolean, 'device select enabled');
  await sel.selectOption(deviceId);
  if (folderNameOrNull) {
    let lastBoxText = '';
    const row = await waitUntil(
      async () => {
        lastBoxText = (await dlg.locator('.id-send-dir-box').innerText().catch(() => '')).replace(/\s+/g, ' ');
        const rows = dlg.locator('.id-send-dir-row');
        const n = await rows.count();
        for (let i = 0; i < n; i++) {
          const name = await rows.nth(i).locator('.id-send-dir-name').innerText().catch(() => '');
          if (name.trim() === folderNameOrNull) return rows.nth(i);
        }
        return null;
      },
      Boolean,
      `target folder row ${folderNameOrNull} in send dialog (sel=${await sel.inputValue().catch(() => '?')}, box=${lastBoxText})`,
    );
    await row.locator('.id-send-dir-main').click();
    // Wait until we are inside folderNameOrNull and current dir is writable.
    await waitUntil(async () => {
      const crumbCurrent = await dlg.locator('.id-send-crumb.is-current').allInnerTexts().catch(() => []);
      const status = await dlg.locator('.id-send-dir-status-text').innerText().catch(() => '');
      return crumbCurrent.some(t => t.trim() === folderNameOrNull) && status.includes('当前目录可写');
    }, Boolean, `current dir ${folderNameOrNull} writable`);
    const pickCurrent = dlg.locator('[data-action="pick-current"]');
    await waitUntil(() => pickCurrent.isEnabled(), Boolean, 'pick-current enabled');
    await pickCurrent.click();
  } else {
    await waitUntil(async () => {
      const status = await dlg.locator('.id-send-dir-status-text').innerText().catch(() => '');
      return status.includes('当前目录可写');
    }, Boolean, `device ${deviceId} root writable`);
    const pickCurrent = dlg.locator('[data-action="pick-current"]');
    await waitUntil(() => pickCurrent.isEnabled(), Boolean, 'pick root enabled');
    await pickCurrent.click();
  }
  await waitUntil(
    async () => dlg.locator('.id-send-picked-target-text').innerText(),
    text => text.includes(targetLabel),
    `target summary shows ${targetLabel}`,
  );
}

function findTaskCard(page, name, opts = {}) {
  return (async () => {
    const cards = page.locator('.id-lib-task');
    const n = await cards.count();
    const matches = [];
    for (let i = 0; i < n; i++) {
      const c = cards.nth(i);
      const tname = (await c.locator('.id-lib-task-name').innerText().catch(() => '')).trim();
      if (tname !== name) continue;
      if (opts.taskId && (await c.getAttribute('data-task-id')) !== opts.taskId) continue;
      if (opts.delivery !== undefined && (await c.getAttribute('data-delivery')) !== opts.delivery) continue;
      matches.push(c);
    }
    return matches.length ? matches[matches.length - 1] : null;
  })();
}

async function main() {
  const nas = resolveNas();
  const scratchParent = path.resolve(defaultScratchParent());
  const shotDir = path.resolve(process.env.SEND_SHOT_DIR || path.join(buildDir, 'sendlive/shots'));
  fs.mkdirSync(shotDir, { recursive: true });

  const chromium = await loadPlaywright();
  const executablePath = resolveBrowser();

  const harness = new SendLiveHarness(nas, scratchParent);
  activeHarness = harness;
  let browser = null;
  const startedAt = Date.now();
  const step = (msg) => console.log(`[send-live +${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${msg}`);

  try {
    await harness.start();
    const { url, login, fixtures } = harness.meta;
    step(`temporary center ready at ${url} (scratch ${harness.root}, binary ${path.basename(nas)})`);

    // 0. Unauthenticated /api/library must be 401; non-admin API setup.
    const preAuth = await fetch(`${url}/api/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Islet': '1' },
      body: JSON.stringify({ op: 'sendList', device: '', path: '', offset: 0 }),
    });
    assert.equal(preAuth.status, 401, 'unauthenticated /api/library must return 401');

    const apiAdmin = makeHttpClient(url);
    await apiAdmin.post('/api/login', login);
    const memberPassword = crypto.randomBytes(24).toString('hex');
    await apiAdmin.post('/api/users', { name: 'sendmember', password: memberPassword, admin: false });
    const apiMember = makeHttpClient(url);
    await apiMember.post('/api/login', { name: 'sendmember', password: memberPassword });
    await apiMember.post('/api/library', { op: 'sendList', device: '', path: '', offset: 0 }, 403);
    await apiMember.post('/api/library', {
      op: 'sendRefs', nonce: 'a'.repeat(32), to: 'beta', target: '', items: [{ device: 'alpha', path: fixtures.reportRel }],
    }, 403);

    // Build local source files OUTSIDE shared device roots, inside scratch (real local files on disk).
    const localSrc = path.join(harness.root, 'local-source');
    fs.mkdirSync(path.join(localSrc, '嵌套子目录'), { recursive: true });
    const bigSize = 900 * 1024 + 321; // 900KiB+321B: crosses 768KiB single-chunk boundary (needs >=2 chunks)
    assert.ok(bigSize > 768 * 1024);
    const bigBytes = makePayload(bigSize, 0xC0FFEE);
    const smallBuf = Buffer.from('书匣本地多文件投递测试：第二文件原文。\n'.repeat(120), 'utf8');
    const nestedBuf = Buffer.from('嵌套目录内部文件真实字节校验 ABC123\n'.repeat(50), 'utf8');
    const preExistingContent = Buffer.from('目标位置原有同名文件内容：绝不被覆盖 ORIGINAL\n', 'utf8');

    fs.writeFileSync(path.join(localSrc, '大件跨块.bin'), bigBytes);
    fs.writeFileSync(path.join(localSrc, '短文.txt'), smallBuf);
    fs.writeFileSync(path.join(localSrc, '零字节.dat'), Buffer.alloc(0));
    fs.writeFileSync(path.join(localSrc, '同名保留.txt'), Buffer.from('本机来源同名新版本，不应覆盖目标旧文件\n', 'utf8'));
    fs.writeFileSync(path.join(localSrc, '嵌套子目录/内层说明.txt'), nestedBuf);
    fs.writeFileSync(path.join(localSrc, '嵌套子目录/.hidden-local'), 'must be skipped');
    fs.mkdirSync(path.join(localSrc, '空文件夹源'), { recursive: true }); // empty dirs cannot be chosen via webkitdirectory without files; drop tested by unit tests

    // Seed pre-existing collision target file in beta/收件/同名保留.txt
    const destDirOnDisk = path.join(harness.root, 'beta', '收件');
    const collisionDest = path.join(destDirOnDisk, '同名保留.txt');
    fs.writeFileSync(collisionDest, preExistingContent);

    // Also seed a folder with one file whose folder root name collides? Folder collision test:
    // NAS 同名保留.txt -> beta/收件 (already has nas同名保留.txt with different bytes).
    const nasCollisionOrig = fs.readFileSync(path.join(harness.root, 'beta', '收件', 'nas同名保留.txt'));
    const nasBinWant = fs.readFileSync(path.join(harness.root, 'beta', 'nas资料/nas样本.bin'));
    const nasTextWant = fs.readFileSync(path.join(harness.root, 'beta', 'nas资料/nas说明.txt'));
    assert.equal(sha256(nasBinWant), sha256(makePayload(300 * 1024 + 123, 0x51A7)));

    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'],
    });
    const context = await browser.newContext({
      acceptDownloads: true,
      locale: 'zh-CN',
      viewport: { width: 1440, height: 960 },
    });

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

    const apiOps = [];
    const sendChunkCount = { count: 0, bytes: 0 };
    page.on('response', (res) => {
      if (res.url() === `${url}/api/library`) {
        let body = null;
        try { body = res.request().postDataJSON(); } catch { body = null; }
        if (body && body.op) {
          apiOps.push({ op: body.op, status: res.status(), device: body.device, to: body.to, target: body.target, items: body.items });
          if (body.op === 'sendChunk') {
            sendChunkCount.count += 1;
            sendChunkCount.bytes += (body.body || '').length;
          }
        }
      }
    });

    step('1. admin UI login and session admin=true');
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('input[name="username"]').waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('input[name="username"]').fill(login.name);
    await page.locator('input[name="password"]').fill(login.password);
    await page.locator('form button[type="submit"]').click();
    await page.locator('.sidebar .nav-library', { hasText: '传输中心' }).waitFor({ state: 'visible', timeout: 15000 });
    const cookies = (await context.cookies(url)).map(c => `${c.name}=${c.value}`).join('; ');
    const session = await (await fetch(`${url}/api/session`, { headers: { Cookie: cookies } })).json();
    assert.equal(session.data.admin, true, 'logged-in browser session is admin');

    step('2. 传输中心「发送文件」button opens dialog; read-only target cannot be selected');
    await clickLibraryNav(page, '传输中心');
    await page.locator('[data-action="send-files"]').waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await page.locator('[data-action="send-files"]').innerText(), '发送文件');
    // Old filter chips & cross-copy filter exist (old entry preserved).
    await page.locator('.id-lib-task-filters button[data-filter="cross"]').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.id-lib-task-filters button[data-filter="local"]').waitFor({ state: 'visible' });
    await page.locator('.id-lib-task-filters button[data-filter="all"]').click();

    await page.locator('[data-action="send-files"]').click();
    const dlg = page.locator('dialog.id-send-dialog');
    await dlg.waitFor({ state: 'visible', timeout: 10000 });
    const policy = await dlg.innerText();
    assert.match(policy, /待发送文件可暂存在此浏览器，最长 7 天/);
    assert.match(policy, /接收设备上线时自动投递/);
    assert.match(policy, /同名文件不会被覆盖/);
    assert.match(policy, /退出登录或会话到期会停止未完成的投递/);
    // Target selector present; initially 确认发送 disabled (no source & no target).
    assert.equal(await dlg.locator('[data-action="confirm-send"]').isDisabled(), true, 'confirm disabled without source/target');

    // Read-only device ro: select and verify cannot pick current directory.
    await waitUntil(() => dlg.locator('.id-send-dir-row').count(), n => n >= 3, 'initial root device rows before ro');
    await dlg.locator('.id-send-device-select').selectOption('ro');
    await waitUntil(async () => {
      const s = await dlg.locator('.id-send-dir-status-text').innerText().catch(() => '');
      return s.includes('只读');
    }, Boolean, 'ro status shows read-only');
    assert.equal(await dlg.locator('[data-action="pick-current"]').isDisabled(), true, 'pick-current disabled for read-only ro');
    await page.screenshot({ path: path.join(shotDir, '01-send-readonly-target.png') });

    // Direct API read-only sendStart must also be rejected (defense in depth).
    const roStart = await apiAdmin.post('/api/library', {
      op: 'sendStart', nonce: crypto.randomBytes(16).toString('hex'), to: 'ro', target: '',
      files: [{ path: 'ro拒绝测试.txt', size: 10, dir: false }],
    }, 403);
    assert.ok(roStart.json.error, 'sendStart to read-only ro rejected by server');

    step('3. pick local multi-file + webkitdirectory folder (>768KiB + zero-byte), send to writable beta/收件');
    // Multi-file input selection: big (>768KiB), small text, zero-byte, collision file.
    await dlg.locator('input.id-send-input-files').setInputFiles([
      path.join(localSrc, '大件跨块.bin'),
      path.join(localSrc, '短文.txt'),
      path.join(localSrc, '零字节.dat'),
      path.join(localSrc, '同名保留.txt'),
    ]);
    // Directory input selection: folder 嵌套子目录 (contains nested file + hidden file that must be skipped).
    await dlg.locator('input.id-send-input-dir').setInputFiles(path.join(localSrc, '嵌套子目录'));

    await waitUntil(
      async () => dlg.locator('.id-send-file-row').count(),
      n => n === 5,
      '5 top-level groups in send file list (4 files + 1 folder)',
    );
    const countLabel = await dlg.locator('.id-send-count').innerText();
    assert.ok(/^5 项\s*·\s*\d/.test(countLabel), `count label reflects 5 top-level items: ${countLabel}`);
    assert.ok((await dlg.locator('.id-send-skip-note').innerText()).includes('隐藏'), 'hidden file skip reported in UI');
    // Duplicate selection of same file -> explicit duplicate notice, not silent loss.
    await dlg.locator('input.id-send-input-files').setInputFiles([path.join(localSrc, '短文.txt')]);
    await waitUntil(async () => dlg.locator('.id-send-skip-note').innerText(), t => t.includes('同名项目'), 'duplicate selection reported');
    assert.equal(await dlg.locator('.id-send-file-row').count(), 5, 'duplicate did not add another group');

    await sendDialogTargetTo(page, dlg, 'beta', '收件', '家庭 NAS / 收件');
    await page.screenshot({ path: path.join(shotDir, '02-send-local-ready.png') });
    assert.equal(await dlg.locator('[data-action="confirm-send"]').isEnabled(), true, 'confirm enabled with sources + writable target');

    const chunkBefore = sendChunkCount.count;
    const sendOpsBefore = apiOps.filter(o => o.op === 'sendStart').length;
    await dlg.locator('[data-action="confirm-send"]').click();
    await dlg.waitFor({ state: 'detached', timeout: 15000 });
    await waitUntil(() => page.evaluate(() => location.hash), h => h === '#/library/transfers', 'onSent navigated to #/library/transfers');

    // Observe upload/delivery progress in transfers page and verify chunking happened (>768KiB split).
    await waitUntil(async () => apiOps.filter(o => o.op === 'sendStart').length, n => n >= sendOpsBefore + 5, '5 sendStart calls reached server');
    assert.ok(sendChunkCount.count > chunkBefore, 'real sendChunk calls were issued');

    // Wait for all 5 center tasks to finish: 4 done + 1 failed (同名保留.txt collision no-overwrite).
    // Note: the folder 嵌套子目录 has a subfolder collision? No, folder root is 嵌套子目录 (new on beta/收件).
    await waitUntil(
      async () => (await apiAdmin.post('/api/library', { op: 'tasks' })).json.data.tasks.filter(t => t.delivery),
      ts => ts.length >= 5 && ts.every(t => ['done', 'failed', 'canceled'].includes(t.state)),
      'all local delivery tasks settled on server',
      60000,
    );
    const allTasksAfterLocal = (await apiAdmin.post('/api/library', { op: 'tasks' })).json.data.tasks.filter(t => t.delivery);
    const bigTask = allTasksAfterLocal.find(t => t.name === '大件跨块.bin');
    assert.ok(bigTask && bigTask.state === 'done', `大件跨块.bin delivered: ${JSON.stringify(bigTask)}`);
    const folderTask = allTasksAfterLocal.find(t => t.name === '嵌套子目录');
    assert.ok(folderTask && folderTask.state === 'done', `嵌套子目录 delivered: ${JSON.stringify(folderTask)}`);
    const smallTask = allTasksAfterLocal.find(t => t.name === '短文.txt');
    assert.ok(smallTask && smallTask.state === 'done');
    const zeroTask = allTasksAfterLocal.find(t => t.name === '零字节.dat');
    assert.ok(zeroTask && zeroTask.state === 'done' && zeroTask.bytes === 0, 'zero-byte task done');

    // Verify real bytes on disk at destination beta/收件.
    assert.ok(fs.readFileSync(path.join(destDirOnDisk, '大件跨块.bin')).equals(bigBytes), '大件跨块.bin exact bytes');
    assert.ok(fs.readFileSync(path.join(destDirOnDisk, '短文.txt')).equals(smallBuf), '短文.txt exact bytes');
    assert.equal(fs.existsSync(path.join(destDirOnDisk, '零字节.dat')), true, 'zero-byte file exists');
    assert.equal(fs.statSync(path.join(destDirOnDisk, '零字节.dat')).size, 0, 'zero-byte file is 0 bytes');
    assert.ok(fs.readFileSync(path.join(destDirOnDisk, '嵌套子目录/内层说明.txt')).equals(nestedBuf), 'nested folder file exact bytes');
    assert.equal(fs.existsSync(path.join(destDirOnDisk, '嵌套子目录/.hidden-local')), false, 'hidden file not delivered');

    // No-overwrite for local duplicate: pre-existing bytes untouched + task failed with 同名 message.
    assert.ok(fs.readFileSync(collisionDest).equals(preExistingContent), 'collision target NOT overwritten');
    const dupTask = allTasksAfterLocal.find(t => t.name === '同名保留.txt');
    assert.ok(dupTask && dupTask.state === 'failed' && dupTask.message.includes('同名'), `同名不覆盖 task fails with 同名 message: ${JSON.stringify(dupTask)}`);

    // Verify transfer cards rendered in UI with 文件投递 filter + done/failed states and progress bars.
    await page.locator('.id-lib-task-filters button[data-filter="delivery"]').click();
    await waitUntil(async () => page.locator('.id-lib-task[data-delivery]').count(), n => n >= 5, 'delivery task cards visible under 文件投递 filter');
    await waitUntil(async () => {
      const c = await findTaskCard(page, '大件跨块.bin', { delivery: 'cross' });
      return c ? await c.locator('[data-state]').getAttribute('data-state') : null;
    }, s => s === 'done', '大件跨块.bin task card shows done');
    const bigCard = await findTaskCard(page, '大件跨块.bin', { delivery: 'cross' });
    assert.equal(await bigCard.locator('[role="progressbar"]').getAttribute('aria-valuenow'), '100');
    const dupCard = await findTaskCard(page, '同名保留.txt');
    await waitUntil(async () => dupCard ? await dupCard.locator('[data-state]').getAttribute('data-state') : null, s => s === 'failed', '同名保留.txt card failed state');
    assert.ok((await dupCard.locator('.id-lib-task-msg').innerText()).includes('同名'), 'failed card shows 同名 message');
    await page.screenshot({ path: path.join(shotDir, '03-transfers-delivery-results.png') });

    step('4. 文件选择页 NAS 来源「发送到…」批量入口 -> entries/sendRefs 投递');
    // Navigate to beta (家庭 NAS) file picker page via sidebar device entry, then open nas资料 folder.
    await openDeviceRoot(page, '家庭 NAS', 'beta');
    const nasDirRow = await waitUntil(() => exactFileRow(page, 'nas资料'), Boolean, 'nas资料 folder row at beta root');
    await nasDirRow.locator('.file-link').click();
    await waitUntil(async () => (await exactFileRow(page, 'nas样本.bin')) !== null, Boolean, 'entered nas资料 folder');
    // Confirm old row menu entry 复制到… still exists and its old modal opens.
    const nasBinRow = await waitUntil(() => exactFileRow(page, 'nas样本.bin'), Boolean, 'nas样本.bin row in files view');
    await nasBinRow.getByRole('button', { name: '更多操作' }).click();
    const oldCopyMenuBtn = page.locator('button', { hasText: /^复制到…$/ });
    await oldCopyMenuBtn.waitFor({ state: 'visible', timeout: 5000 });
    await oldCopyMenuBtn.click();
    const oldCopyDlg = page.locator('dialog[open]').filter({ hasText: '复制到…' });
    await oldCopyDlg.first().waitFor({ state: 'visible', timeout: 8000 });
    await oldCopyDlg.first().getByRole('button', { name: /^取消$/ }).first().click().catch(async () => {
      await page.keyboard.press('Escape');
    });
    await waitUntil(async () => page.locator('dialog[open]').count(), n => n === 0, 'old copy dialog closed').catch(async () => {
      await page.keyboard.press('Escape');
    });

    // Multi-select 2 NAS files via checkbox and click 批量栏「发送到…」.
    for (const name of ['nas样本.bin', 'nas说明.txt']) {
      const r = await waitUntil(() => exactFileRow(page, name), Boolean, `${name} row ready`);
      await r.locator('input[type="checkbox"]').check();
    }
    const fileBatch = page.locator('.file-batch');
    await fileBatch.waitFor({ state: 'visible' });
    const batchSendBtn = fileBatch.getByRole('button', { name: '发送到…' });
    await batchSendBtn.waitFor({ state: 'visible' });
    assert.equal(await batchSendBtn.isEnabled(), true, '文件选择页 发送到… button enabled');
    await batchSendBtn.click();

    const refDlg = page.locator('dialog.id-send-dialog');
    await refDlg.waitFor({ state: 'visible', timeout: 10000 });
    assert.ok((await refDlg.locator('.id-send-title').innerText()).includes('发送所选项目'));
    assert.equal(await refDlg.locator('[data-action="add-files"]').isVisible().catch(() => false), false, 'entries mode hides 选择文件');
    assert.equal(await refDlg.locator('.id-send-remote-hint').isVisible(), true, 'remote hint shown');
    assert.equal(await refDlg.locator('.id-send-file-row').count(), 2, '2 shared entries listed');

    // Send into a fresh subfolder on alpha (avoid root collision with anything) — alpha/资料 exists.
    // Use target beta root? No, choose alpha root '' via sendDialogTargetTo target='' (writable root).
    // To test distinct target directory + root target='' in step 5, here use alpha/资料.
    await sendDialogTargetTo(page, refDlg, 'alpha', '资料', '工作电脑 / 资料');
    const refsBefore = apiOps.filter(o => o.op === 'sendRefs').length;
    await refDlg.locator('[data-action="confirm-send"]').click();
    await refDlg.waitFor({ state: 'detached', timeout: 15000 });
    await waitUntil(() => page.evaluate(() => location.hash), h => h === '#/library/transfers', 'onSent navigates to transfers after NAS send');

    await waitUntil(
      async () => apiOps.filter(o => o.op === 'sendRefs').length,
      n => n >= refsBefore + 2,
      '2 sendRefs calls reached server',
      30000,
    );
    const destNasBin = path.join(harness.root, 'alpha', '资料', 'nas样本.bin');
    const destNasTxt = path.join(harness.root, 'alpha', '资料', 'nas说明.txt');
    await waitUntil(() => fs.existsSync(destNasBin) && fs.readFileSync(destNasBin).equals(nasBinWant), Boolean, 'NAS bin delivered byte-for-byte to alpha/资料');
    await waitUntil(() => fs.existsSync(destNasTxt) && fs.readFileSync(destNasTxt).equals(nasTextWant), Boolean, 'NAS txt delivered byte-for-byte to alpha/资料');
    assert.equal(sha256(fs.readFileSync(destNasBin)), sha256(nasBinWant));

    // UI task cards for NAS send should show done and delivery=cross.
    await page.locator('.id-lib-task-filters button[data-filter="all"]').click();
    await waitUntil(async () => {
      const c = await findTaskCard(page, 'nas样本.bin');
      return c ? await c.locator('[data-state]').getAttribute('data-state') : null;
    }, s => s === 'done', 'NAS bin task card done in UI');

    step('5. 资料库搜索页「发送到…」(data-action=batch-send) 入口 + target="" 根目录 + NAS 同名不覆盖');
    await clickLibraryNav(page, '全局搜索');
    await page.locator('.id-lib-search-input').fill('nas同名保留');
    await page.locator('.id-lib-search-input').press('Enter');
    const libRow = await waitUntil(async () => rowByText(page.locator('#id-lib-panel-search'), 'nas同名保留.txt'), Boolean, 'nas同名保留.txt in library search');
    await libRow.locator('input[type="checkbox"]').check();
    const libBatchSend = page.locator('button[data-action="batch-send"]');
    await libBatchSend.waitFor({ state: 'visible' });
    assert.equal(await libBatchSend.innerText(), '发送到…');
    await libBatchSend.click();
    const libSendDlg = page.locator('dialog.id-send-dialog');
    await libSendDlg.waitFor({ state: 'visible', timeout: 10000 });
    // Choose alpha root directory (target='' root valid & writable).
    await sendDialogTargetTo(page, libSendDlg, 'alpha', null, '工作电脑 / 根目录');
    await libSendDlg.locator('[data-action="confirm-send"]').click();
    await libSendDlg.waitFor({ state: 'detached', timeout: 15000 });
    await waitUntil(() => page.evaluate(() => location.hash), h => h === '#/library/transfers', 'switched to transfers after root target send');
    const alphaRootCollisionCopy = path.join(harness.root, 'alpha', 'nas同名保留.txt');
    await waitUntil(() => fs.existsSync(alphaRootCollisionCopy) && fs.readFileSync(alphaRootCollisionCopy).toString('utf8') === 'NAS 来源同名新内容', Boolean, 'root target="" delivery wrote new file on alpha');

    // NAS no-overwrite: resend nas同名保留.txt from beta to beta/收件 which already has pre-existing nas同名保留.txt.
    const nasCollisionRepeat = await apiAdmin.post('/api/library', {
      op: 'sendRefs',
      nonce: crypto.randomBytes(16).toString('hex'),
      to: 'beta',
      target: '收件',
      items: [{ device: 'beta', path: fixtures.nasCollisionRel }],
    });
    assert.equal(nasCollisionRepeat.status, 200);
    const repeatId = nasCollisionRepeat.json.data.id;
    await waitUntil(
      async () => (await apiAdmin.post('/api/library', { op: 'tasks' })).json.data.tasks.find(t => t.id === repeatId),
      t => t && ['done', 'failed', 'canceled'].includes(t.state),
      'NAS repeat sendRefs settled',
      30000,
    );
    const settled = (await apiAdmin.post('/api/library', { op: 'tasks' })).json.data.tasks.find(t => t.id === repeatId);
    assert.equal(settled.state, 'failed', `NAS same-name collision must fail: ${JSON.stringify(settled)}`);
    assert.ok(settled.message.includes('同名') || settled.message.includes('存在'), `collision message explains no-overwrite: ${settled.message}`);
    assert.ok(fs.readFileSync(path.join(harness.root, 'beta', '收件', 'nas同名保留.txt')).equals(nasCollisionOrig), 'pre-existing NAS target file untouched');

    step('6. 顶栏非资料库视图旧入口与新「发送文件」顶栏入口、旧「跨设备复制」入口并存');
    // Click sidebar 设备概览 (.nav-overview): topbar has .send-entry 发送文件 (non-library page).
    await page.locator('.sidebar .nav-overview').click();
    const topSend = page.locator('.toolbar .send-entry', { hasText: '发送文件' });
    await topSend.waitFor({ state: 'visible', timeout: 10000 });
    await topSend.click();
    const topDlg = page.locator('dialog.id-send-dialog');
    await topDlg.waitFor({ state: 'visible', timeout: 10000 });
    // Close via Esc (unsubmitted close must not leak).
    await page.keyboard.press('Escape');
    await topDlg.waitFor({ state: 'detached', timeout: 5000 });

    // Device page batch bar old entries: 跨设备复制 + 批量下载 + 发送到… all present.
    await openDeviceRoot(page, '家庭 NAS', 'beta');
    const nasDirRow2 = await waitUntil(() => exactFileRow(page, 'nas资料'), Boolean, 'nas资料 folder row for old-entry check');
    await nasDirRow2.locator('.file-link').click();
    const r = await waitUntil(() => exactFileRow(page, 'nas样本.bin'), Boolean, 'nas样本.bin row before old-entry check');
    await r.locator('input[type="checkbox"]').check();
    const fb = page.locator('.file-batch');
    await fb.getByRole('button', { name: '跨设备复制' }).waitFor({ state: 'visible' });
    await fb.getByRole('button', { name: '批量下载' }).waitFor({ state: 'visible' });
    await fb.getByRole('button', { name: '发送到…' }).waitFor({ state: 'visible' });
    await page.locator('button', { hasText: '取消选择' }).first().click();

    step('7. 非管理员 UI 与 API 均拒绝投递');
    const memberContext = await browser.newContext({ locale: 'zh-CN' });
    await memberContext.route('**/*', (route) => {
      const u = route.request().url();
      if (u.startsWith(url) || u.startsWith('blob:') || u.startsWith('data:')) return route.continue();
      externalRequests.push(u);
      return route.abort('blockedbyclient');
    });
    const memberPage = await memberContext.newPage();
    await memberPage.goto(url, { waitUntil: 'domcontentloaded' });
    await memberPage.locator('input[name="username"]').fill('sendmember');
    await memberPage.locator('input[name="password"]').fill(memberPassword);
    await memberPage.locator('form button[type="submit"]').click();
    await memberPage.locator('.nav-profile').waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await memberPage.locator('.sidebar .nav-library').count(), 0, 'non-admin sees no library/transfer nav entries');
    assert.equal(await memberPage.locator('.send-entry, [data-action="send-files"]').count(), 0, 'non-admin sees no 发送文件 button');
    const memberApiResults = await memberPage.evaluate(async () => {
      async function post(op, extra) {
        const r = await fetch('/api/library', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Islet': '1' },
          body: JSON.stringify({ op, ...extra }),
        });
        return r.status;
      }
      return {
        list: await post('sendList', { device: '', path: '', offset: 0 }),
        refs: await post('sendRefs', { nonce: 'b'.repeat(32), to: 'beta', target: '', items: [{ device: 'alpha', path: '资料/报告.txt' }] }),
        start: await post('sendStart', { nonce: 'c'.repeat(32), to: 'beta', target: '', files: [{ path: 'a.txt', size: 1, dir: false }] }),
        tasks: await post('tasks', {}),
        copy: await post('copy', { items: [{ device: 'alpha', path: '资料/报告.txt' }], to: 'beta', target: '收件' }),
      };
    });
    assert.deepEqual(memberApiResults, { list: 403, refs: 403, start: 403, tasks: 403, copy: 403 }, `non-admin all library ops 403: ${JSON.stringify(memberApiResults)}`);
    await memberContext.close();

    // Confirm admin session is still healthy after member tests and re-login cleanup.
    assert.equal(externalRequests.length, 0, `unexpected external requests: ${externalRequests.join(', ')}`);
    assert.equal(pageErrors.length, 0, `uncaught browser page errors: ${pageErrors.join('\n')}`);
    assert.ok(apiOps.some(c => c.op === 'sendChunk' && c.status === 200), 'real sendChunk returned 200');
    assert.ok(apiOps.some(c => c.op === 'sendSeal'), 'sendSeal was called');
    assert.ok(apiOps.filter(c => c.op === 'sendRefs' && c.status === 200).length >= 3, 'real sendRefs returned 200');

    step(`ALL PASS send-live (center ${url}, screenshots ${shotDir}, ${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
  } catch (err) {
    console.error('[send-live FAILED]', err && err.stack || err);
    if (harness.stderr) console.error('[send_live stderr]\n' + harness.stderr.slice(-2000));
    if (harness.root) {
      const logPath = path.join(harness.root, 'output.log');
      if (fs.existsSync(logPath)) {
        console.error('[center output.log tail]\n' + fs.readFileSync(logPath, 'utf8').slice(-3000));
      }
    }
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    await harness.dispose();
  }
}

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
