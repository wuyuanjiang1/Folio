import { h, btn, icon, formatSize, formatTime } from './ui.js'
import { blueprint, glyph } from './stylekit.js'

export function deviceSymbol(info) {
  if (info.kind === 'local' || /nas|server|ubuntu|存储|服务器|飞牛/i.test(info.name)) return 'nas'
  if (/book|laptop|mac|笔记本/i.test(info.name)) return 'laptop'
  return 'screen'
}
const mounts = (d) => (Array.isArray(d.disks) && d.disks.length ? d.disks : d.spaces || [])
const type = (d) =>
  d.disks?.length ? '受管节点' : { agent: '客户端', sftp: 'SFTP', local: '本机存储' }[d.kind] || '预设目录'
const titleOf = (d) => d.name || '未命名设备'
function mode(d) {
  if (!d.online) return '离线'
  if (d.disks?.length && d.disks.every((v) => !v.enabled)) return '未共享'
  if (!d.writable) return '只读'
  if (
    d.disks?.some((v) => v.enabled && (!v.writable || v.limits?.includes('r'))) ||
    d.spaces?.some((s) => s.readOnly)
  )
    return '部分读写'
  return '读写'
}
function state(d) {
  return h(
    'span',
    { class: 'hub-state ' + (d.online ? 'connected' : '') },
    h('i'),
    d.online ? '在线' : '离线',
  )
}
function capacity(info) {
  // Several shares can point at the very same physical disk. Only use its
  // capacity once. Missing stats mean "unknown", not zero bytes available.
  const found = new Set()
  let total = 0,
    free = 0
  for (const p of mounts(info)) {
    if (!p.total || p.free < 0 || p.free > p.total || !Number.isFinite(p.free) || !Number.isFinite(p.total))
      continue
    const id = p.id || p.disk
    if (id != null && found.has(id)) continue
    found.add(id)
    total += p.total
    free += p.free
  }
  if (!total) return null
  return { total, free, used: Math.round((1 - free / total) * 100) }
}
function track(used) {
  return h(
    'span',
    { class: 'hub-track' + (used > 90 ? ' almost-full' : ''), title: '已用 ' + used + '%' },
    h('i', { style: { width: used + '%' } }),
  )
}
function storage(info) {
  const c = capacity(info)
  if (!c) return h('span', { class: 'muted' }, '未报告容量')
  const description = formatSize(c.free) + ' 可用 / ' + formatSize(c.total)
  return h(
    'div',
    { class: 'hub-size', title: description },
    h(
      'div',
      { class: 'hub-size-meta' },
      h('span', {}, formatSize(c.free) + ' 可用'),
      h('span', {}, c.used + '%'),
    ),
    track(c.used),
  )
}
function symbol(info) {
  return h('span', { class: 'hub-symbol' }, glyph(deviceSymbol(info), 21))
}
function disk(info, p, i, open) {
  const enabled = p.enabled !== false && p.available !== false
  const name = p.name || p.path || '存储卷 ' + (i + 1)
  const path = info.disks?.length ? p.name : p.path
  const permission = !enabled
    ? '未共享'
    : p.readOnly || p.writable === false || !info.writable
      ? '只读'
      : p.limits?.includes('r')
        ? '部分读写'
        : '读写'
  const caption = p.total && p.free >= 0 ? formatSize(p.free) + ' 可用' : '容量未知'
  const item = h(
    'button',
    {
      class: 'hub-volume',
      type: 'button',
      disabled: !enabled,
      title: name + ' · ' + permission + ' · ' + caption,
      onclick: () => open(info.id, path || ''),
    },
    glyph('drive', 16),
    h('span', { class: 'hub-ellipsis' }, name),
    h('small', {}, enabled ? caption : permission),
    glyph('next', 13),
  )
  return item
}
function detail(info, actions) {
  const name = titleOf(info),
    c = capacity(info)
  const last = new Date(info.last)
  const when = Number.isNaN(last.getTime()) || last.getFullYear() <= 1 ? '尚未扫描' : formatTime(info.last)
  const stat = (k, v) => h('div', { class: 'hub-stat' }, h('span', {}, k), h('b', {}, v))
  const side = h(
    'aside',
    { class: 'hub-detail', 'aria-label': '设备详情' },
    h('div', { class: 'id-drawing' }, blueprint(deviceSymbol(info))),
    h('div', { class: 'hub-focus-name' }, h('h2', { class: 'hub-ellipsis', title: name }, name), state(info)),
  )
  if (c)
    side.append(
      h(
        'div',
        { class: 'hub-totals' },
        h('span', {}, h('strong', {}, formatSize(c.total - c.free)), ' 已用'),
        h('span', {}, '共 ' + formatSize(c.total)),
      ),
      track(c.used),
    )
  side.append(
    stat('已索引', (info.files || 0).toLocaleString('zh-CN') + ' 个文件'),
    stat('文件大小', formatSize(info.bytes)),
    stat('最近扫描', info.scanning ? '正在扫描' : when),
  )
  if (info.kind === 'agent') {
    side.append(
      stat('客户端浏览', info.explorer ? '已授权' : '未授权'),
      stat('客户端跨设备复制', info.explorer && info.transfer === true ? '已授权' : '未授权'),
    )
  }
  const volumes = mounts(info)
  if (volumes.length)
    side.append(h('div', { class: 'hub-volumes' }, ...volumes.map((p, i) => disk(info, p, i, actions.open))))
  const open = btn(info.online ? '打开设备' : '查看离线索引', () => actions.open(info.id), 'primary', 'arrow')
  const controls = h('div', { class: 'hub-detail-actions' }, open)
  if (actions.canManage(info))
    controls.append(btn('管理', (e) => actions.manage(info, e.currentTarget), 'secondary', 'settings'))
  side.append(controls)
  return side
}

export function overview(devices, actions) {
  const page = h('section', { class: 'hub' })
  const online = devices.filter((d) => d.online).length
  const intro = h(
    'div',
    { class: 'hub-intro' },
    h(
      'div',
      { class: 'hub-heading' },
      h('h1', {}, '设备概览'),
      h(
        'span',
        { class: 'hub-subtitle' },
        h('i'),
        online + ' 台在线',
        h('em'),
        devices.length - online + ' 台离线',
      ),
    ),
  )
  page.append(intro)
  if (!devices.length) {
    page.append(
      h(
        'div',
        { class: 'hub-empty' },
        glyph('nas', 38),
        h('h2', {}, '还没有设备'),
        h(
          'p',
          {},
          actions.linkLocal
            ? '当前配对仅限本机。接入其他设备前，请先设置中心的内网监听地址。'
            : '可通过一次性配对码连接客户端，或添加 SFTP 存储。',
        ),
        btn('添加设备', (e) => actions.add(e.currentTarget), 'primary', 'plus'),
      ),
    )
    return page
  }
  const search = h('input', {
    placeholder: '搜索设备或存储卷',
    'aria-label': '搜索设备或存储卷',
    title: '输入关键词筛选设备，按回车全局搜索文件',
    enterkeyhint: 'search',
    type: 'search',
    autocomplete: 'off',
  })
  const filter = h(
    'select',
    { 'aria-label': '筛选设备' },
    h('option', { value: 'all' }, '全部设备'),
    h('option', { value: 'online' }, '仅在线'),
    h('option', { value: 'offline' }, '仅离线'),
  )
  const toggle = btn(
    '',
    () => {
      collapsed = !collapsed
      draw()
    },
    'icon',
    'grid',
  )
  toggle.replaceChildren(glyph('panel', 17))
  toggle.setAttribute('aria-label', '设备详情')
  toggle.title = '显示或隐藏设备详情'
  const find = h('form', {
    class: 'hub-find', role: 'search',
    onsubmit: e => { e.preventDefault(); actions.search(search.value.trim()) }
  }, glyph('search', 16), search, h('button', {
    type: 'submit', class: 'hub-find-go', 'aria-label': '全局搜索文件', title: '回车全局搜索文件'
  }, '全局搜索 ↵'))
  const controls = h('div', { class: 'hub-controls' }, find, filter, toggle)
  intro.append(controls)
  const workspace = h('div', { class: 'hub-workspace' })
  page.append(workspace)
  let selected = devices.find((x) => x.online) || devices[0]
  let collapsed = false
  function draw() {
    const q = search.value.trim().toLowerCase()
    const list = devices.filter((d) => {
      if ((filter.value === 'offline' && d.online) || (filter.value === 'online' && !d.online)) return false
      return [titleOf(d), type(d), ...mounts(d).map((p) => p.name || p.path)].some((v) =>
        String(v || '')
          .toLowerCase()
          .includes(q),
      )
    })
    workspace.classList.toggle('hub-compact', collapsed)
    toggle.setAttribute('aria-pressed', String(!collapsed))
    workspace.replaceChildren()
    if (!list.length) {
      workspace.append(
        h(
          'div',
          { class: 'hub-empty' },
          glyph('search', 30),
          h('h2', {}, '没有匹配的设备'),
          q ? btn('全局搜索文件', () => actions.search(search.value.trim()), 'primary', 'search') : null,
          btn(
            '清除筛选',
            () => {
              search.value = ''
              filter.value = 'all'
              draw()
            },
            'secondary',
          ),
        ),
      )
      return
    }
    if (!list.includes(selected)) selected = list[0]
    const table = h('div', { class: 'hub-table' })
    const head = h(
      'div',
      { class: 'hub-col-head' },
      ...['设备名称', '状态', '存储空间', '文件权限', '操作'].map((x) => h('span', {}, x)),
    )
    table.append(head)
    for (const info of list) {
      const title = titleOf(info)
      const name = h(
        'button',
        {
          type: 'button',
          class: 'hub-name',
          title: '打开 ' + title,
          'aria-label': '打开 ' + title,
          onclick: () => actions.open(info.id),
        },
        symbol(info),
        h(
          'span',
          { class: 'hub-identifier' },
          h('strong', { class: 'hub-ellipsis' }, title),
          h(
            'small',
            { class: 'hub-ellipsis' },
            type(info) +
              ' · ' +
              (info.scanning ? '扫描中' : (info.files || 0).toLocaleString('zh-CN') + ' 个文件'),
          ),
        ),
      )
      const tools = h('div', { class: 'hub-tools' })
      if (actions.canManage(info)) {
        const manage = btn('', (e) => actions.manage(info, e.currentTarget), 'icon', 'settings')
        manage.setAttribute('aria-label', '管理 ' + title)
        manage.title = '管理 ' + title
        tools.append(manage)
      }
      const pick = () => {
        selected = info
        if (getComputedStyle(toggle).display === 'none') {
          const box = actions.dialog(title, detail(info, actions))
          box.element.classList.add('hub-mobile-panel')
          box.element.addEventListener(
            'click',
            (e) => {
              if (e.target.closest('.hub-detail-actions,.hub-volume')) box.close()
            },
            true,
          )
          return
        }
        collapsed = false
        draw()
        const control = workspace.querySelector('.hub-row.chosen .hub-show')
        control?.focus({ preventScroll: true })
      }
      const show = btn('', pick, 'icon')
      show.classList.add('hub-show')
      show.replaceChildren(glyph('panel', 16))
      show.title = '查看 ' + title + ' 详情'
      show.setAttribute('aria-label', show.title)
      show.setAttribute('aria-pressed', String(!collapsed && selected === info))
      tools.append(show)
      const row = h(
        'article',
        {
          class:
            'hub-row' +
            (!collapsed && selected === info ? ' chosen' : '') +
            (!info.online ? ' disconnected' : ''),
        },
        name,
        state(info),
        storage(info),
        h('span', { class: 'hub-permission' }, mode(info)),
        tools,
      )
      row.addEventListener('click', (e) => {
        if (!e.target.closest('button')) pick()
      })
      table.append(row)
    }
    workspace.append(table)
    if (!collapsed) workspace.append(detail(selected, actions))
  }
  filter.onchange = draw
  search.oninput = draw
  draw()
  return page
}
