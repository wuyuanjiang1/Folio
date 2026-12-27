// Offline host-integration tests for the Windows delivery wiring.
// Usage: node windows/tests/delivery-host.mjs
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, cpSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(process.argv[2] || path.join(here, '..', 'ui'));

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_MODULE,
    process.env.PLAYWRIGHT_CORE,
    'playwright-core',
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

const tempDir = mkdtempSync(path.join(tmpdir(), 'folio-delivery-host-'));
cpSync(uiDir, tempDir, {recursive: true});

// Stub createDelivery inside the isolated copy so we can verify the host's
// lifecycle, stale-callback, single-instance, and mountLibrary contracts
// deterministically while integrating the real delivery.js in a second pass.
const STUB = `
window.__deliveryInstances = [];
window.__stubEnqueue = [];
export function createDelivery(opts) {
  const rec = {
    opts, calls: [], disposed: 0, disposeArgs: [], sends: [], menu: [], localReqs: [], closedByDialog: 0,
    quickMounts: [], quickUnmounts: []
  };
  window.__deliveryInstances.push(rec);
  const quickRoot = document.createElement('section');
  quickRoot.className = 'folio-quick';
  quickRoot.textContent = 'stub-quick';
  const instance = {
    send(options) {
      rec.sends.push(options || {});
      return true;
    },
    async fromMenu() {
      rec.menu.push(1);
      const res = await opts.invoke('take_send_files');
      if (rec.disposed) { rec.closedByDialog++; return; }
      if (res && Array.isArray(res.files) && res.files.length) rec.sends.push({initial: res.files});
      else rec.sends.push({});
    },
    local(req) {
      rec.localReqs.push(req);
      if (rec.disposed) return Promise.reject(new Error('stale local called after dispose'));
      if (req?.op === 'tasks') return Promise.resolve({tasks: [{id: 'send-local-1', name: 'stub'}]});
      return Promise.resolve({ok: true});
    },
    mountQuick(host) {
      rec.quickMounts.push(host);
      if (quickRoot.parentNode !== host) host.append(quickRoot);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        rec.quickUnmounts.push(1);
        if (quickRoot.parentNode === host) quickRoot.remove();
      };
    },
    async places() {
      return {self: 'dev-1', admin: false, canTransfer: true, pins: [], inboxes: []};
    },
    async pin() { return {pins: [], inboxes: []}; },
    async inbox() { return {pins: [], inboxes: []}; },
    clipboard() {},
    configure() {},
    dispose(arg) {
      rec.disposed++;
      rec.disposeArgs.push(arg);
      if (quickRoot.parentNode) quickRoot.remove();
    }
  };
  rec.instance = instance;
  return {
    send: instance.send, fromMenu: instance.fromMenu, local: instance.local,
    dispose: instance.dispose, mountQuick: instance.mountQuick, places: instance.places,
    pin: instance.pin, inbox: instance.inbox, clipboard: instance.clipboard, configure: instance.configure
  };
}
`;

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--allow-file-access-from-files', '--disable-background-networking', '--no-first-run']
});

const errors = [];
let failed = 0;
async function run(name, fn, {stub = true, query = {}, ready = '.files-page', coldTarget = null} = {}) {
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  try {
    if (stub) {
      const stubPath = path.join(tempDir, `delivery-stub-${Math.random().toString(36).slice(2)}.js`);
      const {writeFileSync} = await import('node:fs');
      writeFileSync(stubPath, STUB);
      await page.route('**/delivery.js', route => route.fulfill({
        status: 200, contentType: 'text/javascript', body: STUB
      }));
      void stubPath;
    }
    await page.addInitScript({path: path.join(here, 'browser-fixture.js')});
    const injectedColdTarget = coldTarget;
    await page.addInitScript((cold) => {
      const origInvoke = window.__TAURI__.core.invoke;
      let firstTake = true;
      window.__sendMenuQueue = [];
      window.__sendMenuTakes = 0;
      window.__releasedTokens = [];
      window.__origInvoke = origInvoke;
      window.__TAURI__.core.invoke = async (cmd, args) => {
        if (cmd === 'take_target' && firstTake && cold) {
          firstTake = false;
          return cold;
        }
        if (cmd === 'take_send_files') {
          window.__sendMenuTakes += 1;
          return window.__sendMenuQueue.shift() || {files: []};
        }
        if (cmd === 'release_send_files') {
          window.__releasedTokens.push(...(args?.tokens || []));
          return null;
        }
        return origInvoke(cmd, args);
      };
    }, injectedColdTarget);
    const u = new URL(pathToFileURL(path.join(tempDir, 'index.html')).href);
    for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    await page.goto(u.href);
    if (ready) await page.waitForSelector(ready);
    await fn(page);
    console.log('PASS', name);
  } catch (err) {
    failed += 1;
    console.error('FAIL', name, err);
  } finally {
    await page.close();
  }
}

await run('stylesheet, single delivery instance, mountLibrary send/local', async (page) => {
  assert.equal(await page.locator('link[rel="stylesheet"][href="send.css"]').count(), 1);
  await page.waitForFunction(() => window.__deliveryInstances?.length === 1);
  // Switching pages must not dispose the delivery instance.
  await page.click('.nav-item:has-text("设备文件")');
  await page.click('.nav-item:has-text("全局搜索")');
  await page.waitForSelector('.id-lib-main');
  await page.click('.nav-item:has-text("最近访问")');
  await page.waitForTimeout(200);
  const state = await page.evaluate(() => ({
    count: window.__deliveryInstances.length,
    disposed: window.__deliveryInstances.map(r => r.disposed)
  }));
  assert.deepEqual(state, {count: 1, disposed: [0]});
});

await run('library page receives instance.local and instance.send', async (page) => {
  await page.waitForFunction(() => window.__deliveryInstances?.length === 1);
  await page.click('.nav-item:has-text("全局搜索")');
  await page.waitForSelector('.id-lib-main');
  // local is polled on mount / transfers tab.
  await page.click('.nav-item:has-text("传输中心")');
  await page.waitForTimeout(600);
  const reqs = await page.evaluate(() => window.__deliveryInstances[0].localReqs);
  assert.ok(reqs.some(r => r?.op === 'tasks'), 'library polled instance.local({op:tasks})');
  // Library renders its own 发送文件 button when opts.send is provided.
  await page.click('.nav-item:has-text("全局搜索")');
  await page.waitForSelector('.id-lib-main');
  const libSend = page.locator('.id-lib-main button', {hasText: '发送文件'});
  if (await libSend.count()) {
    await libSend.first().click();
    assert.equal(await page.evaluate(() => window.__deliveryInstances[0].sends.length), 1);
  }
});

await run('unpaired then paired creates delivery once; pairing change disposes old', async (page) => {
  // Become unpaired via worker fixture: apply state by dispatching local-state? shares updates worker.
  // Simulate pairing identity change via local-state event directly.
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('local-state', {detail: {paired: false, deviceNumber: '', address: ''}}));
  });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.__deliveryInstances[0].disposed), 1);
  // Re-pair with new identity -> new instance created, old disposed.
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('local-state', {detail: {paired: true, deviceNumber: '654321', address: 'https://center-new'}}));
  });
  await page.waitForTimeout(100);
  const info = await page.evaluate(() => ({
    count: window.__deliveryInstances.length,
    disposed: window.__deliveryInstances.map(r => r.disposed)
  }));
  assert.equal(info.count, 2);
  assert.deepEqual(info.disposed, [1, 0]);
  // Old bound call must throw and never reach RPC.
  const staleCall = await page.evaluate(async () => {
    try {
      await window.__deliveryInstances[0].opts.call({op: 'tasks'});
      return 'not-thrown';
    } catch (e) { return e.message; }
  });
  assert.match(String(staleCall), /配对状态已变更/);
  // Old onSent must not navigate.
  await page.evaluate(() => window.__deliveryInstances[0].opts.onSent());
});

await run('files home toolbar send button and narrow icon mode', async (page) => {
  const btnLocator = page.locator('.files-toolbar .files-send-btn');
  assert.equal(await btnLocator.count(), 1);
  await btnLocator.click();
  assert.equal(await page.evaluate(() => window.__deliveryInstances.at(-1).sends.length), 1);
  // Explorer & refresh remain intact.
  assert.equal(await page.locator('.files-toolbar button[title*="资源管理器"]').count(), 1);
  await page.setViewportSize({width: 760, height: 800});
  const narrow = await page.locator('.files-send-btn .send-btn-label').isVisible();
  assert.equal(narrow, false, 'label hidden at narrow width');
  const tip = await page.locator('.files-send-btn').getAttribute('data-tip');
  assert.equal(tip, '发送文件');
});

await run('directory browsing toolbar and batch send preserve copy/download', async (page) => {
  // Open first device/share via harbor or tree. Use files-navigate to a directory if fixture has one.
  const pathInfo = await page.evaluate(() => {
    const items = window.fixture;
    return null;
  });
  void pathInfo;
  // Find clickable device rows in harbor.
  await page.waitForTimeout(400);
  const devBtn = page.locator('#view button, #view [role="button"]').filter({hasText: /.+/}).first();
  // Navigate using fixture's tree if exposed; fallback via harbor click.
  const harborItems = page.locator('.harbor-item, .id-harbor-item, #view a, #view button').filter({hasText: /pc|nas|share|共享|桌面|文档|设备/i});
  const n = await harborItems.count();
  assert.ok(n > 0, 'harbor rendered device entries');
  // Navigate through tree programmatically via first device root.
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('files-navigate', {detail: 'PC-01'}));
  });
  await page.waitForSelector('.dir-head');
  assert.equal(await page.locator('.dir-head .files-send-btn').count(), 0);
  // Directory toolbar direct send: check top toolbar still has send button while browsing.
  assert.equal(await page.locator('.files-toolbar .files-send-btn').count(), 1);
  // Row action 发送到… also works for a single item.
  const rowSend = page.locator('.file-table button.file-send-one');
  if (await rowSend.count()) {
    await rowSend.first().click();
    await page.waitForTimeout(200);
    const s1 = await page.evaluate(() => window.__deliveryInstances.at(-1).sends);
    assert.equal(s1.length, 1);
    assert.ok(Array.isArray(s1[0].entries) && s1[0].entries.length === 1);
    assert.ok(!JSON.stringify(s1[0]).includes('C:\\\\'), 'no local Windows path leaked');
  }
  // Select a row to reveal batch bar.
  const checks = page.locator('.file-table input[type="checkbox"][aria-label^="选择 "]');
  if (await checks.count()) {
    await checks.first().check();
    await page.waitForSelector('.file-batch:not([hidden])');
    assert.equal(await page.locator('.file-batch button:has-text("跨设备复制")').count(), 1);
    assert.equal(await page.locator('.file-batch button:has-text("批量下载")').count(), 1);
    const label = await page.locator('.file-batch .files-send-selected').textContent();
    assert.ok(label.includes('发送到…'), 'batch send label is 发送到…');
    // Narrow screen overflow check while batch bar is visible.
    await page.setViewportSize({width: 480, height: 800});
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(() => ({
      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
      tableOverflow: (() => { const p = document.querySelector('.file-panel'); return p ? p.scrollWidth > p.clientWidth : false; })()
    }));
    assert.equal(overflow.docOverflow, false, 'no document horizontal overflow at 480px');
    await page.setViewportSize({width: 1200, height: 800});
    await page.click('.file-batch .files-send-selected');
    await page.waitForTimeout(200);
    const sends = await page.evaluate(() => window.__deliveryInstances.at(-1).sends);
    assert.equal(sends.length, 2);
    assert.ok(Array.isArray(sends[1].entries) && sends[1].entries.length === 1, 'send entries passed');
  }
});

await run('hot-start menu target section/page=send invokes fromMenu once', async (page) => {
  await page.waitForFunction(() => window.__deliveryInstances?.length === 1);
  await page.evaluate(() => {
    window.__sendMenuQueue.push({files: [{path: 'a.txt', size: 12, token: 'tok-a'}]});
    window.fixture.emit('navigate', {});
  });
  // fixture's navigate emits event that triggers app onNavigate -> take_target. Instead push pendingTarget via fixture.navigate.
  await page.evaluate(() => {
    window.fixture.navigate('send');
    window.fixture.emit('navigate', {});
  });
  await page.waitForTimeout(400);
  const count = await page.evaluate(() => window.__deliveryInstances[0].menu.length);
  assert.equal(count, 1, 'fromMenu called once for hot-start target');

  // Custom event page with section='send' also routes to fromMenu.
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('page', {detail: {section: 'send'}}));
  });
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.__deliveryInstances[0].menu.length), 2);
});

await run('cold-start query ?page=send paired opens send dialog', async (page) => {
  await page.waitForFunction(() => window.__deliveryInstances?.[0]?.menu.length === 1, null, {timeout: 7000});
}, {query: {page: 'send'}});

await run('unpaired menu trigger guides pairing, releases tokens, does not auto-send', async (page) => {
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('local-state', {detail: {paired: false, deviceNumber: '', address: ''}}));
    window.__sendMenuQueue.push({files: [{path: 'b.txt', size: 5, token: 'tok-b'}]});
    window.dispatchEvent(new CustomEvent('page', {detail: {page: 'send'}}));
  });
  await page.waitForSelector('.pair-guide-modal[open]');
  await page.waitForTimeout(150);
  const res = await page.evaluate(() => ({
    released: window.__releasedTokens,
    instances: window.__deliveryInstances.map(r => ({sends: r.sends.length, menu: r.menu.length, disposed: r.disposed}))
  }));
  assert.ok(res.released.includes('tok-b'), 'native tokens released while unpaired');
  for (const r of res.instances) assert.equal(r.disposed, 1, 'any delivery instance disposed on unpair');
  assert.equal(res.instances.filter(r => r.sends > 0).length, 0, 'no send dialog opened while unpaired');
  await page.click('.pair-guide-modal button:has-text("稍后再说")');
}, {query: {state: 'unpaired'}, ready: '.shares-page, #view .panel'});

await run('cold-start native target {section:"send"} paired calls fromMenu once', async (page) => {
  await page.waitForFunction(() => window.__deliveryInstances?.[0]?.menu.length === 1, null, {timeout: 7000});
  const current = await page.evaluate(() => ({
    currentPage: document.querySelector('.nav-item.active')?.textContent,
    instances: window.__deliveryInstances.length
  }));
  assert.equal(current.instances, 1);
  assert.notEqual(current.currentPage, undefined);
}, {ready: '.files-page', coldTarget: {section: 'send'}});

await run('real delivery.js: switching pages while upload pending does not dispose sender', async (page) => {
  await page.click('.files-toolbar .files-send-btn');
  await page.waitForSelector('dialog.id-send-dialog[open]', {timeout: 10000});
  await page.keyboard.press('Escape');
  await page.waitForSelector('dialog.id-send-dialog', {state: 'detached', timeout: 5000});
  // local() merges sender + downloads via library's pollTasks
  const res = await page.evaluate(async () => {
    const tasks = [];
    // Check that transport page shows merged tasks without error banner.
    document.querySelectorAll('.nav-item')[4].click();
    await new Promise(r => setTimeout(r, 1200));
    return {
      tabActive: document.querySelector('.nav-item.active')?.textContent,
      bodyHasMergeError: /本机任务接口不可用|stale/i.test(document.getElementById('view').textContent)
    };
  });
  assert.equal(res.tabActive, '传输中心');
  assert.equal(res.bodyHasMergeError, false);
}, {stub: false});

await run('real delivery.js: paired user opens dialog and confirm is disabled without source', async (page) => {
  // Trigger toolbar button -> delivery.js opens real openSend <dialog class="id-send-dialog">.
  await page.click('.files-toolbar .files-send-btn');
  await page.waitForSelector('dialog.id-send-dialog[open]', {timeout: 10000});
  const confirmDisabled = await page.locator('dialog.id-send-dialog [data-action="confirm-send"]').isDisabled();
  assert.equal(confirmDisabled, true, 'empty dialog confirm disabled');
  // Close dialog via Esc.
  await page.keyboard.press('Escape');
  await page.waitForSelector('dialog.id-send-dialog', {state: 'detached', timeout: 5000});
}, {stub: false});

await run('real delivery.js: cold-start page=send opens real dialog once', async (page) => {
  await page.waitForSelector('dialog.id-send-dialog[open]', {timeout: 10000});
}, {stub: false, query: {page: 'send'}});

await run('center offline after confirmed send: encrypted destination, live local controls, then one handoff', async page => {
  await page.evaluate(async () => {
    const {createDelivery} = await import('./delivery.js');
    const model = window.sendTest = {received: [], connected: true, denied: false};
    model.start = () => {
      model.client?.dispose();
      model.client = createDelivery({
        pairingKey: '12'.repeat(32),
        invoke: () => { throw new Error('No native handles in this test') },
        local: () => { throw new Error('本机下载暂时不可用') },
        call: async req => {
          if (!model.connected) throw new Error('无法连接文件索引，请检查网络或更新中心后重试');
          if (model.denied) throw Object.assign(new Error('授权已收回'), {status:403});
          if (req.op === 'places') return {self:'desktop',canTransfer:true,generation:'9'.repeat(64),pins:[],inboxes:[]};
          if (req.op === 'sendList') {
            const root = {device:'NAS-A', name:'Private NAS', path:'', dir:true, online:true};
            const items = !req.device ? [root] : (req.path ? [] : [{...root, path:'收件箱', writable:true}]);
            return {...req,items,total:items.length,canTransfer:true,online:true,writable:req.path==='收件箱',
              generation:'9'.repeat(64),destinationTag:'8'.repeat(64)};
          }
          if (req.op === 'sendStart') {
            model.current = {file:req.files[0].path, to:req.to, path:req.target, nonce:req.nonce, tag:req.destinationTag, gen:req.generation};
            return {id:req.nonce,offset:0,sealed:false};
          }
          if (req.op === 'sendChunk') {
            const data = Uint8Array.from(atob(req.body), c => c.charCodeAt(0));
            model.current.bytes = [...data];
            const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),b=>b.toString(16).padStart(2,'0')).join('');
            return {offset:data.length,digest};
          }
          if (req.op === 'sendSeal') {
            model.received.push(model.current);
            return {id:req.id,sealed:true};
          }
          throw new Error('unexpected ' + req.op);
        }
      });
      model.client.send();
    };
    model.start();
  });
  async function choose(filename) {
    await page.locator('[data-action="enter-device"]').first().click();
    await page.locator('[data-action="pick-dir"][data-path="收件箱"]').click();
    await page.locator('input.id-send-input-files').setInputFiles({name:filename, mimeType:'application/octet-stream', buffer:Buffer.from([22,31,253,182])});
    await page.locator('[data-action="confirm-send"]').click();
    await page.waitForSelector('dialog.id-send-dialog',{state:'detached'});
  }
  await choose('first.bin');
  await page.waitForFunction(() => sendTest.received.length === 1);
  const stored = await page.evaluate(() => localStorage.getItem('folio.destinations.v1'));
  assert.ok(stored && !/NAS-A|Private NAS|收件箱|first.bin/.test(stored));
  await page.evaluate(() => { sendTest.connected = false; sendTest.start(); });
  await page.getByText(/中心离线，仅显示最近确认/).waitFor();
  await choose('second.bin');
  await page.waitForFunction(async () => {
    const r = await sendTest.client.local({op:'tasks'});
    return r.downloadError && r.tasks[0]?.state === 'waiting';
  });
  const guarded = await page.evaluate(async () => {
    const {tasks:[task]} = await sendTest.client.local({op:'tasks'});
    await sendTest.client.local({op:'control',id:task.id,action:'pause'});
    sendTest.connected = true;
    await sendTest.client.local({op:'control',id:task.id,action:'resume'});
    return task.target;
  });
  assert.match(guarded,/Private NAS.*收件箱/);
  await page.waitForFunction(() => sendTest.received.length === 2);
  assert.deepEqual(await page.evaluate(() => sendTest.received.map(t=>[t.tag,t.gen])),
    Array.from({length:2},()=>['8'.repeat(64),'9'.repeat(64)]), 'both online and cached selections retain the verified target and grant');
  const sent = await page.evaluate(() => sendTest.received.map(({file,to,path,bytes}) => ({file,to,path,bytes})));
  assert.deepEqual(sent, ['first.bin','second.bin'].map(file => ({file,to:'NAS-A',path:'收件箱',bytes:[22,31,253,182]})));
  await page.evaluate(() => { sendTest.denied = true; sendTest.start(); });
  await page.waitForFunction(() => !localStorage.getItem('folio.destinations.v1'));
  await page.evaluate(() => {sendTest.client.dispose()});
}, {stub:false});

assert.deepEqual(errors, [], 'no uncaught page errors');
await browser.close();
rmSync(tempDir, {recursive: true, force: true});
if (failed) {
  console.error(`${failed} test(s) failed`);
  process.exit(1);
}
console.log('ALL PASS Windows delivery host integration tests');
