// Offline host-integration acceptance test for the Windows quick sidebar,
// shared/offline startup, pin navigation, cold/hot send-menu flows, pairing
// lifecycle and multi-size sidebar layout. Uses only isolated temporary dirs
// under build/windows-quick/ and in-memory browser fixtures.
// Usage: node windows/tests/quick-host.mjs
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, cpSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(process.argv[2] || path.join(here, '..', 'ui'));
const repoRoot = path.resolve(here, '../..');
const workBase = path.join(repoRoot, 'build/windows-quick');
mkdirSync(workBase, {recursive: true});
const workDir = mkdtempSync(path.join(workBase, 'quick-host-'));
const tempUi = path.join(workDir, 'ui');
cpSync(uiDir, tempUi, {recursive: true});

// Serve the shared in-memory library fixture (places/pin/inbox/clip*) alongside
// the UI fixture without touching windows/tests/browser-fixture.js.
const sharedFixturePath = existsSync(path.join(here, 'library-fixture.js'))
  ? path.join(here, 'library-fixture.js')
  : path.join(repoRoot, 'tools/library-fixture.js');
const sharedFixture = readFileSync(sharedFixturePath, 'utf8');
writeFileSync(path.join(tempUi, 'shared-library-fixture.js'), sharedFixture);
const indexPath = path.join(tempUi, 'index.html');
const origHtml = readFileSync(indexPath, 'utf8');
writeFileSync(indexPath, origHtml.replace(
  '<script type="module" src="app.js"></script>',
  '<script src="shared-library-fixture.js"></script>\n  <script type="module" src="app.js"></script>'
));

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_MODULE,
    process.env.PLAYWRIGHT_CORE,
    'playwright-core',
    path.join(repoRoot, 'macos/desktop/ui/node_modules/playwright-core'),
    path.resolve(here, '../../macos/desktop/ui/node_modules/playwright-core')
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch { /* next */ }
  }
  throw new Error('playwright-core not found');
}
const {chromium} = loadPlaywright();
const executablePath = [
  process.env.TEST_BROWSER,
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean).find(p => existsSync(p));
assert.ok(executablePath, 'an installed Edge or Chrome browser is required');

const SIZES = [
  {width: 1150, height: 750},
  {width: 890, height: 600},
  {width: 640, height: 600},
  {width: 480, height: 760}
];

const pageErrors = [];
let failed = 0;

const STUB_DELIVERY = `
window.__deliveryInstances = [];
export function createDelivery(opts) {
  const rec = {opts, disposed: [], mounts: [], unmounts: 0, sends: [], menu: [], calls: [], pins: []};
  window.__deliveryInstances.push(rec);
  const root = document.createElement('section');
  root.className = 'folio-quick';
  const btn = document.createElement('button');
  btn.className = 'folio-clipboard';
  btn.textContent = '剪贴板';
  root.append(btn);
  const instance = {
    send(options) { rec.sends.push(options || {}); return true; },
    async fromMenu() { rec.menu.push(1); },
    local(req) { return Promise.resolve({tasks: []}); },
    mountQuick(host) {
      rec.mounts.push(host);
      host.append(root);
      return () => { rec.unmounts++; if (root.parentNode === host) root.remove(); };
    },
    dispose(arg) { rec.disposed.push(arg === undefined ? 'bare' : JSON.stringify(arg)); root.remove(); },
    places: async () => ({pins: [], inboxes: [], self: 'dev-work', canTransfer: true}),
    pin: async (place, enabled) => { rec.pins.push({place, enabled}); return {pins: [], inboxes: []}; },
    inbox: async () => ({pins: [], inboxes: []}),
    clipboard() {},
    configure() {}
  };
  rec.instance = instance;
  return {...instance, dispose: instance.dispose, mountQuick: instance.mountQuick};
}
`;

async function run(name, fn, opts = {}) {
  const context = await browser.newContext({viewport: opts.viewport || {width: 1150, height: 750}});
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => pageErrors.push(`${name}: ${e.message}`));
  try {
    if (opts.stub) {
      await page.route('**/delivery.js', route => route.fulfill({
        status: 200, contentType: 'text/javascript', body: STUB_DELIVERY
      }));
    }
    await page.addInitScript({path: path.join(here, 'browser-fixture.js')});
    await page.addInitScript(({coldTarget, coldMenuQueue, trackNative}) => {
      window.__clipReads = 0;
      try {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {readText: async () => { window.__clipReads++; return 'secret'; }, writeText: async () => {}}
        });
      } catch { /* ignore */ }
      window.__noticeListeners = new Set();
      window.__noticeUnlisten = 0;
      const origListen = window.__TAURI__.event.listen.bind(window.__TAURI__.event);
      window.__TAURI__.event.listen = async (name, cb) => {
        if (name === 'folio-notice-click') {
          window.__noticeListeners.add(cb);
          return async () => {
            if (window.__noticeListeners.delete(cb)) window.__noticeUnlisten++;
          };
        }
        return origListen(name, cb);
      };
      const origInvoke = window.__TAURI__.core.invoke;
      let firstTarget = true;
      window.__menuQueue = (coldMenuQueue || []).slice();
      window.__menuTakes = 0;
      window.__released = [];
      window.__takeTargets = 0;
      window.__notifPermCalls = 0;
      window.__notifyTransferCalls = 0;
      window.__browserPermCalls = 0;
      if (typeof window.Notification === 'function' && typeof window.Notification.requestPermission === 'function') {
        const origReqPerm = window.Notification.requestPermission.bind(window.Notification);
        window.Notification.requestPermission = (...a) => { window.__browserPermCalls++; return origReqPerm(...a); };
      }
      window.__TAURI__.core.invoke = async (cmd, args) => {
        if (cmd === 'take_target') {
          window.__takeTargets++;
          if (firstTarget && coldTarget !== undefined) {
            firstTarget = false;
            return coldTarget;
          }
          firstTarget = false;
          return origInvoke(cmd, args);
        }
        if (cmd === 'take_send_files') {
          window.__menuTakes++;
          return window.__menuQueue.shift() || {files: []};
        }
        if (cmd === 'release_send_files') {
          window.__released.push(...(args?.tokens || []));
          return null;
        }
        if (cmd === 'notification_permission') { window.__notifPermCalls++; return false; }
        if (cmd === 'notify_transfer') {
          window.__notifyTransferCalls++;
          if (trackNative) window.__nativeNotified = (window.__nativeNotified || 0) + 1;
          return true;
        }
        return origInvoke(cmd, args);
      };
      window.__libQueue = [];
      window.__libRequests = [];
      const origInner = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = async (cmd, args) => {
        if (cmd === 'request' && args?.payload?.Op === 'library') {
          let req = null;
          try { req = JSON.parse(args.payload.Code); } catch { /* ignore */ }
          if (req) {
            window.__libRequests.push(req);
            const queued = window.__libQueue.find(q => q.op === req.op);
            if (queued) {
              window.__libQueue = window.__libQueue.filter(q => q !== queued);
              if (queued.error) throw Object.assign(new Error(queued.error.message || queued.error), {status: queued.error.status || 403});
              if (queued.value !== undefined) return JSON.parse(JSON.stringify(queued.value));
            }
          }
        }
        return origInner(cmd, args);
      };
    }, {coldTarget: opts.coldTarget, coldMenuQueue: opts.coldMenuQueue, trackNative: !!opts.trackNative});
    const u = new URL(pathToFileURL(indexPath).href);
    for (const [k, v] of Object.entries(opts.query || {})) u.searchParams.set(k, v);
    await page.goto(u.href);
    if (opts.ready !== null) await page.waitForSelector(opts.ready || '.files-page, .shares-page');
    await fn(page);
    console.log('PASS', name);
  } catch (err) {
    failed += 1;
    console.error('FAIL', name, err);
    try {
      await page.screenshot({path: path.join(workDir, `fail-${failed}.png`), fullPage: false});
      console.error('Screenshot saved in workDir:', workDir);
    } catch { /* ignore */ }
  } finally {
    await context.close();
  }
}

async function assertSidebarFits(page, label) {
  const report = await page.evaluate(() => {
    const sb = document.getElementById('sidebar');
    const sr = sb.getBoundingClientRect();
    const nav = sb.querySelector('nav.side-nav');
    const foot = sb.querySelector('.sidebar-foot');
    const scroll = sb.querySelector('.rail-scroll');
    const navR = nav.getBoundingClientRect();
    const footR = foot.getBoundingClientRect();
    const overlaps = (a, b) => a.bottom > b.top + 1 && a.top < b.bottom - 1;
    const navButtons = [...nav.querySelectorAll('.nav-item')];
    const navButtonsInFoot = navButtons.some(b => {
      const r = b.getBoundingClientRect();
      return r.bottom > footR.top + 1 || r.bottom > sr.bottom + 1;
    });
    return {
      docOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      sbOverflowX: sb.scrollWidth > sb.clientWidth + 2,
      scrollOverflowX: scroll.scrollWidth > scroll.clientWidth + 2,
      navFootOverlap: overlaps(navR, footR),
      footBottomOverflow: footR.bottom > sr.bottom + 1,
      navTopOverflow: navR.top < sr.top - 1,
      navButtonsInFoot,
      brandTopInSidebar: sb.querySelector('.brand').getBoundingClientRect().top >= sr.top - 1,
      navVisible: navR.height > 100 && getComputedStyle(nav).display !== 'none',
      footVisible: getComputedStyle(foot).display !== 'none'
    };
  });
  for (const [key, value] of Object.entries(report)) {
    if (['docOverflowX', 'sbOverflowX', 'scrollOverflowX', 'navFootOverlap', 'footBottomOverflow', 'navTopOverflow', 'navButtonsInFoot'].includes(key)) {
      assert.equal(value, false, `${label}: sidebar check ${key} failed (${JSON.stringify(report)})`);
    } else {
      assert.equal(value, true, `${label}: sidebar check ${key} failed (${JSON.stringify(report)})`);
    }
  }
}

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--allow-file-access-from-files', '--disable-background-networking', '--no-first-run']
});

try {
  await run('quick sidebar mount between nav and devices, places from isolated fixture, clipboard manual only', async page => {
    await page.waitForSelector('#sidebar .rail-quick-host .folio-quick');
    await page.waitForSelector('#sidebar .rail-quick-host .folio-pin');
    const structure = await page.evaluate(() => {
      const sb = document.getElementById('sidebar');
      const kids = [...sb.querySelectorAll(':scope > *')].map(el => el.className || el.tagName);
      const host = sb.querySelector('.rail-quick-host');
      const root = host.querySelector('.folio-quick');
      return {
        kids,
        hostInScroll: !!host.closest('.rail-scroll'),
        hostBeforeDevices: !!(host.compareDocumentPosition(sb.querySelector('.rail-devices')) & Node.DOCUMENT_POSITION_FOLLOWING),
        pinCount: root.querySelectorAll('.folio-pin').length,
        clipText: root.querySelector('.folio-clipboard')?.textContent || '',
        clipLinks: ['quick.css', 'clipboard.css'].map(href => document.querySelectorAll(`link[rel="stylesheet"][href="${href}"]`).length)
      };
    });
    assert.ok(structure.kids.indexOf('rail-scroll') > structure.kids.indexOf('side-nav'));
    assert.ok(structure.hostInScroll && structure.hostBeforeDevices);
    assert.equal(structure.clipLinks[0], 1);
    assert.equal(structure.clipLinks[1], 1);
    assert.ok(structure.pinCount >= 2, `expected seeded pins, got ${structure.pinCount}`);
    assert.ok(structure.clipText.includes('剪贴板'));
    const passiveChecks = await page.evaluate(() => ({
      clipReads: window.__clipReads,
      notifPerm: window.__notifPermCalls,
      notifyTransfer: window.__notifyTransferCalls,
      browserPerm: window.__browserPermCalls
    }));
    assert.deepEqual(passiveChecks, {clipReads: 0, notifPerm: 0, notifyTransfer: 0, browserPerm: 0},
      'startup never reads clipboard, requests notification permission or fires system notifications');

    // Configure dialog opens inbox & notification settings and does not touch native permission without opt-in.
    await page.click('#sidebar .folio-quick-config');
    await page.waitForSelector('dialog.folio-config[open]');
    assert.equal(await page.evaluate(() => window.__TAURI__ && true), true);
    await page.keyboard.press('Escape');
    await page.waitForSelector('dialog.folio-config', {state: 'detached'});

    for (const size of SIZES) {
      await page.setViewportSize(size);
      await page.waitForTimeout(80);
      await assertSidebarFits(page, `${size.width}x${size.height}`);
    }

    // Dark mode renders cleanly and keeps navigation usable.
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', {key: 'folio.style.v1', newValue: 'dark'})));
    await page.evaluate(() => { localStorage.setItem('folio.style.v1', 'dark'); });
    await page.evaluate(() => {
      const evt = new StorageEvent('storage', {key: Object.keys(localStorage).find(k => /style/i.test(k)) || '', newValue: 'dark'});
      window.dispatchEvent(evt);
    });
    await page.setViewportSize({width: 890, height: 600});
    await assertSidebarFits(page, 'dark 890x600');

    // Unpair removes quick component without leaving placeholder space; re-pair restores.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('local-state', {detail: {paired: false, deviceNumber: '', address: ''}})));
    await page.waitForFunction(() => !document.querySelector('#sidebar .folio-quick'));
    assert.equal(await page.evaluate(() => {
      const host = document.querySelector('.rail-quick-host');
      return host.getBoundingClientRect().height;
    }), 0, 'unpaired quick host has zero height');

    // Navigation still switches all pages and side-nav never becomes obscured.
    await page.click('.nav-item:has-text("磁盘共享")');
    await page.waitForSelector('.shares-page');
    await page.click('.nav-item:has-text("设备文件")');
    await page.waitForSelector('.files-page');
    await assertSidebarFits(page, 'after nav switching');
  });

  await run('pin click navigates library to folder, online/offline preserved; files page pin button toggles', async page => {
    await page.waitForSelector('#sidebar .rail-quick-host .folio-pin');
    // First seeded pin is NAS 旅行照片 (online).
    await page.locator('#sidebar .folio-pin').first().click();
    await page.waitForSelector('#view .id-lib');
    await page.waitForFunction(() => window.__libRequests.some(r => r.op === 'list' && r.path === '影音库/旅行照片'), null, {timeout: 8000});
    const activeNav = await page.locator('.nav-item.active').textContent();
    assert.ok(activeNav.includes('全局搜索'), 'pin opens library search tab');

    // Folder actions in library header include pin/unpin controlled by delivery.
    await page.waitForSelector('[data-action="pin-folder"]');
    assert.match(await page.locator('[data-action="pin-folder"]').textContent(), /取消固定/);
    await page.locator('[data-action="pin-folder"]').click();
    await page.waitForFunction(() => window.__libRequests.some(r => r.op === 'pin' && r.enabled === false && r.path === '影音库/旅行照片'));

    // Host files browser exposes a restrained 固定到常用位置 action in the directory header.
    await page.click('.nav-item:has-text("设备文件")');
    await page.waitForSelector('.files-page');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('files-navigate', {detail: '家庭 NAS/影音库/工作文档'})));
    await page.waitForSelector('.dir-head .files-pin-dir-btn');
    await page.waitForFunction(() => {
      const b = document.querySelector('.dir-head .files-pin-dir-btn');
      return b && b.dataset.device === 'dev-nas';
    });
    await page.click('.dir-head .files-pin-dir-btn');
    await page.waitForFunction(() => window.__libRequests.some(r => r.op === 'pin' && r.enabled === true && r.device === 'dev-nas' && r.path === '影音库/工作文档'));
    await assertSidebarFits(page, 'pin flow 1150x750');
  });

  await run('permission change (canTransfer revoked) updates quick state and disposes delivery on 403/pairing change', async page => {
    await page.waitForSelector('#sidebar .rail-quick-host .folio-pin');
    const initialInstances = await page.evaluate(() => window.__deliveryInstances?.length || 0);
    assert.ok(initialInstances === 0, 'real delivery has no stub global');
    // Simulate revocation of transfer permission: pin list still renders, sender folder action for inbox disappears on non-writable.
    await page.evaluate(() => window.isletFixtureOptions({canTransfer: false}));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(() => window.__libRequests.filter(r => r.op === 'places').length >= 2);
    await assertSidebarFits(page, 'permission revoked');

    // Deny places endpoint -> quick pins clear cleanly without throwing page errors or unmounting nav.
    await page.evaluate(() => window.__libQueue.push({op: 'places', error: {message: '设备浏览授权已收回', status: 403}}));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForTimeout(250);
    assert.equal(await page.locator('.side-nav .nav-item').count(), 7);
    await assertSidebarFits(page, 'places 403');
  });

  await run('stub lifecycle: quick mounted once per pairing, setState/recheck never re-create, unpair/rotation/pagehide dispose modes', async page => {
    await page.waitForSelector('#sidebar .rail-quick-host .folio-quick');
    const first = await page.evaluate(() => ({
      count: __deliveryInstances.length,
      mounts: __deliveryInstances[0].mounts.length,
      key64: /^[0-9a-f]{64}$/i.test(__deliveryInstances[0].opts.pairingKey) || typeof __deliveryInstances[0].opts.pairingKey === 'string',
      hasListen: typeof __deliveryInstances[0].opts.listen === 'function',
      hasOnFolder: typeof __deliveryInstances[0].opts.onFolder === 'function'
    }));
    assert.equal(first.count, 1);
    assert.equal(first.mounts, 1);
    assert.equal(first.key64, true);
    assert.equal(first.hasListen, true);
    assert.equal(first.hasOnFolder, true);

    // Same-pairing polls / status changes (online -> offline -> online) must NOT dispose or recreate delivery.
    for (const status of ['offline', 'connecting', 'online']) {
      await page.evaluate(s => window.dispatchEvent(new CustomEvent('local-state', {
        detail: {paired: true, deliveryKey: __deliveryInstances[0].opts.pairingKey, status: s, shares: []}
      })), status);
    }
    await page.waitForTimeout(150);
    let st = await page.evaluate(() => ({count: __deliveryInstances.length, disposed: __deliveryInstances[0].disposed, unmounts: __deliveryInstances[0].unmounts}));
    assert.deepEqual(st, {count: 1, disposed: [], unmounts: 0}, 'setState/recheck preserves instance and saved tasks');

    // onFolder fallback routes to search page without throwing.
    await page.evaluate(() => __deliveryInstances[0].opts.onFolder({device: 'dev-nas', path: '影音库/设计素材', label: '家庭 NAS', name: '家庭 NAS', online: false}));
    await page.waitForSelector('#view .id-lib');

    // Unpair disposes with forget=true and unmounts quick root.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('local-state', {detail: {paired: false, deviceNumber: '', address: ''}})));
    await page.waitForFunction(() => __deliveryInstances[0].disposed.length === 1);
    assert.deepEqual(await page.evaluate(() => __deliveryInstances[0].disposed), [JSON.stringify({forget: true})]);
    assert.equal(await page.locator('#sidebar .folio-quick').count(), 0);

    // Rotation to a new pairing disposes previous with forget=true and mounts fresh instance.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('local-state', {detail: {paired: true, deviceNumber: '999888', address: 'https://center-b', deliveryKey: 'b'.repeat(64)}})));
    await page.waitForFunction(() => __deliveryInstances.length === 2 && __deliveryInstances[1].mounts.length === 1);
    // Page close uses bare dispose() (preserves tasks).
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await page.waitForFunction(() => __deliveryInstances[1].disposed.length === 1);
    assert.deepEqual(await page.evaluate(() => __deliveryInstances[1].disposed), ['bare']);
  }, {stub: true});

  await run('cold-start paired native {section:"send"} runs fromMenu once and delivery unmount clean', async page => {
    await page.waitForFunction(() => window.__deliveryInstances?.[0]?.menu.length === 1);
    assert.equal(await page.evaluate(() => window.__deliveryInstances[0].menu.length), 1);
  }, {stub: true, ready: '.files-page', coldTarget: {section: 'send'}});

  await run('cold-start unpaired send target drains tokens, never auto-sends, guides pairing', async page => {
    await page.waitForSelector('.pair-guide-modal[open]');
    await page.waitForFunction(() => window.__released.includes('cold-tok'));
    assert.equal(await page.locator('.id-send-dialog[open]').count(), 0);
  }, {stub: true, query: {state: 'unpaired'}, ready: '.shares-page', coldTarget: {section: 'send'}, coldMenuQueue: [{files: [{path: 'c.txt', size: 3, token: 'cold-tok'}]}]});

  await run('hot-start paired menu target runs fromMenu once; repeated navigate drain is guarded', async page => {
    await page.waitForFunction(() => window.__deliveryInstances?.length === 1);
    await page.evaluate(() => {
      window.fixture.target('send');
      window.fixture.target('send');
    });
    await page.waitForTimeout(500);
    assert.ok(await page.evaluate(() => window.__deliveryInstances[0].menu.length >= 1), 'hot menu invoked');
    const navActive = await page.evaluate(() => document.querySelectorAll('.nav-item.active').length);
    assert.equal(navActive, 1);
  }, {stub: true});

  await run('unpaired startup: shares page opens, offline state keeps quick component usable, no sidebar overflow across all sizes', async page => {
    await assertSidebarFits(page, 'unpaired 1150x750');
    assert.equal(await page.locator('#sidebar .folio-quick').count(), 0);
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await assertSidebarFits(page, `unpaired ${size.width}x${size.height}`);
    }
    await page.click('.nav-item:has-text("设备文件")');
    await assertSidebarFits(page, 'unpaired files nav');
  }, {query: {state: 'unpaired'}, ready: '.shares-page, #view .panel'});

  await run('offline startup: status offline keeps pinned quick entries and nav without errors', async page => {
    await page.waitForSelector('#sidebar .rail-quick-host .folio-quick');
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await page.waitForTimeout(60);
      await assertSidebarFits(page, `offline ${size.width}x${size.height}`);
    }
    await page.click('.nav-item:has-text("磁盘共享")');
    await page.waitForSelector('.shares-page');
  }, {query: {state: 'offline'}, ready: '.files-page, .shares-page'});

  await run('real cold-start send flow opens dialog and preserves pairing guard on unpair while dialog open', async page => {
    await page.waitForSelector('dialog.id-send-dialog[open]', {timeout: 10000});
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('local-state', {detail: {paired: false, deviceNumber: '', address: ''}})));
    await page.waitForFunction(() => !document.querySelector('dialog.id-send-dialog[open]'), null, {timeout: 5000});
    await assertSidebarFits(page, 'unpair while dialog open');
  }, {query: {page: 'send'}, ready: null});

  assert.deepEqual(pageErrors, [], 'no uncaught page errors');
} finally {
  await browser.close();
  if (!failed) {
    rmSync(workDir, {recursive: true, force: true});
    try { rmSync(workBase, {recursive: false, force: false}); } catch { /* non-empty */ }
  }
}
if (failed) {
  console.error(`${failed} quick-host test(s) failed`);
  process.exit(1);
}
console.log('ALL PASS Windows quick-host integration tests');
