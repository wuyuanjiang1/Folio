// Use an isolated browser profile and mock only the Tauri boundary. No production state.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const requireUI = createRequire(new URL('../desktop/ui/package.json', import.meta.url))
const { chromium } = requireUI('playwright-core')
const { preview } = await import(requireUI.resolve('vite'))
const server = await preview({
  root: fileURLToPath(new URL('../desktop/ui', import.meta.url)),
  preview: { host: '127.0.0.1', port: 0, open: false },
})
const url = server.resolvedUrls.local[0]
const paths = ['Microsoft Edge', 'Google Chrome', 'Chromium'].map(
  (n) => '/Applications/' + n + '.app/Contents/MacOS/' + n,
)
const browser = await chromium.launch({
  executablePath: process.env.TEST_BROWSER || paths.find(existsSync),
  headless: true,
})
const p = await browser.newPage({ viewport: { width: 1100, height: 750 } })
p.setDefaultTimeout(4500)
const errors = []
p.on('pageerror', (e) => errors.push(String(e)))
await p.addInitScript({ path: fileURLToPath(new URL('browser-fixture.js', import.meta.url)) })
const button = (name) => p.getByRole('button', { name, exact: true })
const click = (name) => button(name).click()
const seen = (text) => p.getByText(text, { exact: true }).filter({ visible: true }).first().waitFor()
const label = (name) => p.getByLabel(name, { exact: true })
const payload = (op) =>
  p.evaluate((key) => window.calls.filter((c) => c.op === key).map((c) => c.args.payload), op)
const nav = (name) => p.locator('.nav-pages').getByRole('button', { name, exact: true }).click()
const requests = async (op = 'library') => (await payload(op)).map((item) => JSON.parse(item.Code))
const queued = () =>
  p.evaluate(() => window.calls.filter((c) => c.op === 'queue_downloads').map((c) => c.args))
const checkWidth = async () =>
  assert.deepEqual(
    await p.evaluate(() =>
      Array.from(
        document.querySelectorAll(
          '.scroll,.toolbar,.action-bar,.shell,.sidebar,.file-selection,.file-row,.library-host,.id-lib',
        ),
      )
        .filter((e) => e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1)
        .map((e) => e.className),
    ),
    [],
  )
const checkSharingSpacing = async () => {
  const metrics = await p.locator('.heading.locations').evaluate((heading) => {
    const box = (el) => el.getBoundingClientRect()
    const add = box(heading.querySelector('button'))
    const drives = heading.nextElementSibling
    const row = drives.querySelector('.drive-row:only-child')
    const style = row && getComputedStyle(row)
    return {
      above: add.top - box(heading.previousElementSibling).bottom,
      below: box(drives).top - add.bottom,
      rounded: !style || (parseFloat(style.borderTopRightRadius) > 0 && parseFloat(style.borderBottomRightRadius) > 0),
    }
  })
  assert.ok(metrics.above >= 16 && metrics.below >= 12, 'Shared locations header spacing ' + JSON.stringify(metrics))
  assert.ok(metrics.rounded, 'A single selected volume should follow both corners of the card')
  await checkWidth()
}
try {
  await p.goto(url)
  await seen('项目归档')
  await checkWidth()
  await click('列表视图')
  await p.locator('.compact').waitFor()
  await click('网格视图')
  await p.getByPlaceholder('搜索设备或位置').fill('相册')
  assert.equal(await p.locator('.id-place').count(), 1)
  await click('清除')
  await p.getByText('影音库', { exact: true }).click()
  await seen('说明.txt')
  await click('网格视图')
  await click('说明.txt')
  await p.locator('dialog pre').waitFor()
  assert.match(await p.locator('dialog pre').textContent(), /<示例标签>/)
  await p.keyboard.press('Escape')
  await click('海岸日落.png')
  await p.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth > 0)
  await click('关闭')
  await click('另存为 旅行纪录片.mp4')
  await p.locator('.download.working').waitFor()
  await click('磁盘共享')
  await p.locator('.download.working').waitFor()
  assert.equal(await button('更换配对').isDisabled(), true)
  await click('取消下载')
  await click('确认取消')
  await p.locator('.download.canceled').waitFor()
  await click('关闭下载提示')
  await p.locator('.download').waitFor({ state: 'hidden' })
  assert.equal((await payload('fileCancel')).length, 1)
  console.log('PASS browsing, search, view toggle, previews, global download, cancel')
  await checkSharingSpacing()
  await click('更换配对')
  await checkSharingSpacing()
  assert.equal(await label('选择 Macintosh HD').isChecked(), false)
  await label('一次性配对码').fill('preview.invalid:16213|fake-pin|fake-code')
  await label('选择 Studio SSD').check()
  await click('配对并共享')
  assert.match(await p.locator('dialog').textContent(), /preview.invalid:16213/)
  assert.doesNotMatch(await p.locator('dialog').textContent(), /fake-code|fake-pin|Macintosh HD/)
  await click('取消')
  await click('取消更换')
  assert.equal(await label('选择 Macintosh HD').isChecked(), true)
  await label('Macintosh HD 权限').selectOption('write')
  await click('刷新磁盘')
  await click('设置')
  await click('磁盘共享')
  assert.equal(await label('Macintosh HD 权限').inputValue(), 'write')
  await click('应用共享')
  await button('确认系统盘读写').waitFor()
  assert.equal((await payload('apply')).length, 0)
  await click('取消')
  await click('应用共享')
  await click('确认系统盘读写')
  await seen('共享设置已更新')
  const applied = (await payload('apply'))[0]
  assert.equal(applied.ConfirmSystemWrite, true)
  assert.deepEqual(
    applied.Shares.map((x) => x.Path),
    ['/'],
  )
  await click('暂停共享')
  await click('确认暂停')
  await button('恢复共享').waitFor()
  assert.deepEqual(await payload('pause'), [{ Op: 'pause' }])
  await click('恢复共享')
  await click('确认系统盘读写')
  await label('选择 Macintosh HD').uncheck()
  await click('添加文件夹')
  await label('旅行照片 权限').waitFor()
  assert.equal(await label('旅行照片 权限').inputValue(), 'read')
  await p.evaluate(() => window.fixture.target('sharing', '/Volumes/Other/设计'))
  await label('设计 权限').waitFor()
  assert.equal((await payload('apply')).length, 2)
  await checkWidth()
  console.log('PASS draft retention, explicit system write, pause/resume, picker, Finder candidate')
  await click('设置')
  await p.getByRole('switch').click()
  await p.locator('[role=switch][aria-checked=true]').waitFor()
  await click('深色')
  assert.equal(await p.locator('html').getAttribute('data-theme'), 'dark')
  await p.emulateMedia({ colorScheme: 'light' })
  await click('自动')
  await p.emulateMedia({ colorScheme: 'dark' })
  await p.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await p.setViewportSize({ width: 700, height: 490 })
  await checkWidth()
  await click('设备文件')
  await seen('说明.txt')
  await checkWidth()
  await click('另存为 说明.txt')
  await p.evaluate(() => window.fixture.finishDownload())
  await p.locator('.download.done').waitFor()
  await click('关闭下载提示')
  await click('后退')
  await seen('项目归档')
  await checkWidth()
  await click('前进')
  await seen('说明.txt')
  await click('磁盘共享')
  await checkWidth()
  console.log('PASS settings, theme tracking, history, narrow layout, completed save')
  await p.goto(url + '?state=unpaired')
  await click('前往配对')
  await checkWidth()
  await label('一次性配对码').fill('fictional-code')
  await click('仅配对')
  await button('浏览设备').waitFor()
  assert.equal((await payload('apply')).length, 0)
  await click('浏览设备')
  await seen('等待浏览授权')
  await p.evaluate(() => window.fixture.grant())
  await click('重新加载')
  await seen('项目归档')
  await p.goto(url + '?state=partial')
  await seen('项目归档')
  await seen('1 台设备的共享位置暂时无法读取。')
  await p.goto(url + '?state=empty')
  await seen('暂无在线设备')
  await p.goto(url + '?state=offline')
  await seen('无法读取此位置')
  await p.goto(url + '?state=error')
  await seen('无法连接存储服务')
  assert.deepEqual(errors, [])
  console.log('PASS pair-only, denied, retry, empty, offline and service failure')

  await p.addInitScript({ path: fileURLToPath(new URL('library-fixture.js', import.meta.url)) })
  await p.goto(url)
  await seen('项目归档')
  const filter = p.getByPlaceholder('搜索设备或位置')
  await filter.fill('说明.txt')
  await filter.press('Enter')
  const source = p.locator('.id-lib-row[data-entry-key$="影音库/说明.txt"]')
  await source.waitFor()
  assert.equal(await p.locator('.id-lib-rail').isVisible(), false)
  assert.equal(await source.locator('.id-lib-name-text').textContent(), '说明.txt')
  assert.equal(await source.locator('.id-lib-cell-dev').isVisible(), true)
  assert.equal((await requests()).find((r) => r.op === 'search').q, '说明.txt')
  assert.equal(await p.locator('.nav-pages [aria-current]').innerText(), '全局搜索')
  await source.locator('.id-lib-name-btn').click()
  await p.locator('dialog pre').waitFor()
  const fromSearch = (await payload('filePreview')).at(-1)
  assert.equal(fromSearch.Path, '家庭 NAS/影音库/说明.txt')
  assert.equal(fromSearch.Modified, Date.parse('2026-12-21T08:30:00Z') / 1000)
  await click('关闭')
  await p.evaluate(() => window.fixture.cancelPicker())
  await source.locator('[data-action="download-one"]').click()
  assert.deepEqual((await queued()).at(-1), {
    items: [{ path: fromSearch.Path, size: fromSearch.Size, dir: false, modified: fromSearch.Modified }],
  })
  await source.locator('[data-action="reveal"]').click()
  await p.locator('.file-row.located .file-label').waitFor()
  assert.equal(await p.locator('.file-row.located strong').innerText(), '说明.txt')
  await button('取消收藏 说明.txt').waitFor()
  await click('取消收藏 说明.txt')
  await click('收藏 说明.txt')
  await button('取消收藏 说明.txt').waitFor()
  await click('收藏 海岸日落.png')
  await button('取消收藏 海岸日落.png').waitFor()
  await click('海岸日落.png')
  await p.locator('dialog img').waitFor()
  await click('关闭')
  assert.ok(
    (await requests()).some(
      (r) => r.op === 'visit' && r.device === 'dev-nas' && r.path === '影音库/海岸日落.png',
    ),
  )
  await nav('我的收藏')
  await p.locator('.id-lib-row[data-entry-key$="影音库/海岸日落.png"]').waitFor()
  const offline = p.locator('.id-lib-row[data-entry-key$="工作盘/说明.txt"]')
  assert.equal(await offline.locator('input').isDisabled(), true)
  assert.equal(await offline.locator('[data-action="download-one"]').isDisabled(), true)
  await nav('最近访问')
  await p.locator('.id-lib-row[data-entry-key$="影音库/海岸日落.png"]').waitFor()
  await checkWidth()
  console.log('PASS global search, native preview, reveal, live stars, recent and offline restrictions')

  await nav('设备文件')
  await label('全选本页').check()
  await seen('已选 8 项')
  await checkWidth()
  await click('网格视图')
  await checkWidth()
  await click('取消选择')
  await label('选择 旅行照片').check()
  await label('选择 说明.txt').check()
  await p.evaluate(() => window.fixture.cancelPicker())
  await click('保存到本机')
  await seen('已选 2 项')
  await click('保存到本机')
  await p.locator('.id-lib[data-tab="transfers"]').waitFor()
  const args = (await queued()).slice(1)
  assert.equal(args.length, 2)
  assert.deepEqual(args[0], args[1])
  assert.deepEqual(args[1], {
    items: [
      {
        path: '家庭 NAS/影音库/旅行照片',
        dir: true,
        size: 0,
        modified: Date.parse('2026-12-22T08:30:00Z') / 1000,
      },
      { path: fromSearch.Path, dir: false, size: fromSearch.Size, modified: fromSearch.Modified },
    ],
  })
  const movie = p.locator('.id-lib-task').filter({ hasText: '旅行纪录片.mp4' }).first()
  await movie.getByRole('button', { name: '继续' }).click()
  await movie.getByRole('button', { name: '暂停' }).click()
  await movie.getByRole('button', { name: '继续' }).waitFor()
  const local = await requests('localTasks')
  assert.deepEqual(
    local.filter((r) => r.op === 'control').map((r) => r.action),
    ['resume', 'pause'],
  )
  assert.ok(local.every((r) => r.op === 'control' || r.op === 'tasks'))
  await checkWidth()
  await nav('设备文件')
  await click('下载文件夹 设计素材')
  await p.locator('.id-lib[data-tab="transfers"]').waitFor()
  assert.equal((await queued()).at(-1).items[0].path, '家庭 NAS/影音库/设计素材')
  console.log('PASS list and grid selection, canceled picker, file/folder queues and local controls')

  await nav('设备文件')
  await click('列表视图')
  await label('选择 旅行照片').check()
  await label('选择 说明.txt').check()
  const grantCopy = (enabled) =>
    p.evaluate((value) => {
      window.isletFixtureOptions({ canTransfer: value })
      window.dispatchEvent(new Event('focus'))
    }, enabled)
  await grantCopy(false)
  await seen('请在中心网页为这台 Mac 单独开启「跨设备复制」授权。')
  assert.equal(await button('跨设备复制').isDisabled(), true)
  await checkWidth()
  await grantCopy(true)
  await p.locator('.file-selection button:has-text("跨设备复制"):enabled').waitFor()
  await p.evaluate(() => window.isletFixtureOptions({ canTransfer: false }))
  await click('跨设备复制')
  await p.locator('.file-selection button:has-text("跨设备复制"):disabled').waitFor()
  assert.equal(await p.locator('dialog[open]').count(), 0)
  assert.equal(
    (await requests()).some((r) => r.op === 'copy'),
    false,
  )
  await grantCopy(true)
  await click('跨设备复制')
  await label('目标设备').selectOption('dev-work')
  await p.locator('[data-action="pick-folder"][data-path="工作资料"]').click()
  await p.locator('[data-action="confirm-copy"]').click()
  await p.locator('dialog').waitFor({ state: 'hidden' })
  const copy = (await requests()).find((r) => r.op === 'copy')
  assert.deepEqual(copy, {
    op: 'copy',
    to: 'dev-work',
    target: '工作资料',
    items: [
      { device: 'dev-nas', path: '影音库/旅行照片' },
      { device: 'dev-nas', path: '影音库/说明.txt' },
    ],
  })
  await nav('传输中心')
  await p.locator('.id-lib-task').first().waitFor()
  await checkWidth()
  await p.goto(url + '?state=large')
  await seen('项目归档')
  await p.getByPlaceholder('搜索设备或位置').fill('说明.txt')
  await p.getByPlaceholder('搜索设备或位置').press('Enter')
  await source.locator('[data-action="reveal"]').click()
  await p.locator('.file-row.located').waitFor()
  assert.equal(
    await p.locator('.file-row.located .file-label').evaluate((el) => el === document.activeElement),
    true,
  )
  assert.equal(await button('上一页').isDisabled(), false)
  await click('上一页')
  await label('全选本页').check()
  await seen('已选 100 项')
  await click('下一页')
  assert.equal(await p.locator('.file-selection').count(), 0)
  await label('选择 说明.txt').check()
  const grantBrowse = (enabled) =>
    p.evaluate((value) => {
      window.fixture.grant(value)
      window.dispatchEvent(new Event('focus'))
    }, enabled)
  await grantBrowse(false)
  await seen('等待浏览授权')
  assert.equal(await p.locator('.file-row').count(), 0)
  assert.equal(await p.locator('.file-selection').count(), 0)
  await grantBrowse(true)
  await button('说明.txt').waitFor()
  await checkWidth()
  console.log('PASS active permission revocation and highlighting across page boundaries')
  await p.goto(url + '?state=denied')
  await nav('全局搜索')
  await p
    .locator('.id-lib')
    .getByText(/客户端浏览/)
    .first()
    .waitFor()
  await p.goto(url + '?state=unpaired')
  await nav('我的收藏')
  await click('前往配对')
  await label('一次性配对码').waitFor()
  await p.goto(url + '?state=singleDrive')
  await click('磁盘共享')
  await p.locator('.drive-row.selected:only-child').waitFor()
  await label('Macintosh HD 权限').selectOption('write')
  for (const [width, height, mode] of [[1160, 760, '深色'], [700, 490, '浅色']]) {
    await p.setViewportSize({ width, height })
    await click('设置')
    await click(mode)
    await click('磁盘共享')
    await checkSharingSpacing()
    if (process.env.FOLIO_SHARING_SHOTS) {
      await p.mouse.move(2, 2)
      await p.screenshot({
        path: process.env.FOLIO_SHARING_SHOTS + '/sharing-' + width + '.png',
        animations: 'disabled',
      })
    }
  }
  console.log('PASS sharing card gaps and rounded single volume in dark and light modes')

  // Routine polls must never re-enumerate disks; only entering sharing, manual
  // refresh, or sharing changes may request Code:'refresh'.
  await p.clock.install({ time: Date.now() })
  await p.goto(url)
  await seen('项目归档')
  const refreshScans = async () =>
    (await payload('state')).filter((s) => s.Code === 'refresh').length
  const advance = async (ms) => {
    await p.clock.runFor(ms)
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  assert.equal(await refreshScans(), 0, 'landing on files must not enumerate disks')
  await advance(34000)
  assert.equal(await refreshScans(), 0, 'idle files page must not enumerate disks')

  await nav('磁盘共享')
  await p.locator('.drive-row').first().waitFor()
  await p.waitForFunction(() => window.calls.some((c) => c.op === 'state' && c.args.payload.Code === 'refresh'))
  assert.equal(await refreshScans(), 1, 'entering sharing scans once')
  await advance(35000)
  assert.equal(await refreshScans(), 1, 'idle sharing page must not periodically enumerate disks')

  await click('刷新磁盘')
  await p.waitForFunction(() => window.calls.filter((c) => c.op === 'state' && c.args.payload.Code === 'refresh').length === 2)
  assert.equal(await refreshScans(), 2, 'manual refresh still scans disks')

  await label('Macintosh HD 权限').selectOption('write')
  await click('应用共享')
  await click('确认系统盘读写')
  await seen('共享设置已更新')
  await p.waitForFunction(() => window.calls.filter((c) => c.op === 'state' && c.args.payload.Code === 'refresh').length === 3)
  assert.equal(await refreshScans(), 3, 'share apply still rescans disks')
  await advance(31000)
  assert.equal(await refreshScans(), 3, 'no periodic enumeration after share apply')
  assert.deepEqual(errors, [])
  console.log('PASS sharing disk enumeration only on entry, manual refresh and share changes')
  console.log('PASS transfer authorization, copy references, narrow transfer layout, denied and unpaired')
} finally {
  await browser.close()
  await server.close()
}
