import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "../internal/httpui/web");
const repoRoot = path.resolve(here, "../..");

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    path.join(repoRoot, "macos/desktop/ui/node_modules/playwright-core/index.mjs"),
    "playwright-core"
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return await import(candidate.startsWith("/") ? pathToFileURL(candidate).href : candidate);
    } catch (_) {
      // try next
    }
  }
  throw new Error("playwright-core not found; set PLAYWRIGHT_CORE");
}

function findEdge() {
  if (process.env.EDGE_PATH) return process.env.EDGE_PATH;
  if (process.env.TEST_BROWSER) return process.env.TEST_BROWSER;
  const mac = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
  if (fs.existsSync(mac)) return mac;
  return undefined;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml"
};

function scopedInfo(overrides = {}) {
  return {
    id: "dev-scoped",
    name: "Linux 客户端",
    kind: "agent",
    online: true,
    writable: true,
    scanning: false,
    disks: [{
      id: "disk-one",
      name: "系统卷",
      enabled: true,
      writable: true,
      canWrite: true,
      limits: "wrw",
      roots: ["/home/islet", "/srv", "/media"]
    }],
    ...overrides
  };
}

async function checkCenterIntegration(browser, baseURL, errors) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, acceptDownloads: false });
  page.on("pageerror", err => errors.push(String(err)));
  page.setDefaultTimeout(7000);
  await page.addInitScript({ path: path.join(here, "browser-fixture.js") });
  await page.addInitScript({ path: path.join(here, "library-fixture.js") });
  await page.addInitScript(() => {
    // Exercise the HTTP-compatible download path without a native save prompt.
    delete window.showSaveFilePicker;
    delete window.showDirectoryPicker;
  });
  const button = (label, root = page) => root.getByRole("button", { name: label, exact: true });
  const nav = label => button(label, page.locator(".sidebar nav")).click();
  const calls = url => page.evaluate(p => window.isletFixture.calls.filter(c => c.url === p).map(c => c.body), url);
  const waitForOp = op => page.waitForFunction(name => window.isletFixture.calls.some(c =>
    c.url === "/api/library" && c.method === "POST" && c.body?.op === name), op);
  const device = () => page.evaluate(() => window.isletFixture.devices().find(d => d.id === "dev-macbook"));
  const row = name => page.locator(".files .file-row", { hasText: name }).first();
  await page.goto(baseURL);
  await page.locator(".hub").waitFor();
  assert.deepEqual(await page.locator(".sidebar .nav-library").allTextContents(),
    ["全局搜索", "我的收藏", "最近访问", "传输中心"]);

  // A fresh browser grant must neither imply copying nor restore a revoked grant.
  await button("管理 MacBook Pro").click();
  const browse = page.getByRole("checkbox", { name: "允许这台客户端浏览所有已共享设备" });
  const transfer = page.getByRole("checkbox", { name: "客户端跨设备复制" });
  const waitForPermission = (explorer, transfer) => page.waitForFunction(([a, b]) => {
    const browse = document.querySelector("input[aria-label='允许这台客户端浏览所有已共享设备']");
    const copy = document.querySelector("input[aria-label='客户端跨设备复制']");
    return browse && copy && !browse.disabled && browse.checked === a && copy.checked === b && copy.disabled === !a;
  }, [explorer, transfer]);
  await waitForPermission(false, false);
  const enableBrowse = async () => {
    await browse.click();
    await button("允许浏览").click();
    await waitForPermission(true, false);
  };
  await enableBrowse();
  assert.equal((await device()).transfer, false);
  assert.deepEqual(await calls("/api/explorer-transfer"), []);
  await transfer.click();
  assert.match(await page.locator("dialog").last().innerText(), /所有可写共享目录/);
  await button("取消").click();
  await waitForPermission(true, false);
  assert.deepEqual(await calls("/api/explorer-transfer"), [], "cancel must not submit");
  const enableCopy = async () => {
    await transfer.click();
    await button("允许复制").click();
    await waitForPermission(true, true);
  };
  await enableCopy();
  assert.equal((await device()).transfer, true);
  await transfer.click();
  await waitForPermission(true, false);
  assert.equal((await device()).explorer, true);
  await enableCopy();
  await browse.click();
  await waitForPermission(false, false);
  await enableBrowse();
  assert.equal((await device()).transfer, false);
  assert.deepEqual(await calls("/api/explorer-transfer"),
    [true, false, true].map(enabled => ({ id: "dev-macbook", enabled })));
  await button("关闭", page.locator("dialog:has(.client-access)")).click();

  // The overview still filters devices while typing. Enter opens global search.
  await nav("设备概览");
  const search = page.getByLabel("搜索设备或存储卷");
  await search.fill("MacBook");
  assert.equal(await page.locator(".hub-row").count(), 1);
  await search.fill("说明.txt");
  await search.press("Enter");
  await waitForOp("search");
  assert((await calls("/api/library")).some(req => req.op === "search" && req.q === "说明.txt"));
  assert.equal(new URL(page.url()).hash, "#/library/search");
  const result = page.locator(".library-host [data-entry-key^='dev-nas'][data-entry-key$='影音库/说明.txt']");
  await result.locator("[data-focus-key=open]").click();
  await page.waitForFunction(() => document.querySelector("dialog textarea")?.value.includes("书匣"));
  await button("关闭", page.locator("dialog")).click();
  assert.equal(await page.locator(".file-located .file-name-text").innerText(), "说明.txt");
  await page.goBack();
  await result.locator("[data-action=reveal]").click();
  await page.locator(".file-located .file-name-text").waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 0, "reveal must not force a preview");
  assert.match(await page.locator(".breadcrumbs").innerText(), /影音库/);
  for (const [label, op] of [["我的收藏", "saved"], ["最近访问", "recent"], ["传输中心", "tasks"]]) {
    await nav(label);
    await waitForOp(op);
    assert.equal(await page.locator(".sidebar .nav-item.active").innerText(), label);
    if (op === "saved") {
      await result.waitFor();
      for (const width of [320, 768, 1280]) {
        await page.setViewportSize({ width, height: 780 });
        const visible = await result.evaluate(el => {
          const box = el.getBoundingClientRect();
          return box.left >= 0 && box.right <= innerWidth + 1 && box.width > 200 && box.height > 10;
        });
        assert(visible, "library result outside viewport at " + width);
      }
    }
  }
  await page.goBack();
  await page.locator(".sidebar .nav-library.active", { hasText: "最近访问" }).waitFor();
  await nav("设备概览");
  await button("打开 家庭 NAS").click();
  await button("影音库").click();
  await waitForOp("visit");
  const textRow = row("说明.txt");
  await textRow.waitFor();
  await button("取消收藏 说明.txt", textRow).click();
  await button("收藏 说明.txt", textRow).waitFor();
  const scanPath = "/api/devices/dev-nas/scan";
  const fileToolbar = page.locator(".files .toolbar");
  const scan = button("更新设备索引", fileToolbar);
  assert.equal(await scan.getAttribute("title"), "扫描这台设备的全部共享目录");
  assert.equal((await calls(scanPath)).length, 0);
  await button("刷新当前目录", fileToolbar).click();
  await page.waitForFunction(() => document.querySelector(".files .file-footer")?.innerText.includes("已显示"));
  assert.equal((await calls(scanPath)).length, 0);
  await scan.click();
  await page.waitForFunction(url => window.isletFixture.calls.some(c => c.url === url && c.method === "POST"), scanPath);
  await page.waitForFunction(() => !document.querySelector('.files [title="扫描这台设备的全部共享目录"]')?.disabled);
  assert.equal((await calls(scanPath)).length, 1);
  await page.waitForFunction(() => document.querySelector(".files .file-footer")?.innerText.includes("已显示"));
  await button("收藏 说明.txt", textRow).click();
  await button("取消收藏 说明.txt", textRow).waitFor();
  assert.deepEqual((await calls("/api/library")).filter(c => c.op === "star"),
    [false, true].map(enabled => ({ op: "star", device: "dev-nas", path: "影音库/说明.txt", enabled })));
  await button("文本预览", textRow).click();
  await page.waitForFunction(() => document.querySelector("dialog textarea")?.value.length > 0);
  await button("关闭", page.locator("dialog")).click();
  const visits = (await calls("/api/library")).filter(c => c.op === "visit");
  for (const path of ["影音库", "影音库/说明.txt"]) {
    assert(visits.some(c => c.device === "dev-nas" && c.path === path), "missing visit for " + path);
  }

  const all = page.getByRole("checkbox", { name: "全选已显示项目" });
  await all.check();
  assert.equal(await page.locator(".file-body .file-row.selected").count(), await page.locator(".file-body .file-row").count());
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 780 });
    assert.equal(await page.evaluate(() => [...document.querySelectorAll(".files,.file-batch,.file-row,.content")]
      .some(el => el.scrollWidth > el.clientWidth + 1)), false, "file layout overflow at " + width);
    assert.equal(await all.isVisible(), true);
  }
  await button("取消选择").click();
  await textRow.locator("input[type=checkbox]").check();
  assert.equal(await all.evaluate(el => el.indeterminate), true);
  await row("设计素材").locator("input[type=checkbox]").check();
  await button("批量下载").click();
  await waitForOp("read");
  await waitForOp("children");
  await page.locator(".nav-library.active", { hasText: "传输中心" }).waitFor();
  await nav("设备概览");
  await page.waitForFunction(() => window.isletFixture.lastNotice.includes("不执行真实下载"));
  await page.goBack();
  await page.locator(".id-lib-task[data-task-key^='local:'].state-done").first().waitFor();
  await page.goBack();
  await button("下载文件夹", row("工作文档")).click();
  await page.waitForFunction(() => window.isletFixture.calls.some(c => c.body?.op === "children" && c.body.path === "影音库/工作文档"));
  await page.locator(".nav-library.active", { hasText: "传输中心" }).waitFor();
  await page.goBack();
  await textRow.locator("input[type=checkbox]").check();
  await row("旅行照片").locator("input[type=checkbox]").check();
  await button("跨设备复制").click();
  const picker = page.getByRole("dialog", { name: "跨设备复制目标选择" });
  await picker.waitFor();
  assert.equal((await calls("/api/library")).some(c => c.op === "copy"), false, "no copy before destination confirmation");
  await picker.getByLabel("目标设备", { exact: true }).selectOption("dev-work");
  await button("选择此目录", picker.locator("[data-picker-path='工作资料']")).click();
  await button("确认复制", picker).click();
  await picker.waitFor({ state: "detached" });
  assert.deepEqual((await calls("/api/library")).filter(req => req.op === "copy"), [{
    op: "copy", to: "dev-work", target: "工作资料",
    items: ["说明.txt", "旅行照片"].map(name => ({ device: "dev-nas", path: "影音库/" + name }))
  }], "copy sends stable device/path references only");

  await button("个人账号").click();
  await button("退出登录").click();
  await page.locator(".login").waitFor();
  assert.equal(await page.locator(".library-host,.file-row,dialog[open],.download-notice").count(), 0);
  await page.locator("[name=username]").fill("admin");
  await page.locator("[name=password]").fill("test-fixture-only");
  await button("登录").click();
  await page.locator(".hub").waitFor();
  await nav("传输中心");
  await page.locator(".id-lib-task[data-task-key^='cross:']").first().waitFor();
  assert.equal(await page.locator(".id-lib-task[data-task-key^='local:']").count(), 0, "fresh login has no previous local queue");
  await nav("设备概览");

  // Revoking the administrator role must close library views and hide device data.
  await page.evaluate(() => window.isletFixture.resetSession("guest"));
  await nav("我的收藏");
  await page.locator(".login").waitFor();
  assert.equal(await page.locator(".library-host,.file-row,dialog[open]").count(), 0);
  await page.locator("[name=username]").fill("guest");
  await page.locator("[name=password]").fill("test-fixture-only");
  await button("登录").click();
  await page.getByText("当前账号没有设备访问权限").waitFor();
  assert.equal(await page.locator(".nav-library,.nav-device").count(), 0);
  await page.close();
}

async function run() {
  const { chromium } = await loadPlaywright();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/index.html") {
      res.writeHead(200, { "content-type": MIME[".html"] });
      res.end("<!doctype html><html><head><meta charset='utf-8'><link rel='stylesheet' href='/app.css'></head><body><div id='app'></div><script type='module'>import { showFiles } from '/files.js'; window.showFiles = showFiles;</script></body></html>");
      return;
    }
    const name = url.pathname.slice(1) || "index.html";
    if (name.startsWith("api/")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unmocked" }));
      return;
    }
    const file = path.join(webRoot, name);
    if (!name.includes("/") && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
      res.end(fs.readFileSync(file));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${server.address().port}`;

  const browser = await chromium.launch({
    executablePath: findEdge(),
    headless: true,
    channel: findEdge() ? undefined : "msedge"
  });
  const errors = [];
  try {
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    page.on("pageerror", (err) => errors.push(String(err)));

    // Mock state shared with the page via window.__mock.
    await page.addInitScript(() => {
      window.__mock = {
        devices: [],
        entriesByDir: {},
        trash: [],
        textByPath: {},
        actions: [],
        uploads: [],
        failListPath: null
      };
      window.__state = null;
    });

    const openFiles = async (info, pathToOpen, otherDevices = [], entriesByDir = {}) => {
      await page.unrouteAll();
      await page.goto(`${baseURL}/index.html`);
      await page.waitForFunction(() => typeof window.showFiles === "function");
      await page.evaluate(({ info, otherDevices, entriesByDir }) => {
        window.__mock.devices = [info, ...otherDevices];
        window.__mock.entriesByDir = entriesByDir;
        window.__mock.actions = [];
        window.__mock.uploads = [];
        window.__mock.textByPath = {
          "系统卷/home/islet/note.txt": { text: "hello", version: "v1" },
          "系统卷/srv/note.txt": { text: "srv", version: "v2" }
        };
      }, { info, otherDevices, entriesByDir });
      await page.route("**/api/**", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const p = url.pathname;
        const body = req.postData() ? JSON.parse(req.postData()) : null;
        const reply = (data) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, data }) });
        if (p.endsWith("/list")) {
          const dir = url.searchParams.get("path") || "";
          const q = url.searchParams.get("q") || "";
          let entries = (await page.evaluate((d) => window.__mock.entriesByDir[d] || [], dir));
          if (q) {
            entries = await page.evaluate(({ q }) => Object.values(window.__mock.entriesByDir).flat().filter((e) => e.path.toLowerCase().includes(q.toLowerCase())), { q });
          }
          const currentInfo = await page.evaluate(() => window.__currentInfo || null);
          return reply({ entries, total: entries.length, info: currentInfo || info });
        }
        if (p.endsWith("/text")) {
          const entryPath = url.searchParams.get("path");
          return reply(await page.evaluate((ep) => window.__mock.textByPath[ep] || { text: "", version: "v" }, entryPath));
        }
        if (p.endsWith("/trash")) {
          return reply(await page.evaluate(() => window.__mock.trash));
        }
        if (p.endsWith("/action")) {
          await page.evaluate((b) => window.__mock.actions.push(b), body);
          if (body.op === "restore") {
            await page.evaluate((id) => { window.__mock.trash = window.__mock.trash.filter((r) => r.id !== id); }, body.record);
          }
          return reply({});
        }
        if (p.endsWith("/upload")) {
          await page.evaluate((u) => window.__mock.uploads.push(u), { path: url.searchParams.get("path"), name: url.searchParams.get("name") });
          return reply({ ok: true });
        }
        return reply({});
      });
      await page.evaluate(({ info, pathToOpen }) => {
        window.__currentInfo = info;
        const container = document.getElementById("app");
        window.__ctx = {
          devices: window.__mock.devices,
          open: (id, p) => window.showFiles(container, window.__ctx, id, p),
          reload: async () => {}
        };
        window.showFiles(container, window.__ctx, info.id, pathToOpen);
      }, { info, pathToOpen });
      await page.waitForFunction(() => !document.querySelector(".file-status-host")?.textContent.includes("正在读取设备状态"));
      await page.waitForTimeout(80);
    };

    const toolbarState = () => page.evaluate(() => {
      const buttons = [...document.querySelectorAll(".toolbar button")];
      const find = (label) => buttons.find((b) => b.textContent.includes(label));
      const newBtn = find("新建文件夹");
      const uploadBtn = find("上传");
      return {
        newHidden: !newBtn || newBtn.hidden,
        uploadHidden: !uploadBtn || uploadBtn.hidden,
        status: document.querySelector(".file-status-host")?.innerText || "",
        badges: [...document.querySelectorAll(".file-status-host .badge")].map((b) => b.textContent),
        rows: [...document.querySelectorAll(".file-body .file-row")].map((row) => ({
          name: row.querySelector(".file-link, .file-name-text")?.textContent,
          actions: [...row.querySelectorAll("button, a")].map((a) => ({ label: a.getAttribute("aria-label") || a.title || a.textContent, disabled: a.disabled }))
        }))
      };
    });

    const menuLabelsFor = async (name) => {
      const row = page.locator(".file-body .file-row", { hasText: name }).first();
      await row.locator("button[aria-label='更多操作']").click();
      const labels = await page.evaluate(() => [...document.querySelectorAll(".file-menu button")].map((b) => ({ label: b.textContent.trim(), disabled: b.disabled })));
      await page.keyboard.press("Escape");
      return labels;
    };

    const scoped = scopedInfo();
    // Effective() shape after hub applies -rr to w r w => roots ["/srv", "/media"], limits "rr", plus r for /home/islet
    const scopedEffective = scopedInfo({
      writable: true,
      disks: [{
        id: "disk-one", name: "系统卷", enabled: true, writable: false, canWrite: false,
        limits: "rr", roots: ["/srv", "/media"]
      }]
    });
    // Also test multi-root mixed r/w directly from Effective():
    const mixedInfo = scopedInfo({
      writable: true,
      disks: [{
        id: "disk-one", name: "系统卷", enabled: true, writable: true, canWrite: true,
        limits: "wr", roots: ["/home/islet", "/srv"]
      }]
    });
    void scopedEffective;

    // 1. Virtual root "/" of scoped device: no mkdir/upload, hasWritableBelow -> "部分目录可写"
    await openFiles(mixedInfo, "", [], {
      "": [
        { path: "系统卷", dir: true, size: 0, modified: "2025-01-01T00:00:00Z" }
      ]
    });
    let state = await toolbarState();
    assert.equal(state.newHidden, true, "virtual root mkdir hidden");
    assert.equal(state.uploadHidden, true, "virtual root upload hidden");
    assert(state.badges.includes("部分目录可写"), "virtual root badge partial writable");

    // 2. Virtual intermediate directory (top-level disk name "系统卷"): browse children, no mkdir/upload, can enter writable child
    await openFiles(mixedInfo, "系统卷", [], {
      "系统卷": [
        { path: "系统卷/home", dir: true, size: 0, modified: "2025-01-01T00:00:00Z" },
        { path: "系统卷/srv", dir: true, size: 0, modified: "2025-01-01T00:00:00Z" }
      ],
      "系统卷/home": [
        { path: "系统卷/home/islet", dir: true, size: 0, modified: "2025-01-01T00:00:00Z" }
      ],
      "系统卷/home/islet": []
    });
    state = await toolbarState();
    assert.equal(state.newHidden, true, "virtual parent 系统卷 mkdir hidden");
    assert.equal(state.uploadHidden, true, "virtual parent 系统卷 upload hidden");
    assert(state.badges.includes("部分目录可写"), "virtual parent badge partial writable");
    assert(state.rows.some((r) => r.name === "home"), "can list virtual directory entries");
    await page.locator(".file-body .file-link", { hasText: "home" }).click();
    await page.waitForTimeout(100);
    state = await toolbarState();
    assert.equal(state.newHidden, true, "virtual intermediate home mkdir hidden");
    await page.locator(".file-body .file-link", { hasText: "islet" }).click();
    await page.waitForFunction(() => document.querySelector(".breadcrumbs")?.textContent.includes("islet") && !document.querySelector(".file-footer")?.textContent.includes("正在"));
    await page.waitForTimeout(100);
    state = await toolbarState();
    assert.equal(state.newHidden, false, "writable leaf home/islet mkdir shown");
    assert.equal(state.uploadHidden, false, "writable leaf upload shown");

    // 3. Read-only directory /srv: toolbar disabled, row rename/trash disabled, edit read-only, download/copy allowed
    await openFiles(mixedInfo, "系统卷/srv", [], {
      "系统卷/srv": [
        { path: "系统卷/srv/note.txt", dir: false, size: 3, modified: "2025-01-01T00:00:00Z" }
      ]
    });
    state = await toolbarState();
    assert.equal(state.newHidden, true, "read-only dir mkdir hidden");
    assert.equal(state.uploadHidden, true, "read-only dir upload hidden");
    assert(state.badges.includes("当前目录只读"), "read-only dir badge");
    let menu = await menuLabelsFor("note.txt");
    assert.equal(menu.find((m) => m.label === "重命名"), undefined, "read-only target has no rename");
    assert.equal(menu.find((m) => m.label === "移到回收站"), undefined, "read-only target has no trash");
    assert(menu.find((m) => m.label === "复制到…"), "copy available for read-only file");
    assert.equal(menu.find((m) => m.label === "移动到…"), undefined, "move hidden for read-only source");
    assert(state.rows[0].actions.some((a) => a.label === "下载"), "download link present");
    await page.locator("button[aria-label='文本预览']").click();
    await page.waitForFunction(() => document.querySelector("dialog textarea")?.value === "srv");
    assert.equal(await page.locator("dialog textarea").isEditable(), false, "read-only text preview not editable");
    assert.equal(await page.locator("dialog .modal-actions button:has-text('保存')").isVisible(), false, "read-only text preview save hidden");
    await page.locator("dialog .modal-actions button:has-text('关闭')").click();

    // 4. Trash restore judged by record.path, not current session path (browse from read-only /srv!)
    await page.evaluate(() => {
      window.__mock.trash = [
        { id: "a".repeat(32), path: "系统卷/srv/dead.txt", reason: "trash", removed: "2025-01-02T00:00:00Z" },
        { id: "b".repeat(32), path: "系统卷/home/islet/keep.txt", reason: "trash", removed: "2025-01-02T00:00:00Z" }
      ];
    });
    await page.locator("button:has-text('回收站')").click();
    await page.waitForSelector("dialog .file-row");
    const restoreStates = await page.evaluate(() => [...document.querySelectorAll("dialog .file-row")].map((row) => ({
      path: row.querySelector(".file-name-text")?.textContent,
      disabled: row.querySelector("button")?.disabled
    })));
    const deadRow = restoreStates.find((r) => r.path.includes("srv/dead.txt"));
    const keepRow = restoreStates.find((r) => r.path.includes("islet/keep.txt"));
    assert.equal(deadRow.disabled, true, "restore into read-only dir disabled");
    assert.equal(keepRow.disabled, false, "restore into writable dir enabled even while browsing read-only dir");
    await page.locator("dialog .file-row", { hasText: "keep.txt" }).locator("button:has-text('恢复')").click();
    await page.waitForTimeout(100);
    const actions = await page.evaluate(() => window.__mock.actions);
    assert(actions.some((a) => a.op === "restore" && a.record === "b".repeat(32)), "restore action sent for writable path");
    await page.locator("dialog .modal-actions button:has-text('关闭')").click();

    // 5. Text edit on writable target from search results in read-only context
    await openFiles(mixedInfo, "系统卷/srv", [], {
      "系统卷/home/islet": [{ path: "系统卷/home/islet/note.txt", dir: false, size: 5, modified: "2025-01-01T00:00:00Z" }]
    });
    await page.fill("input[type='search']", "note");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".file-body .file-row");
    await page.locator("button[aria-label='文本预览']").click();
    await page.waitForFunction(() => document.querySelector("dialog textarea")?.value === "hello");
    assert.equal(await page.locator("dialog textarea").isEditable(), true, "writable search result editable");
    await page.locator("dialog .modal-actions button:has-text('保存')").click();
    await page.waitForTimeout(120);
    const editActions = await page.evaluate(() => window.__mock.actions);
    assert(editActions.some((a) => a.op === "edit" && a.path === "系统卷/home/islet/note.txt"), "edit saved to writable path");

    // 6. Cross-device copy/move target picker: can traverse read-only virtual parents to writable child, confirm disabled on read-only dirs
    const otherDevice = {
      id: "dev-other", name: "另一台", online: true, writable: true, kind: "agent",
      disks: []
    };
    await openFiles(mixedInfo, "系统卷/srv", [otherDevice], {
      "系统卷/srv": [{ path: "系统卷/srv/data.txt", dir: false, size: 2, modified: "2025-01-01T00:00:00Z" }],
      "": [{ path: "系统卷", dir: true, size: 0, modified: "2025-01-01T00:00:00Z" }, { path: "data.txt", dir: false, size: 2, modified: "2025-01-01T00:00:00Z" }],
      "系统卷": [{ path: "系统卷/home", dir: true, size: 0, modified: "2025-01-01T00:00:00Z" }],
      "系统卷/home": [{ path: "系统卷/home/islet", dir: true, size: 0, modified: "2025-01-01T00:00:00Z" }],
      "系统卷/home/islet": []
    });
    menu = await menuLabelsFor("data.txt");
    const copyItem = menu.find((m) => m.label === "复制到…");
    assert(copyItem && !copyItem.disabled, "copy enabled when another writable device exists");
    await page.locator(".file-body .file-row button[aria-label='更多操作']").first().click();
    await page.locator(".file-menu button", { hasText: "复制到…" }).click();
    await page.waitForSelector("dialog select", { state: "attached" });
    // select scoped device explicitly
    await page.selectOption("dialog select", "dev-scoped");
    await page.waitForTimeout(120);
    assert.equal(await page.locator("dialog .modal-actions button:has-text('复制')").isDisabled(), true, "root target not writable for copy");
    await page.locator("dialog .file-body .file-link", { hasText: "系统卷" }).click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator("dialog .modal-actions button:has-text('复制')").isDisabled(), true, "virtual parent target not writable for copy");
    await page.locator("dialog .file-body .file-link", { hasText: "home" }).click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator("dialog .modal-actions button:has-text('复制')").isDisabled(), true, "virtual home target not writable for copy");
    await page.locator("dialog .file-body .file-link", { hasText: "islet" }).click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator("dialog .modal-actions button:has-text('复制')").isDisabled(), false, "writable child target enables copy");
    await page.locator("dialog .modal-actions button:has-text('复制')").click();
    await page.waitForTimeout(120);
    const copyActions = await page.evaluate(() => window.__mock.actions);
    assert(copyActions.some((a) => a.op === "copy" && a.to === "dev-scoped" && a.target === "系统卷/home/islet"), "copy submitted to writable target");
    void otherDevice;

    // 6b. Media preview close button and Escape close pause media and close dialog
    await openFiles(mixedInfo, "系统卷/srv", [], {
      "系统卷/srv": [{ path: "系统卷/srv/clip.mp4", dir: false, size: 100, modified: "2025-01-01T00:00:00Z" }]
    });
    await page.evaluate(() => {
      HTMLMediaElement.prototype.pause = function () { window.__pausedCount = (window.__pausedCount || 0) + 1; };
    });
    await page.locator("button[aria-label='预览']").click();
    await page.waitForSelector("dialog video");
    await page.locator("dialog .modal-actions button:has-text('关闭')").click();
    await page.waitForFunction(() => !document.querySelector("dialog"));
    assert((await page.evaluate(() => window.__pausedCount || 0)) >= 1, "media paused on close button");
    await page.locator("button[aria-label='预览']").click();
    await page.waitForSelector("dialog video");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog"));
    assert((await page.evaluate(() => window.__pausedCount || 0)) >= 2, "media paused on Escape close");

    // 7. Legacy non-scoped device keeps original behavior
    const legacy = { id: "dev-legacy", name: "旧客户端", kind: "agent", online: true, writable: true, disks: [{ id: "disk-l", name: "盘", limits: "", roots: [], enabled: true, writable: true }] };
    await openFiles(legacy, "", [], { "": [{ path: "readme.txt", dir: false, size: 1, modified: "2025-01-01T00:00:00Z" }] });
    state = await toolbarState();
    assert.equal(state.newHidden, false, "legacy root mkdir shown");
    assert.equal(state.uploadHidden, false, "legacy root upload shown");
    assert(!state.badges.includes("部分目录可写"), "legacy device no partial badge");

    const legacyRO = { id: "dev-ro", name: "只读旧设备", online: true, writable: false, disks: [] };
    await openFiles(legacyRO, "", [], { "": [{ path: "readme.txt", dir: false, size: 1, modified: "2025-01-01T00:00:00Z" }] });
    state = await toolbarState();
    assert.equal(state.newHidden, true, "legacy RO mkdir hidden");
    assert(state.badges.includes("只读"), "legacy RO badge");

    await checkCenterIntegration(browser, baseURL, errors);
    assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
    console.log("PASS: all web-permissions checks passed (Chromium/Edge headless + mock)");
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
