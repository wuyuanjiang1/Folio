import { make, glyph, initStyle, brandMark, styleSwitch, blueprint } from './stylekit.js'

import { nodeLibrary } from './node-library.js'

initStyle()
const libraryPages = [
  ['search', '全局搜索', 'search'],
  ['saved', '我的收藏', 'star'],
  ['recent', '最近访问', 'clock'],
  ['transfers', '传输中心', 'transfer'],
]
const isLibrary = () => libraryPages.some(([key]) => key === route)
let library = null
window.addEventListener('pagehide', event => { if (!event.persisted) library?.dispose(false) })
function switchRoute(id, libraryOptions) {
  if (pending) return
  ++sequence
  route = id
  render(libraryOptions)
  if (!isLibrary()) void recheck()
}
function selectLibrary(tab) {
  route = tab
  for (const b of root.querySelectorAll('.nav-link[data-focus]')) {
    if (b.dataset.focus === 'nav-' + tab) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
  }
}
const root = document.getElementById('console')
const labels = { off: '关闭', ro: '只读', rw: '读写' }
const draft = new Map()
let token = '',
  state,
  pending = false,
  stale = false,
  blocked = false
let route = 'shares',
  sequence = 0,
  syncTime,
  notice,
  timer
const allRoots = (s) => s.disks.flatMap((d) => d.roots || [])
const edited = () => draft.size > 0

function el(tag, cls, ...items) {
  const element = make(tag, cls)
  element.append(...items.filter((x) => x != null))
  return element
}
function button(label, fn, icon, cls = 'btn', tiny = false) {
  const b = el('button', cls, icon ? glyph(icon, 17) : null, tiny ? null : label)
  b.type = 'button'
  b.title = label
  b.setAttribute('aria-label', label)
  b.onclick = fn
  return b
}
function bytes(n) {
  if (!Number.isFinite(n) || n < 0) return '—'
  let u = 0
  while (n >= 1024 && u < 5) {
    n /= 1024
    u++
  }
  return Number(n.toFixed(1)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB', 'PB'][u]
}
function notify(message) {
  const toast = document.getElementById('feedback')
  clearTimeout(timer)
  toast.textContent = message
  timer = window.setTimeout(() => {
    toast.textContent = ''
  }, 4300)
}
let account = null
async function api(path, change) {
  const headers = { 'X-Islet-Node': '1' }
  if (token) headers.Authorization = 'Bearer ' + token
  const options = {
    method: change ? 'POST' : 'GET',
    redirect: 'error',
    cache: 'no-store',
    credentials: 'same-origin',
    headers,
  }
  if (change) {
    headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(change)
  }
  const ac = new AbortController()
  const until = window.setTimeout(() => ac.abort(), change ? 24000 : 8700)
  try {
    const res = await fetch('/api/' + path, { ...options, signal: ac.signal })
    const data = await res.json()
    if (!res.ok) {
      const err = new Error(data.error || '操作失败，请重新读取。')
      err.status = res.status
      err.code = data.code
      throw err
    }
    if (path === 'shares' && (!Array.isArray(data.disks) || !data.revision)) throw Error('无效响应')
    if ((path === 'login' || path === 'session') && (!data.name || data.admin !== true))
      throw Error('无效会话')
    return data
  } finally {
    clearTimeout(until)
  }
}
const exchange = (change) => api('shares', change)
function explain(e) {
  return e.status ? e.message : '暂时无法联系本机服务。请检查网络并重试。'
}
function resetAccount() {
  ++sequence
  library?.dispose()
  library = null
  state = undefined
  account = null
  pending = stale = blocked = false
  route = 'shares'
  notice = ''
  draft.clear()
  document.querySelectorAll('dialog[open]').forEach((d) => d.close('cancel'))
  clearTimeout(timer)
  document.getElementById('feedback').textContent = ''
}
function access(message = '', mode = 'login') {
  resetAccount()
  const needsKey = mode === 'key',
    failed = mode === 'retry'
  if (needsKey) {
    token = ''
    needsTransportKey = true
  }
  const brand = el(
    'div',
    'node-brand',
    brandMark(),
    el('div', '', make('b', '', 'Folio'), make('span', '', '书匣')),
  )
  const masthead = el('header', 'auth-head', brand, styleSwitch())
  const heading = needsKey ? '验证本机密钥' : failed ? '暂时无法连接' : '登录共享管理'
  const hint = needsKey
    ? '输入此节点的管理密钥后，再验证中心账号。'
    : failed
      ? message
      : '使用书匣管理中心的管理员账号登录。'
  const body = el('section', 'auth-fields', make('h1', '', heading), make('p', 'auth-hint', hint))
  const art = el('div', 'auth-art id-drawing', blueprint('nas'))
  art.setAttribute('aria-hidden', 'true')
  const wrap = el('main', 'node-auth', masthead, el('div', 'auth-center', el('div', 'auth-card', art, body)))
  root.replaceChildren(wrap)
  if (failed) {
    body.append(button('重试', bootstrap, 'refresh', 'btn primary'))
    return
  }
  const form = make('form', 'node-login')
  form.method = 'post'
  form.autocomplete = 'on'
  const addField = (label, name, type, complete) => {
    const input = make('input')
    input.type = type
    input.name = name
    input.required = true
    input.autocomplete = complete
    input.placeholder = '请输入' + label
    input.setAttribute('aria-label', label)
    input.setAttribute('autocapitalize', 'none')
    input.spellcheck = false
    form.append(el('label', 'auth-field', make('span', '', label), input))
    return input
  }
  const name = needsKey ? null : addField('用户名', 'name', 'text', 'username')
  const pass = addField(
    needsKey ? '管理密钥' : '密码',
    needsKey ? 'key' : 'password',
    'password',
    needsKey ? 'off' : 'current-password',
  )
  const error = make('p', 'auth-error', message)
  error.setAttribute('role', 'alert')
  const action = needsKey ? '验证' : '登录'
  const submit = make('button', 'btn primary', action)
  submit.type = 'submit'
  form.append(error, submit)
  form.onsubmit = async (e) => {
    e.preventDefault()
    if (submit.disabled || !pass.value || (name && !name.value.trim())) return
    submit.disabled = true
    submit.textContent = '正在验证…'
    error.textContent = ''
    const seq = ++sequence
    try {
      if (needsKey) {
        token = pass.value.trim()
        pass.value = ''
        await bootstrap()
        return
      }
      const attempt = api('login', { name: name.value.trim(), password: pass.value })
      pass.value = ''
      const user = await attempt
      if (seq !== sequence) return
      account = user
      await sync(true)
    } catch (e) {
      if (seq !== sequence) return
      if (e.code === 'key' || e.code === 'device') {
        authError(e)
        return
      }
      error.textContent = explain(e)
      pass.focus()
    } finally {
      submit.disabled = false
      submit.textContent = action
    }
  }
  body.append(form)
  if (window.top === window && window.innerWidth > 750) (name || pass).focus({ preventScroll: true })
}
function authError(e, initial = false) {
  if (e.code === 'key') access(initial ? '' : e.message, 'key')
  else if (e.status === 401) access(initial ? '' : e.message)
  else access(explain(e), 'retry')
}
async function bootstrap() {
  const seq = ++sequence
  try {
    const user = await api('session')
    if (seq !== sequence) return
    account = user
    await sync(true)
  } catch (e) {
    if (seq === sequence) authError(e, true)
  }
}
async function logout() {
  if (pending || !account) return
  if (
    edited() &&
    !(await decide('退出登录？', '退出会放弃本页未保存的修改。已保存的共享会继续运行。', [], '退出登录'))
  )
    return
  pending = true
  const seq = ++sequence
  try {
    await api('logout', {})
    if (seq !== sequence) return
    try {
      localStorage.setItem('islet-node-signout', String(Date.now()))
    } catch {}
    token = ''
    access('', needsTransportKey ? 'key' : 'login')
  } catch (e) {
    if (seq !== sequence) return
    if (e.status === 401) {
      authError(e)
      return
    }
    if (e.status === 503) {
      access('已清除本机登录。中心暂时不可用，未能确认会话注销。')
      return
    }
    notify('退出未完成，请检查网络后重试。')
  } finally {
    pending = false
  }
}
let needsTransportKey = false
async function recheck() {
  if (!account || pending || document.hidden) return
  if (!isLibrary() && state && !stale && !document.querySelector('dialog[open]')) return sync()
  const seq = sequence
  try {
    const current = await api('session')
    if (seq === sequence && current.name !== account?.name) access('登录账号已切换，请重新登录。')
  } catch (e) {
    if (seq === sequence && (e.status === 401 || e.status === 403)) authError(e)
  }
}
function receive(s) {
  state = s
  stale = blocked = false
  notice = ''
  syncTime = new Date()
}
async function sync(force = false) {
  if (!account || pending || isLibrary() || document.querySelector('dialog[open]')) return
  const seq = ++sequence
  try {
    const result = await exchange()
    if (seq !== sequence) return
    if (state && edited() && result.revision !== state.revision) {
      stale = true
      notice = '其他页面或磁盘已改变配置。重新读取会放弃本页未保存的修改。'
      render()
      return
    }
    const changed = JSON.stringify(state) !== JSON.stringify(result) || blocked || stale || !!notice
    if (document.querySelector('dialog[open]')) return
    receive(result)
    if (changed || force) render()
    else updateTime()
  } catch (e) {
    if (seq !== sequence) return
    if (e.status === 403 || e.status === 401 || !state) authError(e)
    else {
      blocked = true
      notice = explain(e)
      render()
    }
  }
}
function updateTime() {
  const area = root.querySelector('.sync-time')
  if (area) area.textContent = '上次检查 ' + syncTime.toLocaleTimeString('zh-CN', { hour12: false })
}
async function decide(title, message, rows, yes, danger = false) {
  const modal = make('dialog', 'prompt')
  modal.setAttribute('aria-label', title)
  const actions = make('div', 'prompt-actions')
  modal.append(make('h2', '', title), make('p', '', message))
  if (rows.length) {
    const list = make('div', 'changes')
    for (const [key, val] of rows) list.append(el('div', '', make('code', '', key), make('b', '', val)))
    modal.append(list)
  }
  actions.append(
    button('取消', () => modal.close('cancel')),
    button(yes, () => modal.close('apply'), null, 'btn ' + (danger ? 'danger' : 'primary')),
  )
  modal.append(actions)
  document.body.append(modal)
  return await new Promise((resolve) => {
    modal.onclose = () => {
      modal.remove()
      resolve(modal.returnValue === 'apply')
    }
    modal.showModal()
  })
}
async function refresh() {
  if (edited() && (stale || blocked)) {
    if (!(await decide('重新读取配置？', '这会清除本页的草稿。已保存的内容不会改变。', [], '重新读取')))
      return
    draft.clear()
  }
  await sync(true)
}
async function commit(change, keepDraft = false) {
  if (pending || stale || blocked) return
  pending = true
  ++sequence
  render()
  try {
    const result = await exchange(change)
    if (!state) return
    if (!keepDraft) draft.clear()
    receive(result)
    notify(change.paused === true ? '共享已暂停' : change.paused === false ? '已恢复共享' : '已保存本机配置')
    window.setTimeout(() => sync(), 850)
  } catch (e) {
    if (e.status === 401 || e.code === 'device') {
      authError(e)
      return
    }
    stale = e.status === 409
    blocked = !e.status
    notice = explain(e)
    notify(notice)
  } finally {
    pending = false
    if (state) render()
  }
}
async function pause() {
  const next = !state.paused
  const needs = !next && state.reconfirm
  const msg = next
    ? '所有目录将停止共享，已保存的权限会保留。'
    : needs
      ? '将恢复已保存的读写权限，可能包含暂时离线的位置。中心授权范围内的文件可能被修改或删除。'
      : '将按已保存的本机权限恢复，仍受中心授权限制。'
  const target = state
  const action = next ? '暂停共享' : needs ? '确认恢复读写' : '恢复共享'
  const rows = needs
    ? allRoots(state)
        .filter((r) => r.mode === 'rw')
        .map((r) => [r.path, '读写'])
    : []
  if (
    (await decide(
      next ? '暂停全部共享？' : '恢复共享？',
      msg + (edited() ? ' 未保存的修改不会生效。' : ''),
      rows,
      action,
      needs,
    )) &&
    state === target
  )
    await commit({ revision: target.revision, paused: next, confirmWrite: !!needs }, true)
}
async function save() {
  if (!edited()) return
  const target = state
  const roots = allRoots(state).map((r) => ({ id: r.id, mode: draft.get(r.id) || r.mode }))
  const full = roots.some((r) => r.mode === 'rw')
  const rows = allRoots(state)
    .filter((r) => draft.has(r.id))
    .map((r) => [r.path, labels[r.mode] + ' → ' + labels[draft.get(r.id)]])
  if (full) {
    for (const r of allRoots(state)) if (!draft.has(r.id) && r.mode === 'rw') rows.push([r.path, '保留读写'])
  }
  const msg = full
    ? '允许读写的目录内，中心授权用户可修改和删除文件。请核对目录。'
    : '修改将保存在本机，中心的授权范围保持不变。'
  if (
    (await decide(
      '保存共享配置？',
      msg + (state.paused ? ' 当前已暂停，恢复后才会共享。' : ' 应用时会短暂重连。'),
      rows,
      full ? '确认读写并保存' : '确认保存',
      full,
    )) &&
    target === state
  )
    await commit({ revision: target.revision, roots, confirmWrite: full })
}

function displayMode(root, disk) {
  const mode = draft.get(root.id) || root.mode
  if (!draft.has(root.id)) return root.effective
  if (state.paused || !state.online || !disk.available || disk.center === 'off' || mode === 'off')
    return 'off'
  return mode === 'rw' && disk.center === 'rw' && root.canWrite ? 'rw' : 'ro'
}
function shareRow(r, d) {
  const chosen = draft.get(r.id) || r.mode
  const effective = displayMode(r, d)
  const modes = make('div', 'modes')
  modes.setAttribute('role', 'group')
  modes.setAttribute('aria-label', r.path + ' 本机权限')
  for (const value of ['off', 'ro', 'rw']) {
    const b = button(
      labels[value],
      () => {
        if (value === r.mode) draft.delete(r.id)
        else draft.set(r.id, value)
        render()
      },
      null,
      'mode ' + value,
    )
    b.setAttribute('aria-pressed', String(value === chosen))
    b.dataset.focus = r.id + value
    b.disabled =
      stale ||
      blocked ||
      pending ||
      state.pending ||
      (!d.available && value !== r.mode && value !== 'off') ||
      (value === 'rw' && !r.canWrite && r.mode !== 'rw')
    modes.append(b)
  }
  const detail = draft.has(r.id) ? '待保存' : !d.available ? '目录不可用' : !r.canWrite ? '本机不可写' : ''
  const path = el(
    'div',
    'path',
    glyph('folder', 20),
    el('div', 'path-detail', make('code', '', r.path), detail ? make('small', '', detail) : null),
  )
  const text = state.paused
    ? '已暂停'
    : !state.online
      ? '未连接'
      : effective === 'off'
        ? '未共享'
        : labels[effective]
  return el(
    'div',
    'share-row' + (draft.has(r.id) ? ' modified' : ''),
    path,
    modes,
    el('span', 'effective ' + effective, make('i', 'light'), draft.has(r.id) ? '预计' + text : text),
  )
}
function usage(d) {
  if (!d.total || d.free > d.total) return make('span', 'capacity-text', '容量未知')
  const percent = Math.round(100 * (1 - d.free / d.total))
  const bar = make('span', 'disk-track')
  const fill = make('i')
  fill.style.width = percent + '%'
  bar.append(fill)
  bar.title = '已用 ' + percent + '%'
  return el(
    'span',
    'capacity',
    bar,
    make('span', 'capacity-text', bytes(d.free) + ' 可用 / ' + bytes(d.total)),
  )
}
function diskPanel(d) {
  const center = !state.online ? '等待连接' : d.center === 'off' ? '未授权' : labels[d.center]
  const name = el(
    'div',
    'disk-name',
    glyph('drive', 22),
    make('b', '', d.name || d.path),
    d.system ? make('small', 'disk-badge', '系统盘') : null,
  )
  const head = el('div', 'disk-head', name, usage(d))
  const hint = el(
    'div',
    'hint',
    glyph('shield', 15),
    make(
      'span',
      '',
      (d.center === 'off' ? (state.online ? '中心尚未授权' : '中心重连中') : '中心授予' + center + '权限') +
        '。实际共享受本机设置、中心授权与文件系统权限共同限制。',
    ),
  )
  const section = el(
    'section',
    'disk',
    head,
    el(
      'div',
      'col-head',
      make('span', '', '允许的目录'),
      make('span', '', '本机权限'),
      make('span', '', '实际共享'),
    ),
  )
  if (d.roots?.length) for (const r of d.roots) section.append(shareRow(r, d))
  else section.append(make('p', 'empty', '此卷暂无允许共享的目录。'))
  section.append(hint)
  return section
}
function nav() {
  const nav = make('nav', 'navigation')
  nav.setAttribute('aria-label', '主导航')
  const brand = el(
    'div',
    'node-brand',
    brandMark(),
    el('div', '', make('b', '', 'Folio'), make('span', '', '书匣')),
  )
  nav.append(brand)
  for (const [id, title, icon] of [
    ['shares', '目录共享', 'folder'],
    ...libraryPages,
    ['connection', '运行状态', 'nas'],
  ]) {
    const b = button(
      title,
      () => switchRoute(id),
      icon,
      'nav-link',
    )
    b.disabled = pending
    b.dataset.focus = 'nav-' + id
    if (id === route) b.setAttribute('aria-current', 'page')
    nav.append(b)
  }
  const quick = make('div','node-quick')
  const menu = make('button','node-quick-toggle')
  menu.type='button'
  menu.title='剪贴板、收件箱与常用位置'
  menu.setAttribute('aria-label',menu.title)
  menu.setAttribute('aria-expanded','false')
  menu.append(glyph('panel',17))
  const setOpen = value => {
    menu.setAttribute('aria-expanded',String(value))
    quick.classList.toggle('quick-open',value)
  }
  menu.onclick = () => setOpen(!quick.classList.contains('quick-open'))
  quick.addEventListener('keydown', e => {
    if(e.key==='Escape') { setOpen(false); menu.focus() }
  })
  quick.addEventListener('focusout', e => {
    if (!quick.contains(e.relatedTarget)) setOpen(false)
  })
  quick.append(menu)
  ensureLibrary().mountQuick(quick)
  nav.append(quick,make('div', 'push'), styleSwitch())
  const exit = button('退出登录', logout, 'power', 'nav-link sign-out')
  exit.disabled = pending
  nav.append(exit)
  const machine = el(
    'div',
    'machine',
    glyph('nas', 19),
    el('div', '', make('b', '', state.name || '本机'), make('span', '', 'Linux 客户端')),
  )
  machine.title = state.name || 'Linux 客户端'
  nav.append(machine)
  return nav
}
function connection(count) {
  const status = (label, value, good) =>
    el('div', 'connection-line', make('span', '', label), make('b', good ? 'on' : '', value))
  return el(
    'section',
    'disk connection',
    el('h2', '', glyph('nas', 22), state.name || 'Linux 客户端'),
    status('中心连接', state.online ? '已连接' : '正在重连', state.online),
    status('磁盘适配器', state.adapter ? '运行中' : '不可用', state.adapter),
    status('共享服务', state.paused ? '已暂停' : count ? '正在共享' : '当前没有共享', !!count),
    status('可用磁盘', state.disks.filter((d) => d.available).length + ' / ' + state.disks.length),
    status('已保存的权限', state.pending ? '等待中心授权' : state.inherited ? '沿用原授权' : '本机配置'),
    status('登录账号', account.name, true),
    status('访问验证', token ? '本机管理密钥' : 'Tailscale 设备身份'),
    status('上次检查', syncTime.toLocaleTimeString('zh-CN', { hour12: false })),
  )
}
function ensureLibrary() {
  if (!library) {
    const user = account
    const call = async (req) => {
      if (!user || user !== account) throw Error('登录已失效。')
      try {
        const result = await api('library', req)
        if (user !== account) throw Error('会话已变更。')
        return result.data
      } catch (e) {
        if (user === account && (e.status === 401 || e.code === 'device')) authError(e)
        throw e
      }
    }
    library = nodeLibrary({ call, notify, navigate: switchRoute, select: selectLibrary, bytes })
  }
  return library
}
function render(libraryOptions) {
  if (isLibrary()) {
    ensureLibrary()
    const host = make('main', 'node-files')
    root.replaceChildren(nav(), host)
    library.show(host, route, libraryOptions)
    return
  }
  library?.leave()
  const last = document.activeElement?.dataset?.focus
  const old = root.querySelector('.screen')
  const pos = old?.scrollTop || 0
  const count = allRoots(state).filter((r) => r.effective !== 'off').length
  const st = state.paused
    ? '已暂停'
    : !state.adapter
      ? '适配器不可用'
      : state.online
        ? '中心已连接'
        : '正在重连'
  const flag = el(
    'span',
    'flag' + (state.online && !state.paused && state.adapter ? ' on' : ''),
    make('i', 'light'),
    st,
  )
  const reload = button('刷新', refresh, 'refresh', 'btn icon', true)
  reload.disabled = pending
  reload.dataset.focus = 'reload'
  const bar = el(
    'header',
    'top',
    el(
      'div',
      'crumb',
      glyph('nas', 17),
      state.name || 'Linux 客户端',
      glyph('next', 14),
      route === 'shares' ? '目录共享' : '运行状态',
    ),
    make('div', 'push'),
    flag,
    button('发送文件', () => ensureLibrary().send(), 'transfer', 'btn send-entry'),
    reload,
  )
  const toggle = button(
    state.paused ? '恢复共享' : '暂停共享',
    pause,
    state.paused ? 'play' : 'pause',
    'btn pause',
  )
  toggle.disabled = stale || blocked || pending
  const heading = el(
    'div',
    'page-head',
    el(
      'div',
      '',
      make('h1', '', route === 'shares' ? '本机共享' : '运行状态'),
      make(
        'p',
        'summary',
        route === 'shares'
          ? (state.paused ? '共享已暂停' : count + ' 个目录正在共享') +
              ' · 共 ' +
              allRoots(state).length +
              ' 个可配置目录'
          : 'Linux 客户端 · 本机服务',
      ),
    ),
    toggle,
  )
  const work = el('div', 'work', heading)
  if (notice || stale || blocked)
    work.append(el('div', 'banner', notice || '无法同步配置。', button('重新读取', refresh)))
  if (state.pending) work.append(make('div', 'banner', '正在等待首次连接中心，读取原授权后即可编辑。'))
  if (route === 'connection') work.append(connection(count))
  else if (state.disks.length) {
    for (const d of state.disks) work.append(diskPanel(d))
  } else
    work.append(
      el(
        'section',
        'disk empty',
        glyph('drive', 32),
        make('h2', '', '暂无可配置的磁盘'),
        make('p', '', state.adapter ? '请检查系统适配器允许的目录。' : '正在等待本机磁盘服务恢复。'),
      ),
    )
  if (route === 'shares' && state.disks.length) {
    const panels = el('div', 'panels', ...work.querySelectorAll('section.disk'))
    const line = (key, val) => el('div', 'fact', make('span', '', key), make('b', '', val))
    const roots = allRoots(state)
    const detail = el(
      'aside',
      'overview',
      el('div', 'id-drawing', blueprint('nas')),
      make('h2', '', state.name || '本机'),
      line('连接状态', state.online ? '在线' : '重连中'),
      line('正在共享', count + ' 个目录'),
      line('只读', roots.filter((r) => r.effective === 'ro').length + ' 项'),
      line('允许读写', roots.filter((r) => r.effective === 'rw').length + ' 项'),
      button(
        '查看运行状态',
        () => {
          route = 'connection'
          render()
        },
        'nas',
        'btn detail-status',
      ),
    )
    work.append(el('div', 'node-body', panels, detail))
  }
  const screen = el('div', 'screen', work)
  const content = el('main', 'content', bar, screen)
  if (route === 'shares') {
    const saveBtn = button(pending ? '正在应用…' : '保存更改', save, 'check', 'btn primary')
    saveBtn.disabled = !edited() || pending || blocked || stale || state.pending
    const reset = button('撤销修改', () => {
      draft.clear()
      notice = ''
      render()
      sync(true)
    })
    reset.disabled = !edited() || pending
    content.append(
      el(
        'footer',
        'actions',
        make('span', edited() ? 'unsaved' : 'sync-time', edited() ? draft.size + ' 项待保存' : ''),
        make('div', 'push'),
        reset,
        saveBtn,
      ),
    )
  }
  root.replaceChildren(nav(), content)
  screen.scrollTop = pos
  if (last)
    Array.from(root.querySelectorAll('[data-focus]'))
      .find((b) => b.dataset.focus === last)
      ?.focus({ preventScroll: true })
  updateTime()
}
window.addEventListener('beforeunload', (e) => {
  if (edited()) {
    e.preventDefault()
    e.returnValue = ''
  }
})
window.addEventListener('storage', (e) => {
  if (e.key === 'islet-node-signout' && account) {
    token = ''
    access('已在其他页面退出登录。', needsTransportKey ? 'key' : 'login')
  }
})
window.addEventListener('online', recheck)
window.addEventListener('pageshow', (e) => {
  if (e.persisted) recheck()
})
document.addEventListener('visibilitychange', recheck)
window.setInterval(recheck, 6500)
bootstrap()
