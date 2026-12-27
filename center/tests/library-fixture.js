// 书匣「全局索引 / 跨设备复制 / 本机下载」离线夹具（仅供预览与自动化测试）。
// 纯内存 IIFE：无 import / eval / fetch / WebSocket / localStorage / 文件写入，
// 支持 page.addInitScript 注入，也可内联进 sandbox="allow-scripts" srcdoc 预览页。
// 暴露 window.isletLibraryFixture(req)、window.isletQueueFixture(items)、
// window.isletLocalFixture(req)、window.isletFixtureOptions(opts)。
(() => {
  'use strict'
  if (typeof window === 'undefined' || window.__isletLibraryFixtureInstalled) return
  window.__isletLibraryFixtureInstalled = true

  const TB = 2 ** 40
  const MB = 2 ** 20
  const PAGE_SIZE = 60
  const MAX_READ = 1048576
  const MAX_ITEMS = 100
  const BASE_TIME = Date.parse('2026-12-22T08:30:00Z') // 与 Mac/Win browser-fixture modified 一致
  const LAST_BASE = Date.parse('2026-12-24T09:30:00Z') // 与 center browser-fixture last 基准一致
  const LABEL_TIME = '1970-01-01T00:00:01Z'
  const DAY = 86400000
  const modIso = days => new Date(BASE_TIME - days * DAY).toISOString()
  const lastIso = days => new Date(LAST_BASE - days * DAY).toISOString()
  const nowIso = () => new Date().toISOString()

  const DOC_TEXT = '书匣 · 文件预览\n\n这是隔离环境中的示例文档。\n<示例标签> 应当以纯文本显示。'
  const ROAM_TEXT = '旅行相册：离线预览示例\n\n所有字节均由内存确定性生成。'
  const PLAN_TEXT = '# 行程备忘\n\n- 海边日出\n- 山间徒步\n- 返程整理照片'
  const WEEK_TEXT = '# 项目周报\n\n本周完成索引同步与权限联调。'
  const CSV_TEXT = '月份,新增文件,占用GiB\n10月,120,42\n11月,186,57\n12月,94,31'

  const utf8Bytes = str => {
    const out = []
    const s = String(str)
    for (let i = 0; i < s.length; i++) {
      let code = s.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
        const lo = s.charCodeAt(i + 1)
        if (lo >= 0xdc00 && lo <= 0xdfff) { code = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00); i++ }
      }
      if (code < 0x80) out.push(code)
      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63))
      else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
      else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
    }
    return Uint8Array.from(out)
  }
  const DOC_SIZE = utf8Bytes(DOC_TEXT).length

  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  function toBase64(bytes) {
    const parts = []
    const len = bytes.length
    for (let i = 0; i < len; i += 3) {
      const b0 = bytes[i]
      const has1 = i + 1 < len, has2 = i + 2 < len
      const b1 = has1 ? bytes[i + 1] : 0
      const b2 = has2 ? bytes[i + 2] : 0
      const n = (b0 << 16) | (b1 << 8) | b2
      parts.push(B64_CHARS[(n >>> 18) & 63], B64_CHARS[(n >>> 12) & 63],
        has1 ? B64_CHARS[(n >>> 6) & 63] : '=', has2 ? B64_CHARS[n & 63] : '=')
    }
    return parts.join('')
  }

  const clone = value => JSON.parse(JSON.stringify(value))

  function normRel(raw) {
    const s = String(raw == null ? '' : raw).replace(/\\/g, '/')
    const parts = s.split('/').filter(Boolean)
    for (const seg of parts) {
      if (seg === '.' || seg === '..' || seg.indexOf('\0') >= 0) throw Error('无效的文件路径。')
    }
    return parts.join('/')
  }
  const parentOf = p => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i) }
  const baseOf = p => { const i = p.lastIndexOf('/'); return i < 0 ? p : p.slice(i + 1) }

  function typeOf(entry) {
    if (entry.dir) return 'folder'
    const ext = baseOf(entry.path).toLowerCase().split('.').pop()
    if (['txt', 'md', 'markdown', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'ppt', 'pptx',
      'json', 'yaml', 'yml', 'xml', 'log', 'html', 'css', 'js'].includes(ext)) return 'document'
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'bmp', 'svg', 'dng'].includes(ext)) return 'image'
    if (['mp4', 'm4v', 'mov', 'mkv', 'avi', 'webm'].includes(ext)) return 'video'
    if (['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac'].includes(ext)) return 'audio'
    if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) return 'archive'
    return 'other'
  }

  // 设备定义：id 稳定，与 center/tests/browser-fixture.js 命名一致。
  // 额外包含 Ubuntu Server（Linux 路径）与一台有离线索引的书房电脑。
  const devices = [
    { id: 'dev-nas', name: '家庭 NAS', online: true, writable: true, last: lastIso(0.2),
      volumes: [{ name: '影音库', writable: true }, { name: '家庭相册', writable: true }] },
    { id: 'dev-macbook', name: 'MacBook Pro', online: true, writable: true, last: lastIso(0.1),
      volumes: [{ name: 'Macintosh HD', writable: true }] },
    { id: 'dev-work', name: '工作电脑', online: true, writable: true, last: lastIso(0.5),
      volumes: [{ name: '工作资料', writable: true }, { name: '项目归档', writable: false }] },
    { id: 'dev-ubuntu', name: 'Ubuntu Server', online: true, writable: true, last: lastIso(0.05),
      volumes: [{ name: '共享资料', writable: true }, { name: '文档', writable: true }] },
    // 离线目标：设备根（卷标签集合根）仍不可直接写入，但「工作盘」及其子目录按最后索引权限可写，
    // 供投递功能选择离线目标并在上线后自动完成。旧 list/search 的 Entry.writable 仍因离线为 false。
    { id: 'dev-offline', name: '书房电脑', online: false, writable: true, last: lastIso(2.4),
      volumes: [{ name: '工作盘', writable: true }] },
  ]
  const devById = new Map(devices.map(d => [d.id, d]))

  // 每个设备独立的 path -> record 索引；record.writable 表示目录是否可作为复制目标。
  const trees = new Map(devices.map(d => [d.id, new Map()]))

  function put(devId, path, dir, size, modified, opts = {}) {
    const rec = {
      path, dir: !!dir, size: dir ? 0 : size, modified: modified || modIso(1),
      writable: opts.writable !== false, text: opts.text || null, starredSeed: !!opts.starred
    }
    trees.get(devId).set(path, rec)
    return rec
  }

  function seedVolume(dev, volume) {
    const root = volume.name
    put(dev.id, root, true, 0, LABEL_TIME, { writable: volume.writable })
    for (const name of ['旅行照片', '设计素材', '工作文档'])
      put(dev.id, `${root}/${name}`, true, 0, modIso(3), { writable: volume.writable })
    put(dev.id, `${root}/说明.txt`, false, DOC_SIZE, modIso(1), { text: DOC_TEXT })
    put(dev.id, `${root}/海岸日落.png`, false, 3512890, modIso(2))
    put(dev.id, `${root}/海浪声.wav`, false, 352844, modIso(2))
    put(dev.id, `${root}/旅行纪录片.mp4`, false, 1280 * MB, modIso(3))
    put(dev.id, `${root}/项目手册.pdf`, false, 7085239, modIso(4))
    put(dev.id, `${root}/归档备份.zip`, false, 126 * MB, modIso(5))

    put(dev.id, `${root}/旅行照片/海岸日落.png`, false, 3512890, modIso(2))
    put(dev.id, `${root}/旅行照片/海岛清晨.jpg`, false, 2841600, modIso(6))
    put(dev.id, `${root}/旅行照片/说明.txt`, false, utf8Bytes(ROAM_TEXT).length, modIso(2), { text: ROAM_TEXT })
    put(dev.id, `${root}/旅行照片/行程备忘.md`, false, utf8Bytes(PLAN_TEXT).length, modIso(7), { text: PLAN_TEXT })

    put(dev.id, `${root}/设计素材/界面草图.png`, false, 1820345, modIso(3))
    put(dev.id, `${root}/设计素材/配色方案.md`, false,
      utf8Bytes('# 配色方案\n\n- 主色：深青 #075c5a\n- 强调：海绿 #45e6c8\n- 点缀：暖黄 #ffd76a').length,
      modIso(3), { text: '# 配色方案\n\n- 主色：深青 #075c5a\n- 强调：海绿 #45e6c8\n- 点缀：暖黄 #ffd76a' })
    put(dev.id, `${root}/设计素材/设计规范.txt`, false, utf8Bytes('字体与间距示例规范。\n字号层级清晰，留白充足。').length,
      modIso(6), { text: '字体与间距示例规范。\n字号层级清晰，留白充足。' })

    put(dev.id, `${root}/工作文档/项目周报.md`, false, utf8Bytes(WEEK_TEXT).length, modIso(1), { text: WEEK_TEXT })
    put(dev.id, `${root}/工作文档/季度数据.csv`, false, utf8Bytes(CSV_TEXT).length, modIso(8), { text: CSV_TEXT })
    put(dev.id, `${root}/工作文档/项目手册.pdf`, false, 7085239, modIso(4))
  }

  for (const dev of devices) {
    for (const volume of dev.volumes) seedVolume(dev, volume)
  }
  // 工作电脑「项目归档」只读父目录内保留一个可下钻的「可写收件箱」。
  put('dev-work', '项目归档/可写收件箱', true, 0, modIso(2), { writable: true })
  put('dev-work', '项目归档/可写收件箱/投递说明.txt', false, DOC_SIZE, modIso(2), { text: DOC_TEXT })
  put('dev-work', '项目归档/归档说明.txt', false, DOC_SIZE, modIso(9), { text: DOC_TEXT })
  // Linux 设备附加明确带 Linux 关键字的示例文件。
  put('dev-ubuntu', '共享资料/Linux 使用笔记.txt', false,
    utf8Bytes('Linux 节点示例笔记：在 link-node 中管理书匣共享。').length, modIso(2),
    { text: 'Linux 节点示例笔记：在 link-node 中管理书匣共享。' })
  put('dev-ubuntu', '文档/Linux 部署手册.md', false,
    utf8Bytes('# Linux 部署手册\n\n离线夹具示例，不涉及真实系统路径。').length, modIso(3),
    { text: '# Linux 部署手册\n\n离线夹具示例，不涉及真实系统路径。' })

  const starred = new Set([
    'dev-nas:影音库/说明.txt', 'dev-nas:影音库/旅行照片',
    'dev-macbook:Macintosh HD/项目手册.pdf', 'dev-offline:工作盘/说明.txt'
  ])
  const visited = new Map([
    ['dev-nas:影音库/说明.txt', lastIso(0.02)],
    ['dev-nas:影音库/海岸日落.png', lastIso(0.15)],
    ['dev-macbook:Macintosh HD/旅行纪录片.mp4', lastIso(0.3)],
    ['dev-work:工作资料/项目周报.md', lastIso(0.8)]
  ])

  const optsState = { platform: 'mac', denied: false, canTransfer: true }
  try {
    const params = new URLSearchParams((typeof location !== 'undefined' && location.search) || '')
    const p = params.get('platform')
    if (['mac', 'windows', 'center', 'linux'].includes(p)) optsState.platform = p
    if (params.get('state') === 'denied') optsState.denied = true
  } catch (_) { /* srcdoc / opaque origin 下忽略查询参数 */ }

  const DENIED_MSG = '请在中心网页为这台设备开启「客户端浏览」授权，再刷新。'
  function requireAccess() {
    if (optsState.denied) throw Error(DENIED_MSG)
  }
  function transferAllowed() {
    return !!(optsState.canTransfer && !optsState.denied)
  }

  // SFTP 根标签：本机设备按平台追加「 (本机)」。
  function localDeviceId() {
    switch (optsState.platform) {
      case 'mac': return 'dev-macbook'
      case 'windows': return 'dev-work'
      case 'linux': return 'dev-ubuntu'
      default: return '' // center 网页端不对应桌面本机标识
    }
  }
  function labelOf(dev) {
    return dev.id === localDeviceId() ? dev.name + ' (本机)' : dev.name
  }
  function toEntry(dev, path, rec) {
    const key = dev.id + ':' + path
    const e = {
      device: dev.id,
      name: dev.name,
      label: labelOf(dev),
      path,
      dir: !!(rec ? rec.dir : true),
      size: rec && !rec.dir ? rec.size : 0,
      modified: rec ? rec.modified : LABEL_TIME,
      online: !!dev.online,
      last: dev.last,
      writable: !!(dev.online && dev.writable && (rec ? rec.writable : true)),
      starred: starred.has(key)
    }
    if (visited.has(key)) e.visited = visited.get(key)
    return e
  }
  function rootEntry(dev) {
    return toEntry(dev, '', null)
  }

  function findDevice(idOrName) {
    if (idOrName == null || idOrName === '') return null
    const s = String(idOrName).trim()
    if (devById.has(s)) return devById.get(s)
    const bare = s.replace(/\s*\(本机\)\s*$/, '')
    return devices.find(d => d.name.toLowerCase() === bare.toLowerCase()) || null
  }
  function findByLabel(label) {
    let s = String(label == null ? '' : label).trim().replace(/^\/+|\/+$/g, '')
    if (!s) return null
    const direct = devices.find(d =>
      labelOf(d).toLowerCase() === s.toLowerCase() ||
      d.name.toLowerCase() === s.toLowerCase() ||
      d.id.toLowerCase() === s.toLowerCase())
    if (direct) return direct
    // 允许 label 带或不带「 (本机)」后缀。
    const bare = s.replace(/\s*\(本机\)\s*$/, '')
    const byBare = devices.find(d => d.name.toLowerCase() === bare.toLowerCase())
    if (byBare) return byBare
    // 兼容把带子目录的完整 SFTP 前缀放进 label 的调用方式。
    const first = s.split('/')[0]
    const byFirst = devices.find(d =>
      labelOf(d).toLowerCase() === first.toLowerCase() ||
      d.name.toLowerCase() === first.toLowerCase() ||
      first.replace(/\s*\(本机\)\s*$/, '').toLowerCase() === d.name.toLowerCase())
    return byFirst || null
  }
  function getRec(dev, relRaw, wantDir) {
    const rel = normRel(relRaw)
    if (!rel) return { rec: null, path: '' } // 设备根
    const rec = trees.get(dev.id).get(rel)
    if (!rec) throw Error('索引中未找到该文件或目录：' + rel)
    if (wantDir && !rec.dir) throw Error('目标不是目录：' + rel)
    return { rec, path: rel }
  }

  function pageWrap(items, offset, extra) {
    const off = Math.max(0, Number(offset) || 0)
    const limit = PAGE_SIZE
    const res = {
      items: clone(items.slice(off, off + limit)),
      total: items.length,
      devices: devices.map(rootEntry),
      scanning: false,
      partial: false,
      canTransfer: transferAllowed()
    }
    if (extra) Object.assign(res, extra)
    return res
  }

  const scanUntil = new Map() // devId 或 '*' -> 截止时间戳
  function scanningFor(devId) {
    const now = Date.now()
    if (!devId) {
      for (const t of scanUntil.values()) if (t > now) return true
      return false
    }
    return (scanUntil.get('*') || 0) > now || (scanUntil.get(devId) || 0) > now
  }

  function advanceTasks() {
    if (typeof pruneSendParcels === 'function') pruneSendParcels()
    for (const t of sendTasks) tickTask(t)
    for (const t of crossTasks) if (t.state === 'running') tickTask(t)
    for (const t of localTasks) if (t.state === 'running') tickTask(t)
  }

  function listOp(req) {
    requireAccess()
    advanceTasks()
    const dev = findDevice(req.device)
    const wrap = items => {
      const res = pageWrap(items, req.offset)
      res.scanning = scanningFor(dev ? dev.id : '')
      res.folderWritable = !!(dev?.online && sendEffectiveWritable(dev, normRel(req.path || '')))
      return res
    }
    if (!dev) {
      // 未指定 device：返回各设备根（含离线）。
      return wrap(devices.map(rootEntry))
    }
    const rel = normRel(req.path || '')
    if (rel) getRec(dev, rel, true)
    let list = []
    for (const [p, rec] of trees.get(dev.id)) {
      if (parentOf(p) !== rel) continue
      list.push(toEntry(dev, p, rec))
    }
    if (req.folders) list = list.filter(e => e.dir)
    list.sort((a, b) => (Number(b.dir) - Number(a.dir)) ||
      (baseOf(a.path).localeCompare(baseOf(b.path), 'zh-CN') || a.path.localeCompare(b.path)))
    return wrap(list)
  }

  function searchOp(req) {
    requireAccess()
    const q = String(req.q == null ? '' : req.q).toLowerCase()
    const type = req.type || 'all'
    const devFilter = req.device ? findDevice(req.device) : null
    if (req.device && !devFilter) throw Error('未找到指定设备。')
    let items = []
    for (const dev of devices) {
      if (devFilter && dev.id !== devFilter.id) continue
      for (const [p, rec] of trees.get(dev.id)) {
        const base = baseOf(p).toLowerCase()
        if (q && base.indexOf(q) < 0) continue
        const e = toEntry(dev, p, rec)
        if (type !== 'all' && typeOf(e) !== type) continue
        items.push(e)
      }
    }
    items.sort((a, b) => (Number(b.dir) - Number(a.dir)) ||
      (b.modified.localeCompare(a.modified) || a.path.localeCompare(b.path)))
    const res = pageWrap(items, req.offset)
    res.scanning = scanningFor(devFilter ? devFilter.id : '')
    return res
  }

  function savedOp(req) {
    requireAccess()
    const items = []
    for (const dev of devices) {
      for (const [p, rec] of trees.get(dev.id)) {
        if (starred.has(dev.id + ':' + p)) items.push(toEntry(dev, p, rec))
      }
    }
    items.sort((a, b) => a.device.localeCompare(b.device) || a.path.localeCompare(b.path))
    return pageWrap(items, req.offset)
  }

  function recentOp(req) {
    requireAccess()
    const items = []
    for (const dev of devices) {
      for (const [p, rec] of trees.get(dev.id)) {
        const v = visited.get(dev.id + ':' + p)
        if (v) {
          const e = toEntry(dev, p, rec)
          e.visited = v
          items.push(e)
        }
      }
    }
    items.sort((a, b) => b.visited.localeCompare(a.visited))
    return pageWrap(items, req.offset)
  }

  // 生成确定性分块字节，不为整文件分配内存。
  function contentBlock(rec, fullPath) {
    if (rec.text) return { repeat: utf8Bytes(rec.text), seed: 0 }
    let seed = 2166136261 >>> 0
    for (let i = 0; i < fullPath.length; i++) {
      seed ^= fullPath.charCodeAt(i)
      seed = Math.imul(seed, 16777619) >>> 0
    }
    // 二进制文件使用固定 256KB 伪随机块重复，按全局偏移切片可无缝拼回。
    if (!rec._block) {
      const size = 262144
      const block = new Uint8Array(size)
      let x = seed || 123456789
      for (let i = 0; i < size; i++) {
        x ^= x << 13; x >>>= 0
        x ^= x >>> 17
        x ^= x << 5; x >>>= 0
        block[i] = x & 255
      }
      rec._block = block
    }
    return { repeat: rec._block, seed: 0 }
  }

  function readOp(req) {
    requireAccess()
    const dev = findDevice(req.device)
    if (!dev) throw Error('请先指定要读取的设备。')
    if (!dev.online) throw Error('设备离线，无法读取文件内容。')
    const { rec, path } = getRec(dev, req.path, false)
    if (rec.dir) throw Error('不能按文件方式读取目录。')
    if (req.size != null && Number(req.size) !== rec.size)
      throw Error('文件大小已变化，请刷新索引后重试。')
    if (req.modified && String(req.modified) !== rec.modified)
      throw Error('文件版本已变化，请刷新索引后重试。')
    const offset = req.offset == null ? 0 : Number(req.offset)
    if (!Number.isFinite(offset) || offset < 0 || Math.floor(offset) !== offset)
      throw Error('读取偏移无效。')
    let length = req.length == null ? 262144 : Number(req.length)
    if (!Number.isFinite(length) || length < 0) throw Error('读取长度无效。')
    length = Math.min(MAX_READ, Math.floor(length))
    const size = rec.size
    const n = offset >= size || length === 0 ? 0 : Math.min(length, size - offset)
    if (n === 0) return { body: '', size }
    const saved = deliveredBlobs.get(dev.id + ':' + path)
    if (saved && saved.byteLength === size) {
      return { body: toBase64(saved.subarray(offset, offset + n)), size }
    }
    const { repeat } = contentBlock(rec, dev.name + '/' + path)
    const out = new Uint8Array(n)
    const m = repeat.length
    for (let i = 0; i < n; i++) out[i] = repeat[(offset + i) % m]
    return { body: toBase64(out), size }
  }

  // ---------- 跨设备复制任务与本机下载任务 ----------
  const crossTasks = []
  const localTasks = []
  const sendTasks = [] // 已 seal / sendRefs 后并入中心 tasks 的投递任务（delivery: true）
  let taskSeq = 0
  const RATE_CROSS = 20 * MB / 1000 // 20 MB/s，便于观察进度/暂停
  const RATE_LOCAL = 28 * MB / 1000
  const RATE_SEND = 22 * MB / 1000
  const newId = prefix => `${prefix}-${Date.now().toString(36)}-${++taskSeq}`

  function makeTask(list, data, rate) {
    const now = Date.now()
    const t = Object.assign({
      id: newId(list === localTasks ? 'local' : 'copy'),
      name: '', source: '', target: '',
      state: 'running', bytes: 0, total: 0, speed: 0, message: '',
      created: nowIso(), files: 1, completed: 0,
      _rate: rate, _startAt: now, _baseBytes: 0, _commit: null
    }, data)
    t._baseBytes = t.bytes
    list.push(t)
    return t
  }

  function tickTask(t) {
    if (t.delivery && (t.state === 'queued' || t.state === 'waiting' || t.state === 'running' || t.state === 'verifying')) {
      if (sendPermRevoked(t)) {
        t._permRevoked = true
        finishSendTaskFailed(t, '原任务的登录或授权已失效，请重新发起复制')
        return
      }
      if (!sendTargetOnline(t) || !sendTargetWritable(t) || !sendSourceReady(t)) {
        const msg = !sendTargetOnline(t) ? '等待接收设备上线，中心将自动投递'
          : !sendTargetWritable(t) ? '目标位置不可写，等待恢复可写权限'
          : '等待来源设备上线，中心将自动投递'
        if (t.state !== 'waiting' || t.message !== msg) {
          t.state = 'waiting'
          t.message = msg
          t._startAt = Date.now()
          t._baseBytes = t.bytes
          t.speed = 0
        }
        return
      }
      if (t.state !== 'running') {
        t.state = 'running'
        t._baseBytes = t.bytes
        t._startAt = Date.now()
        t.message = t.bytes > 0 ? '继续投递中…' : '正在投递…'
      }
    }
    if (t.state !== 'running') { t.speed = t.state === 'done' ? 0 : t.speed; return }
    const now = Date.now()
    const elapsed = Math.max(0, now - t._startAt)
    const minRun = t.delivery ? 120 : 400
    const effective = Math.max(0, elapsed - (t.delivery ? 40 : 150)) // 起步连接延迟
    const bytes = t.total === 0
      ? 0
      : Math.min(t.total, t._baseBytes + Math.floor(effective * t._rate))
    t.bytes = bytes
    if (t.total === 0 && elapsed >= minRun || t.total > 0 && bytes >= t.total) {
      // 投递完成前做同名不覆盖与目标可写复核，冲突时标记失败而非覆盖。
      if (t.delivery) {
        // 原子发布（对应后端 publish no-replace）：完成后一次性写入目标索引，冲突则标记失败不写半截文件。
        try {
          if (t._commit) {
            t._commit()
            t._commit = null
          }
        } catch (e) {
          finishSendTaskFailed(t, String(e?.message || e))
          return
        }
      }
      t.state = 'done'
      t.bytes = t.total
      t.speed = 0
      t.completed = t.delivery ? (t.files ?? 1) : (t.files || 1)
      t.message = t.delivery ? '已送达并校验完成' : '已完成'
      if (t._commit) { try { t._commit() } catch (_) { /* 忽略重复提交 */ } t._commit = null }
      if (t.delivery) {
        clearSendParcelData(t, false)
        if (typeof recordDeliveryEvents === 'function') recordDeliveryEvents(t)
      }
    } else {
      t.speed = Math.round(t._rate * 1000)
    }
  }

  function publicTask(t) {
    tickTask(t)
    const out = {
      id: t.id, name: t.name, source: t.source, target: t.target,
      state: t.state, bytes: t.bytes, total: t.total, speed: t.state === 'running' ? t.speed : 0,
      message: t.message || '', created: t.created
    }
    if (t.files != null) out.files = t.files
    if (t.completed != null) out.completed = t.state === 'done' ? t.files : t.completed
    if (t.delivery) out.delivery = true
    return out
  }

  function listTasks(list) {
    return { tasks: list.map(publicTask) }
  }

  function controlTask(list, req) {
    const action = String(req.action || '')
    const actions = ['pause', 'resume', 'retry', 'cancel', 'dismiss']
    if (!actions.includes(action)) throw Error('不支持的任务操作：' + action)
    const idx = list.findIndex(t => t.id === req.id)
    if (idx < 0) throw Error('任务不存在或已清理。')
    const t = list[idx]
    // 投递任务按真实 CopyQueue.Control 严格校验状态迁移。
    if (t.delivery) {
      const cur = t.state
      if (!transferAllowed() && action !== 'cancel' && action !== 'dismiss')
        throw Error('没有访问该位置的权限')
      switch (action) {
        case 'pause':
          if (cur === 'paused') return { ok: true }
          if (!['running', 'queued', 'waiting', 'verifying'].includes(cur))
            throw Error('任务当前状态无法暂停')
          tickTask(t)
          if (!['running', 'queued', 'waiting', 'verifying'].includes(t.state))
            throw Error('任务当前状态无法暂停')
          t.state = 'paused'
          t.speed = 0
          t.message = '已暂停，继续时保留已传输进度'
          return { ok: true }
        case 'resume':
          if (cur !== 'paused') throw Error('只有已暂停的任务可以继续')
          t.state = 'queued'
          t.speed = 0
          t._startAt = Date.now()
          t.message = '已继续排队'
          return { ok: true }
        case 'retry':
          if (cur !== 'failed') throw Error('只有失败的任务可以重试')
          t.bytes = 0
          t.completed = 0
          t.state = 'queued'
          t.speed = 0
          t._baseBytes = 0
          t._startAt = Date.now()
          t.message = '已重新排队'
          return { ok: true }
        case 'cancel':
          if (t.state === 'done' || t.state === 'failed' || t.state === 'canceled') return { ok: true }
          t.state = 'canceled'
          t.speed = 0
          t.message = '已取消'
          t._commit = null
          clearSendParcelData(t, true)
          return { ok: true }
        case 'dismiss': {
          if (t.state !== 'done' && t.state !== 'failed' && t.state !== 'canceled')
            throw Error('任务仍在进行中，请先取消再移除')
          list.splice(idx, 1)
          const parcel = t._parcelId ? sendParcels.get(t._parcelId) : null
          // 取消后 dismiss：彻底移除暂存记录；已完成 dismiss 保留 nonce 幂等凭据（不保留字节）。
          if (parcel && t.state === 'canceled') deleteParcelReceipt(parcel)
          else clearSendParcelData(t, true)
          return { ok: true }
        }
      }
      return { ok: true }
    }
    tickTask(t)
    switch (action) {
      case 'pause':
        if (t.state === 'running' || t.state === 'queued' || t.state === 'waiting' || t.state === 'verifying') {
          t.state = 'paused'
          t.speed = 0
          t.message = '已暂停，已保留断点'
        }
        break
      case 'resume':
      case 'retry':
        if (t.state === 'done' || t.state === 'canceled') {
          if (action === 'resume') return { ok: true }
          t.bytes = 0
          t.completed = 0
        }
        t.state = 'running'
        t._baseBytes = t.bytes
        t._startAt = Date.now()
        t.speed = Math.round(t._rate * 1000)
        t.message = t.bytes > 0 ? '从断点继续传输…' : '正在传输…'
        break
      case 'cancel':
        if (!['done', 'failed', 'canceled'].includes(t.state)) {
          t.state = 'canceled'
          t.speed = 0
          t.message = '已取消，临时文件已清理'
          t._commit = null
        }
        break
      case 'dismiss':
        list.splice(idx, 1)
        break
    }
    return { ok: true }
  }

  // 预置示例跨设备任务：暂停（含断点）、已完成、失败可重试。
  {
    makeTask(crossTasks, {
      name: '海岸日落.png', source: '家庭 NAS/影音库/海岸日落.png', target: 'MacBook Pro/Macintosh HD/海岸日落.png',
      state: 'paused', bytes: 1441792, total: 3512890, speed: 0, message: '已暂停，已保留断点',
      created: lastIso(0.03), files: 1, completed: 0
    }, RATE_CROSS)
    makeTask(crossTasks, {
      name: '项目手册.pdf', source: '工作电脑/工作资料/项目手册.pdf', target: 'MacBook Pro/Macintosh HD/项目手册.pdf',
      state: 'done', bytes: 7085239, total: 7085239, speed: 0, message: '已完成',
      created: lastIso(0.2), files: 1, completed: 1
    }, RATE_CROSS)
    makeTask(crossTasks, {
      name: '归档备份.zip', source: '家庭 NAS/影音库/归档备份.zip', target: '工作电脑/工作资料/归档备份.zip',
      state: 'failed', bytes: 33554432, total: 126 * MB, speed: 0, message: '源设备连接中断，可点击重试从断点继续',
      created: lastIso(0.6), files: 1, completed: 0
    }, RATE_CROSS)
    // 预置示例本机任务
    makeTask(localTasks, {
      name: '旅行纪录片.mp4', source: '家庭 NAS/影音库/旅行纪录片.mp4', target: '本机下载/旅行纪录片.mp4',
      state: 'paused', bytes: 402653184, total: 1280 * MB, speed: 0, message: '已暂停，断点已保存',
      created: lastIso(0.08), files: 1, completed: 0
    }, RATE_LOCAL)
    makeTask(localTasks, {
      name: '说明.txt', source: '家庭 NAS/影音库/说明.txt', target: '本机下载/说明.txt',
      state: 'done', bytes: DOC_SIZE, total: DOC_SIZE, speed: 0, message: '已完成',
      created: lastIso(0.4), files: 1, completed: 1
    }, RATE_LOCAL)
  }

  function uniqueTargetName(targetDev, targetDir, name) {
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    let candidate = name, n = 1
    const dirMap = trees.get(targetDev.id)
    while (dirMap.has(targetDir ? `${targetDir}/${candidate}` : candidate)) {
      candidate = `${stem} (${n++})${ext}`
    }
    return candidate
  }

  function collectSubtree(dev, rel) {
    const map = trees.get(dev.id)
    const rec = map.get(rel)
    const out = []
    if (rel === '') return out
    out.push({ rel, rec })
    for (const [p, r] of map) if (p.startsWith(rel + '/')) out.push({ rel: p, rec: r })
    return out
  }

  function copyOp(req) {
    requireAccess()
    if (!optsState.canTransfer) throw Error('当前没有跨设备复制权限。')
    const refs = req.items
    if (!Array.isArray(refs) || refs.length === 0) throw Error('请选择要复制的文件或目录。')
    if (refs.length > MAX_ITEMS) throw Error(`单次最多复制 ${MAX_ITEMS} 项。`)
    const toDev = findDevice(req.to)
    if (!toDev) throw Error('目标设备不存在。')
    if (!toDev.online || !toDev.writable) throw Error('目标设备离线或不可写。')
    const targetRel = normRel(req.target || '')
    if (targetRel) getRec(toDev, targetRel, true)
    const targetDirRec = targetRel ? trees.get(toDev.id).get(targetRel) : null
    if (targetDirRec && !targetDirRec.writable) throw Error('目标目录不可写，请选择有写入权限的位置。')
    if (!targetRel && !toDev.writable) throw Error('目标设备根目录不可写。')

    // 先完整校验并构建任务，失败时不留下半截任务。
    const planned = []
    for (const ref of refs) {
      if (!ref || typeof ref.device !== 'string' || typeof ref.path !== 'string')
        throw Error('复制参数格式不正确，仅支持 {device, path}。')
      const srcDev = findDevice(ref.device)
      if (!srcDev) throw Error('源设备不存在。')
      const rel = normRel(ref.path)
      if (!rel) throw Error('不能整体复制设备根目录，请选择目录内的内容。')
      const { rec } = getRec(srcDev, rel, false)
      if (toDev.id === srcDev.id && (targetRel === rel || targetRel.startsWith(rel + '/')))
        throw Error('不能把目录复制到它自己内部。')

      const nodes = rec.dir ? collectSubtree(srcDev, rel) : [{ rel, rec }]
      let totalBytes = 0, fileCount = 0
      for (const n of nodes) if (!n.rec.dir) { totalBytes += n.rec.size; fileCount++ }
      const name = baseOf(rel)
      const destName = uniqueTargetName(toDev, targetRel, name)
      const finalRel = targetRel ? `${targetRel}/${destName}` : destName
      const sourceDevOffline = !srcDev.online
      const labelTarget = labelOf(toDev)
      planned.push({
        name: destName,
        source: labelOf(srcDev) + '/' + rel,
        target: labelTarget + '/' + finalRel,
        total: totalBytes,
        files: fileCount,
        initialState: sourceDevOffline ? 'waiting' : 'running',
        message: sourceDevOffline ? '源设备离线，等待上线后自动传输' : '正在跨设备复制…',
        commit() {
          const map = trees.get(toDev.id)
          // 建立目标父链（用于子项完整落位）。
          for (const node of nodes) {
            const suffix = node.rel.slice(rel.length)
            const destP = finalRel + suffix
            if (!map.has(destP)) {
              map.set(destP, {
                path: destP, dir: node.rec.dir, size: node.rec.size,
                modified: nowIso(), writable: node.rec.writable, text: node.rec.text || null, _block: node.rec._block || null
              })
            }
          }
        }
      })
    }
    const created = planned.map(p => makeTask(crossTasks, {
      name: p.name, source: p.source, target: p.target,
      state: p.initialState, bytes: 0, total: p.total, speed: p.initialState === 'running' ? RATE_CROSS * 1000 : 0,
      message: p.message, files: p.files, completed: 0,
      _rate: RATE_CROSS, _startAt: Date.now(), _baseBytes: 0, _commit: p.commit || null
    }, RATE_CROSS))
    return { tasks: created.map(publicTask) }
  }

  function queueDownloads(items) {
    if (!Array.isArray(items)) throw Error('下载列表格式不正确。')
    if (items.length === 0) return true
    if (items.length > MAX_ITEMS) throw Error(`单次最多下载 ${MAX_ITEMS} 项。`)
    requireAccess()
    for (const it of items) {
      if (!it || typeof it.path !== 'string') throw Error('下载项缺少有效路径。')
      const full = String(it.path).replace(/^\/+/, '')
      const slash = full.indexOf('/')
      const label = slash < 0 ? full : full.slice(0, slash)
      const relRaw = slash < 0 ? '' : full.slice(slash + 1)
      const dev = findByLabel(label)
      if (!dev || !dev.online) throw Error('下载来源设备不存在或离线。')
      const rel = normRel(relRaw)
      let total = Number(it.size) || 0
      let files = it.dir ? 0 : 1
      if (rel) {
        const { rec } = getRec(dev, rel, false)
        if (it.dir || rec.dir) {
          for (const node of collectSubtree(dev, rel)) if (!node.rec.dir) { total += node.rec.size; files++ }
        } else total = rec.size
      }
      const name = rel ? baseOf(rel) : labelOf(dev)
      makeTask(localTasks, {
        name, source: labelOf(dev) + (rel ? '/' + rel : ''),
        target: '本机下载/' + name,
        state: 'running', bytes: 0, total, speed: RATE_LOCAL * 1000,
        message: '正在下载到所选本机目录…', files: files || 1, completed: 0,
        _rate: RATE_LOCAL, _startAt: Date.now(), _baseBytes: 0, _commit: null
      }, RATE_LOCAL)
    }
    return true
  }

  // ---------- 文件投递（sendList / sendStart / sendChunk / sendSeal / sendRefs / sendAbort） ----------
  // 纯内存模型：未 seal 的分块暂存只存在内存 Map 中，以 nonce 幂等；seal / sendRefs 后转入 sendTasks
  // 并并入 {op:'tasks'}（delivery:true），通过原 {op:'control',id,action} 控制。绝不落盘。
  const SEND_CHUNK_MAX = 768 * 1024
  const SEND_MAX_FILES = 2500
  const SEND_MAX_BYTES = 64 * 1024 * 1024 * 1024
  // 实际保存在内存里的上传字节上限，超出拒绝暂存，避免预览/压测占满内存。
  const SEND_STORE_CAP = 64 * MB
  const SEND_IDLE_MS = 24 * 3600000 // 未提交暂存 24h 过期（与中心 deliveryIdle 一致）
  const SEND_LIFETIME_MS = 7 * DAY // 已提交投递 7 天保留
  const sendParcels = new Map() // id -> parcel（未 seal 与已 seal 凭据都保留，供幂等重放）
  const sendByNonce = new Map() // nonce -> id
  let sendBytesStored = 0
  let deliverySeq = 0

  const isHex32 = s => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s)
  function randHex32() {
    const c = globalThis.crypto
    if (c && typeof c.getRandomValues === 'function') {
      const b = new Uint8Array(16)
      c.getRandomValues(b)
      let out = ''
      for (let i = 0; i < 16; i++) out += b[i].toString(16).padStart(2, '0')
      return out
    }
    // 非安全上下文（如部分 http 环境）无 getRandomValues 时的本地伪随机回退。
    let out = ''
    for (let i = 0; i < 32; i++) {
      out += Math.floor(Math.random() * 16).toString(16)
    }
    return out
  }

  function fromBase64(str) {
    if (typeof str !== 'string' || !str || !/^[A-Za-z0-9+/]+={0,2}$/.test(str) || str.length % 4 !== 0)
      throw Error('分块数据格式无效，请重试')
    let bin
    try {
      bin = typeof atob === 'function' ? atob(str) : Buffer.from(str, 'base64').toString('binary')
    } catch (_) {
      throw Error('分块数据格式无效，请重试')
    }
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }

  // 纯 JS SHA-256：不依赖 crypto.subtle（file:// 或普通 http 非安全上下文同样可用）。
  const SHA_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]
  function sha256Hex(bytes) {
    const len = bytes.length
    const bitLenHi = Math.floor(len / 0x20000000)
    const bitLenLo = (len * 8) >>> 0
    const paddedLen = ((len + 9 + 63) >> 6) << 6
    const msg = new Uint8Array(paddedLen)
    msg.set(bytes)
    msg[len] = 0x80
    msg[paddedLen - 8] = (bitLenHi >>> 24) & 255
    msg[paddedLen - 7] = (bitLenHi >>> 16) & 255
    msg[paddedLen - 6] = (bitLenHi >>> 8) & 255
    msg[paddedLen - 5] = bitLenHi & 255
    msg[paddedLen - 4] = (bitLenLo >>> 24) & 255
    msg[paddedLen - 3] = (bitLenLo >>> 16) & 255
    msg[paddedLen - 2] = (bitLenLo >>> 8) & 255
    msg[paddedLen - 1] = bitLenLo & 255
    const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
    const w = new Int32Array(64)
    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) {
        const j = off + i * 4
        w[i] = (msg[j] << 24) | (msg[j + 1] << 16) | (msg[j + 2] << 8) | msg[j + 3]
      }
      for (let i = 16; i < 64; i++) {
        const x = w[i - 15], y = w[i - 2]
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
      }
      let [a, b, c, d, e, f, g, hh] = h
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
        const ch = (e & f) ^ (~e & g)
        const t1 = (hh + S1 + ch + SHA_K[i] + w[i]) | 0
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
        const maj = (a & b) ^ (a & c) ^ (b & c)
        const t2 = (S0 + maj) | 0
        hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0
      h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0
    }
    return h.map(v => (v >>> 0).toString(16).padStart(8, '0')).join('')
  }

  // 与真实后端 delivery.go ErrDeliveryInvalid / ErrDeliveryClosed / ErrDeliverySpace 对应的文案。
  const ERR_SEND_INVALID = '发送清单或分块无效，请重新选择文件'
  const ERR_SEND_SPACE = '中心暂存空间或任务名额不足，请清理后再试'
  const ERR_SEND_CLOSED = '原投递已失效，请重新发送'
  const ERR_SEND_PERM = '没有访问该位置的权限'

  function requireTransferPerm() {
    if (!transferAllowed())
      throw Error('请在管理中心为本机开启客户端浏览和跨设备复制授权')
  }

  function cleanSendPath(raw, allowEmpty) {
    if (typeof raw !== 'string') throw Error(ERR_SEND_INVALID)
    if (raw === '') {
      if (allowEmpty) return ''
      throw Error(ERR_SEND_INVALID)
    }
    if (raw.length > 1024 || raw.startsWith('/') || raw.endsWith('/') || raw.includes('\\') || /[\x00-\x1f]/.test(raw))
      throw Error(ERR_SEND_INVALID)
    const parts = raw.split('/')
    for (const seg of parts) {
      if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || seg.startsWith('$') || seg !== seg.trim() ||
          seg.endsWith('.') || /[:"|?*<>]/.test(seg) || seg.length > 255) {
        throw Error('发送清单或分块无效，请重新选择文件')
      }
    }
    return parts.join('/')
  }

  // 目标设备解析：必须严格是设备 ID（与中心 handleLibrary 的 deviceValidID(req.To) 一致）。
  function sendTargetDevice(to) {
    if (typeof to !== 'string' || !to) throw Error(ERR_SEND_INVALID)
    if (!devById.has(to)) throw Error(ERR_SEND_PERM)
    return devById.get(to)
  }

  // 投递可写判断：对应后端 DeliveryWritable + copyDeviceWritable —— 以目录自身（或最近共享根）的
  // 最后授权为准，离线也可为 true；与旧 list 的 Entry.writable（叠加实时 online）区分。
  // 显式 put writable:false 的卷根/目录使自身及其下子目录只读，
  // 除非某个后代目录被显式 put 为 writable:true（如只读「项目归档」下的「可写收件箱」）。
  function sendEffectiveWritable(dev, rel) {
    if (!dev) return false
    const map = trees.get(dev.id)
    // 与真实后端一致：多卷设备的根 path='' 只是卷标签集合（卷 modified=Unix 1），不可直接写入；
    // 具体卷根（如「工作盘」「影音库」）才是可写目标。
    if (!rel) return false
    const selfRec = map.get(rel)
    if (!selfRec || !selfRec.dir) return false
    const chain = []
    const segs = rel.split('/')
    let acc = ''
    for (let i = 0; i < segs.length; i++) {
      acc = i === 0 ? segs[i] : acc + '/' + segs[i]
      chain.push(acc)
    }
    // 自下而上寻找最近的显式 writable 声明（seedVolume 为每个目录写入了 writable）。
    for (let i = chain.length - 1; i >= 0; i--) {
      const r = map.get(chain[i])
      if (r && typeof r.writable === 'boolean') return !!r.writable
    }
    return !!dev.writable
  }

  function fixtureDestinationTag(id) {
    return sha256Hex(utf8Bytes('folio:receiver:v1\0' + id))
  }
  function checkSendHints(req) {
    if (req.destinationTag && req.destinationTag !== fixtureDestinationTag(req.to))
      throw Error('设备的共享范围或磁盘已变化，请重新选择位置')
    if (req.generation && req.generation !== generationFor()) throw Error('原投递授权已失效，请重新选择文件')
  }
  function sendListOp(req) {
    const rawOff = req.offset
    if (rawOff !== undefined && rawOff !== null && (!Number.isSafeInteger(rawOff) || rawOff < 0 || rawOff > 1 << 30))
      throw Error('无效的请求参数')
    const devRaw = req.device == null ? '' : String(req.device)
    const rawPath = req.path == null ? '' : req.path
    if (typeof rawPath !== 'string' || rawPath.startsWith('/') || rawPath.includes('\\') || rawPath.split('/').some(s => s === '.' || s === '..'))
      throw Error('该位置或任务已不可用，请刷新后重试')
    const cleanRelPath = normRel(rawPath)
    requireAccess()
    advanceTasks()
    const canSend = transferAllowed()
    if (devRaw === '') {
      if (rawPath !== '') throw Error('该位置或任务已不可用，请刷新后重试')
      const off = Math.max(0, Math.floor(Number(req.offset) || 0))
      const items = devices.map(d => {
        const e = rootEntry(d)
        return {
          device: e.device, name: d.name, label: labelOf(d), path: '', dir: true,
          size: 0, modified: e.modified, online: !!d.online, last: d.last,
          writable: false, // 设备列表根是卷标签集合，不可直接作为写入目录
          starred: e.starred
        }
      })
      return {
        canTransfer: canSend,
        items: clone(items.slice(off, off + PAGE_SIZE)),
        total: items.length,
        device: '',
        path: '',
        writable: false,
        online: false,
        partial: false
      }
    }
    if (!devById.has(devRaw)) throw Error('该位置或任务已不可用，请刷新后重试')
    const dev = devById.get(devRaw)
    const rel = cleanRelPath
    const rec = rel ? trees.get(dev.id).get(rel) : null
    if (rel && (!rec || !rec.dir)) throw Error('该位置或任务已不可用，请刷新后重试')
    const list = []
    for (const [p, r] of trees.get(dev.id)) {
      if (!r.dir || parentOf(p) !== rel) continue
      const e = toEntry(dev, p, r)
      // Entry.name 统一为设备显示名（目录名由 path 末段提供）。
      e.name = dev.name
      e.writable = sendEffectiveWritable(dev, p)
      list.push(e)
    }
    list.sort((a, b) => baseOf(a.path).localeCompare(baseOf(b.path), 'zh-CN') || a.path.localeCompare(b.path))
    const off = Math.max(0, Math.floor(Number(req.offset) || 0))
    return {
      canTransfer: canSend,
      items: clone(list.slice(off, off + PAGE_SIZE)),
      total: list.length,
      device: dev.id,
      path: rel,
      writable: sendEffectiveWritable(dev, rel),
      destinationTag: canSend && sendEffectiveWritable(dev, rel) ? fixtureDestinationTag(dev.id) : '',
      generation: canSend && sendEffectiveWritable(dev, rel) ? generationFor() || '' : '',
      online: !!dev.online,
      partial: false
    }
  }

  // 校验 sendStart 的 files 清单，返回顶层条目、总字节数、文件数与每个文件的起始偏移。
  function normalizeSendManifest(files) {
    if (!Array.isArray(files)) throw Error(ERR_SEND_INVALID)
    return files.map(f => ({
      path: f && typeof f.path === 'string' ? f.path : '',
      size: f && f.dir === true ? 0 : (f && typeof f.size === 'number' ? f.size : 0),
      dir: !!(f && f.dir === true)
    }))
  }

  function validateSendFiles(files) {
    if (!Array.isArray(files) || files.length === 0 || files.length > SEND_MAX_FILES)
      throw Error(ERR_SEND_INVALID)
    const first = files[0]
    if (!first || typeof first.path !== 'string' || !first.path)
      throw Error(ERR_SEND_INVALID)
    const root = first.path.split('/')[0]
    const rootRec = { path: root, dir: false, size: 0 }
    const names = new Map() // lower-case -> { path, isDir }
    const seenExact = new Set()
    let total = 0, fileCount = 0, hasDir = false
    for (const raw of files) {
      if (!raw || typeof raw.path !== 'string') throw Error(ERR_SEND_INVALID)
      const f = { path: raw.path, dir: raw.dir === true, size: raw.dir === true ? 0 : raw.size }
      const clean = cleanSendPath(f.path, false)
      if (clean !== f.path) throw Error(ERR_SEND_INVALID)
      if (clean !== root && !clean.startsWith(root + '/')) throw Error(ERR_SEND_INVALID)
      // 多顶层检查：清单内所有条目必须属于同一顶层 root（否则 root 计算或前缀不符会被上面拦截，
      // 这里再显式断言 f.path 的根段与 first 相同）。
      if (f.path.split('/')[0] !== root) throw Error(ERR_SEND_INVALID)
      if (f.dir && raw.size != null && raw.size !== 0) throw Error(ERR_SEND_INVALID)
      const size = f.dir ? 0 : f.size
      if (!Number.isSafeInteger(size) || size < 0 || size > SEND_MAX_BYTES - total) throw Error(ERR_SEND_INVALID)
      if (seenExact.has(clean)) throw Error(ERR_SEND_INVALID)
      seenExact.add(clean)
      const segs = clean.split('/')
      for (let i = 0; i < segs.length; i++) {
        let sub = ''
        for (let j = 0; j <= i; j++) sub = j === 0 ? segs[j] : sub + '/' + segs[j]
        const isDir = i < segs.length - 1 || f.dir
        const key = sub.toLowerCase()
        const prev = names.get(key)
        if (prev && (prev.path !== sub || prev.isDir !== isDir)) throw Error(ERR_SEND_INVALID)
        names.set(key, { path: sub, isDir })
        if (names.size > SEND_MAX_FILES) throw Error(ERR_SEND_INVALID)
      }
      if (f.dir) hasDir = true
      else {
        fileCount++
        total += size
      }
    }
    // 与真实后端 layoutDelivery 一致：目录条目可省略，由服务端补全隐式父目录。
    // l.root.Dir = len(files) > 1 || files[0].Dir || files[0].Path != root
    const rootExplicit = names.get(root.toLowerCase())
    rootRec.dir = files.length > 1 || first.dir === true || first.path !== root || !!rootExplicit?.isDir
    if (rootRec.dir) rootRec.size = 0
    else rootRec.size = total
    return { root, rootRec, total, fileCount, files: normalizeSendManifest(files) }
  }

  function findParcelById(id, forAbort) {
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) {
      if (forAbort) return null
      throw Error(ERR_SEND_INVALID)
    }
    const p = sendParcels.get(id)
    if (!p || p.revoked || (Date.now() >= p.expires && !p.task)) {
      if (forAbort) return null
      throw Error(ERR_SEND_CLOSED)
    }
    return p
  }

  function releaseParcelBytes(p) {
    if (p.pieces && p.pieces.length) {
      sendBytesStored -= p.storedBytes || 0
      p.pieces = null
      p.storedBytes = 0
    }
    p.chunks = null
  }

  // 在分段字节存储中读取指定范围，或逐字节比对；避免按清单声明大小预分配内存。
  function parcelReadBytes(p, offset, len) {
    const out = new Uint8Array(len)
    let written = 0
    for (const piece of p.pieces || []) {
      const pe = piece.offset + piece.bytes.length
      const ps = piece.offset
      if (pe <= offset || ps >= offset + len) continue
      const s0 = Math.max(offset, ps), s1 = Math.min(offset + len, pe)
      out.set(piece.bytes.subarray(s0 - ps, s1 - ps), s0 - offset)
      written += s1 - s0
      if (written === len) break
    }
    return written === len ? out : null
  }

  const deliveredBlobs = new Map() // destKey(devId:path) -> Uint8Array，有容量上限
  let deliveredBytesStored = 0
  const DELIVERED_STORE_CAP = 32 * MB
  function storeDeliveredBytes(devId, rel, bytes) {
    const key = devId + ':' + rel
    const prev = deliveredBlobs.get(key)
    if (prev) { deliveredBytesStored -= prev.byteLength; deliveredBlobs.delete(key) }
    // 容量满时按插入顺序淘汰最早的投递字节，优先保留最近投递文件的真实字节供 read 回读。
    while (deliveredBytesStored + bytes.byteLength > DELIVERED_STORE_CAP && deliveredBlobs.size > 0) {
      const oldestKey = deliveredBlobs.keys().next().value
      const oldBytes = deliveredBlobs.get(oldestKey)
      deliveredBytesStored -= oldBytes ? oldBytes.byteLength : 0
      deliveredBlobs.delete(oldestKey)
    }
    if (bytes.byteLength > DELIVERED_STORE_CAP) return
    deliveredBlobs.set(key, new Uint8Array(bytes))
    deliveredBytesStored += bytes.byteLength
  }

  function clearSendParcelData(t, terminal) {
    const p = t && t._parcelId ? sendParcels.get(t._parcelId) : null
    if (p && p.sealed && (terminal || t.state === 'done')) {
      releaseParcelBytes(p)
    }
  }

  function deleteParcelReceipt(p) {
    releaseParcelBytes(p)
    p.revoked = true
    p.files = null
    p.task = null
    sendParcels.delete(p.id)
    if (sendByNonce.get(p.nonce) === p.id) sendByNonce.delete(p.nonce)
  }

  function pruneSendParcels() {
    const now = Date.now()
    for (const [id, p] of sendParcels) {
      if (p.revoked || now >= p.expires) {
        if (p.task && sendTasks.includes(p.task)) continue // 仍显示在任务列表中的由 dismiss 清理
        releaseParcelBytes(p)
        sendParcels.delete(id)
        if (sendByNonce.get(p.nonce) === id) sendByNonce.delete(p.nonce)
      }
    }
  }

  function parcelReceipt(p) {
    return { id: p.id, offset: p.received, sealed: p.sealed }
  }

  // 投递目标的父目录在交付时也必须存在且可写（对应 copy_queue.go 交付前的 copyDeviceWritable(dest, path.Dir(dst))）。
  function sendTargetOnline(t) {
    const dev = devById.get(t._to)
    return !!(dev && dev.online)
  }
  function sendTargetWritable(t) {
    const dev = devById.get(t._to)
    if (!dev) return false
    return sendEffectiveWritable(dev, t._target)
  }
  function sendSourceReady(t) {
    if (!t._from) return true // 本机上传字节已在中心暂存区，来源无需在线
    const src = devById.get(t._from)
    return !!(src && src.online)
  }
  function sendPermRevoked(t) {
    return !transferAllowed() || !!t._permRevoked
  }

  function finishSendTaskFailed(t, msg) {
    t.state = 'failed'
    t.speed = 0
    t.message = msg
  }

  function findDirByLower(map, rel) {
    const low = rel.toLowerCase()
    for (const k of map.keys()) if (k.toLowerCase() === low) return k
    return null
  }

  function layoutEntries(files, root) {
    // 返回需要创建的目录项与文件项（含相对 suffix）。
    const dirs = new Set()
    const fileEntries = []
    for (const f of files) {
      const segs = f.path.split('/')
      for (let i = 1; i < segs.length - (f.dir ? 0 : 1); i++) {
        const p = segs.slice(0, i + 1).join('/')
        if (p !== root) dirs.add(p.slice(root.length + 1))
      }
      if (f.dir) {
        const rel = f.path === root ? '' : f.path.slice(root.length + 1)
        if (rel) dirs.add(rel)
      } else {
        const rel = f.path === root ? '' : f.path.slice(root.length + 1)
        fileEntries.push({ rel, size: f.size, full: f.path })
      }
    }
    return { dirs: [...dirs].sort(), fileEntries }
  }

  // 原子落位到目标索引：先在内存构造完整变更并检查同名冲突，确认可发布后一次性写入。
  function makeUploadCommit(t, p) {
    return () => {
      const toDev = devById.get(t._to)
      if (!toDev) throw Error('目标设备不存在')
      const map = trees.get(toDev.id)
      if (map.has(t._destRel) || findDirByLower(map, t._destRel))
        throw Error('目标位置已存在同名文件或文件夹，未覆盖')
      if (!sendEffectiveWritable(toDev, t._target))
        throw Error('没有写入目标或复制权限，或设备为只读')

      const adds = [] // { destP, rec, bytes }
      if (t._isDir) {
        adds.push({
          destP: t._destRel,
          rec: { path: t._destRel, dir: true, size: 0, modified: nowIso(), writable: true, text: null, _deliveryOwnedBy: t.id },
          bytes: null
        })
      }
      const layout = layoutEntries(p.files, t._rootName)
      for (const d of layout.dirs) {
        const destP = t._destRel + '/' + d
        adds.push({
          destP,
          rec: { path: destP, dir: true, size: 0, modified: nowIso(), writable: true, text: null, _deliveryOwnedBy: t.id },
          bytes: null
        })
      }
      for (const fe of layout.fileEntries) {
        const destP = fe.rel ? t._destRel + '/' + fe.rel : t._destRel
        if (map.has(destP) || findDirByLower(map, destP) || adds.some(a => a.destP.toLowerCase() === destP.toLowerCase()))
          throw Error('目标位置已存在同名文件或文件夹，未覆盖')
        let start = 0
        for (const f of p.files) {
          if (f.dir) continue
          if (f.path === fe.full) break
          start += f.size
        }
        const fileBytes = parcelReadBytes(p, start, fe.size)
        const text = extractTextIfSmall(fileBytes, fe.size)
        adds.push({
          destP,
          rec: { path: destP, dir: false, size: fe.size, modified: nowIso(), writable: true, text, _deliveryOwnedBy: t.id },
          bytes: fileBytes
        })
      }
      // 全部检查通过后再一次性提交到索引。
      for (const a of adds) {
        map.set(a.destP, a.rec)
        if (a.bytes) storeDeliveredBytes(toDev.id, a.destP, a.bytes)
      }
    }
  }

  function extractTextIfSmall(bytes, size) {
    if (!bytes || size <= 0 || size > 65536) return null
    for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0) return null
    try {
      if (typeof TextDecoder === 'function') return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch (_) { return null }
    return null
  }

  function admitUploadParcel(p) {
    if (p.task) return p.task
    const toDev = devById.get(p.to)
    const dstRel = p.target ? `${p.target}/${p.root}` : p.root
    const t = makeTask(sendTasks, {
      id: p.id, // 与真实后端一致：中心投递任务 ID 即投递 ID
      name: p.root,
      source: '本机文件',
      target: `${labelOf(toDev)} / ${dstRel}`,
      state: 'queued',
      bytes: 0,
      total: p.total,
      speed: 0,
      message: '已暂存到中心，等待投递',
      files: p.fileCount,
      completed: 0,
      delivery: true,
      _rate: RATE_SEND,
      _to: p.to,
      _target: p.target,
      _from: '',
      _rootName: p.root,
      _destRel: dstRel,
      _isDir: p.rootRec.dir,
      _parcelId: p.id,
      _owner: p.owner || ''
    }, RATE_SEND)
    t._commit = makeUploadCommit(t, p)
    p.task = t
    return t
  }

  function admitRefsParcel(p, srcDev, srcRec, srcRel) {
    if (p.task) return p.task
    const toDev = devById.get(p.to)
    const dstRel = p.target ? `${p.target}/${srcRec ? baseOf(srcRel) : p.root}` : p.root
    const t = makeTask(sendTasks, {
      id: p.id,
      name: p.root,
      source: `${srcDev.name} / ${srcRel}`,
      target: `${labelOf(toDev)} / ${dstRel}`,
      state: srcDev.online && sendEffectiveWritable(toDev, p.target) ? 'queued' : 'waiting',
      bytes: 0,
      total: srcRec ? (srcRec.dir ? subtreeSize(srcDev, srcRel) : srcRec.size) : 0,
      speed: 0,
      message: srcDev.online ? '已排队，等待投递' : '等待来源设备上线，中心将自动投递',
      files: srcRec ? (srcRec.dir ? countSubtreeFiles(srcDev, srcRel) : 1) : 1,
      completed: 0,
      delivery: true,
      _rate: RATE_SEND,
      _to: p.to,
      _target: p.target,
      _from: srcDev.id,
      _srcPath: srcRel,
      _rootName: p.root,
      _destRel: dstRel,
      _isDir: !!(srcRec && srcRec.dir),
      _parcelId: p.id,
      _owner: p.owner || ''
    }, RATE_SEND)
    t._commit = () => {
      const map = trees.get(toDev.id)
      if (map.has(dstRel) || findDirByLower(map, dstRel)) {
        throw Error('目标位置已存在同名文件或文件夹，未覆盖')
      }
      if (!sendEffectiveWritable(toDev, t._target))
        throw Error('没有写入目标或复制权限，或设备为只读')
      const nodes = collectSubtree(srcDev, srcRel)
      for (const node of nodes) {
        const destP = dstRel + node.rel.slice(srcRel.length)
        if (map.has(destP) || findDirByLower(map, destP))
          throw Error('目标位置已存在同名文件或文件夹，未覆盖')
      }
      for (const node of nodes) {
        const destP = dstRel + node.rel.slice(srcRel.length)
        map.set(destP, {
          path: destP, dir: node.rec.dir, size: node.rec.size,
          modified: nowIso(), writable: node.rec.writable, text: node.rec.text || null, _block: node.rec._block || null,
          _deliveryOwnedBy: t.id
        })
      }
    }
    p.task = t
    return t
  }

  function subtreeSize(dev, rel) {
    let sum = 0
    for (const n of collectSubtree(dev, rel)) if (!n.rec.dir) sum += n.rec.size
    return sum
  }
  function countSubtreeFiles(dev, rel) {
    let n = 0
    for (const x of collectSubtree(dev, rel)) if (!x.rec.dir) n++
    return n
  }

  function cleanSendTarget(raw) {
    if (typeof raw !== 'string') throw Error(ERR_SEND_INVALID)
    if (raw === '') return ''
    try { return cleanSendPath(raw, false) } catch (_) { throw Error(ERR_SEND_INVALID) }
  }

  function sendStartOp(req) {
    checkSendHints(req)
    pruneSendParcels()
    const nonce = req.nonce
    if (!isHex32(nonce) || req.to === '' || typeof req.to !== 'string') throw Error(ERR_SEND_INVALID)
    if (req.items != null && (!Array.isArray(req.items) || req.items.length !== 0)) throw Error(ERR_SEND_INVALID)
    const target = cleanSendTarget(req.target === undefined ? '' : req.target)
    requireTransferPerm()
    const toDev = sendTargetDevice(req.to)
    // 参数指纹：nonce 幂等要求相同 nonce 相同参数。
    const hash = sha256Hex(utf8Bytes(JSON.stringify({
      to: toDev.id, target, files: normalizeSendManifest(req.files)
    })))
    // 与真实后端一致：先查 nonce 重放，再查目标当前权限与清单布局。
    const existingId = sendByNonce.get(nonce)
    if (existingId) {
      const prev = sendParcels.get(existingId)
      if (!prev || prev.revoked || (Date.now() >= prev.expires && !prev.task)) throw Error(ERR_SEND_CLOSED)
      if (prev.hash !== hash) throw Error(ERR_SEND_INVALID)
      return parcelReceipt(prev)
    }
    if (!sendEffectiveWritable(toDev, target)) throw Error(ERR_SEND_PERM)
    const info = validateSendFiles(req.files)
    // 内存上限按实际保存的分块字节执行（sendChunk 时检查），sendStart 不按声明大小预分配。
    const id = randHex32()
    const now = Date.now()
    const p = {
      id, nonce, hash, to: toDev.id, target,
      root: info.root, rootRec: info.rootRec, files: info.files,
      total: info.total, fileCount: info.fileCount,
      received: 0,
      pieces: [], // { offset, bytes } 仅按实际收到的字节占用内存，不按声明总大小预分配
      storedBytes: 0,
      sealed: false, revoked: false, hidden: false,
      createdAt: now, expires: now + SEND_IDLE_MS,
      task: null, refItem: null,
      owner: typeof activeOwner === 'function' ? activeOwner() : ''
    }
    sendParcels.set(id, p)
    sendByNonce.set(nonce, id)
    return parcelReceipt(p)
  }

  function sendChunkOp(req) {
    const p = findParcelById(req.id, false)
    requireTransferPerm()
    const offset = req.offset
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error(ERR_SEND_INVALID)
    if (p.sealed || p.revoked || p.task) throw Error(ERR_SEND_CLOSED)
    if (req.verify === true) {
      const piece = p.pieces.find(x => x.offset === offset && x.bytes.length === req.length)
      if (!piece || req.body != null) throw Error(ERR_SEND_INVALID)
      return { id: p.id, offset: p.received, digest: sha256Hex(piece.bytes) }
    }
    const body = fromBase64(req.body)
    if (body.length === 0 || body.length > SEND_CHUNK_MAX) throw Error(ERR_SEND_INVALID)
    if (offset + body.length > p.total) throw Error(ERR_SEND_INVALID)

    if (offset !== p.received) {
      // 与真实后端一致：仅当 [offset, offset+len) 精确命中某个已接收块且字节完全一致时幂等确认，
      // 部分重叠或跨块重放一律拒绝，返回错误而不改变当前 offset。
      let match = null
      if (offset < p.received) {
        for (const piece of p.pieces) {
          if (piece.offset === offset && piece.bytes.length === body.length) { match = piece; break }
        }
      }
      if (!match) throw Error(ERR_SEND_INVALID)
      for (let i = 0; i < body.length; i++) if (match.bytes[i] !== body[i]) throw Error(ERR_SEND_INVALID)
      return { id: p.id, offset: p.received, digest: sha256Hex(body) }
    }

    if (sendBytesStored + body.length > SEND_STORE_CAP) throw Error(ERR_SEND_SPACE)
    p.pieces.push({ offset, bytes: body })
    p.storedBytes += body.length
    sendBytesStored += body.length
    p.received += body.length
    return { id: p.id, offset: p.received, digest: sha256Hex(body) }
  }

  function sendSealOp(req) {
    const p = findParcelById(req.id, false)
    requireTransferPerm()
    if (p.sealed) return parcelReceipt(p)
    if (p.received !== p.total) throw Error(ERR_SEND_INVALID)
    p.sealed = true
    p.expires = Date.now() + SEND_LIFETIME_MS
    admitUploadParcel(p)
    return parcelReceipt(p)
  }

  function sendAbortOp(req) {
    // 与最终中心 AbortDelivery 一致：未找到、不存在或已 sealed（已交接给中心队列）都幂等返回 {ok:true}，
    // 已 sealed 的任务不撤回、不删除，也不会因 sendAbort 被取消；只有任务 control 能取消已提交任务。
    const p = typeof req.id === 'string' ? sendParcels.get(req.id) : null
    requireTransferPerm()
    if (!p || p.revoked) return { ok: true }
    if (p.sealed) return { ok: true }
    deleteParcelReceipt(p)
    return { ok: true }
  }

  function sendRefsOp(req) {
    checkSendHints(req)
    pruneSendParcels()
    const nonce = req.nonce
    if (!isHex32(nonce) || typeof req.to !== 'string' || req.to === '') throw Error(ERR_SEND_INVALID)
    const target = cleanSendTarget(req.target === undefined ? '' : req.target)
    if (!Array.isArray(req.items) || req.items.length !== 1) throw Error(ERR_SEND_INVALID)
    requireTransferPerm()
    const it = req.items[0]
    if (!it || typeof it.device !== 'string' || !it.device || typeof it.path !== 'string' || !it.path)
      throw Error('该位置或任务已不可用，请刷新后重试')
    const toDev = sendTargetDevice(req.to)
    const srcDev = devById.get(it.device)
    if (!srcDev) throw Error('该位置或任务已不可用，请刷新后重试')
    let srcRel
    try { srcRel = cleanSendPath(it.path, false) } catch (_) { throw Error('该位置或任务已不可用，请刷新后重试') }
    if (srcRel !== it.path) throw Error('该位置或任务已不可用，请刷新后重试')
    const hash = sha256Hex(utf8Bytes(JSON.stringify({ to: toDev.id, target, items: [{ device: srcDev.id, path: srcRel }] })))
    const existingId = sendByNonce.get(nonce)
    if (existingId) {
      const prev = sendParcels.get(existingId)
      if (!prev || prev.revoked || (Date.now() >= prev.expires && !prev.task)) throw Error(ERR_SEND_CLOSED)
      if (prev.hash !== hash) throw Error(ERR_SEND_INVALID)
      return { id: prev.id, offset: prev.received, sealed: true }
    }
    if (!sendEffectiveWritable(toDev, target)) throw Error(ERR_SEND_PERM)
    const map = trees.get(srcDev.id)
    if (!map.has(srcRel)) throw Error('该位置或任务已不可用，请刷新后重试')
    const srcRec = map.get(srcRel)
    const dstRel = target ? `${target}/${baseOf(srcRel)}` : baseOf(srcRel)
    if (toDev.id === srcDev.id && (dstRel.toLowerCase() === srcRel.toLowerCase() || dstRel.toLowerCase().startsWith(srcRel.toLowerCase() + '/') || srcRel.toLowerCase().startsWith(dstRel.toLowerCase() + '/'))) {
      // 同源子目录与等路径禁止（与 contract 一致）
      throw Error('发送清单或分块无效，请重新选择文件')
    }
    // 提交前目标已存在同名也允许排队（真实后端在 publish 时才判定 ErrExists）；若同目录自身根存在同名文件则同上。
    const root = baseOf(srcRel)
    const total = srcRec.dir ? subtreeSize(srcDev, srcRel) : srcRec.size
    const fileCount = srcRec.dir ? countSubtreeFiles(srcDev, srcRel) : 1
    const id = randHex32()
    const now = Date.now()
    const p = {
      id, nonce, hash, to: toDev.id, target, root,
      files: null, total, fileCount,
      received: total, sealed: true, revoked: false, hidden: false,
      createdAt: now, expires: now + SEND_LIFETIME_MS,
      task: null, buf: null, chunks: [],
      owner: typeof activeOwner === 'function' ? activeOwner() : ''
    }
    sendParcels.set(id, p)
    sendByNonce.set(nonce, id)
    admitRefsParcel(p, srcDev, srcRec, srcRel)
    return { id, offset: total, sealed: true }
  }

  // ---------- v5 日常功能：常用位置 / 收件箱 / 投递动态 / 跨设备剪贴板 ----------
  // 契约1：places / pin / inbox；契约4：clipList / clipPut / clipGet / clipDrop；动态：events。
  // 纯内存、无网络/磁盘访问，读列表不触盘。
  // 平台默认模型（与 center/internal/httpui/places.go principal 对齐）：
  //   - platform='mac' / 'windows'：桌面 viewer 本人（principal.viewer = 本机设备 ID）：
  //     admin=false、self=本机设备 ID、owner='device/<devId>'、个人 pin 归属设备本人、不返回 queueKey、
  //     canTransfer 且桌面可用时返回 64hex generation（generationFor 同时供 coordinator 的 sendList 代次使用）。
  //   - platform='center'：中心网页管理员会话（owner='account/1'、viewer=''、grant.Node=''）：
  //     admin=true、self=''、非 desktop、返回 64hex queueKey（账号会话 Proof 域派生，不含明文）、个人 pin 按账号归属。
  //   - platform='linux'：Linux 节点网页登录的管理员会话（owner='account/1'、viewer=''、grant.Node='dev-ubuntu'）：
  //     admin=true、非 desktop、返回 64hex queueKey（账号+节点 Proof 域派生）、self='dev-ubuntu'
  //     （对应 places.go out.Self = p.grant.Node，注意不是 places.self='' 的中心纯网页）；
  //     个人 pin 归属 Linux 账号 owner（account/1），与 Ubuntu 设备本人的个人 pin（owner=device/dev-ubuntu）完全隔离。
  // 全局 inbox：inboxes 全局按设备共享（每台设备至多一个默认收件目录，所有身份读到的全局 inbox 列表一致），
  // 存储与返回完全一致；仅管理员账号（center/linux）或设备本人（桌面 viewer 本人 self===device）可设置。
  // 个人 pin：按 principal owner 归属隔离（account/1 vs device/<devId> 互不串）。
  const PLACE_MAX_PINS = 12
  const PLACE_ERR_PERM = '没有访问该位置的权限'
  const PLACE_ERR_PATH = '请选择设备上现存的可见目录'
  const PLACE_ERR_LIMIT = '常用位置最多添加 12 个，请先移除不需要的位置'
  const CLIP_TEXT_MAX = 64 * 1024
  const CLIP_IMAGE_MAX = 700 * 1024
  const CLIP_TTL_MS = 15 * 60 * 1000
  const CLIP_MAX_ITEMS = 20
  const CLIP_TYPES = new Set(['text', 'image/png', 'image/jpeg'])

  if (optsState.context === undefined) optsState.context = null
  if (optsState.desktop === undefined) optsState.desktop = null // null = 按平台默认自动推导（除非 _desktopExplicit）
  if (optsState._desktopExplicit === undefined) optsState._desktopExplicit = false
  if (optsState.admin === undefined) optsState.admin = null // null = 按身份/平台推导
  if (optsState.self === undefined) optsState.self = null

  // 设备本人 viewer 上下文：context 形如 'viewer:<devId>' 或 'device:<devId>' 且当前非「显式账号上下文」时为桌面配对设备 viewer。
  // 平台默认：
  //   mac     -> viewer:dev-macbook（owner=device/dev-macbook, desktop=true）
  //   windows -> viewer:dev-work（owner=device/dev-work, desktop=true）
  //   center  -> account/1（owner=account/1, viewer='', node='', desktop=false）
  //   linux   -> node-web:dev-ubuntu（owner=account/1, viewer='', node=dev-ubuntu, desktop=false，管理员网页会话）
  function defaultContextForPlatform() {
    const p = optsState.platform
    if (p === 'center') return 'account/1'
    if (p === 'linux') return 'node-web:dev-ubuntu'
    const lid = localDeviceId()
    return lid ? 'viewer:' + lid : 'account/1'
  }
  function activeContext() {
    if (optsState.context != null && String(optsState.context) !== '') return String(optsState.context)
    return defaultContextForPlatform()
  }
  function isDesktopContext() {
    const ctx = activeContext()
    if (optsState.desktop != null) return !!optsState.desktop
    if (optsState.platform === 'center' || optsState.platform === 'linux') {
      // 显式切到设备本人桌面 viewer（context 明确为 device:/viewer: 设备身份且非 node-web 会话）时可作为桌面模拟。
      return /^viewer[:-]/.test(ctx) || (optsState.context != null && /^device[:-]/.test(ctx))
    }
    return /^viewer[:-]/.test(ctx) || /^device[:-]/.test(ctx)
  }
  function isWebAdminSession() {
    // center / linux 默认（以及 context='account/...' 或 'node-web:...'）为管理员账号网页会话，viewer=''。
    const ctx = activeContext()
    if (ctx.startsWith('node-web:')) return true
    if (/^viewer[:-]/.test(ctx)) return false
    if (/^device[:-]/.test(ctx)) return false // 'device:<id>' 或 'device/<id>' 均表示设备本人（非账号网页会话）
    if (ctx.startsWith('account/') || ctx.startsWith('account:')) return true
    return optsState.platform === 'center' || optsState.platform === 'linux'
  }
  // principal.viewer：桌面配对设备本人 = 设备 ID；账号网页会话（含 Linux 节点网页）= ''。
  function activeViewer() {
    if (isWebAdminSession()) return ''
    const ctx = activeContext()
    if (/^(device|viewer)[:-]/.test(ctx)) return ctx.replace(/^(device|viewer)[:-]/, '')
    return ''
  }
  // principal.grant.Node：Linux 节点网页会话 = dev-ubuntu；桌面设备配对 grant.Node=''（viewer=devId）；中心网页=''。
  function activeGrantNode() {
    const ctx = activeContext()
    if (ctx.startsWith('node-web:')) return ctx.slice('node-web:'.length).split('|')[0]
    return ''
  }
  // principal.owner：网页会话为 account/<id>；桌面配对设备为 device/<viewer>。
  function activeOwner() {
    const viewer = activeViewer()
    if (viewer) return 'device/' + viewer
    const ctx = activeContext()
    if (ctx.startsWith('account:')) return 'account/' + ctx.slice('account:'.length)
    return ctx.startsWith('account/') ? ctx : 'account/1'
  }
  function activeOwnerForContext(ctx) {
    if (ctx.startsWith('device/') || ctx.startsWith('account/')) return ctx
    if (ctx.startsWith('device:') || ctx.startsWith('viewer:')) return 'device/' + ctx.replace(/^(device|viewer):/, '')
    if (ctx.startsWith('account:')) return 'account/' + ctx.slice('account:'.length)
    return 'account/1'
  }
  function activeSelfPlaces() {
    // 严格对照 places.go placeList：self = p.viewer; if self == "" { self = p.grant.Node }
    if (optsState.self != null && !isWebAdminSession()) return String(optsState.self)
    const viewer = activeViewer()
    return viewer || activeGrantNode()
  }
  function activeSelf() { return activeSelfPlaces() }
  function activeAdmin() {
    if (optsState.admin != null) return !!optsState.admin
    // places.go：admin = viewer=="" && owner 以 account/ 开头 && 有效管理员会话
    return activeViewer() === '' && activeOwner().startsWith('account/') && isWebAdminSession()
  }
  function activeDevicePrincipal() { return activeViewer() }

  function queueKeyFor() {
    // 桌面 viewer（p.viewer != ''）不返回 queueKey（用本地 deliveryKey）；非桌面网页会话返回 Proof 域派生 64hex。
    if (activeViewer() !== '') return undefined
    return sha256Hex(utf8Bytes('folio/queue-key/v1\0' + activeOwner() + '\0' + activeGrantNode() + '\0Proof:' + activeContext()))
  }
  function generationFor() {
    // 桌面 viewer 且可投递时返回当前授权代次 64hex；generationSeed 改变可模拟授权代次轮换。
    const viewer = activeViewer()
    if (!viewer || !transferAllowed() || optsState.generationAvailable === false) return undefined
    return sha256Hex(utf8Bytes('folio/place-generation/v1\0device/' + viewer + '\0' +
      String(optsState.generationSeed == null ? ('grant-' + viewer) : optsState.generationSeed)))
  }

  function requireFeatureAccess() {
    if (optsState.denied) throw Error(DENIED_MSG)
    if (optsState.browseAllowed === false || optsState.placeAllowed === false) throw Error(PLACE_ERR_PERM)
  }

  // 校验 Place 目录：设备 ID 必须精确存在，path 必须是索引中已存在的真实目录（或根 path=''）。
  // 对应 place_binding.go：多卷 agent 设备的标签集合根（path='' 下子项 modified=LABEL_TIME=Unix 1）不可直接作收件箱/投递根。
  function isLabelSetRoot(dev, rel) {
    if (rel !== '') return false
    for (const [, r] of trees.get(dev.id)) {
      if (r.dir && parentOf(r.path) === '' && r.modified === LABEL_TIME) return true
    }
    return false
  }
  function resolvePlaceDir(deviceId, rawPath, { needWritable = false, kind = 'pin' } = {}) {
    if (typeof deviceId !== 'string' || !deviceId || !devById.has(deviceId)) throw Error(PLACE_ERR_PATH)
    const dev = devById.get(deviceId)
    let rel
    try { rel = normRel(rawPath == null ? '' : rawPath) } catch (_) { throw Error(PLACE_ERR_PATH) }
    const rawStr = String(rawPath == null ? '' : rawPath)
    if (rel !== rawStr.replace(/\/+$/, '')) throw Error(PLACE_ERR_PATH)
    for (const seg of rel.split('/')) {
      if (rel && (seg.startsWith('.') || seg.startsWith('$'))) throw Error(PLACE_ERR_PATH)
    }
    const rec = rel ? trees.get(dev.id).get(rel) : null
    if (rel && (!rec || !rec.dir)) throw Error(PLACE_ERR_PATH)
    const canWrite = !isLabelSetRoot(dev, rel) && sendEffectiveWritable(dev, rel)
    if (needWritable && (!canWrite || !dev.online)) {
      throw Error(!dev.online ? '默认收件目录必须在线且可写，设备当前离线' : '收件箱目录必须可写，请选择有写入权限的目录')
    }
    return { dev, rel, rec, canWrite, labelRoot: isLabelSetRoot(dev, rel) }
  }

  function canSetInboxFor(devId) {
    // places.go：管理员（网页管理员会话）或设备本人（p.viewer !== '' 且 r.Device === p.viewer）。
    if (activeAdmin()) return true
    const viewer = activeViewer()
    return !!viewer && viewer === devId
  }

  function makePlace(deviceId, rel) {
    const dev = devById.get(deviceId)
    const labelRoot = isLabelSetRoot(dev, rel)
    const canWrite = !labelRoot && sendEffectiveWritable(dev, rel)
    return {
      device: dev.id,
      path: rel,
      name: dev.name,
      label: labelOf(dev),
      title: rel ? baseOf(rel) : dev.name,
      online: !!dev.online,
      writable: !!(dev.online && canWrite)
    }
  }

  // 全局 inbox（与 identity/places.go 的 inbox-global 一致：全局按设备唯一，跨所有 principal 共享列表）；
  // pinStore：按 principal owner 隔离的个人 pin（owner -> Map('devId:path' -> {device,path})）。
  const globalInboxes = new Map() // devId -> rel
  const pinStore = new Map() // owner -> Map

  const DEFAULT_SAMPLE_PINS = [
    { device: 'dev-nas', path: '影音库/旅行照片' }, // 常用位置1：家庭 NAS / 影音库 下「旅行照片」
    { device: 'dev-work', path: '项目归档' }        // 常用位置2：工作电脑 / 只读共享「项目归档」（演示只读可 pin）
  ]
  let placesSeeded = false
  function seedPinDefaultsFor(owner) {
    if (!pinStore.has(owner)) {
      pinStore.set(owner, new Map(DEFAULT_SAMPLE_PINS.map(p => [p.device + ':' + p.path, { device: p.device, path: p.path }])))
    }
  }
  function seedPlacesIfNeeded() {
    if (placesSeeded) return
    placesSeeded = true
    // 样例默认收件箱（全局每设备至多一个）：家庭 NAS、MacBook Pro、工作电脑的真实可写目录。
    globalInboxes.set('dev-nas', '影音库/工作文档')
    globalInboxes.set('dev-macbook', 'Macintosh HD/工作文档')
    globalInboxes.set('dev-work', '工作资料')
  }

  function prunePlacesInView() {
    // 清理已不存在或不可见的项；在线 inbox 若变为只读则移除（与 places.go placeList 一致），离线 inbox 保留但 writable=false。
    for (const [devId, rel] of globalInboxes) {
      const dev = devById.get(devId)
      const rec = dev && rel ? trees.get(devId).get(rel) : null
      const validDir = dev && (rel ? rec && rec.dir : true)
      if (!validDir || (dev.online && (!sendEffectiveWritable(dev, rel) || isLabelSetRoot(dev, rel)))) {
        globalInboxes.delete(devId)
      }
    }
    for (const [owner, pins] of pinStore) {
      for (const [k, item] of pins) {
        const dev = devById.get(item.device)
        const rec = dev && trees.get(dev.id).get(item.path)
        if (!dev || (item.path && (!rec || !rec.dir))) pins.delete(k)
      }
    }
  }

  function placesPayload() {
    requireFeatureAccess()
    seedPlacesIfNeeded()
    const owner = activeOwner()
    seedPinDefaultsFor(owner)
    prunePlacesInView()
    const inboxes = []
    for (const devId of [...globalInboxes.keys()].sort()) inboxes.push(makePlace(devId, globalInboxes.get(devId)))
    const pins = []
    const scopePins = pinStore.get(owner)
    if (scopePins) {
      for (const item of scopePins.values()) {
        const dev = devById.get(item.device)
        if (dev && (!item.path || trees.get(dev.id).get(item.path)?.dir)) pins.push(makePlace(item.device, item.path))
      }
    }
    const viewer = activeViewer()
    const res = {
      self: activeSelfPlaces(),
      admin: activeAdmin(),
      canTransfer: transferAllowed(),
      inboxes: clone(inboxes),
      pins: clone(pins)
    }
    if (viewer !== '') {
      if (res.canTransfer && optsState.generationAvailable !== false) {
        const gen = generationFor()
        if (gen !== undefined) res.generation = gen
      }
    } else {
      const qk = queueKeyFor()
      if (qk !== undefined) res.queueKey = qk
    }
    return res
  }

  function pinOp(req) {
    requireFeatureAccess()
    seedPlacesIfNeeded()
    if (typeof req.enabled !== 'boolean') throw Error('无效的请求参数')
    if (typeof req.device !== 'string' || !devById.has(req.device)) throw Error(PLACE_ERR_PATH)
    let rel = ''
    try { rel = normRel(req.path == null ? '' : req.path) } catch (_) { throw Error(PLACE_ERR_PATH) }
    const owner = activeOwner()
    seedPinDefaultsFor(owner)
    let pins = pinStore.get(owner)
    if (!req.enabled) {
      if (pins) pins.delete(req.device + ':' + rel)
      return placesPayload()
    }
    resolvePlaceDir(req.device, rel, { needWritable: false, kind: 'pin' })
    if (!pins) { pins = new Map(); pinStore.set(owner, pins) }
    const key = req.device + ':' + rel
    if (!pins.has(key) && pins.size >= PLACE_MAX_PINS) throw Error(PLACE_ERR_LIMIT)
    pins.set(key, { device: req.device, path: rel })
    return placesPayload()
  }

  function inboxOp(req) {
    requireFeatureAccess()
    seedPlacesIfNeeded()
    if (typeof req.enabled !== 'boolean') throw Error('无效的请求参数')
    if (typeof req.device !== 'string' || !devById.has(req.device)) throw Error(PLACE_ERR_PATH)
    if (!canSetInboxFor(req.device)) throw Error('仅管理员或设备本人可设置默认收件目录')
    if (req.enabled) {
      const { rel } = resolvePlaceDir(req.device, req.path, { needWritable: true, kind: 'inbox' })
      globalInboxes.set(req.device, rel) // 全局每设备一个：覆盖旧目录，所有 principal 共享可见
    } else {
      let rel = ''
      try { rel = normRel(req.path == null ? '' : req.path) } catch (_) { rel = '' }
      if (!rel || globalInboxes.get(req.device) === rel) globalInboxes.delete(req.device)
    }
    return placesPayload()
  }

  // ---------- 投递动态 events ----------
  // 与中心 TransferEvents 一致：owner 匹配的发送事件 + viewer==device 的收件事件（received=true），ID 为投递任务 ID。
  const deliveryEventRecords = []
  const seenParcelEvents = new Set()
  let eventSeq = 0
  let eventsSeeded = false

  function recordDeliveryEvents(t) {
    const key = t._parcelId || t.id
    if (!key || seenParcelEvents.has(key)) return
    seenParcelEvents.add(key)
    const now = new Date().toISOString()
    const route = t._route === 'relay' ? 'relay' : 'lan'
    const destRel = t._destRel || t.name
    const itemName = t.name || baseOf(destRel) || '投递文件'
    deliveryEventRecords.unshift({
      id: t.id,
      owner: t._owner || 'account/1',
      to: t._to,
      device: t._to,
      path: destRel,
      name: itemName,
      at: now,
      route
    })
    if (deliveryEventRecords.length > 256) deliveryEventRecords.length = 256
  }

  function seedEventsIfNeeded() {
    if (eventsSeeded) return
    eventsSeeded = true
    deliveryEventRecords.push(
      { id: 'ev-seed-1', owner: 'account/1', to: 'dev-nas', device: 'dev-nas', path: '影音库/说明.txt', name: '说明.txt', at: lastIso(0.04), route: 'lan' },
      { id: 'ev-seed-2', owner: 'account/1', to: 'dev-work', device: 'dev-work', path: '工作资料/项目周报.md', name: '项目周报.md', at: lastIso(0.08), route: 'relay' },
      { id: 'ev-seed-dev-nas', owner: 'account/1', to: 'dev-nas', device: 'dev-nas', path: '影音库/海岸日落.png', name: '海岸日落.png', at: lastIso(0.03), route: 'lan' }
    )
  }

  function eventsOp() {
    requireAccess()
    advanceTasks()
    seedEventsIfNeeded()
    const owner = activeOwner()
    const self = activeDevicePrincipal() // viewer（桌面设备本人）；Linux 网页会话 p.viewer='' 但 grant.Node='dev-ubuntu' 按真实 TransferEvents self 处理
    const selfId = self || activeGrantNode()
    const out = []
    const seenIds = new Set()
    for (const rec of deliveryEventRecords) {
      const received = typeof rec.receivedOverride === 'boolean' ? rec.receivedOverride : !!(selfId && selfId === rec.to)
      if (rec.owner !== owner && !received) continue
      const dev = devById.get(rec.device)
      if (!rec.allowMissing && (!dev || !trees.get(dev.id).has(rec.path))) continue
      if (seenIds.has(rec.id)) continue
      seenIds.add(rec.id)
      out.push({ id: rec.id, device: rec.device, path: rec.path, name: rec.name, received, at: rec.at, route: rec.route })
    }
    out.sort((a, b) => String(b.at).localeCompare(String(a.at)) || String(a.id).localeCompare(String(b.id)))
    return { events: clone(out.slice(0, 128)) }
  }

  // ---------- 跨设备剪贴板 clipList / clipPut / clipGet / clipDrop ----------
  // 严格对齐中心 clipboard.go 的真实模型：
  // 1) clipList.self：
  //    - 桌面配对设备本人（p.viewer != ''，grant.Owner='device/<viewer>'）为设备 ID（如 dev-macbook / dev-work / dev-ubuntu）。
  //    - 网页会话（含 center 与 linux 节点网页，viewer=''）为 '@'+32hex 的会话临时别名：
  //      派生自会话域（owner + node + 会话 token/proof），每次独立登录会话不同；
  //      打开 clipList 时注册/续期该临时接收地址（15 分钟有效，再次 clipList 刷新有效期）；
  //      会话切换或切换身份后旧会话临时目标失效（或被清理后不再出现在 targets，也无法作为 clipPut 目标）。
  //    - 字面 '@center' 不再是特殊目标，clipPut({to:'@center'}) 一律拒绝（'接收端授权已失效' 或 '请先选择另一台设备'）。
  // 2) 设备本人不应冒用网页会话：p.viewer != '' 的设备身份发送时 sender.name = 设备名；
  //    网页会话发送时 sender.name 为 '管理中心网页'（Linux 节点网页为 'Ubuntu Server 控制台' 风格——对应后端 d.Name+' 控制台'）。
  // 3) 消息只投递到目标接收方（m.to === 当前身份接收键），items 只含本收件箱收到的条目（发件方不在自己的收件箱看到自己发出的内容）。
  // 4) 未授权不可发剪贴板（canTransfer=false / denied=true / clipAllowed=false / browseAllowed=false 拒绝）。
  // 5) 图片字节按任务约定无需真实生成图片（仅校验 base64、类型与字节上限）。
  const clipMessages = new Map() // id -> { id, type, size, name, created, expires, _expiresMs, body, toToken }
  const clipSessions = new Map() // alias('@'+32hex) -> { token, alias, label, until }
  let clipSeq = 0
  let webSessionCounter = 0
  // 各网页会话实例的随机 sessionToken（同一 context 连续 clipList 保持同一别名；切换 context 重新登录则分配新会话 token）。
  const contextSessionTokens = new Map() // owner|node -> { token, createdAt }

  function requireClipPerm() {
    requireAccess()
    if (!transferAllowed() || optsState.clipAllowed === false || optsState.browseAllowed === false || optsState.placeAllowed === false) {
      throw Error('请先在中心为本机开启跨设备复制')
    }
  }
  const clipNowMs = () => Date.now() + (Number(optsState.timeOffset) || 0)

  // 当前身份的剪贴板 grant token（等价于后端 m.to / m.from 的 DeliveryGrant 相等比较键）。
  function clipGrantToken() {
    const viewer = activeViewer()
    if (viewer) return 'device/' + viewer // 设备本人（桌面配对 viewer）：token 为 device/<id>
    const owner = activeOwner()
    const node = activeGrantNode()
    // 网页会话：grant 包含会话 Proof（后端 clipAlias 用 owner+node+Proof 派生，m.to 比较完整 grant 含 Proof）。
    // 我们让同一 owner+node 的网页上下文在同一会话期内共享 Proof token，context 变更切换账号时 token 不同。
    return 'web:' + owner + '\0' + node + '\0' + activeContext()
  }
  function currentWebSession() {
    const token = clipGrantToken()
    return contextSessionTokens.get(token) || null
  }

  function sweepClips(now) {
    for (const [id, m] of clipMessages) {
      if (now >= m._expiresMs) clipMessages.delete(id)
    }
    for (const [alias, s] of clipSessions) {
      if (now >= s.until) clipSessions.delete(alias)
    }
  }

  // 设备身份不得使用网页临时会话别名发给自己或把网页别名当成设备身份；判断 to 是否为有效目标。
  function resolveClipTarget(toRaw) {
    const to = String(toRaw == null ? '' : toRaw).trim()
    if (!to) throw Error('请先选择另一台设备')
    if (to === '@center') throw Error('接收端授权已失效，请刷新目标设备') // 字面 @center 不支持
    if (to.startsWith('@')) {
      const s = clipSessions.get(to)
      if (!s || s.until <= clipNowMs()) throw Error('接收端授权已失效，请刷新目标设备')
      return { toToken: s.token, kind: 'web', alias: to }
    }
    const dev = devById.get(to) || findDevice(to)
    if (!dev || dev.id !== to) throw Error('接收端授权已失效，请刷新目标设备')
    // 设备目标：必须开启跨设备复制权限（transferAllowed 已校验当前会话 canCopy；设备侧处于可接收状态）。
    return { toToken: 'device/' + dev.id, kind: 'device', dev }
  }

  function clipSenderLabel() {
    if (optsState.clipSenderName) return String(optsState.clipSenderName)
    const viewer = activeViewer()
    if (viewer) {
      // 桌面设备本人：sender 为设备名，绝不冒用网页会话名称。
      const d = devById.get(viewer)
      return d ? d.name : viewer
    }
    const node = activeGrantNode()
    if (node) {
      const d = devById.get(node)
      return (d ? d.name : node) + ' 控制台'
    }
    return '管理中心网页'
  }

  function clipListOp() {
    requireAccess()
    advanceTasks()
    const now = clipNowMs()
    sweepClips(now)
    const selfToken = clipGrantToken()
    let self = activeViewer() || selfToken
    if (activeViewer() === '') {
      // 网页会话：派生稳定的 '@'+32hex 会话别名（含会话 Proof 域；切换会话则改变）。
      let sess = contextSessionTokens.get(selfToken)
      if (!sess) {
        const tokenHex = sha256Hex(utf8Bytes('clip-session\0' + selfToken + '\0' + (++webSessionCounter)))
        const aliasHex = sha256Hex(utf8Bytes('folio/clipboard/v1\0' + selfToken)).slice(0, 32)
        sess = { token: selfToken, alias: '@' + aliasHex, label: clipSenderLabel(), createdAt: now, tokenHex }
        contextSessionTokens.set(selfToken, sess)
      }
      self = sess.alias
      // 打开/调用 clipList 时注册或刷新该会话临时接收地址 15 分钟有效期（与 clipboard.go b.targets[self]=... now.Add(clipLifetime) 一致）。
      clipSessions.set(sess.alias, {
        token: selfToken, alias: sess.alias, label: sess.label, until: now + CLIP_TTL_MS
      })
    }
    // targets：可跨设备复制设备（排除本设备自己与非 @ 前缀冲突），加上当前已注册且未过期的其它网页会话临时目标（排除自身别名）。
    const viewer = activeViewer()
    const targets = devices
      .filter(d => !(viewer && d.id === viewer) && !(activeGrantNode() === d.id && false))
      .map(d => ({ device: d.id, name: d.name, online: !!d.online }))
    for (const [aliasKey, info] of clipSessions) {
      if (now >= info.until || info.token === selfToken) continue
      // 设备本人身份不应把其它网页会话临时目标当普通设备混淆；真实后端对设备 viewer 也会列出 @ 会话目标，保持一致列出。
      if (targets.some(t => t.device === info.alias)) continue
      targets.push({ device: info.alias, name: info.label + ' · ' + info.alias.slice(1, 7), online: true })
    }
    targets.sort((a, b) => a.name.localeCompare(b.name))

    const items = []
    for (const m of clipMessages.values()) {
      if (m.toToken === selfToken) items.push(publicClip(m))
    }
    items.sort((a, b) => String(b.created).localeCompare(String(a.created)) || String(b.id).localeCompare(String(a.id)))
    return { self, targets, items: clone(items) }
  }

  function publicClip(it) {
    return {
      id: it.id, type: it.type, name: it.name, size: it.size,
      created: it.created, expires: it.expires
    }
  }

  function clipPutOp(req) {
    requireClipPerm()
    const type = String(req.type || '')
    if (!CLIP_TYPES.has(type)) throw Error('仅支持 64 KiB 内的文本或 700 KiB 内的 PNG、JPEG 图片')
    if (typeof req.body !== 'string' || !req.body || req.body.length > 1400 * 1024 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(req.body) || req.body.length % 4 !== 0)
      throw Error('剪贴板内容编码无效')
    let bytes
    try { bytes = fromBase64(req.body) } catch (_) { throw Error('剪贴板内容编码无效') }
    const limit = type === 'text' ? CLIP_TEXT_MAX : CLIP_IMAGE_MAX
    if (bytes.length === 0) throw Error('剪贴板内容不能为空')
    if (bytes.length > limit) {
      throw Error(type === 'text' ? '文本内容超过 64 KiB 限制，请改用文件发送' : '图片超过 700 KiB 限制，请改用文件发送')
    }
    sweepClips(clipNowMs())
    const to = String(req.to == null ? '' : req.to).trim()
    const curToken = clipGrantToken()
    // 发给当前身份自身的设备/别名均禁止。
    if (!to || (activeViewer() && to === activeViewer())) throw Error('请先选择另一台设备')
    if (to.startsWith('@') && clipSessions.get(to) && clipSessions.get(to).token === curToken)
      throw Error('请先选择另一台设备')
    const dest = resolveClipTarget(to)
    if (Array.isArray(optsState.clipTargetsAllowed) && dest.kind === 'device' && !optsState.clipTargetsAllowed.includes(dest.toToken.slice('device/'.length))) {
      throw Error(PLACE_ERR_PERM)
    }
    let count = 0
    for (const m of clipMessages.values()) if (m.toToken === dest.toToken) count++
    if (count >= CLIP_MAX_ITEMS) throw Error('剪贴板暂存已满，请先清理或等待过期后再试')
    const now = clipNowMs()
    const id = randHex32()
    clipSeq++
    clipMessages.set(id, {
      id, type, name: clipSenderLabel(), size: bytes.length,
      created: new Date(now).toISOString(), expires: new Date(now + CLIP_TTL_MS).toISOString(),
      _expiresMs: now + CLIP_TTL_MS, body: toBase64(bytes), toToken: dest.toToken
    })
    return { ok: true }
  }
  function findClipEntry(idRaw) {
    const id = String(idRaw || '')
    if (!id) return null
    sweepClips(clipNowMs())
    const m = clipMessages.get(id)
    if (!m || m.toToken !== clipGrantToken()) return null // 只有接收方本 grant 能取/删
    return { item: m }
  }
  function clipGetOp(req) {
    requireClipPerm()
    const found = findClipEntry(req.id)
    if (!found) throw Error('内容已过期或不存在')
    return { type: found.item.type, body: found.item.body }
  }
  function clipDropOp(req) {
    requireClipPerm()
    const found = findClipEntry(req.id)
    if (found) clipMessages.delete(found.item.id)
    return { ok: true }
  }

  function handleLibrary(req) {
    if (!req || typeof req !== 'object') throw Error('请求格式不正确。')
    switch (req.op) {
      case 'places': return placesPayload()
      case 'pin': return pinOp(req)
      case 'inbox': return inboxOp(req)
      case 'events': return eventsOp(req)
      case 'clipList': return clipListOp(req)
      case 'clipPut': return clipPutOp(req)
      case 'clipGet': return clipGetOp(req)
      case 'clipDrop': return clipDropOp(req)
      case 'search': return searchOp(req)
      case 'list':
      case 'children': return listOp(req)
      case 'saved': return savedOp(req)
      case 'recent': return recentOp(req)
      case 'index': {
        requireAccess()
        const dev = req.device ? findDevice(req.device) : null
        if (req.device && !dev) throw Error('未找到指定设备。')
        const key = dev ? dev.id : '*'
        scanUntil.set(key, Date.now() + 1200)
        for (const d of devices) {
          if (!dev || dev.id === d.id) if (d.online) d.last = nowIso()
        }
        return { ok: true }
      }
      case 'stars': {
        requireAccess()
        const dev = req.device ? findDevice(req.device) : findByLabel(req.label)
        if (!dev) throw Error('未找到该设备：' + String(req.label || req.device || ''))
        const paths = []
        for (const p of trees.get(dev.id).keys()) {
          if (starred.has(dev.id + ':' + p)) paths.push(p)
        }
        paths.sort()
        return { paths, device: dev.id, canTransfer: transferAllowed() }
      }
      case 'star': {
        requireAccess()
        const dev = req.device ? findDevice(req.device) : findByLabel(req.label)
        if (!dev) throw Error('未找到指定设备。')
        const { path } = getRec(dev, req.path, false)
        const key = dev.id + ':' + path
        if (req.enabled) starred.add(key)
        else starred.delete(key)
        return { ok: true }
      }
      case 'visit': {
        requireAccess()
        const dev = req.device ? findDevice(req.device) : findByLabel(req.label)
        if (!dev) throw Error('未找到指定设备。')
        const { path } = getRec(dev, req.path, false)
        visited.set(dev.id + ':' + path, nowIso())
        return { ok: true }
      }
      case 'clearRecent':
        visited.clear()
        return { ok: true }
      case 'resolve': {
        requireAccess()
        const dev = findByLabel(req.label)
        if (!dev) throw Error('未找到该 SFTP 标签对应的设备：' + req.label)
        let rel = req.path
        const rawLabel = String(req.label || '').trim().replace(/^\/+|\/+$/g, '')
        if (rawLabel.indexOf('/') >= 0 && devices.some(d =>
          labelOf(d).toLowerCase() === rawLabel.split('/')[0].toLowerCase() ||
          d.name.toLowerCase() === rawLabel.split('/')[0].toLowerCase())) {
          rel = rawLabel.slice(rawLabel.indexOf('/') + 1) + (rel ? '/' + rel : '')
        }
        const { rec, path } = getRec(dev, rel || '', false)
        return { item: toEntry(dev, path, rec), canTransfer: transferAllowed() }
      }
      case 'describe': {
        requireAccess()
        const dev = findDevice(req.device)
        if (!dev) throw Error('未找到指定设备。')
        const { rec, path } = getRec(dev, req.path || '', false)
        return { item: toEntry(dev, path, rec), canTransfer: transferAllowed() }
      }
      case 'sendList': return sendListOp(req)
      case 'sendStart': return sendStartOp(req)
      case 'sendChunk': return sendChunkOp(req)
      case 'sendSeal': return sendSealOp(req)
      case 'sendRefs': return sendRefsOp(req)
      case 'sendAbort': return sendAbortOp(req)
      case 'copy': return copyOp(req)
      case 'tasks': {
        requireAccess()
        advanceTasks()
        // 投递任务与复制任务统一在中心 tasks 中返回（delivery:true），未 seal 的本机上传不在其中。
        const all = [...sendTasks, ...crossTasks]
        all.sort((a, b) => String(b.created).localeCompare(String(a.created)) || String(a.id).localeCompare(String(b.id)))
        return { tasks: all.map(publicTask) }
      }
      case 'control':
        requireAccess()
        if (String(req.id || '') && sendTasks.some(t => t.id === req.id))
          return controlTask(sendTasks, req)
        if (String(req.id || '') && sendParcels.has(String(req.id)) && !sendParcels.get(String(req.id)).sealed)
          throw Error('任务不存在或已清理。')
        return controlTask(crossTasks, req)
      case 'read': return readOp(req)
      default: throw Error('不支持的操作：' + String(req.op))
    }
  }

  window.isletLibraryFixture = function (req) {
    return clone(handleLibrary(req))
  }
  window.isletLocalFixture = function (req) {
    if (!req || typeof req !== 'object') throw Error('请求格式不正确。')
    if (req.op === 'tasks' || req.op === 'localTasks') return clone(listTasks(localTasks))
    if (req.op === 'control') return clone(controlTask(localTasks, req))
    throw Error('本机任务接口仅支持 tasks / control。')
  }
  window.isletQueueFixture = function (items) {
    return queueDownloads(clone(items))
  }
  window.isletFixtureOptions = function (patch) {
    if (patch != null) {
      if (typeof patch !== 'object') throw Error('选项格式不正确。')
      if (patch.platform !== undefined) {
        if (!['mac', 'windows', 'center', 'linux'].includes(patch.platform))
          throw Error('不支持的模拟平台：' + patch.platform)
        optsState.platform = patch.platform
        // 切换平台时重置非显式覆盖的桌面/身份状态，确保直进 linux / center 默认就是已登录网页管理员。
        if (!optsState._desktopExplicit) optsState.desktop = null
      }
      if (patch.denied !== undefined) optsState.denied = !!patch.denied
      if (patch.canTransfer !== undefined) optsState.canTransfer = !!patch.canTransfer
      // v5 身份/权限模拟扩展（保留主动模拟上下文切换）：
      //   - 不传 context 时默认随平台走：mac/windows 为桌面设备本人 viewer，center 为纯网页管理员，linux 为 dev-ubuntu 节点网页管理员。
      //   - context='viewer:<devId>' 或 'device:<devId>'：模拟设备本人视角；asDevice:'dev-xxx' 等价快捷切换。
      //   - context='account/2' 或 context='node-web:dev-ubuntu'：切换网页会话（新会话对应新的 @+32hex 剪贴板临时目标）。
      if (patch.context !== undefined) optsState.context = patch.context === null ? null : String(patch.context)
      if (patch.desktop !== undefined) { optsState.desktop = !!patch.desktop; optsState._desktopExplicit = true }
      if (patch.admin !== undefined) optsState.admin = patch.admin === null ? null : !!patch.admin
      if (patch.self !== undefined) optsState.self = patch.self === null ? null : String(patch.self)
      if (patch.asDevice !== undefined) {
        if (patch.asDevice === null || patch.asDevice === '') optsState.context = null
        else {
          const d = findDevice(patch.asDevice)
          if (!d) throw Error('未找到指定设备。')
          optsState.context = 'viewer:' + d.id
          optsState.desktop = patch.desktop !== undefined ? !!patch.desktop : true
          optsState._desktopExplicit = true
        }
      }
      if (patch.resetSession === true) {
        // 模拟退出并重新登录网页会话：分配新的会话别名（pin 仍归属同一账号 owner，剪贴板旧别名在 15 分钟内仍可达但新会话收不到）。
        webSessionCounter++
        const node = optsState.platform === 'linux' ? 'dev-ubuntu' : (activeGrantNode() || '')
        optsState.context = (node ? 'node-web:' : 'account/1') + '|login-' + webSessionCounter
        optsState.desktop = false
        optsState._desktopExplicit = true
      }
      if (patch.browseAllowed !== undefined) optsState.browseAllowed = patch.browseAllowed !== false
      if (patch.placeAllowed !== undefined) optsState.placeAllowed = patch.placeAllowed !== false
      if (patch.clipAllowed !== undefined) optsState.clipAllowed = patch.clipAllowed !== false
      if (patch.clipTargetsAllowed !== undefined) optsState.clipTargetsAllowed = patch.clipTargetsAllowed
      if (patch.generationAvailable !== undefined) optsState.generationAvailable = patch.generationAvailable !== false
      if (patch.generationSeed !== undefined) optsState.generationSeed = patch.generationSeed
      if (patch.clipSenderName !== undefined) optsState.clipSenderName = patch.clipSenderName
      if (patch.timeOffset !== undefined) optsState.timeOffset = Number(patch.timeOffset) || 0
      // 独立模拟投递事件：{ simulateEvent: { device, path, name?, received?, route?, at?, context? } } 或数组
      // 直接注入为当前查询身份可见的事件（不依赖磁盘索引存在，便于纯模拟通知测试）。
      if (patch.simulateEvent !== undefined) {
        const arr = Array.isArray(patch.simulateEvent) ? patch.simulateEvent : [patch.simulateEvent]
        for (const raw of arr) {
          if (!raw || typeof raw !== 'object') throw Error('模拟事件格式不正确。')
          const dev = raw.device ? findDevice(raw.device) : null
          if (!dev) throw Error('未找到指定设备。')
          const isRecv = raw.received !== false
          eventSeq++
          deliveryEventRecords.unshift({
            id: raw.id != null && raw.id !== '' ? String(raw.id) : 'ev-sim-' + eventSeq + '-' + Date.now().toString(36),
            owner: raw.context ? activeOwnerForContext(String(raw.context)) : activeOwner(),
            to: dev.id,
            receivedOverride: isRecv,
            device: dev.id,
            path: String(raw.path == null ? '' : raw.path),
            name: String(raw.name || (raw.path ? baseOf(String(raw.path)) : '模拟投递')),
            allowMissing: true,
            at: raw.at && !Number.isNaN(Date.parse(raw.at)) ? new Date(raw.at).toISOString() : new Date().toISOString(),
            route: raw.route === 'relay' ? 'relay' : 'lan'
          })
        }
        if (deliveryEventRecords.length > 256) deliveryEventRecords.length = 256
      }
      // 交互式模拟设备上线/离线：供投递到离线目标后手动触发上线恢复投递。
      // 支持 { device: 'dev-offline', online: true }、{ onlineDevice: ... } 或 { offlineDevices: ['dev-...'] }。
      const applyOnline = (idOrName, online) => {
        const d = findDevice(idOrName)
        if (!d) throw Error('未找到指定设备。')
        d.online = !!online
        if (d.online) d.last = nowIso()
      }
      if (patch.device !== undefined && patch.online !== undefined) applyOnline(patch.device, patch.online)
      if (patch.deviceOnline && typeof patch.deviceOnline === 'object') {
        for (const [k, v] of Object.entries(patch.deviceOnline)) applyOnline(k, v)
      }
      if (Array.isArray(patch.offline)) for (const id of patch.offline) applyOnline(id, false)
      if (Array.isArray(patch.online)) for (const id of patch.online) applyOnline(id, true)
      if (patch.onlineAll === true) for (const d of devices) { d.online = true; d.last = nowIso() }
      if (patch.resetSend === true) {
        for (const [, p] of sendParcels) releaseParcelBytes(p)
        sendParcels.clear()
        sendByNonce.clear()
        sendTasks.length = 0
        sendBytesStored = 0
        deliveredBlobs.clear()
        deliveredBytesStored = 0
      }
    }
    return {
      platform: optsState.platform, denied: optsState.denied, canTransfer: optsState.canTransfer,
      context: activeContext(), desktop: isDesktopContext()
    }
  }
})()
