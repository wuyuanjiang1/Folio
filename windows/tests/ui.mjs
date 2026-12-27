// Headless offline regression for the Windows Tauri mock (tests/browser-fixture.js).
// Usage:
//   node windows/tests/ui.mjs [uiDir]
// Defaults to ../ui next to this script. Uses Edge headless and playwright-core
// from macos/desktop/ui/node_modules (or PLAYWRIGHT_CORE_MODULE).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(process.argv[2] || path.join(here, '..', 'ui'));

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_MODULE,
    'playwright-core',
    path.resolve(here, '../../macos/desktop/ui/node_modules/playwright-core')
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (_) { /* try next */ }
  }
  throw new Error('Cannot locate playwright-core; set PLAYWRIGHT_CORE_MODULE');
}
const { chromium } = loadPlaywright();
const browserPaths = [
  process.env.TEST_BROWSER,
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
].filter(Boolean);
const executablePath = browserPaths.find(p => existsSync(p));

// Copy UI into an isolated temp directory so concurrent edits never disturb the run.
const tempDir = mkdtempSync(path.join(tmpdir(), 'islet-winfxt-ui-'));
cpSync(uiDir, tempDir, { recursive: true });

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--allow-file-access-from-files', '--disable-background-networking', '--no-first-run']
});
const fixturePath = path.join(here, 'browser-fixture.js');
const libraryFixturePath = path.join(here, 'library-fixture.js');
const pageUrl = query => {
  const u = new URL(pathToFileURL(path.join(tempDir, 'index.html')).href);
  for (const [k, v] of Object.entries(query || {})) u.searchParams.set(k, v);
  return u.href;
};

const errors = [];
let page;
function wirePage(p) {
  p.setDefaultTimeout(6000);
  p.on('pageerror', e => errors.push(String(e && e.message || e)));
}

const button = (name) => page.getByRole('button', { name, exact: true });
const navButton = (name) => page.locator('nav.side-nav').getByRole('button', { name, exact: true });
const click = (name) => button(name).click();
const clickNav = (name) => navButton(name).click();
const seen = (text) => page.getByText(text, { exact: true }).filter({ visible: true }).first().waitFor();
const label = (name) => page.getByLabel(name, { exact: true });
const payloads = (op) => page.evaluate(
  key => window.calls.filter(c => c.op === key).map(c => c.args.payload),
  op
);
const cmds = (name) => page.evaluate(n => window.calls.filter(c => c.cmd === n).map(c => c.args), name);
const libraryRequests = async op => (await payloads('library')).map(p => JSON.parse(p.Code)).filter(r => r.op === op);
async function checkWidths() {
  const overflow = await page.evaluate(() => Array.from(document.querySelectorAll(
    '#sidebar, #view, .files-toolbar, .file-table, .file-batch, .id-lib-main, .id-lib-scroll, .id-lib-dialog'
  )).filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2).map(el => el.className || el.id));
  assert.deepEqual(overflow, []);
}

try {
  // 1. Default paired online state: devices, drill-down, search, previews, download.
  page = await browser.newPage({ viewport: { width: 1120, height: 740 } });
  wirePage(page);
  await page.addInitScript({ path: fixturePath });
  await page.goto(pageUrl());
  await seen('家庭 NAS');
  await seen('MacBook Pro');
  await page.getByText(/^工作电脑/).filter({ visible: true }).first().waitFor();
  assert.equal(await page.locator('.status-label').textContent(), '共享中');
  assert.equal(await page.locator('.open-drive').isVisible(), true);
  // Brand identity: Folio 书匣 in title and sidebar, short name Folio.
  assert.equal(await page.title(), 'Folio 书匣');
  assert.equal(await page.locator('.brand-name').textContent(), 'Folio');
  assert.equal(await page.locator('.brand-sub').textContent(), '书匣');
  assert.equal(await page.locator('.brand').getAttribute('title'), 'Folio 书匣');

  const isHarbor = (await page.locator('.id-harbor').count()) > 0;
  if (isHarbor) {
    await seen('影音库');
    await seen('家庭相册');
    await page.getByRole('button', { name: '影音库', exact: true }).first().click();
  } else {
    await page.locator('.device-card', { hasText: '家庭 NAS' }).click();
    await seen('影音库');
    await seen('家庭相册');
    await click('影音库');
  }
  await seen('说明.txt');
  await seen('海岸日落.png');
  await seen('旅行纪录片.mp4');

  const dirSearch = isHarbor ? label('筛选当前目录文件') : label('搜索当前目录');
  await dirSearch.fill('说明');
  assert.equal(await page.locator('.file-table tbody tr').count(), 1);
  await dirSearch.fill('');

  await click('说明.txt');
  await page.locator('dialog pre.preview-text').waitFor();
  assert.match(await page.locator('dialog pre.preview-text').textContent(), /<示例标签>/);
  await page.keyboard.press('Escape');
  await page.locator('dialog').waitFor({ state: 'detached' });

  await click('预览 海岸日落.png');
  await page.waitForFunction(() => {
    const img = document.querySelector('dialog img.preview-image');
    return img && img.complete && img.naturalWidth > 0;
  });
  await page.locator('dialog .dialog-foot').getByRole('button', { name: '关闭', exact: true }).click();
  await page.locator('dialog').waitFor({ state: 'detached' });

  await click('另存为 旅行纪录片.mp4');
  await page.locator('#downloads:not([hidden])').waitFor();
  await page.locator('.dl-state[data-state="working"]').waitFor();
  const dlId = await page.evaluate(() => window.fixture.download().ID);
  await clickNav('磁盘共享');
  await page.locator('.dl-state[data-state="working"]').waitFor();
  await page.locator('.dl-cancel').click();
  await page.getByRole('button', { name: '取消下载', exact: true }).click();
  await page.locator('.dl-state[data-state="canceled"]').waitFor();
  const cancels = await page.evaluate(
    id => window.calls.filter(c => c.op === 'fileCancel' && c.args.payload.Job === id),
    dlId
  );
  assert.equal(cancels.length, 1);
  await page.locator('.dl-close').click();
  await page.locator('#downloads').waitFor({ state: 'hidden' });
  const dones = await page.evaluate(
    id => window.calls.filter(c => c.op === 'fileDone' && c.args.payload.Job === id),
    dlId
  );
  assert.equal(dones.length, 1);
  console.log('PASS browse, search, text/image previews, cross-page download, cancel, close');

  // 2. Shares: pause/resume, write confirm, folder picker, apply retention.
  await clickNav('磁盘共享');
  await seen('共享资料');
  await label('共享资料 访问权限').selectOption('write');
  await click('应用更改');
  await button('允许写入').waitFor();
  await click('取消');
  assert.equal((await payloads('apply')).length, 0);

  await click('应用更改');
  await click('允许写入');
  await page.locator('.shares-footer').getByText(/已共享 1 项/).waitFor();
  const applied = (await payloads('apply'))[0];
  assert.equal(applied.Shares[0].Write, true);
  assert.equal(applied.ConfirmSystemWrite, false);
  assert.equal(Object.prototype.hasOwnProperty.call(applied, 'Destination'), false);

  await click('暂停');
  await seen('共享已暂停');
  await page.getByRole('button', { name: '恢复', exact: true }).waitFor();
  await page.getByRole('button', { name: '恢复', exact: true }).click();
  await page.getByRole('button', { name: '暂停', exact: true }).waitFor();

  await click('添加文件夹');
  await label('启用 旅行照片').waitFor();
  assert.equal(await label('启用 旅行照片').isChecked(), false);
  await page.evaluate(() => window.fixture.target('shares', 'D:\\资料\\设计'));
  await label('启用 设计').waitFor();
  console.log('PASS share permissions confirm, pause/resume, picker and navigation target');

  // 3. Settings: drive letter, enable toggle, preferences, WinFsp repo offline handling.
  await clickNav('设置');
  await seen('已挂载');
  assert.equal(await label('启用设备盘').isChecked(), true);
  await label('挂载盘符').selectOption('R');
  await page.waitForFunction(() => document.querySelector('[aria-label="挂载盘符"]').value === 'R');
  await page.locator('.status-value').filter({ hasText: /^R:$/ }).waitFor();
  await page.locator('.open-drive[data-drive="R"]').waitFor();
  await click('打开设备盘');
  await page.waitForFunction(() => window.fixture.lastOpenedExplorer() === 'R:\\');

  await label('登录时自动启动').click({ force: true });
  await page.waitForFunction(() => window.calls.some(c => c.cmd === 'preference' && c.args.key === 'startup' && c.args.enabled));
  await label('文件夹右键菜单').click({ force: true });
  await page.waitForFunction(() => window.calls.some(c => c.cmd === 'preference' && c.args.key === 'menu' && c.args.enabled));

  await label('启用设备盘').click({ force: true });
  await page.locator('.pill').filter({ hasText: '已关闭' }).waitFor();
  await label('启用设备盘').click({ force: true });
  await seen('已挂载');
  await page.getByText('WinFsp 仓库 ↗', { exact: true }).click();
  await page.waitForFunction(() => window.fixture.openedExternalRequests.length === 1);
  console.log('PASS drive settings, mount open, autostart/context-menu prefs, offline repo click');

  // 4. States: unpaired (pairOnly flow), denied (grant), empty, offline, failed, error, nowinfsp.
  await page.goto(pageUrl({ state: 'unpaired', page: 'files' }));
  await seen('尚未配对设备');
  await click(isHarbor ? '前往磁盘共享' : '前往配对');
  await seen('一次性配对码');
  await label('一次性配对码').fill('demo-center.example.test:16213|' + 'a'.repeat(43) + '|' + 'b'.repeat(32));
  await click('仅配对');
  await seen('已配对');
  await page.locator('.shares-unpaired').waitFor({ state: 'hidden' });
  assert.equal((await payloads('pairOnly')).length, 1);
  assert.equal((await payloads('apply')).length, 0);
  await clickNav('设备文件');
  if (isHarbor) {
    await page.locator('.toast').filter({ hasText: '授权' }).first().waitFor();
    await page.evaluate(() => window.fixture.grant());
    await page.getByRole('button', { name: '刷新设备与共享位置', exact: true }).click();
  } else {
    await seen('读取失败');
    await page.evaluate(() => window.fixture.grant());
    await click('重试');
  }
  await seen('家庭 NAS');
  console.log('PASS unpaired -> pairOnly -> denied -> grant -> browse');

  await page.goto(pageUrl({ state: 'denied' }));
  if (!isHarbor) await seen('读取失败');
  else await page.locator('.toast').filter({ hasText: '授权' }).first().waitFor();
  await seen('请在书匣网页为本机开启“客户端浏览授权”，然后刷新。');
  await clickNav('设置');
  await seen('未授权');
  await page.evaluate(() => window.fixture.grant());
  await click('重新连接');
  await seen('已挂载');
  await clickNav('设备文件');
  if (!isHarbor) await seen('家庭 NAS');
  else await page.locator('.id-harbor, .file-table').first().waitFor();
  console.log('PASS denied browse and WinFsp mount grant/retry flow');

  await page.goto(pageUrl({ state: 'empty' }));
  await seen(isHarbor ? '暂无在线设备' : '没有可显示的设备');
  await page.goto(pageUrl({ state: 'offline' }));
  await seen('未连接');
  if (!isHarbor) await seen('读取失败');
  await page.goto(pageUrl({ state: 'failed' }));
  await seen('连接失败');
  if (!isHarbor) await seen('读取失败');
  await page.goto(pageUrl({ state: 'error' }));
  await page.locator('.worker-bar:not([hidden])').waitFor();
  await page.evaluate(() => window.fixture.recover());
  await clickNav('设备文件');
  if (isHarbor) {
    await page.getByRole('button', { name: '刷新设备与共享位置', exact: true }).click({ timeout: 2500 }).catch(() => {});
  }
  await seen('家庭 NAS');
  await page.goto(pageUrl({ state: 'nowinfsp' }));
  await clickNav('设置');
  await seen('此版本未包含设备盘。可在「设备文件」中浏览和下载文件。');
  assert.equal(await page.getByRole('button', { name: '退出 Folio', exact: true }).isVisible(), true);
  await page.getByText('Folio 书匣 · Windows 版  1.5.0', { exact: true }).waitFor();
  assert.equal(await page.locator('.settings-section').first().isVisible(), false);
  assert.equal(await page.locator('.open-drive-wrap').isHidden(), true);
  console.log('PASS empty, offline, failed, error/worker recovery, nowinfsp states');

  // 5. Direct navigation options: ?page=shares&folder=...
  await page.goto(pageUrl({ page: 'shares', folder: 'D:\\候选目录\\摄影原片' }));
  await seen('摄影原片');
  assert.equal((await payloads('offer')).at(-1).Path, 'D:\\候选目录\\摄影原片');

  // 6. Exercise the live browser and the index through the real IPC adapters.
  await page.addInitScript({ path: libraryFixturePath });
  await page.setViewportSize({ width: 890, height: 600 });
  await page.goto(pageUrl());
  await click('切换外观');
  await click('深色');
  await page.locator('html[data-theme="dark"]').waitFor();
  await click('影音库');
  await button('取消收藏 说明.txt').waitFor();
  await click('收藏 海岸日落.png');
  await button('取消收藏 海岸日落.png').waitFor();
  assert.deepEqual((await libraryRequests('star')).at(-1), {
    op: 'star', device: 'dev-nas', path: '影音库/海岸日落.png', enabled: true
  });
  await click('工作文档');
  await page.locator('.crumb[aria-current="page"]').filter({ hasText: '工作文档' }).waitFor();
  await label('全选当前列表').waitFor();
  await click('返回');
  await button('取消收藏 海岸日落.png').waitFor();
  const visits = await libraryRequests('visit');
  assert.ok(visits.some(r => r.device === 'dev-nas' && r.path === '影音库/工作文档'));

  await label('筛选当前目录文件').fill('旅行');
  await label('全选当前列表').check();
  await seen('已选 2 项');
  await checkWidths();
  await page.evaluate(() => window.fixture.cancelNextPick());
  await click('批量下载');
  await page.locator('.file-batch button.primary:enabled').waitFor();
  assert.equal(await label('全选当前列表').isChecked(), true);
  await click('批量下载');
  await seen('已添加 2 项下载');
  assert.equal(await label('全选当前列表').isChecked(), false);
  const queued = (await cmds('queue_downloads')).at(-1);
  assert.deepEqual(Object.keys(queued), ['items']);
  assert.deepEqual(queued.items.map(i => [i.path, i.dir]), [
    ['家庭 NAS/影音库/旅行照片', true], ['家庭 NAS/影音库/旅行纪录片.mp4', false]
  ]);
  await click('下载文件夹 旅行照片');
  await seen('已添加 1 项下载');
  assert.deepEqual((await cmds('queue_downloads')).at(-1).items, [queued.items[0]]);
  await label('筛选当前目录文件').fill('');
  await page.evaluate(() => window.fixture.transferGrant(false));
  await click('跨设备复制 说明.txt');
  await page.locator('.toast').filter({ hasText: '单独开启' }).first().waitFor();
  assert.equal((await libraryRequests('copy')).length, 0);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  console.log('PASS stars, visits, filtered select-all, canceled picker, batch and folder downloads, separate copy grant');

  // 7. Resolve a writable destination and submit stable refs only. The native
  // and center task controls must remain on their respective channels.
  await page.evaluate(() => window.fixture.transferGrant());
  await label('选择 说明.txt').check();
  await label('选择 旅行照片').check();
  await click('跨设备复制');
  await label('目标设备').selectOption({ label: 'MacBook Pro' });
  await page.locator('[data-picker-path="Macintosh HD"] [data-action="pick-folder"]').click();
  await checkWidths();
  await click('确认复制');
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  const copied = (await libraryRequests('copy')).at(-1);
  assert.equal(copied.to, 'dev-macbook');
  assert.equal(copied.target, 'Macintosh HD');
  assert.deepEqual(copied.items, [
    { device: 'dev-nas', path: '影音库/说明.txt' }, { device: 'dev-nas', path: '影音库/旅行照片' }
  ]);
  await clickNav('我的收藏');
  await page.locator('.id-lib-row').filter({ hasText: '海岸日落.png' }).first().waitFor();
  await clickNav('传输中心');
  const pausedLocal = page.locator('.id-lib-task.state-paused').filter({ hasText: '本机下载' }).first();
  await pausedLocal.getByRole('button', { name: '继续' }).click();
  const local = (await payloads('localTasks')).map(p => JSON.parse(p.Code));
  assert.ok(local.some(r => r.op === 'control' && r.action === 'resume'));
  assert.ok(local.every(r => ['tasks', 'control'].includes(r.op)));
  assert.equal((await libraryRequests('control')).length, 0);
  await checkWidths();
  console.log('PASS copy destination, canonical refs, saved entries, local and center task separation');

  // 8. Keep local filtering, Enter to search globally, preview without losing
  // results, and reveal by navigating to the exact SFTP parent.
  await clickNav('设备文件');
  await click('设备首页');
  await page.locator('.id-harbor').waitFor();
  await click('切换外观');
  await click('浅色');
  await page.locator('html[data-theme="light"]').waitFor();
  const homeSearch = label('搜索设备或共享位置');
  await homeSearch.fill('影音库');
  await page.locator('.id-harbor .id-place').first().waitFor();
  assert.equal(await page.locator('.id-harbor .id-place').count(), 1);
  await homeSearch.fill('说明.txt');
  await homeSearch.press('Enter');
  const source = page.locator('[data-entry-key^="dev-nas"][data-entry-key$="影音库/说明.txt"]');
  await source.locator('.id-lib-name-btn').click();
  await page.locator('dialog pre.preview-text').waitFor();
  assert.equal((await payloads('filePreview')).at(-1).Path, '家庭 NAS/影音库/说明.txt');
  await page.keyboard.press('Escape');
  await page.locator('dialog').waitFor({ state: 'detached' });
  assert.equal((await libraryRequests('search')).at(-1).q, '说明.txt');
  assert.equal(await navButton('全局搜索').getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('[data-entry-key^="dev-offline"] [data-action="download-one"]').first().isDisabled(), true);
  await checkWidths();
  await source.locator('[data-action="download-one"]').click();
  assert.deepEqual((await cmds('queue_downloads')).at(-1), { items: [{
    path: '家庭 NAS/影音库/说明.txt', dir: false, size: 106, modified: Date.parse('2026-12-21T08:30:00Z') / 1000
  }] });
  await source.locator('[data-action="reveal"]').click();
  await page.locator('.file-row.is-revealed .file-name[title="说明.txt"]:focus').waitFor();
  assert.equal(await page.locator('.crumb[aria-current="page"]').textContent(), '影音库');
  await clickNav('最近访问');
  await source.waitFor();
  assert.equal(await navButton('最近访问').getAttribute('aria-current'), 'page');
  console.log('PASS Enter search, online preview, offline guard, download metadata, location focus, recent access');

  // 9. Selecting all matching rows includes pages that haven't been painted.
  // Keep the 100-item limit explicit and never enqueue hidden selections.
  await page.goto(pageUrl({ state: 'large' }));
  await click('影音库');
  await label('全选当前列表').waitFor();
  await label('筛选当前目录文件').fill('批量样例');
  await label('全选当前列表').check();
  await seen('已选 205 项，每次最多 100 项');
  assert.equal(await button('批量下载').isDisabled(), true);
  assert.equal(await button('跨设备复制').isDisabled(), true);
  await checkWidths();
  await click('仅选前 100 项');
  assert.equal(await page.locator('.file-table tbody input:checked').count(), 100);
  await click('加载更多（剩余 5 项）');
  await page.keyboard.press('Control+a');
  assert.equal(await page.locator('.file-table tbody input:checked').count(), 205);
  await label('筛选当前目录文件').fill('说明.txt');
  assert.equal(await label('选择 说明.txt').isChecked(), false);
  assert.equal((await cmds('queue_downloads')).length, 0);
  console.log('PASS large filtered folder, pagination and 100-item batch guard');

  assert.deepEqual(errors, []);
  console.log('ALL PASS Windows browser-fixture offline regression');
} finally {
  await browser.close();
  rmSync(tempDir, { recursive: true, force: true });
}
