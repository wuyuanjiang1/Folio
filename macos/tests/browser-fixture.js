// Playwright only. Inject with page.addInitScript({ path: 'tests/browser-fixture.js' }).
// ?state=unpaired|denied|empty|offline|failed|error|partial|large. No file, network or native access.
(() => {
  'use strict'
  const mode = new URLSearchParams(location.search).get('state')
  const TB = 2 ** 40, MB = 2 ** 20
  const modified = Date.parse('2026-12-22T08:30:00Z') / 1000
  const dir = (Name, tb, used) => ({
    Name, Dir: true, Size: 0, Modified: tb ? 1 : modified,
    Capacity: (tb || 0) * TB, Free: tb ? Math.round(tb * TB * (1 - used / 100)) : 0
  })
  const file = (Name, Size, days) => ({
    Name, Dir: false, Size, Modified: modified - days * 86400, Capacity: 0, Free: 0
  })
  const devices = [dir('家庭 NAS', 8, 64), dir('MacBook Pro (本机)', 1, 42), dir('工作电脑', 2, 78)]
  const volumes = [
    [dir('影音库', 6, 70), dir('家庭相册', 2, 46)],
    [dir('Macintosh HD', 1, 42)],
    [dir('工作资料', 1, 68), dir('项目归档', 1, 88)]
  ]
  const text = '书匣 · 文件预览\n\n这是隔离环境中的示例文档。\n<示例标签> 应当以纯文本显示。'
  const files = [
    dir('旅行照片'), dir('设计素材'), dir('工作文档'),
    file('说明.txt', new TextEncoder().encode(text).length, 1),
    file('海岸日落.png', 3512890, 2), file('旅行纪录片.mp4', 1280 * MB, 3),
    file('项目手册.pdf', 7085239, 4), file('归档备份.zip', 126 * MB, 5)
  ]
  const tree = new Map([['', mode === 'empty' ? [] : devices]])
  devices.forEach(({ Name }, i) => {
    tree.set(Name, volumes[i])
    for (const volume of volumes[i]) {
      const base = Name + '/' + volume.Name
      tree.set(base, files)
      for (const item of files.filter(f => f.Dir))
        tree.set(base + '/' + item.Name, files.filter(f => !f.Dir))
    }
  })
  if (mode === 'large') {
    tree.set('家庭 NAS/影音库', [...files, ...Array.from({ length: 215 }, (_, i) => file(i + '.txt', 100, 0))])
  }

  const folder = Path => ({ Path, Label: Path.split('/').pop(), Kind: 'folder',
    Identity: 'demo-folder-' + Path, System: false, Total: 0, Free: 0 })
  const disks = [
    { Label: 'Macintosh HD', Path: '/', Identity: 'demo-system', Kind: 'drive',
      System: true, Total: TB, Free: devices[1].Free },
    { Label: 'Studio SSD', Path: '/Volumes/Studio SSD', Identity: 'demo-usb',
      Kind: 'drive', System: false, Total: 2 * TB, Free: Math.round(1.26 * TB) },
    folder('/Volumes/Archive/共享资料')
  ]
  if (mode === 'singleDrive') disks.splice(1)
  let paired = mode !== 'unpaired'
  let granted = paired && mode !== 'denied'
  let status = !paired ? 'paused' : ['offline', 'failed'].includes(mode) ? mode : 'online'
  let shares = paired ? [{ Path: '/', Label: 'Macintosh HD', Identity: 'demo-system', Write: false }] : []
  let counter = 0, download = null, start = 0, autoStart = false, target = null
  let cancelPicker = false
  const jobs = new Map(), callbacks = new Map(), listeners = new Map()
  const id = () => 'demo-' + ++counter
  const terminal = state => ['done', 'canceled', 'error'].includes(state)
  const denied = '请在中心网页为这台设备开启「客户端浏览」授权，再刷新。'
  function previewImage() {
    const c = document.createElement('canvas')
    c.width = 720
    c.height = 450
    const ctx = c.getContext('2d')
    const sky = ctx.createLinearGradient(0, 0, 0, 290)
    sky.addColorStop(0, '#6675b7')
    sky.addColorStop(1, '#ffbd84')
    ctx.fillStyle = sky
    ctx.fillRect(0, 0, 720, 290)
    ctx.fillStyle = '#ffeba9'
    ctx.beginPath()
    ctx.arc(480, 240, 70, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#447493'
    ctx.fillRect(0, 290, 720, 160)
    ctx.fillStyle = '#25486a'
    ctx.beginPath()
    ctx.moveTo(0, 190)
    ctx.lineTo(360, 335)
    ctx.lineTo(0, 440)
    ctx.fill()
    return c.toDataURL('image/png').split(',')[1]
  }
  function read(p) {
    if (!paired) throw Error('请先在「磁盘共享」中完成配对。')
    const path = p.Path.replace(/^\//, '')
    const view = { ID: id(), State: 'done', Message: '', Bytes: 0, Total: 0,
      Rows: null, Count: 0, Mime: '', Body: '' }
    if (!granted) view.Message = denied
    else if (mode === 'partial' && path === '家庭 NAS') view.Message = '目录暂时不可用，请检查中心连接、授权状态和共享位置。'
    else if (mode === 'offline') view.Message = '无法连接中心服务器，请检查网络。'
    else if (p.Op === 'fileList') {
      view.Rows = tree.get(path)
      if (!view.Rows) view.Message = '目录暂时不可用，请刷新。'
      else view.Count = view.Rows.length
    } else if (p.Size > 256 * MB) view.Message = '此文件请另存到本机后打开。'
    else {
      view.Bytes = view.Total = p.Size
      if (path.endsWith('.txt')) Object.assign(view, { Mime: 'text/plain', Body: text })
      if (path.endsWith('.png')) Object.assign(view, { Mime: 'image/png', Body: previewImage() })
    }
    if (view.Message) view.State = 'error'
    jobs.set(view.ID, view)
    return view.ID
  }
  function progress() {
    if (!download || terminal(download.State)) return download
    const elapsed = performance.now() - start
    const ms = download.Total ? 8500 : 0
    if (download.State === 'canceling') download.State = 'canceled'
    else if (elapsed < 240) return download
    else if (elapsed < ms + 240) {
      download.State = 'working'
      download.Bytes = Math.floor(download.Total * (elapsed - 240) / ms)
      download.BytesPerSecond = Math.ceil(download.Total * 1000 / ms)
      download.RemainingSeconds = Math.ceil((ms + 240 - elapsed) / 1000)
      return download
    } else {
      download.State = elapsed < ms + 580 ? 'saving' : 'done'
      download.Bytes = download.Total
    }
    download.BytesPerSecond = 0
    download.RemainingSeconds = download.State === 'done' ? 0 : -1
    return download
  }
  function save({ path, size }) {
    if (!granted) throw Error(denied)
    if (progress() && !terminal(download.State)) throw Error('已有下载正在进行。')
    start = performance.now()
    download = { ID: id(), Name: path.split('/').pop(), State: 'connecting', Message: '',
      Bytes: 0, Total: size, BytesPerSecond: 0, RemainingSeconds: -1, Stalled: false }
    return download.ID
  }
  function disk(p) {
    if (Object.keys(p).some(k => k.toLowerCase() === 'destination')) throw Error('无效操作。')
    switch (p.Op) {
      case 'state':
        if (mode === 'error') throw Error('暂时无法读取共享状态。')
        return { platform: 'darwin', paired, status, writable: paired,
          message: status === 'failed' ? '连接失败，请检查网络。' : '',
          address: paired ? 'center.example.test:16213' : '', deviceNumber: paired ? '752164' : '',
          deliveryKey: paired ? 'a'.repeat(64) : '',
          shares, disks: p.Code === 'refresh' ? disks : null, legacy: '' }
      case 'pairOnly':
      case 'import':
        if (paired) throw Error('此客户端已经配对。')
        if (p.Op === 'pairOnly' && !p.Code?.trim()) throw Error('请先粘贴配对码。')
        paired = true
        status = 'paused'
        return true
      case 'pick': return folder('/Volumes/Archive/旅行照片')
      case 'offer': return folder(p.Path)
      case 'apply':
        if (!paired && p.Shares?.length && !p.Code?.trim()) throw Error('请先粘贴配对码。')
        if (p.Shares?.some(s => s.Path === '/' && s.Write) && !p.ConfirmSystemWrite)
          throw Error('请确认系统盘读写权限。')
        shares = structuredClone(p.Shares || [])
        if (shares.length) paired = true
        status = shares.length ? 'online' : 'paused'
        return true
      case 'pause': status = 'paused'; return true
      case 'fileList':
      case 'filePreview': return read(p)
      case 'library': {
        if (!granted) throw Error(denied)
        if (mode === 'offline') throw Error('无法连接中心服务器，请检查网络。')
        const req = JSON.parse(p.Code)
        window.isletFixtureOptions?.({ platform: 'mac' })
        if (window.isletLibraryFixture) return window.isletLibraryFixture(req)
        // Standalone previews can still exercise the original file browser.
        if (req.op === 'stars') return { device: req.label, paths: [], canTransfer: false }
        if (req.op === 'visit' || req.op === 'star') return { ok: true }
        if (req.op === 'tasks') return { tasks: [] }
        return { items: [], devices: [], total: 0, canTransfer: false }
      }
      case 'localTasks': {
        const req = JSON.parse(p.Code)
        if (!['tasks', 'control'].includes(req.op)) throw Error('无效的本机操作。')
        return window.isletLocalFixture?.(req) ?? { tasks: [] }
      }
      case 'downloadStatus': return progress()
      case 'filePoll': {
        if (download && download.ID === p.Job) return progress()
        const v = jobs.get(p.Job)
        if (!v) throw Error('任务已结束，请刷新后重试。')
        return { ...v, Rows: v.Rows?.slice(p.Offset || 0, (p.Offset || 0) + 300) ?? null }
      }
      case 'fileCancel':
      case 'fileDone':
        if (download && download.ID === p.Job) {
          const state = progress().State
          if (p.Op === 'fileCancel') {
            if (terminal(state) || state === 'saving') return false
            download.State = 'canceling'
          } else {
            if (!terminal(state)) return false
            download = null
          }
          return true
        }
        return jobs.delete(p.Job)
      default: throw Error('无效操作。')
    }
  }

  function unregisterListener(event, eventId) {
    const sub = listeners.get(eventId)
    if (sub?.event !== event) return
    callbacks.delete(sub.handler)
    listeners.delete(eventId)
  }
  function emit(event, payload) {
    for (const [id, sub] of listeners)
      if (sub.event === event) callbacks.get(sub.handler)?.({ id, event, payload })
  }
  window.calls = []
  window.isTauri = true
  window.fixture = {
    grant(enabled = true) {
      granted = paired && enabled
      window.isletFixtureOptions?.({ denied: !granted })
    },
    cancelPicker() { cancelPicker = true },
    finishDownload() { start = performance.now() - 10000; progress() },
    target(section, folder = null) { target = { section, folder }; emit('settings-target', null) }
  }
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener }
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'settings' }, currentWebview: { label: 'settings' } },
    transformCallback(callback, once = false) {
      const key = ++counter
      callbacks.set(key, value => { if (once) callbacks.delete(key); callback?.(value) })
      return key
    },
    unregisterCallback(key) { callbacks.delete(key) },
    async invoke(cmd, args = {}) {
      window.calls.push(structuredClone({ cmd, args, op: args.payload?.Op ?? cmd }))
      switch (cmd) {
        case 'queue_downloads':
          if (!granted) throw Error(denied)
          if (cancelPicker) {
            cancelPicker = false
            return null
          }
          if (Object.keys(args).length !== 1 || !Array.isArray(args.items)) throw Error('无效的下载请求。')
          return window.isletQueueFixture ? window.isletQueueFixture(args.items) : true
        case 'disk_sharing':
        case 'save_device_file':
          try {
            return { data: structuredClone(cmd === 'disk_sharing' ? disk(args.payload) : save(args)) }
          } catch (e) { return { error: e.message } }
        case 'get_auto_start_enabled': return autoStart
        case 'set_auto_start': autoStart = args.enabled; return autoStart
        case 'take_settings_target': { const t = target; target = null; return t }
        case 'quit_app': return null
        case 'plugin:event|listen': listeners.set(++counter, args); return counter
        case 'plugin:event|unlisten': return unregisterListener(args.event, args.eventId)
        case 'plugin:event|emit': return emit(args.event, args.payload)
        case 'plugin:window|start_dragging':
        case 'plugin:window|toggle_maximize': return null
        default: throw Error('Unexpected Tauri command ' + cmd)
      }
    }
  }
})()
