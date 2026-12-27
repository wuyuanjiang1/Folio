// Shared desktop dashboard. Entry names and paths are data, never markup.
import { make, vector, glyph, blueprint } from './stylekit.js'

let view = 'list'
const kind = (s) =>
  /nas|存储|服务器|群晖|极空间|飞牛|server/i.test(s)
    ? 'nas'
    : /book|mac|laptop|笔记本/i.test(s)
      ? 'laptop'
      : 'screen'
const label = (s) => s.replace(/\s*\(本机\)$/, '')
const pct = (d) =>
  d.Capacity > 0 && d.Free >= 0 && d.Free <= d.Capacity ? Math.round((1 - d.Free / d.Capacity) * 100) : null
function size(n) {
  if (!Number.isFinite(n) || n < 0) return '—'
  const unit = Math.min(5, Math.floor(Math.log(Math.max(n, 1)) / Math.log(1024)))
  return Number((n / 1024 ** unit).toFixed(unit ? 1 : 0)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB', 'PB'][unit]
}
function node(tag, c, ...items) {
  const el = make(tag, c)
  el.append(...items.filter((v) => v != null))
  return el
}
function action(cls, text, click, ...items) {
  const el = node('button', cls, ...items)
  el.type = 'button'
  el.title = text
  el.setAttribute('aria-label', text)
  el.onclick = click
  return el
}
function folder() {
  const icon = vector('svg', {
    class: 'id-folder',
    width: 26,
    height: 23,
    viewBox: '0 0 28 24',
    fill: 'currentColor',
    'aria-hidden': 'true',
  })
  icon.append(
    vector('path', { d: 'M1 6q0-3.4 3.5-3.4h5q1.7 0 2.6 1l2.2 2H24q3 0 3 3v10q0 3-3 3H4q-3 0-3-3Z' }),
    vector('path', { d: 'M3 7.4h22v6H3Z', fill: '#fff', opacity: '.8' }),
    vector('path', { d: 'M1 10q0-1.6 2-1.6h22q2 0 2 1.6v9q0 2.6-3 2.6H4q-3 0-3-3Z' }),
    vector('path', {
      d: 'M1 10q0-1.6 2-1.6h22q2 0 2 1.6v9q0 2.6-3 2.6H4q-3 0-3-3Z',
      fill: '#fff',
      opacity: '.24',
    }),
  )
  return icon
}

function capacity(d, extra = '') {
  const value = pct(d)
  const bar = node('span', 'id-fill ' + extra)
  if (value == null) return bar
  const fill = make('i')
  fill.style.width = value + '%'
  bar.append(fill)
  bar.title = '已用 ' + value + '%'
  bar.setAttribute('aria-hidden', 'true')
  return bar
}
function inspector(d, places, go) {
  const info = node('aside', 'id-detail')
  const name = label(d.Name)
  info.setAttribute('aria-label', '设备详情')
  const stat = (title, s) => node('div', 'id-detail-line', make('span', '', title), make('b', '', s))
  const value = pct(d)
  const meta = node(
    'div',
    'id-detail-meta',
    make('strong', 'id-elide', name),
    node('span', 'id-status', make('i', 'id-live'), /\(本机\)$/.test(d.Name) ? '本机在线' : '在线'),
  )
  info.append(node('div', 'id-tech-drawing', blueprint(kind(name))), meta)
  if (value != null) {
    info.append(
      node(
        'div',
        'id-used',
        node('span', '', make('b', '', size(d.Capacity - d.Free)), ' 已用'),
        make('span', '', value + '%'),
      ),
      capacity(d, 'id-chunks'),
      stat('可用空间', size(d.Free)),
      stat('总容量', size(d.Capacity)),
    )
  } else info.append(stat('磁盘容量', '未报告'))
  if (places.length) info.append(stat('共享位置', places.length + ' 个'))
  info.append(action('id-open', '打开 ' + name, () => go(d.Name), '打开设备', glyph('arrow', 16)))
  return info
}
function item(d, go, showDevice) {
  const title = label(d.device)
  const row = action(
    'id-place',
    d.Name,
    () => go(d.device + '/' + d.Name),
    node('span', 'id-place-name', folder(), make('strong', 'id-elide', d.Name)),
    showDevice ? make('span', 'id-host id-elide', title) : null,
    node('span', 'id-place-used', capacity(d), make('span', '', pct(d) == null ? '—' : pct(d) + '%')),
    make('span', 'id-space', pct(d) == null ? '—' : size(d.Free)),
    glyph('next', 15),
  )
  row.title =
    d.Name + ' · ' + title + (pct(d) == null ? '' : ' · 可用 ' + size(d.Free) + ' / ' + size(d.Capacity))
  return row
}

function harborView(dest, opts) {
  const { devices, places, go, loading, omitted } = opts
  const query = (opts.query || '').trim().toLowerCase()
  const rows = places.filter((p) => (p.Name + ' ' + p.device).toLowerCase().includes(query))
  const hosts = devices.filter(
    (d) => d.Name.toLowerCase().includes(query) || rows.some((p) => p.device === d.Name),
  )
  const selected = hosts.find((d) => d.Name === dest.selection) || hosts[0]
  const list = view === 'list'
  const detail = list && dest.detail !== false
  const change = () => harborView(dest, opts)
  const focus = (key) => dest.querySelector('[data-focus="' + key + '"]')?.focus({ preventScroll: true })
  const modes = node('div', 'id-modes')
  for (const [key, name] of [
    ['list', '列表视图'],
    ['grid', '网格视图'],
  ]) {
    const b = action(
      'id-mode',
      name,
      () => {
        view = key
        change()
        focus(key)
      },
      glyph(key, 16),
    )
    b.setAttribute('aria-pressed', String(key === view))
    b.dataset.focus = key
    modes.append(b)
  }
  const heading = node(
    'div',
    'id-header',
    node(
      'div',
      'id-head-copy',
      make('h1', '', query ? '搜索结果' : '我的设备'),
      node(
        'span',
        'id-online',
        make('i', 'id-live'),
        hosts.length + ' 台在线',
        make('i', 'id-point'),
        rows.length + ' 个共享位置',
      ),
    ),
    modes,
  )
  if (list) {
    const b = action(
      'id-toggle',
      '设备详情',
      () => {
        dest.detail = !detail
        change()
        focus('panel')
      },
      glyph('panel'),
    )
    b.dataset.focus = 'panel'
    b.setAttribute('aria-pressed', String(detail))
    heading.append(b)
  }
  dest.className = 'id-harbor' + (list ? ' id-list compact' : ' id-gallery') + (detail ? ' id-split' : '')
  dest.replaceChildren(heading)
  if (!hosts.length) {
    dest.append(make('p', 'id-muted', query ? '没有匹配的项目' : '暂无在线设备'))
    return
  }
  const cards = node('div', 'id-hosts')
  const table = node('div', 'id-rows')
  const body = node('div', 'id-contents')
  const flat = !list
  body.append(cards)
  dest.append(body)
  function cols(all) {
    return node(
      'div',
      'id-labels',
      make('span', '', '名称'),
      all ? make('span', '', '所在设备') : null,
      make('span', '', '已用空间'),
      make('span', 'id-space', '可用空间'),
      make('span'),
    )
  }
  if (list) cards.append(cols(false))
  hosts.forEach((d, i) => {
    const pcs = rows.filter((p) => p.device === d.Name)
    const wrap = node('div', 'id-group')
    const title = label(d.Name)
    const labelNode = make('strong', 'id-elide', title)
    const selectedHost = d === selected && detail
    const lead = node(
      'span',
      'id-device-name',
      node('span', 'id-kind', glyph(kind(d.Name), 19)),
      labelNode,
      /\(本机\)$/.test(d.Name) ? make('span', 'id-local', '本机') : null,
    )
    const open = action('id-device', title, () => go(d.Name), lead)
    if (!list) {
      open.append(
        make(
          'span',
          'id-caption',
          pct(d) == null ? '容量未报告' : size(d.Free) + ' 可用 / ' + size(d.Capacity),
        ),
      )
      open.append(capacity(d))
      open.prepend(blueprint(kind(d.Name)))
    }
    open.append(glyph('next', 16))
    const top = node('div', 'id-group-title', open)
    if (detail) {
      const key = 'device-' + i
      const pick = action(
        'id-inspect',
        '查看 ' + title + ' 详情',
        () => {
          dest.selection = d.Name
          change()
          focus(key)
        },
        glyph('panel', 16),
      )
      pick.setAttribute('aria-pressed', String(selectedHost))
      pick.dataset.focus = key
      top.append(pick)
    }
    if (selectedHost) wrap.classList.add('id-selected')
    wrap.append(top)
    if (!flat) {
      const locations = node('div', 'id-locations')
      for (const p of pcs) locations.append(item(p, go, false))
      if (!pcs.length)
        locations.append(make('span', 'id-no-mount', loading ? '正在读取共享位置…' : '打开设备查看文件'))
      wrap.append(locations)
    }
    cards.append(wrap)
  })
  if (detail)
    body.append(
      inspector(
        selected,
        places.filter((p) => p.device === selected.Name),
        go,
      ),
    )
  if (flat) {
    table.append(
      node('div', 'id-flat-title', make('h2', '', '共享位置'), make('span', '', rows.length)),
      cols(true),
    )
    for (const p of rows) table.append(item(p, go, true))
    if (!rows.length)
      table.append(make('p', 'id-muted', loading ? '正在读取共享位置…' : '可直接打开设备查看文件。'))
    dest.append(table)
  }
  if (omitted > 0) dest.append(make('p', 'id-muted', omitted + ' 台设备的共享位置暂时无法读取。'))
}
export function harbor(options) {
  const dest = make('section')
  harborView(dest, options)
  return dest
}
