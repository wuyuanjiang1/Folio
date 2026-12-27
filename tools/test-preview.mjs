// Optional Playwright regression against the all-in-one preview, with no service.
import { createRequire } from 'node:module'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, existsSync, statSync } from 'node:fs'
import assert from 'node:assert/strict'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const requireUI = createRequire(join(root, 'macos/desktop/ui/package.json'))
const { chromium } = requireUI('playwright-core')
const browser = await chromium.launch({
  executablePath:
    process.env.TEST_BROWSER || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  headless: true,
})
try {
  const p = await browser.newPage({ viewport: { width: 1290, height: 886 } })
  const issues = []
  const networkRequests = []
  p.setDefaultTimeout(8000)
  p.on('pageerror', (e) => issues.push('pageerror: ' + String(e)))
  p.on('console', (m) => {
    if (m.type() === 'error') issues.push('console: ' + m.text().slice(0, 160))
  })
  p.on('request', (r) => {
    const url = r.url()
    if (/^https?:/i.test(url)) {
      networkRequests.push(url)
      issues.push('unwanted network request: ' + url.slice(0, 120))
    }
  })
  let path = resolve(process.argv[2] || join(root, 'build/preview/四端交互预览.html'))
  if (path.endsWith('/') || (existsSync(path) && statSync(path).isDirectory())) {
    path = join(path, '四端交互预览.html')
  }
  const shotDir = resolve(
    process.argv[3] || process.env.PREVIEW_SCREENSHOT_DIR || dirname(resolve(path)),
  )
  mkdirSync(shotDir, { recursive: true })
  await p.setViewportSize({ width: 1440, height: 950 })
  await p.goto(pathToFileURL(path).href)
  const frame = () => p.frames()[1]
  const screen = () => p.frameLocator('iframe')
  const button = (name, scope = screen()) => scope.getByRole('button', { name, exact: true })
  const tap = (name, scope) => button(name, scope).click()
  const platform = async (which) => {
    await p.locator('[data-app=' + which + ']').click()
  }
  const color = async (mode, expected = mode) => {
    await p.locator('[data-mode=' + mode + ']').click()
    await screen()
      .locator('html[data-mode=' + mode + '][data-theme=' + expected + ']')
      .waitFor({ state: 'attached' })
  }
  async function theme() {
    await color('dark')
    await color('light')
    await color('auto', 'light')
    await p.emulateMedia({ colorScheme: 'dark' })
    await screen().locator('html[data-theme=dark]').waitFor({ state: 'attached' })
    await p.emulateMedia({ colorScheme: 'light' })
    await screen().locator('html[data-theme=light]').waitFor({ state: 'attached' })
    await tap('切换外观')
    await tap('深色', screen().locator('dialog.id-options'))
    await p.locator('[data-mode=dark][aria-pressed=true]').waitFor()
    await color('light')
  }
  const width = async (w) => {
    await p.setViewportSize({ width: w, height: 780 })
    await p.waitForTimeout(100)
    const rows = await frame().evaluate(() =>
      [
        ...document.querySelectorAll(
          'html,body,.disk,.share-row,.navigation,.page-head,.top,.actions,.screen,.modal,.dialog,.hub-row,.topbar,.id-harbor,.id-contents,.scroll,#workspace',
        ),
      ]
        .filter((e) => e.clientWidth && e.scrollWidth > e.clientWidth + 2)
        .map((e) => [e.className, e.scrollWidth - e.clientWidth]),
    )
    if (rows.length) issues.push('overflow ' + w + ' ' + JSON.stringify(rows))
    await p.setViewportSize({ width: 1440, height: 950 })
    await p.waitForTimeout(80)
  }
  for (const app of ['mac', 'windows']) {
    await platform(app)
    await button('家庭相册').waitFor()
    // Both default desktop windows should fit the seeded pins, complete
    // device list and fixed footer without making the user scroll.
    const shell = p.locator('iframe')
    const prior = await shell.getAttribute('style')
    const [defaultWidth,height,count] = app === 'mac' ? [1100,750,3] : [1120,740,4]
    await shell.evaluate((el,[w,h])=>{
      el.style.cssText = 'flex:none!important;width:'+w+'px!important;height:'+h+'px!important;max-height:none!important;max-width:none!important;min-height:0!important'
    },[defaultWidth,height])
    await screen().locator('.folio-pin').nth(1).waitFor()
    await screen().locator('.device-nav button, .rail-device').nth(count-1).waitFor()
    const stats = await frame().evaluate(() => {
      const rail = document.querySelector('.device-nav, .rail-scroll')
      const buttons = document.querySelectorAll('.device-nav button,.rail-device')
      const foot = document.querySelector('.side-tail,.sidebar-foot').getBoundingClientRect()
      return {height:innerHeight, footer:foot.bottom<=innerHeight+1, rows:Array.from(buttons).filter(b=>{
        const r=b.getBoundingClientRect(), limit=rail.getBoundingClientRect()
        return r.y>=limit.top-1 && r.bottom<=Math.min(limit.bottom,foot.top)+1
      }).length}
    })
    assert.deepEqual(stats,{height,footer:true,rows:count},app+' desktop sidebar visibility')
    await shell.evaluate((el,value)=>{if(value===null) el.removeAttribute('style'); else el.setAttribute('style',value)},prior)
    await theme()
    await tap('查看 MacBook Pro 详情')
    await screen().locator('.id-detail').getByText('MacBook Pro', { exact: true }).waitFor()
    await color('dark')
    assert.equal(await screen().locator('.id-detail strong').textContent(), 'MacBook Pro')
    await tap('影音库')
    await screen().getByText('说明.txt', { exact: true }).waitFor()
    await color('light')
    await tap('磁盘共享')
    await screen()
      .getByRole('heading', { name: app === 'mac' ? '本机共享' : '磁盘共享', exact: true })
      .first()
      .waitFor()
    await width(890)
    await width(1300)
    await tap('设置')
    await screen()
      .getByText(app === 'mac' ? '通用设置' : '设置', { exact: true })
      .first()
      .waitFor()
    console.log('PASS', app, 'theme, details, folder, shares, settings')
  }
  await platform('linux')
  await button('登录').waitFor()
  await theme()
  await tap('登录')
  await button('暂停共享').waitFor()
  await theme()
  const group = (path) => screen().getByRole('group', { name: path + ' 本机权限' })
  await tap('读写', group('/home/islet'))
  await tap('保存更改')
  await tap('取消')
  assert.equal(await frame().evaluate(() => window.fixture.state().disks[0].roots[0].mode), 'ro')
  await tap('保存更改')
  await tap('确认读写并保存')
  await screen().getByText('已保存本机配置').waitFor()
  await tap('暂停共享')
  await tap('暂停共享', screen().locator('dialog'))
  await tap('恢复共享')
  await tap('确认恢复读写')
  await button('暂停共享').waitFor()
  await tap('关闭', group('/home/islet'))
  await frame().evaluate(() => window.fixture.conflict())
  await tap('保存更改')
  await tap('确认读写并保存')
  await tap('重新读取', screen().locator('.banner'))
  await tap('重新读取', screen().locator('dialog'))
  await tap('运行状态')
  await screen().getByText('磁盘适配器').waitFor()
  await tap('目录共享')
  for (const w of [320, 380, 420, 550, 640, 810, 1000, 1080, 1280]) await width(w)
  console.log('PASS Linux confirm/cancel, pause/resume, revision, mobile')
  await tap('退出登录')
  await button('登录').waitFor()
  await platform('center')
  await button('打开 家庭 NAS').waitFor()
  await theme()
  await tap('查看 Ubuntu Server 详情')
  await tap('管理 Ubuntu Server')
  await screen().locator('dialog.modal').first().waitFor()
  await p.keyboard.press('Escape')
  await tap('打开 家庭 NAS')
  await tap('影音库')
  await screen().getByText('说明.txt', { exact: true }).waitFor()
  await tap('设备概览')
  await tap('个人账号')
  await tap('退出登录')
  await button('登录').waitFor()
  await screen().getByLabel('用户名', { exact: true }).fill('admin')
  await screen().getByLabel('密码', { exact: true }).fill('offline-test')
  await tap('登录')
  await button('打开 家庭 NAS').waitFor()
  for (const w of [320, 380, 420, 550, 640, 810, 1000, 1080, 1250]) await width(w)
  console.log('PASS center management, navigation and login, responsive layout')

  // P1 single-file library integration: sidebar tabs, star/recent linkage, files & folders,
  // transfer center, dark/light themes, brand and offline isolation across all four platforms.
  const shot = async (name) => {
    await p.locator('iframe').screenshot({ path: join(shotDir, name), animations: 'disabled' })
  }
  const navBar = () => screen().locator('nav').first()
  const navTap = async (label) => {
    await navBar().getByRole('button', { name: label, exact: true }).click()
  }
  const libTitle = (title) => screen().locator('.id-lib-title').getByText(title, { exact: true })
  const entryRow = (name, deviceLabel) => {
    let rows = screen().locator('.id-lib-row').filter({
      has: screen().locator('.id-lib-name-text').getByText(name, { exact: true }),
    })
    if (deviceLabel) rows = rows.filter({ hasText: deviceLabel })
    return rows.first()
  }
  const searchFor = async (q) => {
    const input = screen().locator('.id-lib-search-input')
    await input.waitFor({ state: 'visible' })
    await input.fill(q)
    await p.waitForTimeout(350)
  }
  const openLibTab = async (label, title = label) => {
    await navTap(label)
    await libTitle(title).waitFor({ state: 'visible' })
  }
  const closeOpenDialogs = async () => {
    for (let i = 0; i < 4 && (await screen().locator('dialog[open]').count()); i++) {
      await p.keyboard.press('Escape')
      await p.waitForTimeout(180)
      if (await screen().locator('dialog[open]').count()) {
        const closeBtn = screen().locator('dialog[open]').getByRole('button', { name: '关闭' }).first()
        if (await closeBtn.count()) await closeBtn.click({ force: true }).catch(() => {})
      }
    }
    assert.equal(await screen().locator('dialog[open]').count(), 0, 'dialogs closed')
  }

  for (const app of ['mac', 'windows', 'linux', 'center']) {
    await platform(app)
    const slug = app

    // Linux console starts logged out: sign in explicitly with the demo account.
    if (app === 'linux') {
      await screen().getByRole('heading', { name: '登录共享管理', exact: true }).waitFor()
      await shot('linux-login-light.png')
      await screen().getByLabel('用户名', { exact: true }).fill('admin')
      await screen().getByLabel('密码', { exact: true }).fill('islet-demo')
      await tap('登录')
      await button('暂停共享').waitFor()
      await screen().locator('nav .nav-link[data-focus="nav-search"]').waitFor()
    } else {
      await button('打开 家庭 NAS').waitFor()
    }

    await color('light')
    await p.locator('iframe').screenshot({ path: join(shotDir, slug + '-0-home-light.png'), animations: 'disabled' })

    // Brand checks: outer preview shell and inner application both say Folio 书匣.
    assert.match((await p.locator('header .brand').textContent()) || '', /Folio\s*书匣/)
    const innerBrand = ((await screen().locator('.brand, .node-brand').first().textContent()) || '').replace(/\s+/g, '')
    assert.ok(innerBrand.includes('Folio') && innerBrand.includes('书匣'), app + ' brand: ' + innerBrand)

    // 1. Sidebar direct navigation to 全局搜索 and global search across devices.
    await openLibTab('全局搜索')
    assert.equal(
      await navBar().getByRole('button', { name: '全局搜索', exact: true }).getAttribute('aria-current'),
      'page',
    )
    await screen().locator('.id-lib-device-row').first().waitFor()
    await searchFor('海岸日落')
    assert.ok((await screen().locator('.id-lib-row').count()) >= 4, app + ' global search rows')
    await entryRow('海岸日落.png', '家庭 NAS').waitFor()
    await color('dark')
    assert.equal(await screen().locator('.id-lib-search-input').inputValue(), '海岸日落')
    await p.waitForTimeout(350)
    await shot(`${slug}-1-search-dark.png`)
    await color('light')

    // Unmatched query shows an empty state without errors.
    await searchFor('不存在的关键字xyz')
    await screen().locator('.id-lib-state').getByText('未找到匹配项目', { exact: true }).waitFor()

    // 2. 收藏联动: star in search -> appears in 我的收藏 -> unstar removes it.
    await searchFor('海岸日落.png')
    const coastalRow = entryRow('海岸日落.png', '家庭 NAS')
    await coastalRow.waitFor()
    const coastalStar = coastalRow.locator('.id-lib-star')
    if ((await coastalStar.getAttribute('aria-pressed')) === 'true') await coastalStar.click()
    await coastalRow.locator('.id-lib-star[aria-pressed=false]').waitFor()
    await coastalStar.click()
    await coastalRow.locator('.id-lib-star[aria-pressed=true]').waitFor()
    await openLibTab('我的收藏')
    await entryRow('海岸日落.png', '家庭 NAS').waitFor()
    await shot(`${slug}-4-saved-light.png`)

    // Open seeded folder 旅行照片 from Saved -> folder contents -> star a file inside.
    await entryRow('旅行照片', '家庭 NAS').locator('.id-lib-name-btn').click()
    await screen().locator('.id-lib-breadcrumbs').getByText('旅行照片', { exact: true }).first().waitFor()
    await entryRow('海岛清晨.jpg', '家庭 NAS').waitFor()
    await entryRow('行程备忘.md').first().waitFor()
    await entryRow('海岛清晨.jpg', '家庭 NAS').locator('.id-lib-star').click()
    await entryRow('海岛清晨.jpg', '家庭 NAS').locator('.id-lib-star[aria-pressed=true]').waitFor()
    await shot(`${slug}-2-folder-light.png`)
    await openLibTab('我的收藏')
    await entryRow('海岛清晨.jpg', '家庭 NAS').waitFor()
    await entryRow('海岸日落.png', '家庭 NAS').locator('.id-lib-star').click()
    await p.waitForTimeout(300)
    assert.equal(await entryRow('海岸日落.png', '家庭 NAS').count(), 0, app + ' unstar removes from saved')

    // Native device browser star linkage + reveal from 我的收藏 (Mac / Windows / Center).
    if (app !== 'linux') {
      if (app === 'mac') {
        await screen().locator('nav.sidebar .device-nav').getByRole('button', { name: /家庭 NAS/ }).click()
      } else if (app === 'windows') {
        await screen().locator('.rail-devices').getByRole('button', { name: /家庭 NAS/ }).click()
      } else {
        await navBar().locator('.nav-device').filter({ hasText: '家庭 NAS' }).click()
      }
      await screen().getByRole('button', { name: '影音库', exact: true }).first().click()
      const nativeStar = screen().locator('button[aria-label="收藏 海岸日落.png"]')
      await nativeStar.waitFor()
      await nativeStar.click()
      await screen().locator('button[aria-label="取消收藏 海岸日落.png"]').waitFor()
      await openLibTab('我的收藏')
      const linkedRow = entryRow('海岸日落.png', '家庭 NAS')
      await linkedRow.waitFor()
      await linkedRow.getByRole('button', { name: '在原设备中定位' }).click()
      await screen().locator('.id-lib').waitFor({ state: 'detached' })
      await screen().getByText('海岸日落.png', { exact: true }).first().waitFor()
      await p.waitForTimeout(250)
    }

    // 3. 最近访问: opening folder and file records visits in 最近访问.
    await openLibTab('全局搜索')
    await searchFor('旅行照片')
    await entryRow('旅行照片', '家庭 NAS').locator('.id-lib-name-btn').click()
    await entryRow('说明.txt', '家庭 NAS').waitFor()
    await entryRow('说明.txt', '家庭 NAS').locator('.id-lib-name-btn').click()
    await screen().locator('dialog[open]').first().waitFor()
    await screen().locator('dialog[open]').getByText('说明.txt', { exact: true }).first().waitFor()
    await frame().waitForFunction(() => {
      const d = document.querySelector('dialog[open]')
      const ta = d?.querySelector('textarea')
      return ta ? ta.value.includes('示例') : (d?.textContent || '').includes('示例')
    })
    await closeOpenDialogs()
    await openLibTab('最近访问')
    await entryRow('说明.txt').first().waitFor()
    await entryRow('旅行照片').first().waitFor()
    await shot(`${slug}-5-recent-light.png`)

    // 4. 传输中心直达: leaving library to non-library page, then direct sidebar 传输中心.
    if (app === 'linux') {
      await navTap('目录共享')
      await button('暂停共享').waitFor()
    } else if (app === 'mac') {
      await navTap('磁盘共享')
      await screen().getByRole('heading', { name: '本机共享', exact: true }).waitFor()
    } else if (app === 'windows') {
      await navTap('磁盘共享')
      await screen().getByRole('heading', { name: '磁盘共享', exact: true }).waitFor()
    } else {
      await navBar().getByRole('button', { name: '设备概览', exact: true }).click()
      await button('打开 家庭 NAS').waitFor()
    }
    assert.equal(await screen().locator('.id-lib').count(), 0)
    await openLibTab('传输中心')
    await screen().locator('.id-lib-task').first().waitFor()

    // File download queued from library search -> shows in 传输中心.
    await openLibTab('全局搜索')
    await searchFor('海岛清晨.jpg')
    await entryRow('海岛清晨.jpg').getByRole('button', { name: '下载此文件' }).click()
    await screen().locator('.id-lib-toast').getByText(/已提交下载任务/).first().waitFor()

    // Cross-device copy with a folder + a file -> jumps straight to 传输中心.
    await searchFor('旅行照片')
    await entryRow('旅行照片', '家庭 NAS').getByRole('checkbox').check()
    await searchFor('海岸日落.png')
    await entryRow('海岸日落.png', '家庭 NAS').getByRole('checkbox').check()
    await screen().locator('.id-lib-batch').getByText('已选 2 项', { exact: true }).waitFor()
    await screen().locator('.id-lib-batch').getByRole('button', { name: '跨设备复制', exact: true }).click()
    const picker = screen().locator('dialog[open]').last()
    await picker.getByText('复制到…', { exact: true }).waitFor()
    await picker.locator('select.id-lib-picker-device').selectOption('dev-work')
    await p.waitForTimeout(350)
    await picker.locator('[data-action="pick-folder"]').first().click()
    await picker.locator('[data-action="confirm-copy"]').click()

    // Copy completion lands directly on 传输中心.
    await libTitle('传输中心').waitFor()
    assert.equal(
      await navBar().getByRole('button', { name: '传输中心', exact: true }).getAttribute('aria-current'),
      'page',
    )
    await screen().locator('.id-lib-task').getByText('跨设备', { exact: true }).first().waitFor()
    await p.waitForTimeout(400)
    await color('dark')
    await p.waitForTimeout(350)
    await shot(`${slug}-3-transfers-dark.png`)
    await color('light')

    // Narrow viewport smoke check inside library.
    await width(890)
    await libTitle('传输中心').waitFor()
    assert.ok((await screen().locator('.id-lib-task').count()) >= 3, app + ' transfer center tasks')
    console.log('PASS', slug, 'P1 library sidebar/search/saved/recent/transfers/files+folders/themes/brand')
  }

  assert.deepEqual(networkRequests, [])
  assert.deepEqual(issues, [])
  console.log('PASS no external HTTP traffic or browser errors')
  console.log('Screenshots saved in ' + shotDir)
} finally {
  await browser.close()
}
