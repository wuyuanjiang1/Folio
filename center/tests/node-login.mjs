// Offline browser regression for Linux console account login using node-fixture.js.
// Starts its own local static server on http://127.0.0.1, injects the fixture before
// page scripts, uses playwright-core + Microsoft Edge,
// and verifies no real network/API traffic leaves the browser to a service.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "../cmd/link-node/web");
const repoRoot = path.resolve(here, "../..");
const fixturePath = path.join(here, "node-fixture.js");

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    path.join(repoRoot, "macos/desktop/ui/node_modules/playwright-core/index.mjs"),
    "playwright-core",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const mod = await import(candidate.startsWith("/") ? pathToFileURL(candidate).href : candidate);
      return mod.default || mod;
    } catch {
      // try next
    }
  }
  throw new Error("playwright-core not found; set PLAYWRIGHT_CORE");
}

function findEdge() {
  if (process.env.EDGE_PATH && fs.existsSync(process.env.EDGE_PATH)) return process.env.EDGE_PATH;
  if (process.env.TEST_BROWSER && fs.existsSync(process.env.TEST_BROWSER)) return process.env.TEST_BROWSER;
  const candidates = [
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/opt/microsoft/msedge/microsoft-edge",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  return candidates.find((p) => fs.existsSync(p));
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function startServer() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    hits.push(url.pathname);
    if (url.pathname.startsWith("/api/")) {
      // Any real HTTP request to /api/* means the in-memory fixture failed to intercept it.
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unexpected real API network request" }));
      return;
    }
    const rel = url.pathname === "/" || url.pathname === "/index.html" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const file = path.resolve(webRoot, rel);
    if (!file.startsWith(webRoot + path.sep) && file !== path.join(webRoot, "index.html")) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
      res.end(fs.readFileSync(file));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, baseURL: `http://127.0.0.1:${server.address().port}`, hits }));
  });
}

const apiInPage = ({ pathname, method = "GET", body, headers = {}, credentials = "same-origin" }) => {
  return window.fetch(pathname, {
    method,
    credentials,
    headers: { "X-Islet-Node": "1", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }).then(async (res) => ({ status: res.status, data: await res.json() }));
};

const callApi = (page, pathname, method = "GET", body, headers, credentials) =>
  page.evaluate(apiInPage, { pathname, method, body, headers, credentials });

async function run() {
  const { chromium } = await loadPlaywright();
  const { server, baseURL, hits } = await startServer();
  const executablePath = findEdge();
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    channel: executablePath ? undefined : "msedge",
  });

  const results = [];
  let currentFailures = [];
  let testFailures = [];

  async function test(name, fn) {
    currentFailures = [];
    try {
      await fn();
      results.push(`PASS ${name}`);
      console.log(`PASS ${name}`);
    } catch (err) {
      const detail = String(err?.message || err).split("\n").slice(0, 6).join(" | ");
      results.push(`FAIL ${name}: ${detail}`);
      testFailures.push({ name, error: String(err?.stack || err) });
      console.error(`FAIL ${name}: ${detail}`);
    }
  }

  async function newSession(query = "", options = {}) {
    const context = await browser.newContext({ colorScheme: options.colorScheme || "light", viewport: { width: 1100, height: 820 } });
    await context.addInitScript({ path: fixturePath });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const externalRequests = [];
    const pageErrors = [];
    page.on("pageerror", (err) => { pageErrors.push(String(err)); allPageErrors.push(String(err)); });
    page.on("request", (req) => {
      const u = req.url();
      if (/^https?:/.test(u) && !u.startsWith(baseURL + "/")) { externalRequests.push(u); allExternal.push(u); }
    });
    await page.goto(baseURL + "/" + query);
    return { context, page, externalRequests, pageErrors };
  }

  const allPageErrors = [];
  const allExternal = [];

  // Locators tolerant to minor production markup differences, strict on required labels.
  function loginView(page) {
    return {
      heading: page.getByRole("heading", { name: /登录共享管理/ }),
      username: page.getByLabel("用户名", { exact: true }).or(page.locator('input[name="name"], input[autocomplete="username"], form input[type="text"]')).first(),
      password: page.getByLabel("密码", { exact: true }).or(page.locator('input[type="password"]:not([aria-label="管理密钥"])')).first(),
      submit: page.getByRole("button", { name: "登录", exact: true }).or(page.locator('button[type="submit"]:has-text("登录")')).first(),
      hint: page.getByText("演示账号 admin · 密码 islet-demo", { exact: true }),
    };
  }

  async function waitLoggedOut(page) {
    const v = loginView(page);
    await v.heading.first().waitFor({ state: "visible" });
    await v.username.waitFor({ state: "visible" });
    await v.password.waitFor({ state: "visible" });
    await v.submit.waitFor({ state: "visible" });
    return v;
  }

  async function waitAdmin(page) {
    await page.getByRole("button", { name: "退出登录", exact: true }).waitFor({ state: "visible" });
    // Also wait for console data so subsequent draft tests are safe.
    await page.getByRole("button", { name: "暂停共享", exact: true }).or(page.getByRole("button", { name: "恢复共享", exact: true })).first().waitFor({ state: "visible" });
  }

  async function doLogin(page) {
    const v = await waitLoggedOut(page);
    await v.username.fill("admin");
    await v.password.fill("islet-demo");
    await v.submit.click();
    await waitAdmin(page);
  }

  try {
    // 1. Protocol + fixture API contract: default logged out, session/shares 401 with exact codes,
    //    demo login 200 {name:'admin',admin:true}, logout 200 {ok:true}, credentials & header checks.
    await test("fixture protocol: default 401, header enforcement, demo login/logout/session", async () => {
      const { context, page, externalRequests } = await newSession();
      try {
        const loggedOutSession = await callApi(page, "/api/session");
        assert.deepEqual(loggedOutSession, { status: 401, data: { code: "login", error: "请使用中心管理员账号登录。" } });
        const loggedOutShares = await callApi(page, "/api/shares");
        assert.deepEqual(loggedOutShares, { status: 401, data: { code: "login", error: "请使用中心管理员账号登录。" } });

        // Missing custom header must not succeed even after login.
        const noHeader = await page.evaluate(() =>
          fetch("/api/login", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "admin", password: "islet-demo" }) }).then((r) => r.status));
        assert.equal(noHeader, 403);

        // Wrong demo credentials shape.
        const bad = await callApi(page, "/api/login", "POST", { name: "admin", password: "wrong-password" });
        assert.deepEqual(bad, { status: 401, data: { code: "login", error: "用户名、密码或管理员权限不正确。" } });
        const badUser = await callApi(page, "/api/login", "POST", { name: "someone", password: "islet-demo" });
        assert.equal(badUser.status, 401);
        assert.equal(badUser.data.code, "login");

        // Real demo login.
        const login = await callApi(page, "/api/login", "POST", { name: "admin", password: "islet-demo" });
        assert.deepEqual(login, { status: 200, data: { name: "admin", admin: true } });
        const session = await callApi(page, "/api/session");
        assert.deepEqual(session, { status: 200, data: { name: "admin", admin: true } });
        const shares = await callApi(page, "/api/shares");
        assert.equal(shares.status, 200);
        assert.ok(Array.isArray(shares.data.disks));

        // Cookie is HttpOnly: must not be readable from document.cookie.
        const cookieReadable = await page.evaluate(() => document.cookie);
        assert.equal(cookieReadable, "", "session cookie must stay HttpOnly");

        // credentials: 'omit' must not authenticate via session cookie.
        const omitShares = await callApi(page, "/api/shares", "GET", undefined, {}, "omit");
        assert.equal(omitShares.status, 401);

        const logout = await callApi(page, "/api/logout", "POST", {});
        assert.deepEqual(logout, { status: 200, data: { ok: true } });
        const afterLogout = await callApi(page, "/api/session");
        assert.deepEqual(afterLogout, { status: 401, data: { code: "login", error: "请使用中心管理员账号登录。" } });

        // 429 rate limit and 503 center unavailable.
        const limited = await page.evaluate(async () => {
          window.fixture.rateLimit(true);
          const r = await fetch("/api/login", { method: "POST", credentials: "same-origin", headers: { "X-Islet-Node": "1", "Content-Type": "application/json" }, body: JSON.stringify({ name: "admin", password: "islet-demo" }) });
          window.fixture.rateLimit(false);
          return r.status;
        });
        assert.equal(limited, 429);
        const down = await page.evaluate(async () => {
          window.fixture.online(false);
          const r = await fetch("/api/login", { method: "POST", credentials: "same-origin", headers: { "X-Islet-Node": "1", "Content-Type": "application/json" }, body: JSON.stringify({ name: "admin", password: "islet-demo" }) });
          window.fixture.online(true);
          return r.status;
        });
        assert.equal(down, 503);
        assert.deepEqual(externalRequests, []);
      } finally {
        await context.close();
      }
    });

    // 2. Preview defaults to logged-out UI with demo hint and fixture auto-fill only on login view.
    await test("UI default logged out: 登录共享管理, fields, demo hint and autofill only on login page", async () => {
      const { context, page, externalRequests } = await newSession();
      try {
        const v = await waitLoggedOut(page);
        assert.ok(await v.hint.first().isVisible(), "demo account hint must be visible on simulated login page");
        // Fixture auto-fills demo values; allow small async mount tick.
        await page.waitForFunction(() => {
          const inputs = [...document.querySelectorAll("input")];
          return inputs.some((i) => i.value === "admin") && inputs.some((i) => i.value === "islet-demo");
        }, null, { timeout: 3000 }).catch(() => {});
        const vals = await page.evaluate(() => [...document.querySelectorAll("input")].map((i) => i.value));
        assert.ok(vals.includes("admin") && vals.includes("islet-demo"), `fixture should auto-fill demo values, got ${JSON.stringify(vals)}`);

        // Non-demo autofill rejection check: filling a non-demo value is never stored by fixture.
        const storageDump = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
        assert.ok(!storageDump.includes("islet-demo"), "password must not be stored in Web Storage");

        // Login using demo credentials -> admin page -> no demo hint on admin page.
        await v.username.fill("admin");
        await v.password.fill("islet-demo");
        await v.submit.click();
        await waitAdmin(page);
        assert.equal(await page.getByText("演示账号 admin · 密码 islet-demo").count(), 0, "demo hint only on login view");
        assert.deepEqual(externalRequests, []);
      } finally {
        await context.close();
      }
    });

    // 3. Failed UI login stays on login view; fixture rejects non-demo values without saving them.
    await test("UI login failure for wrong password stays logged out and shows error", async () => {
      const { context, page, externalRequests } = await newSession();
      try {
        const v = await waitLoggedOut(page);
        await v.username.fill("admin");
        await v.password.fill("not-the-demo-password");
        await v.submit.click();
        // Still on the login screen after failed attempt.
        await v.heading.first().waitFor({ state: "visible" });
        await page.waitForTimeout(250);
        assert.ok(await v.heading.first().isVisible(), "must remain on login view after failed login");
        assert.equal(await page.getByRole("button", { name: "退出登录", exact: true }).count(), 0);
        const bodyText = await page.locator("body").innerText();
        assert.ok(bodyText.includes("用户名、密码或管理员权限不正确") || bodyText.includes("不正确") || bodyText.includes("错误"), `expected login error feedback, body: ${bodyText.slice(0, 200)}`);
        const sess = await callApi(page, "/api/session");
        assert.equal(sess.status, 401);
        const storageDump = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage, cookie: document.cookie }));
        assert.ok(!storageDump.includes("not-the-demo-password"), "wrong password must never be persisted");
        assert.deepEqual(externalRequests, []);
      } finally {
        await context.close();
      }
    });

    // 4. Logout without draft exits directly, clears session, returns to login view.
    await test("UI logout with no draft exits directly and clears session", async () => {
      const { context, page, externalRequests } = await newSession();
      try {
        await doLogin(page);
        await page.getByRole("button", { name: "退出登录", exact: true }).click();
        // No confirmation expected: should transition directly to login page.
        await waitLoggedOut(page);
        assert.equal(await page.locator("dialog[open]").count(), 0, "logout without draft must not open a dialog");
        const sess = await callApi(page, "/api/session");
        assert.deepEqual(sess, { status: 401, data: { code: "login", error: "请使用中心管理员账号登录。" } });
        assert.deepEqual(externalRequests, []);
      } finally {
        await context.close();
      }
    });

    // 5. Logout with unsaved draft requires confirmation; confirm button is also 退出登录.
    await test("UI logout with draft asks confirmation (cancel keeps session, confirm 退出登录 exits)", async () => {
      const { context, page, externalRequests } = await newSession();
      try {
        await doLogin(page);
        const group = page.getByRole("group", { name: "/home/islet 本机权限" });
        await group.getByRole("button", { name: "读写", exact: true }).click();
        // Confirm draft exists before logout (保存更改 button becomes enabled).
        await page.getByRole("button", { name: "保存更改", exact: true }).waitFor({ state: "visible" });
        await page.waitForFunction(() => {
          const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === "保存更改");
          return b && !b.disabled;
        });

        await page.getByRole("button", { name: "退出登录", exact: true }).click();
        const dialog = page.locator("dialog[open]").last();
        await dialog.waitFor({ state: "visible" });
        const confirmBtn = dialog.getByRole("button", { name: "退出登录", exact: true });
        await confirmBtn.waitFor({ state: "visible" });

        // Cancel keeps session.
        await dialog.getByRole("button", { name: "取消", exact: true }).click();
        await page.locator("dialog[open]").waitFor({ state: "detached" });
        assert.ok(await page.getByRole("button", { name: "退出登录", exact: true }).first().isVisible(), "cancel must keep admin session");

        // Confirm exits.
        await page.getByRole("button", { name: "退出登录", exact: true }).first().click();
        await page.locator("dialog[open]").last().getByRole("button", { name: "退出登录", exact: true }).click();
        await waitLoggedOut(page);
        const sess = await callApi(page, "/api/session");
        assert.equal(sess.status, 401);
        assert.deepEqual(externalRequests, []);
      } finally {
        await context.close();
      }
    });

    // 6. Expire session via window.fixture.expire() returns UI to login page.
    await test("window.fixture.expire() revokes session and UI returns to login", async () => {
      const { context, page, externalRequests } = await newSession();
      try {
        await doLogin(page);
        await page.evaluate(() => window.fixture.expire());
        // Trigger a refresh or let periodic sync detect 401.
        const refreshBtn = page.getByRole("button", { name: "刷新", exact: true });
        if (await refreshBtn.isVisible().catch(() => false)) await refreshBtn.click().catch(() => {});
        await waitLoggedOut(page);
        const sess = await callApi(page, "/api/session");
        assert.deepEqual(sess, { status: 401, data: { code: "login", error: "请使用中心管理员账号登录。" } });
        assert.deepEqual(externalRequests, []);
      } finally {
        await context.close();
      }
    });

    // 7. Light/dark appearance works on login and admin views.
    await test("light and dark theme switching on login and admin pages", async () => {
      const { context, page, externalRequests } = await newSession();
      try {
        await waitLoggedOut(page);
        const themeOf = () => page.evaluate(() => document.documentElement.dataset.theme);
        assert.equal(await themeOf(), "light");
        await page.getByRole("button", { name: "切换外观" }).click();
        await page.locator("dialog.id-options").getByRole("button", { name: "深色" }).click();
        assert.equal(await themeOf(), "dark");
        await page.getByRole("button", { name: "切换外观" }).click();
        await page.locator("dialog.id-options").getByRole("button", { name: "浅色" }).click();
        assert.equal(await themeOf(), "light");

        await doLogin(page);
        await page.getByRole("button", { name: "切换外观" }).click();
        await page.locator("dialog.id-options").getByRole("button", { name: "深色" }).click();
        assert.equal(await themeOf(), "dark");
        await page.getByRole("button", { name: "切换外观" }).click();
        await page.locator("dialog.id-options").getByRole("button", { name: "浅色" }).click();
        assert.equal(await themeOf(), "light");
        assert.deepEqual(externalRequests, []);
      } finally {
        await context.close();
      }
    });

    // 8. Original ?state= modes preserved after login; offline 503 path; locked 403 device; optional local key 401 code.
    await test("original ?state= modes, offline 503 login, locked 403 device, optional local key 401 code", async () => {
      for (const [mode, check] of [
        ["readonly", (s) => s.disks[0].center === "ro"],
        ["paused", (s) => s.paused === true],
      ]) {
        const { context, page } = await newSession(`?state=${mode}`);
        try {
          await doLogin(page);
          const st = await page.evaluate(() => window.fixture.state());
          assert.ok(check(st), `?state=${mode} fixture state preserved after login`);
        } finally {
          await context.close();
        }
      }

      // ?state=offline keeps original offline flag, blocks login with 503 until center reconnects.
      const offline = await newSession("?state=offline");
      try {
        assert.equal((await callApi(offline.page, "/api/shares")).status, 401);
        const offlineLogin = await callApi(offline.page, "/api/login", "POST", { name: "admin", password: "islet-demo" });
        assert.equal(offlineLogin.status, 503);
        assert.equal(offlineLogin.data.code, "unavailable");
        await offline.page.evaluate(() => window.fixture.online(true));
        await doLogin(offline.page);
      } finally {
        await offline.context.close();
      }

      const locked = await newSession("?state=locked");
      try {
        const r = await callApi(locked.page, "/api/shares");
        assert.deepEqual(r, { status: 403, data: { code: "device", error: "请使用管理员的 Tailscale 设备访问。" } });
        await locked.page.getByText("请使用管理员的 Tailscale 设备访问。").first().waitFor({ state: "visible" });
        assert.equal(await locked.page.getByText("演示账号 admin · 密码 islet-demo").count(), 0, "no demo hint on device-blocked view");
      } finally {
        await locked.context.close();
      }

      const keyState = await newSession("?state=key");
      try {
        const r = await callApi(keyState.page, "/api/shares");
        assert.deepEqual(r, { status: 401, data: { code: "key", error: "请输入本机管理密钥。" } });
        // UI should route to transport key entry view without demo account hint.
        await keyState.page.getByRole("heading", { name: "验证本机密钥" }).waitFor({ state: "visible" });
        assert.equal(await keyState.page.getByText("演示账号 admin · 密码 islet-demo").count(), 0, "no demo hint on key view");
        const localKey = await keyState.page.evaluate(() => window.fixture.demo.localKey);
        await keyState.page.getByLabel("管理密钥", { exact: true }).fill(localKey);
        await keyState.page.getByRole("button", { name: "验证", exact: true }).click();
        // After transport key accepted, account login view appears and can log in with demo account.
        await doLogin(keyState.page);
      } finally {
        await keyState.context.close();
      }
    });

    // Global no-network and real-API-hit checks.
    const apiHits = hits.filter((p) => p.startsWith("/api/"));
    assert.deepEqual(apiHits, [], `fixture must intercept all /api calls without real HTTP: ${apiHits.join(", ")}`);
    assert.deepEqual(allExternal, [], `no external network requests allowed: ${allExternal.join(", ")}`);
    assert.deepEqual(allPageErrors, [], `no uncaught page errors allowed: ${allPageErrors.join(" | ")}`);
    console.log(results.join("\n"));
    if (testFailures.length) {
      if (process.env.ISLET_NODE_LIBRARY_RUN) throw new Error(`${testFailures.length} node-login test(s) failed`);
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    server.close();
  }
}

export { run };

if (!process.env.ISLET_NODE_LIBRARY_RUN && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
