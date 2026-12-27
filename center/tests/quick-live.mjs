#!/usr/bin/env node
// Folio v5 书匣日常功能真实中心浏览器集中测试（quicklive）。
// 仅监听并访问临时 127.0.0.1 中心与全新非隐藏临时设备目录；系统通知与本机剪贴板 API 全部用内存 mock。
// 用法：node center/tests/quick-live.mjs [--nas center/islet] [--out build/quicklive]

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const argv = process.argv.slice(2);
const flagValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const nasBin = path.resolve(flagValue('--nas') || process.env.ISLET_NAS || path.join(repoRoot, 'center/islet'));
const shotDir = path.resolve(flagValue('--out') || path.join(repoRoot, 'build/quicklive'));
const pwEntry = flagValue('--playwright-core') || process.env.PLAYWRIGHT_CORE || path.join(repoRoot, 'macos/desktop/ui/node_modules/playwright-core/index.mjs');
const edgeBin = flagValue('--browser') || process.env.TEST_BROWSER || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';

const startedAt = Date.now();
function step(msg) { console.log(`[quick-live +${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${msg}`); }
async function waitUntil(fn, pred, label, timeoutMs = 30000, interval = 200) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (pred(last)) return last;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 500)}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}
function isNonHidden(dir) {
  const parts = path.resolve(dir).split(path.sep).filter(Boolean);
  if (parts.some((p) => p.startsWith('.'))) return false;
  const st = fs.lstatSync(dir);
  return st.isDirectory() && !st.isSymbolicLink();
}

// In-page mocks: system Notification + local clipboard (never touch real OS).
const SYSTEM_MOCK = `
(() => {
  const state = { notifications: [], permissionRequests: 0, clipboardWrites: [], clipboardText: 'MOCK_LOCAL_CLIPBOARD_TEXT' };
  window.__sysMock = state;
  class MockNotification {
    constructor(title, opts = {}) {
      this.title = String(title);
      this.body = String(opts.body || '');
      this.tag = opts.tag || '';
      this.onclick = null;
      this.onerror = null;
      state.notifications.push({ title: this.title, body: this.body, tag: this.tag, note: this, at: Date.now() });
    }
    close() {}
    static permission = 'default';
    static async requestPermission() {
      state.permissionRequests++;
      MockNotification.permission = 'granted';
      return 'granted';
    }
  }
  Object.defineProperty(window, 'Notification', { value: MockNotification, configurable: true, writable: true });
  const clip = {
    async readText() { return state.clipboardText; },
    async writeText(text) { state.clipboardText = String(text); state.clipboardWrites.push(String(text)); },
    async read() {
      if (!state.clipboardText) return [];
      return [{ types: ['text/plain'], async getType(t) { return new Blob([state.clipboardText], { type: t }); } }];
    },
    async write(items) { state.clipboardWrites.push(items); },
  };
  Object.defineProperty(navigator, 'clipboard', { value: clip, configurable: true });
  document.execCommand = () => true;
})();
`;

class QuickHarness {
  constructor() {
    assert.ok(isNonHidden(repoRoot), `scratch parent must be non-hidden: ${repoRoot}`);
    this.root = fs.mkdtempSync(path.join(repoRoot, 'ITquick'));
    this.child = null;
    this.meta = null;
    this.stderr = '';
  }
  async start() {
    const script = path.join(here, 'send_live.py');
    this.child = spawn('python3', ['-B', script, '--nas', nasBin, '--root', this.root], {
      cwd: this.root,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
        TMPDIR: this.root, TEMP: this.root, TMP: this.root, HOME: this.root,
        XDG_CONFIG_HOME: path.join(this.root, 'xdg-config'),
        XDG_CACHE_HOME: path.join(this.root, 'xdg-cache'),
        PYTHONDONTWRITEBYTECODE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    const line = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`send_live.py timeout: ${this.stderr}`)), 45000);
      this.child.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) { clearTimeout(timer); resolve(buf.slice(0, nl)); }
      });
      this.child.stderr.on('data', (c) => { this.stderr += c.toString('utf8'); });
      this.child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`send_live.py exited ${code}: ${this.stderr}`)); });
    });
    this.meta = JSON.parse(line);
    assert.equal(new URL(this.meta.url).hostname, '127.0.0.1');
    return this;
  }
  async stop() {
    if (this.child && this.child.exitCode === null) {
      const child = this.child;
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 12000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
        try { child.kill('SIGTERM'); } catch { clearTimeout(t); resolve(); }
      });
    }
    this.child = null;
  }
  async dispose() {
    await this.stop();
    if (process.env.KEEP_BROWSER_TMP !== '1' && this.root && path.dirname(this.root) === repoRoot) {
      fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

async function loginUI(context, url, login) {
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('[pageerror]', String(e)));
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('input[name="username"]').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('input[name="username"]').fill(login.name);
  await page.locator('input[name="password"]').fill(login.password);
  await page.locator('form button[type="submit"]').click();
  await page.locator('.sidebar .folio-quick').waitFor({ state: 'visible', timeout: 15000 });
  return page;
}

async function shot(page, name) {
  fs.mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: path.join(shotDir, `${name}.png`), fullPage: false });
}

async function libRaw(page, body) {
  return page.evaluate(async (b) => {
    const r = await fetch('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Islet': '1' }, body: JSON.stringify(b) });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, json: j };
  }, body);
}

async function libCall(page, body) {
  const res = await libRaw(page, body);
  assert.equal(res.status, 200, `libCall ${body.op}: ${JSON.stringify(res)}`);
  return res.json.data;
}

async function openLibraryFolder(page, deviceId, relPath) {
  const folderName = relPath.split('/').pop();
  await page.locator('.sidebar .nav-library', { hasText: '全局搜索' }).click();
  await page.locator('.id-lib-search-input').waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('.id-lib-search-input').fill(folderName);
  await page.locator('.id-lib-search-input').press('Enter');
  await waitUntil(async () => page.locator('.id-lib-row').evaluateAll((rows) =>
    rows.map((r) => ({ text: r.querySelector('.id-lib-name-text')?.textContent || '', dev: r.querySelector('.id-lib-dev-name')?.textContent || '' }))),
  (rows) => rows.some((r) => r.text === folderName), `search row for ${folderName}`);
  // Click exact name button for the row matching expected device label via entryKey prefix ("device:path").
  const clicked = await page.locator('.id-lib-row').evaluateAll((rows, { folderName, deviceId }) => {
    for (const r of rows) {
      const name = r.querySelector('.id-lib-name-text')?.textContent || '';
      const key = r.dataset.entryKey || '';
      if (name === folderName && (key.includes(deviceId) || key.startsWith(`${deviceId}:`) || key.includes(`"${deviceId}"`))) {
        r.querySelector('.id-lib-name-btn').click();
        return true;
      }
    }
    return false;
  }, { folderName, deviceId });
  if (!clicked) {
    await page.locator('.id-lib-row', { hasText: folderName }).first().locator('.id-lib-name-btn').click();
  }
  await waitUntil(async () => (await page.locator('.id-lib-crumb-list').innerText().catch(() => '')).includes(folderName), Boolean, `crumb shows ${folderName}`);
}

async function sendViaDialog(page, target, name, buf, quickChip = true) {
  await page.locator('.sidebar .nav-overview').click();
  await page.locator('.toolbar .send-entry').click();
  const dlg = page.locator('dialog.id-send-dialog:not([data-pick-only])');
  await dlg.waitFor({ state: 'visible' });
  if (quickChip) {
    const chip = dlg.locator(`[data-action="quick-inbox"][data-device="${target.device}"][data-path="${target.path}"]`);
    await chip.waitFor({ state: 'visible', timeout: 10000 });
    await chip.click();
  } else {
    await dlg.locator('.id-send-device-select').selectOption(target.device);
    await waitUntil(async () => dlg.locator(`.id-send-dir-row[data-path="${target.path}"]`).count(), (n) => n > 0, 'dir row listed');
    await dlg.locator(`.id-send-dir-row[data-path="${target.path}"] [data-action="pick-dir"]`).click();
  }
  await waitUntil(() => dlg.locator('.id-send-picked-target').innerText(), (t) => t.includes(target.path.split('/').pop()), 'target confirmed');
  await dlg.locator('input.id-send-input-files').setInputFiles([{ name, mimeType: 'application/octet-stream', buffer: buf }]);
  await waitUntil(() => dlg.locator('[data-action="confirm-send"]').isEnabled(), Boolean, 'confirm enabled');
  return { dlg };
}

async function main() {
  fs.mkdirSync(shotDir, { recursive: true });
  const { chromium } = await import(pathToFileURL(pwEntry).href);
  const harness = await new QuickHarness().start();
  const url = harness.meta.url;
  step(`center ready ${url} scratch=${harness.root}`);
  const browser = await chromium.launch({
    executablePath: edgeBin, headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'],
  });

  let ctxA, ctxB;
  try {
    const blockExternal = (route) => {
      const u = route.request().url();
      if (u.startsWith(url) || u.startsWith('blob:') || u.startsWith('data:')) return route.continue();
      return route.abort('blockedbyclient');
    };
    ctxA = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 960 } });
    await ctxA.addInitScript(SYSTEM_MOCK);
    await ctxA.route('**/*', blockExternal);

    // ------------------------------------------------------------------
    // 1. Places: pin -> sidebar navigate -> remove; set inbox -> send dialog
    //    quick inbox target -> real send delivered bytes match.
    // ------------------------------------------------------------------
    step('1. admin login + pin/sidebar navigate/unpin');
    const pageA = await loginUI(ctxA, url, harness.meta.login);
    const betaDir = path.join(harness.root, 'beta');

    await openLibraryFolder(pageA, 'alpha', '资料');
    await pageA.locator('[data-action="pin-folder"]').waitFor({ state: 'visible', timeout: 10000 });
    await pageA.locator('[data-action="pin-folder"]').click();
    await waitUntil(() => pageA.locator('.sidebar .folio-pin').count(), (n) => n === 1, 'one pin in sidebar');
    await shot(pageA, '01-pinned');

    await pageA.locator('.sidebar .nav-overview').click();
    await pageA.locator('.sidebar .folio-pin').first().click();
    await waitUntil(async () => pageA.locator('.id-lib-crumb-list').innerText(), (t) => t.includes('工作电脑') && t.includes('资料'), 'sidebar pin navigates to folder');
    // 库内 pin -> 库内移除也一并验证（点击页头取消固定再重新固定，或用侧栏移除）：
    await pageA.locator('[data-action="pin-folder"]').click();
    await waitUntil(() => pageA.locator('.sidebar .folio-pin').count(), (n) => n === 0, 'library unpin removes sidebar pin');
    await pageA.locator('[data-action="pin-folder"]').click();
    await waitUntil(() => pageA.locator('.sidebar .folio-pin').count(), (n) => n === 1, 're-pin restored');

    // Set inbox for beta/收件 via library header button.
    await openLibraryFolder(pageA, 'beta', '收件');
    await pageA.locator('[data-action="inbox-folder"]').waitFor({ state: 'visible', timeout: 10000 });
    await pageA.locator('[data-action="inbox-folder"]').click();
    await waitUntil(async () => (await libCall(pageA, { op: 'places' })).inboxes.some((p) => p.device === 'beta' && p.path === '收件'), Boolean, 'inbox beta/收件 set');

    // pickOnly=inbox mode via quick-config -> 设置收件箱 -> quick chip -> confirm.
    await pageA.locator('.folio-quick-config').click();
    await pageA.locator('dialog.folio-config').waitFor({ state: 'visible' });
    const toggle = pageA.locator('dialog.folio-config .fq-switch');
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    await toggle.click();
    await waitUntil(() => pageA.locator('dialog.folio-config .fq-switch').getAttribute('aria-checked'), (v) => v === 'true', 'notification toggle on');
    assert.ok((await pageA.evaluate(() => window.__sysMock.permissionRequests)) >= 1, 'mock notification permission requested on toggle');
    await pageA.locator('dialog.folio-config .fq-choose').click();
    const pickDlg = pageA.locator('dialog.id-send-dialog[data-pick-only="inbox"]');
    await pickDlg.waitFor({ state: 'visible', timeout: 10000 });
    const chipPick = pickDlg.locator('[data-action="quick-inbox"][data-device="beta"][data-path="收件"]');
    await chipPick.waitFor({ state: 'visible', timeout: 10000 });
    await chipPick.click();
    await waitUntil(() => pickDlg.locator('[data-action="confirm-send"]').isEnabled(), Boolean, 'pickOnly inbox confirm enabled');
    await pickDlg.locator('[data-action="confirm-send"]').click();
    await pageA.waitForSelector('dialog.id-send-dialog', { state: 'detached' });
    assert.ok((await libCall(pageA, { op: 'places' })).inboxes.some((p) => p.device === 'beta' && p.path === '收件'), 'pickOnly inbox kept target inbox');

    // Real send via normal dialog quick inbox chip -> exact SHA-256 byte verification on destination root.
    const payload2 = crypto.randomBytes(96 * 1024 + 31);
    const payload2Sha = crypto.createHash('sha256').update(payload2).digest('hex');
    const { dlg: sDlg2 } = await sendViaDialog(pageA, { device: 'beta', path: '收件' }, 'quicklive精确校验.bin', payload2);
    await shot(pageA, '02-send-quick-inbox');
    await sDlg2.locator('[data-action="confirm-send"]').click();
    const delivered2 = path.join(betaDir, '收件', 'quicklive精确校验.bin');
    await waitUntil(() => fs.existsSync(delivered2) && crypto.createHash('sha256').update(fs.readFileSync(delivered2)).digest('hex') === payload2Sha,
      Boolean, 'exact payload delivered to beta/收件', 45000);
    step('real send via quick inbox delivered byte-for-byte');

    // Remove pin from sidebar.
    await pageA.locator('.sidebar .folio-pin-remove').first().click();
    await waitUntil(() => pageA.locator('.sidebar .folio-pin').count(), (n) => n === 0, 'pin removed via sidebar remove button');
    assert.equal((await libCall(pageA, { op: 'places' })).pins.length, 0, 'server pins empty after removal');

    // ------------------------------------------------------------------
    // 2. Notification toggle + simulated click -> parent directory.
    // ------------------------------------------------------------------
    step('2. notification toggle + simulated click jumps to parent directory');
    // Toggle off then on (mock permission stays granted).
    await pageA.locator('.folio-quick-config').click();
    await pageA.locator('dialog.folio-config').waitFor({ state: 'visible' });
    await pageA.locator('dialog.folio-config .fq-switch').click();
    await waitUntil(() => pageA.locator('dialog.folio-config .fq-switch').getAttribute('aria-checked'), (v) => v === 'false', 'notifications toggled off');
    await pageA.locator('dialog.folio-config .fq-switch').click();
    await waitUntil(() => pageA.locator('dialog.folio-config .fq-switch').getAttribute('aria-checked'), (v) => v === 'true', 'notifications toggled on');
    await pageA.locator('dialog.folio-config button[aria-label="关闭"]').click();
    await pageA.locator('dialog.folio-config').waitFor({ state: 'detached' });

    const beforeNotes = await pageA.evaluate(() => window.__sysMock.notifications.length);
    const noteBytes = Buffer.from('notification jump verification body', 'utf8');
    const { dlg: nDlg } = await sendViaDialog(pageA, { device: 'beta', path: '收件' }, 'notice-parent-check.txt', noteBytes);
    await nDlg.locator('[data-action="confirm-send"]').click();
    await waitUntil(() => fs.existsSync(path.join(betaDir, '收件', 'notice-parent-check.txt')), Boolean, 'notification test file delivered');
    await waitUntil(() => pageA.evaluate(() => window.__sysMock.notifications.length), (n) => n > beforeNotes, 'new mock system Notification emitted', 30000);
    const noteBody = await pageA.evaluate(() => {
      const list = window.__sysMock.notifications;
      return list[list.length - 1].body;
    });
    assert.ok(!noteBody.includes('notice-parent-check.txt') && !noteBody.includes('收件'), `notification body hides file/dir name: ${noteBody}`);
    await pageA.evaluate(() => {
      const list = window.__sysMock.notifications;
      list[list.length - 1].note.onclick?.();
    });
    await waitUntil(async () => (await pageA.locator('.id-lib-crumb-list').innerText().catch(() => '')).includes('收件'),
      Boolean, 'notification click navigates to parent folder 收件');
    const crumbsAfterNotice = await pageA.locator('.id-lib-crumb-list').innerText();
    assert.ok(!crumbsAfterNotice.includes('notice-parent-check.txt'), 'navigated to parent dir, not file page');
    await shot(pageA, '03-notification-parent');
    step('notification click opened parent directory');

    // ------------------------------------------------------------------
    // 3. Two independent admin sessions: clipList @alias manual send/receive,
    //    refresh (manual + reload), delete, cross-session read denied.
    // ------------------------------------------------------------------
    step('3. clipboard @alias cross-session send/receive, refresh, delete, cross-session deny');
    ctxB = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 960 } });
    await ctxB.addInitScript(SYSTEM_MOCK);
    await ctxB.route('**/*', blockExternal);
    const pageB = await loginUI(ctxB, url, harness.meta.login);

    await pageA.locator('.sidebar .folio-clipboard').click();
    const clipDlgA = pageA.locator('dialog.id-clip-dialog');
    await clipDlgA.waitFor({ state: 'visible' });
    await pageB.locator('.sidebar .folio-clipboard').click();
    const clipDlgB = pageB.locator('dialog.id-clip-dialog');
    await clipDlgB.waitFor({ state: 'visible' });

    const listA0 = await libCall(pageA, { op: 'clipList' });
    const aliasA = listA0.self;
    assert.match(aliasA, /^@[0-9a-f]{32}$/, 'web session alias uses @ prefix');
    await waitUntil(async () => (await libCall(pageA, { op: 'clipList' })).targets.filter((t) => t.device.startsWith('@')).length, (n) => n === 1, 'B @alias visible to A');
    const aliasB = (await libCall(pageA, { op: 'clipList' })).targets.find((t) => t.device.startsWith('@')).device;
    assert.notEqual(aliasA, aliasB, 'two sessions have distinct aliases');
    assert.ok((await libCall(pageB, { op: 'clipList' })).targets.some((t) => t.device === aliasA), 'A alias visible to B');

    // Self-send rejected; cross-session read/drop of someone else's inbox denied.
    assert.notEqual((await libRaw(pageA, { op: 'clipPut', to: aliasA, type: 'text', body: Buffer.from('x').toString('base64') })).status, 200, 'self-send rejected');

    const textAB = '会话A发给会话B的口令:' + crypto.randomBytes(6).toString('hex');
    await clipDlgA.locator('[data-action="refresh-targets"]').click();
    await waitUntil(() => clipDlgA.locator(`[data-action="target-select"] option[value="${aliasB}"]`).count(), (n) => n === 1, 'A dropdown lists B alias');
    await clipDlgA.locator('[data-action="target-select"]').selectOption(aliasB);
    await clipDlgA.locator('[data-action="compose-input"]').fill(textAB);
    await clipDlgA.locator('[data-action="put"]').click();
    await waitUntil(async () => (await libCall(pageB, { op: 'clipList' })).items.length, (n) => n === 1, 'B clipList has message from A');
    const itemB = (await libCall(pageB, { op: 'clipList' })).items[0];
    assert.ok(Number.isFinite(Date.parse(itemB.created)) && Number.isFinite(Date.parse(itemB.expires)), 'ISO created/expires present');
    // A (non-recipient) cannot clipGet or clipDrop itemB:
    assert.equal((await libRaw(pageA, { op: 'clipGet', id: itemB.id })).status, 404, 'cross-session clipGet denied');
    assert.equal((await libRaw(pageA, { op: 'clipDrop', id: itemB.id })).status, 404, 'cross-session clipDrop denied');
    // B (recipient) can read via clipGet, A cannot read message addressed to A? (A has none yet.)

    // B opens 收件箱, views text, refreshes list and page, verifies still present; copy uses mock clipboard.
    await clipDlgB.locator('[data-action="tab-inbox"]').click();
    await clipDlgB.locator(`[data-id="${itemB.id}"] [data-action="item-view"]`).click();
    await waitUntil(() => clipDlgB.locator('.id-clip-item-text').inputValue(), (v) => v === textAB, 'B sees exact received text');
    await clipDlgB.locator('[data-action="refresh-inbox"]').click();
    await waitUntil(() => clipDlgB.locator(`.id-clip-item[data-id="${itemB.id}"]`).count(), (n) => n === 1, 'item remains after refresh button');
    await clipDlgB.locator(`[data-id="${itemB.id}"] [data-action="item-copy"]`).click();
    await waitUntil(() => pageB.evaluate(() => window.__sysMock.clipboardWrites), (arr) => arr.includes(textAB), 'item copy writes to mocked clipboard');

    // B replies to A through UI, pasting from the mocked local clipboard (no OS clipboard contact).
    await clipDlgB.locator('[data-action="tab-compose"]').click();
    await clipDlgB.locator('[data-action="target-select"]').selectOption(aliasA);
    const textBA = 'B回给A的回复:' + crypto.randomBytes(4).toString('hex');
    await pageB.evaluate((t) => { window.__sysMock.clipboardText = t; }, textBA);
    await clipDlgB.locator('[data-action="paste"]').click();
    await waitUntil(() => clipDlgB.locator('[data-action="compose-input"]').inputValue(), (v) => v === textBA, 'mock clipboard text pasted via 粘贴 button');
    await clipDlgB.locator('[data-action="put"]').click();
    await waitUntil(async () => (await libCall(pageA, { op: 'clipList' })).items.length, (n) => n === 1, 'A clipList has reply from B');
    // B cannot read message addressed to A (cross-session read isolation both ways).
    const itemA = (await libCall(pageA, { op: 'clipList' })).items[0];
    assert.equal((await libRaw(pageB, { op: 'clipGet', id: itemA.id })).status, 404, 'reverse cross-session clipGet denied');

    // Page reload in B keeps login, alias, and unread item, and drops deleted item.
    await pageB.reload({ waitUntil: 'domcontentloaded' });
    await pageB.locator('.sidebar .folio-quick').waitFor({ state: 'visible', timeout: 15000 });
    assert.equal((await libCall(pageB, { op: 'clipList' })).self, aliasB, 'alias stable for same session after reload');
    assert.equal((await libCall(pageB, { op: 'clipList' })).items.length, 1, 'unread item survives page reload');

    // Re-open B clipboard, delete item from inbox UI, verify clipGet 404 and not in list.
    await pageB.locator('.sidebar .folio-clipboard').click();
    const clipDlgB2 = pageB.locator('dialog.id-clip-dialog');
    await clipDlgB2.waitFor({ state: 'visible' });
    await clipDlgB2.locator('[data-action="tab-inbox"]').click();
    await clipDlgB2.locator(`[data-id="${itemB.id}"] [data-action="item-drop"]`).waitFor({ state: 'visible', timeout: 10000 });
    await clipDlgB2.locator(`[data-id="${itemB.id}"] [data-action="item-drop"]`).click();
    await waitUntil(async () => (await libCall(pageB, { op: 'clipList' })).items.length, (n) => n === 0, 'clipDrop removed item');
    assert.equal((await libRaw(pageB, { op: 'clipGet', id: itemB.id })).status, 404, 'dropped item returns 404 on clipGet');
    await shot(pageB, '04-clipboard-b-inbox');
    // A still only has its own addressed item (B's delete did not touch A's copy).
    assert.equal((await libCall(pageA, { op: 'clipList' })).items.length, 1, 'A inbox unaffected by B deleting own inbox copy');
    await pageA.locator('.id-clip-close').click();
    await pageB.locator('.id-clip-close').click();
    step('clipboard isolation, @alias send/receive, refresh/reload, delete all verified');

    // ------------------------------------------------------------------
    // 4. Page offline block (route abort on send RPCs) -> reload same login ->
    //    sender.js persistent IndexedDB journal auto-resumes after unblock.
    // ------------------------------------------------------------------
    step('4. offline block + reload + sender.js persistent auto-resume');
    const {destinationTag} = await libCall(pageA, {op:'sendList',device:'beta',path:'收件',offset:0});
    assert.match(destinationTag,/^[0-9a-f]{64}$/);
    const changed = await libRaw(pageA, {op:'sendStart',to:'beta',target:'收件',nonce:crypto.randomBytes(16).toString('hex'),
      destinationTag:'0'.repeat(64),files:[{path:'rejected.bin',size:1}]});
    assert.equal(changed.status,409,'do not submit an offline task to a different disk');
    let blockSends = false;
    const attempts = [];
    const blockHandler = (route) => {
      const req = route.request().postDataJSON?.() || {};
      if (req.op === 'sendStart') attempts.push({nonce:req.nonce, tag:req.destinationTag, blocked:blockSends});
      if (blockSends) {
        if (['sendStart', 'sendChunk', 'sendSeal'].includes(req.op)) return route.abort('internetdisconnected');
      }
      return route.continue();
    };
    await ctxA.route('**/api/library', blockHandler);

    await pageA.locator('.sidebar .nav-overview').click();
    await pageA.locator('.toolbar .send-entry').click();
    const offlineDlg = pageA.locator('dialog.id-send-dialog:not([data-pick-only])');
    await offlineDlg.waitFor({ state: 'visible' });
    await offlineDlg.locator(`[data-action="quick-inbox"][data-device="beta"][data-path="收件"]`).click();
    await waitUntil(() => offlineDlg.locator('.id-send-picked-target').innerText(), (t) => t.includes('收件'), 'offline test target confirmed');

    // Block network-level send calls before submitting (simulates losing connectivity mid-handoff).
    blockSends = true;
    const resumeName = 'offline-resume-quicklive.bin';
    const resumeBytes = crypto.randomBytes(70 * 1024 + 17);
    const resumeSha = crypto.createHash('sha256').update(resumeBytes).digest('hex');
    await offlineDlg.locator('input.id-send-input-files').setInputFiles([{ name: resumeName, mimeType: 'application/octet-stream', buffer: resumeBytes }]);
    await waitUntil(() => offlineDlg.locator('[data-action="confirm-send"]').isEnabled(), Boolean, 'offline task ready to submit');
    await offlineDlg.locator('[data-action="confirm-send"]').click();
    await waitUntil(async () => pageA.evaluate(async () => {
      for (const info of await indexedDB.databases()) {
        if (!info.name?.startsWith('folio-send-journal')) continue;
        const db = await new Promise((res, rej) => { const r = indexedDB.open(info.name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
        try {
          for (const s of db.objectStoreNames) {
            if (/lease/i.test(s)) continue;
            const rows = await new Promise((res) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => res([]); });
            for (const row of rows) {
              if (row && typeof row.id === 'string' && row.id.startsWith('send-local-') && !row.handedOff && row.state !== 'canceled' && row.state !== 'done') {
                if (row.box || row.data || row.payload || row.enc || row.manifest || row.entriesMeta) return true;
              }
            }
          }
        } finally { db.close(); }
      }
      return false;
    }), Boolean, 'unhanded-off task persisted in IndexedDB journal', 20000);

    // Navigate to 传输中心 while still blocked: persistent label visible.
    await pageA.locator('.sidebar .nav-library', { hasText: '传输中心' }).click();
    await pageA.locator('.id-lib-task[data-delivery="local"]').first().waitFor({ state: 'visible', timeout: 15000 });
    const taskNote = await pageA.locator('.id-lib-task[data-delivery="local"]').first().innerText();
    assert.ok(taskNote.includes('已保存在本机'), `task UI shows persistent badge: ${taskNote}`);

    await waitUntil(() => attempts.length, n=>n>0,'first send interrupted before reload');
    // Reload page while still blocked; then unblock -> auto resume.
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.locator('.sidebar .folio-quick').waitFor({ state: 'visible', timeout: 20000 });
    await pageA.locator('.sidebar .nav-library', { hasText: '传输中心' }).click();
    await pageA.locator('.id-lib-task[data-delivery="local"]').first().waitFor({ state: 'visible', timeout: 15000 });
    const restoredNote = await pageA.locator('.id-lib-task[data-delivery="local"]').first().innerText();
    assert.ok(restoredNote.includes('已保存在本机'), `restored task UI shows persistent badge: ${restoredNote}`);
    await shot(pageA, '05-offline-restored-before-unblock');

    const destResume = path.join(betaDir, '收件', resumeName);
    assert.ok(!fs.existsSync(destResume), 'nothing delivered while still offline-blocked');
    blockSends = false;
    await waitUntil(() => fs.existsSync(destResume) && crypto.createHash('sha256').update(fs.readFileSync(destResume)).digest('hex') === resumeSha,
      Boolean, 'restored task auto-delivered byte-for-byte after unblock', 45000);
    await pageA.waitForTimeout(2000);
    const inboxMatches = fs.readdirSync(path.join(betaDir, '收件')).filter((n) => n.includes('offline-resume-quicklive'));
    assert.deepEqual(inboxMatches, [resumeName], `no duplicate deliveries, got ${JSON.stringify(inboxMatches)}`);
    await pageA.locator('.sidebar .nav-library', { hasText: '传输中心' }).click();
    await waitUntil(() => pageA.locator('.id-lib-task[data-delivery]').evaluateAll((cards) => cards.some((c) => c.querySelector('[data-state]')?.dataset.state === 'done')),
      Boolean, 'server-side delivery task done in 传输中心');
    await shot(pageA, '06-offline-resumed-delivered');
    assert.ok(attempts.some(a=>a.blocked) && attempts.some(a=>!a.blocked));
    assert.ok(attempts.every(a=>a.tag===destinationTag && a.nonce===attempts[0].nonce),'restore uses the original destination binding and nonce');
    await ctxA.unroute('**/api/library', blockHandler);
    step('persistent journal auto-resume after offline + reload verified');

    console.log(JSON.stringify({
      ok: true, url, shots: shotDir, durationSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
      cases: ['pin-sidebar-open-unpin-remove', 'inbox-set-pickOnly-quick-send-delivered', 'notify-toggle-and-click-parent', 'clipboard-at-alias-isolation-refresh-delete-reload', 'offline-reload-sender-journal-autoresume'],
    }, null, 2));
  } catch (err) {
    console.error('[quick-live FAILED]', err && err.stack || err);
    if (harness.stderr) console.error('[send_live stderr]', harness.stderr.slice(-1500));
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
    await harness.dispose();
  }
}

main();
