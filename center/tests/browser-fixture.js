// 书匣中心网页离线模拟数据夹具。
// 用法：Playwright 中 page.addInitScript({ path: 'tests/browser-fixture.js' })；
// 或在离线预览 HTML 中直接内联本脚本（放在页面脚本之前）。
// 仅拦截内存数据与同源 API，不访问外部网络、文件系统或真实凭据，不执行真实授权或下载。
// URL 参数 ?state=login 可进入未登录状态；默认已以 admin 登录并显示设备概览。
(() => {
  'use strict'
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if (window.__isletCenterFixtureInstalled) return
  window.__isletCenterFixtureInstalled = true

  const params = new URLSearchParams(location.search)
  const stateParam = window.__ISLET_STATE__ || params.get('state') || ''
  const TB = 2 ** 40
  const MB = 2 ** 20
  const PAGE_SIZE = 100
  const BASE_TIME = Date.parse('2026-12-24T09:30:00Z')
  const FILE_TIME = Date.parse('2026-12-22T08:30:00Z') // 与 library-fixture 的文件版本一致
  const LABEL_TIME = '1970-01-01T00:00:01Z'
  const DAY = 86400000

  let seq = 0
  const nextId = (prefix) => `${prefix || 'fixture'}-${Date.now().toString(36)}-${++seq}`
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
  const isoDaysAgo = (days) => new Date(BASE_TIME - days * DAY).toISOString()
  const nowIso = () => new Date().toISOString()
  const byteLength = (text) => new TextEncoder().encode(String(text)).length
  const baseName = (p) => {
    const text = String(p || '')
    const i = text.lastIndexOf('/')
    return i < 0 ? text : text.slice(i + 1)
  }
  const parentOf = (p) => {
    const text = String(p || '')
    const i = text.lastIndexOf('/')
    return i < 0 ? '' : text.slice(0, i)
  }
  const joinPath = (dir, name) => (dir ? `${dir}/${name}` : String(name))
  const normalizeDir = (raw) => {
    let value = String(raw == null ? '' : raw)
    while (value.startsWith('/')) value = value.slice(1)
    while (value.endsWith('/')) value = value.slice(0, -1)
    return value
  }
  const validName = (name) => {
    if (typeof name !== 'string' || !name || name !== name.trim()) return false
    if (name === '.' || name === '..' || name.startsWith('.')) return false
    return !/[/\\:\x00\r\n]/.test(name)
  }

  const DOC_TEXT = '书匣 · 文件预览\n\n这是隔离环境中的示例文档。\n<示例标签> 应当以纯文本显示。'
  const README_TEXT = [
    '# 书匣离线示例',
    '',
    '- 本文件来自浏览器内存夹具，不连接任何真实设备。',
    '- 支持文本预览与编辑、图片预览、新建文件夹、重命名、复制与回收站。'
  ].join('\n')

  // 生成示例图片字节（日落海岸插画），结果缓存在内存 Map 中。
  const imageCache = new Map()
  function imageBytes(kind) {
    const key = kind || 'png'
    if (imageCache.has(key)) return imageCache.get(key)
    const canvas = document.createElement('canvas')
    canvas.width = 720
    canvas.height = 450
    const ctx = canvas.getContext('2d')
    const sky = ctx.createLinearGradient(0, 0, 0, 290)
    sky.addColorStop(0, key === 'jpeg' ? '#2f6f8f' : '#6675b7')
    sky.addColorStop(1, key === 'jpeg' ? '#ffd29d' : '#ffbd84')
    ctx.fillStyle = sky
    ctx.fillRect(0, 0, 720, 290)
    ctx.fillStyle = '#ffeba9'
    ctx.beginPath()
    ctx.arc(key === 'jpeg' ? 220 : 480, 235, 66, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#447493'
    ctx.fillRect(0, 290, 720, 160)
    ctx.fillStyle = '#25486a'
    ctx.beginPath()
    ctx.moveTo(0, 190)
    ctx.lineTo(360, 335)
    ctx.lineTo(0, 440)
    ctx.fill()
    ctx.fillStyle = '#1d3c58'
    ctx.beginPath()
    ctx.moveTo(720, 210)
    ctx.lineTo(470, 340)
    ctx.lineTo(720, 450)
    ctx.fill()
    const mime = key === 'jpeg' ? 'image/jpeg' : 'image/png'
    const url = canvas.toDataURL(mime, 0.9)
    const binary = atob(url.slice(url.indexOf(',') + 1))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    const result = { bytes, mime }
    imageCache.set(key, result)
    return result
  }

  function mimeForName(name) {
    const ext = String(name).slice(String(name).lastIndexOf('.') + 1).toLowerCase()
    switch (ext) {
      case 'png': return 'image/png'
      case 'jpg':
      case 'jpeg': return 'image/jpeg'
      case 'gif': return 'image/gif'
      case 'webp': return 'image/webp'
      default: return 'application/octet-stream'
    }
  }

  function isImageName(name) {
    return /\.(png|jpe?g|gif|webp)$/i.test(String(name))
  }
  function isMediaName(name) {
    return /\.(mp4|m4v|webm|mp3|wav|ogg|m4a)$/i.test(String(name))
  }
  function isTextName(name) {
    return /\.(txt|md|markdown|csv|json|log|ya?ml|xml|sh|py|js|css|html|ini|toml)$/i.test(String(name)) ||
      /^(README|LICENSE|Makefile)$/i.test(String(name))
  }

  function entry(path, dir, size, modified, text) {
    const item = { path, dir: !!dir, size: dir ? 0 : size || 0, modified: modified || isoDaysAgo(1), v: 1 }
    if (text !== undefined) {
      item.text = text
      item.size = byteLength(text)
    }
    return item
  }

  // 示例卷通用内容：保留 Mac 示例的全部目录与文件名，并为子目录补充独立内容。
  function seedVolumeContents(map, rootDir) {
    const modified = days => new Date(FILE_TIME - days * DAY).toISOString()
    const add = (item) => map.set(item.path, item)
    add(entry(rootDir, true, 0, LABEL_TIME))
    const subdirs = ['旅行照片', '设计素材', '工作文档']
    for (const name of subdirs) add(entry(`${rootDir}/${name}`, true, 0, modified(3)))

    add(entry(`${rootDir}/说明.txt`, false, 0, modified(1), DOC_TEXT))
    add(entry(`${rootDir}/海岸日落.png`, false, 3512890, modified(2)))
    add(entry(`${rootDir}/海浪声.wav`, false, 352844, modified(2)))
    add(entry(`${rootDir}/旅行纪录片.mp4`, false, 1280 * MB, modified(3)))
    add(entry(`${rootDir}/项目手册.pdf`, false, 7085239, modified(4)))
    add(entry(`${rootDir}/归档备份.zip`, false, 126 * MB, modified(5)))

    add(entry(`${rootDir}/旅行照片/海岸日落.png`, false, 3512890, modified(2)))
    add(entry(`${rootDir}/旅行照片/海岛清晨.jpg`, false, 2841600, modified(6)))
    add(entry(`${rootDir}/旅行照片/说明.txt`, false, 0, modified(2), '旅行相册：离线预览示例\n\n所有字节均由内存确定性生成。'))
    add(entry(`${rootDir}/旅行照片/行程备忘.md`, false, 0, modified(7), '# 行程备忘\n\n- 海边日出\n- 山间徒步\n- 返程整理照片'))

    add(entry(`${rootDir}/设计素材/界面草图.png`, false, 1820345, modified(3)))
    add(entry(`${rootDir}/设计素材/配色方案.md`, false, 0, modified(3), '# 配色方案\n\n- 主色：深青 #075c5a\n- 强调：海绿 #45e6c8\n- 点缀：暖黄 #ffd76a'))
    add(entry(`${rootDir}/设计素材/设计规范.txt`, false, 0, modified(6), '字体与间距示例规范。\n字号层级清晰，留白充足。'))

    add(entry(`${rootDir}/工作文档/项目周报.md`, false, 0, modified(1), '# 项目周报\n\n本周完成索引同步与权限联调。'))
    add(entry(`${rootDir}/工作文档/季度数据.csv`, false, 0, modified(8), '月份,新增文件,占用GiB\n10月,120,42\n11月,186,57\n12月,94,31'))
    add(entry(`${rootDir}/工作文档/项目手册.pdf`, false, 7085239, modified(4)))
  }

  function seedManagedScope(map, scopePrefix, readOnlyHint, variant) {
    const add = (item) => map.set(item.path, item)
    if (variant === 'home') {
      add(entry(scopePrefix, true, 0, isoDaysAgo(4)))
      add(entry(`${scopePrefix}/README.md`, false, 0, isoDaysAgo(2), README_TEXT))
      add(entry(`${scopePrefix}/说明.txt`, false, 0, isoDaysAgo(1),
        (readOnlyHint ? '此目录受 limits 限制为只读（r）。\n\n' : '') + DOC_TEXT))
      add(entry(`${scopePrefix}/海岸日落.png`, false, 3512890, isoDaysAgo(5)))
      add(entry(`${scopePrefix}/服务配置.yaml`, false, 0, isoDaysAgo(9), 'service: islet-fixture\nport: 16212\nmode: demo'))
      add(entry(`${scopePrefix}/文档`, true, 0, isoDaysAgo(6)))
      add(entry(`${scopePrefix}/文档/笔记.txt`, false, 0, isoDaysAgo(6), 'Linux 节点示例笔记。'))
    } else {
      add(entry(scopePrefix, true, 0, isoDaysAgo(3)))
      add(entry(`${scopePrefix}/发布说明.md`, false, 0, isoDaysAgo(1), '# 发布说明\n\n此目录在 limits 中为可写（w），可新建、编辑和重命名。'))
      add(entry(`${scopePrefix}/海岸日落.png`, false, 3512890, isoDaysAgo(2)))
      add(entry(`${scopePrefix}/归档备份.zip`, false, 96 * MB, isoDaysAgo(5)))
      add(entry(`${scopePrefix}/公共资料`, true, 0, isoDaysAgo(4)))
      add(entry(`${scopePrefix}/公共资料/使用指南.txt`, false, 0, isoDaysAgo(4), '欢迎使用 Ubuntu Server 公共共享目录。'))
    }
  }

  // 合成 managed 节点的虚拟目录结构，与 managed_storage.go 的 /<Name><root> 规则一致。
  function activeManagedPrefixes(dev) {
    const prefixes = []
    for (const pool of dev.disks || []) {
      if (!pool.enabled || pool.available === false) continue
      const roots = Array.isArray(pool.roots) ? pool.roots : []
      for (let i = 0; i < roots.length; i++) {
        const mode = pool.limits ? pool.limits[i] : 'w'
        if (!mode || mode === '-') continue
        const effectiveWrite = !!(pool.writable && mode === 'w' && pool.canWrite !== false)
        const scope = roots[i]
        const prefix = pool.name + (scope.startsWith('/') ? scope : '/' + scope)
        const parents = []
        const parts = prefix.split('/')
        for (let j = 1; j < parts.length; j++) parents.push(parts.slice(0, j).join('/'))
        prefixes.push({ prefix, parents, writable: effectiveWrite })
      }
    }
    return prefixes
  }

  function buildManagedTree(dev, oldMap) {
    const map = new Map()
    const prefixes = activeManagedPrefixes(dev)
    for (const item of prefixes) {
      for (const parent of item.parents) {
        if (!map.has(parent)) map.set(parent, entry(parent, true, 0, LABEL_TIME))
      }
      seedManagedScope(map, item.prefix, !item.writable, item.prefix.indexOf('/home/') >= 0 ? 'home' : 'share')
    }
    for (const [path, old] of oldMap || []) {
      if (map.has(path) || isProtectedSyntheticDir(prefixes, path)) continue
      const allowed = prefixes.some((p) => path === p.prefix || path.startsWith(p.prefix + '/'))
      if (!allowed) continue
      // 只读目录内不保留运行期新增项；可写目录保留用户改动。
      const owner = prefixes.find((p) => path.startsWith(p.prefix + '/'))
      if (owner && !owner.writable && !map.has(path)) continue
      if (map.has(path)) continue
      map.set(path, clone(old))
      const parent = parentOf(path)
      if (parent && !map.has(parent)) map.set(parent, entry(parent, true, 0, LABEL_TIME))
    }
    return map
  }

  function isProtectedSyntheticDir(prefixes, path) {
    return prefixes.some((p) => p.parents.includes(path))
  }

  function poolStats(map) {
    let files = 0
    let bytes = 0
    for (const item of map.values()) {
      if (!item.dir) {
        files += 1
        bytes += item.size || 0
      }
    }
    return { files, bytes }
  }

  // 设备定义
  const devices = [
    {
      id: 'dev-nas', name: '家庭 NAS', kind: 'agent', online: true, writable: true, explorer: true,
      last: isoDaysAgo(0.2), volRevision: 1,
      volumes: [
        { name: '影音库', tb: 6, used: 70, readOnly: false },
        { name: '家庭相册', tb: 2, used: 46, readOnly: false }
      ]
    },
    {
      id: 'dev-macbook', name: 'MacBook Pro', kind: 'agent', online: true, writable: true, explorer: false,
      last: isoDaysAgo(0.1), volRevision: 1,
      volumes: [
        { name: 'Macintosh HD', tb: 1, used: 42, readOnly: false }
      ]
    },
    {
      id: 'dev-work', name: '工作电脑', kind: 'agent', online: true, writable: true, explorer: true,
      last: isoDaysAgo(0.5), volRevision: 1,
      volumes: [
        { name: '工作资料', tb: 1, used: 68, readOnly: false },
        { name: '项目归档', tb: 1, used: 88, readOnly: false }
      ]
    },
    {
      id: 'dev-ubuntu', name: 'Ubuntu Server', kind: 'agent', online: true, writable: true, explorer: false,
      last: isoDaysAgo(0.05), disksRevision: 3,
      disks: [
        {
          id: 'disk-ubuntu-root', name: '系统卷', path: '/',
          total: 1 * TB, free: Math.round(0.58 * TB),
          available: true, canWrite: true, enabled: true, writable: true, system: true,
          roots: ['/home/islet', '/srv/share', '/etc', '/var/log'], limits: 'rw--'
        },
        {
          id: 'disk-ubuntu-data', name: '数据盘', path: '/mnt/data',
          total: 4 * TB, free: Math.round(2.6 * TB),
          available: true, canWrite: true, enabled: false, writable: false, system: false,
          roots: ['/mnt/data'], limits: ''
        }
      ]
    },
    {
      id: 'dev-offline', name: '书房电脑', kind: 'agent', online: false, writable: false, explorer: false,
      last: isoDaysAgo(2.4), volRevision: 1,
      volumes: [
        { name: '工作盘', tb: 2, used: 55, readOnly: false },
        { name: '备份盘', tb: 4, used: 37, readOnly: true }
      ]
    }
  ]

  const maps = new Map()
  const trashes = new Map()
  const trashBackups = new Map()

  for (const dev of devices) {
    const map = new Map()
    if (dev.disks) {
      maps.set(dev.id, buildManagedTree(dev, map))
    } else {
      for (const volume of dev.volumes) seedVolumeContents(map, volume.name)
      maps.set(dev.id, map)
    }
    trashes.set(dev.id, [])
  }
  // 预置一条回收站记录，便于演示恢复。
  {
    const sample = entry('工作资料/旧版备忘录.txt', false, 0, isoDaysAgo(12), '旧版备忘录：这份文件已放入示例回收站，可点击恢复。')
    const rec = { id: 'fixturetrash0001', path: sample.path, removed: isoDaysAgo(2), reason: '示例数据' }
    trashes.get('dev-work').push(rec)
    trashBackups.set(rec.id, sample)
  }

  function spacesOf(dev) {
    if (dev.kind === 'sftp') {
      return [{ path: '', total: 2 * TB, free: TB, disk: 1, readOnly: !dev.writable }]
    }
    return (dev.volumes || []).map((v, i) => ({
      path: v.name, total: v.tb * TB, free: Math.round(v.tb * TB * (1 - v.used / 100)),
      disk: i + 1, readOnly: !!v.readOnly
    }))
  }

  function deviceInfo(dev) {
    const map = maps.get(dev.id) || new Map()
    const stats = poolStats(map)
    const info = {
      id: dev.id, name: dev.name, kind: dev.kind, online: !!dev.online,
      scanning: false, files: stats.files, bytes: stats.bytes, last: dev.last,
      writable: dev.online ? !!dev.writable : false
    }
    if (dev.kind === 'agent') {
      info.explorer = !!dev.explorer
      info.transfer = info.explorer && dev.transfer === true
    }
    if (Array.isArray(dev.disks) && dev.disks.length) info.disks = clone(dev.disks)
    else info.spaces = spacesOf(dev)
    return info
  }

  function findDevice(id) {
    return devices.find((d) => String(d.id) === String(id)) || null
  }

  function recomputeWritable(dev) {
    if (Array.isArray(dev.disks) && dev.disks.length) {
      dev.writable = activeManagedPrefixes(dev).some((p) => p.writable)
    }
  }

  // 权限辅助：对受管 Linux 节点按 roots + limits 精确判断可写性，其余按设备与卷判断。
  function writableAt(dev, path) {
    if (!dev || !dev.online || !dev.writable) return false
    const clean = normalizeDir(path)
    if (dev.disks && dev.disks.length) {
      const prefixes = activeManagedPrefixes(dev)
      if (isProtectedSyntheticDir(prefixes, clean)) return false
      const owner = prefixes.find((p) => clean === p.prefix || clean.startsWith(p.prefix + '/'))
      return owner ? owner.writable : false
    }
    if (dev.volumes) {
      const top = clean.split('/')[0]
      const vol = dev.volumes.find((v) => v.name === top)
      return vol ? !vol.readOnly : false
    }
    return true
  }

  function treeHas(map, p) {
    return p === '' || map.has(p)
  }

  function movePrefixInMap(map, oldPrefix, newPrefix) {
    const changes = []
    for (const [key, item] of Array.from(map.entries())) {
      if (key === oldPrefix || key.startsWith(oldPrefix + '/')) {
        const suffix = key.slice(oldPrefix.length)
        map.delete(key)
        const updated = Object.assign({}, item, { path: newPrefix + suffix })
        changes.push(updated)
      }
    }
    for (const item of changes) map.set(item.path, item)
  }

  function removePrefixFromMap(map, prefix) {
    const removed = new Map()
    for (const [key, item] of Array.from(map.entries())) {
      if (key === prefix || key.startsWith(prefix + '/')) {
        map.delete(key)
        removed.set(key, item)
      }
    }
    return removed
  }

  // 账号与登录态
  const users = [
    { id: 1, name: 'admin', admin: true, disabled: false },
    { id: 2, name: 'guest', admin: false, disabled: false }
  ]
  let nextUserId = 3
  let sessionUser = null

  function publicUser(u) {
    return {
      id: u.id, name: u.name, admin: !!u.admin, disabled: !!u.disabled,
      localStorage: !!u.admin, linkLocal: false
    }
  }

  if (stateParam !== 'login') sessionUser = users[0]

  // 本机存储（NAS 适配器）模拟池
  let localRevisionSeq = 1
  let localRevision = 'local-rev-1'
  const localPools = [
    { id: 'local-ssd', name: '本机 SSD 卷', path: '/volume1', total: 2 * TB, free: Math.round(1.2 * TB), available: true, canWrite: true, enabled: false, writable: false },
    { id: 'local-hdd', name: '本机数据卷', path: '/volume2', total: 8 * TB, free: Math.round(5.4 * TB), available: true, canWrite: true, enabled: false, writable: false },
    { id: 'local-usb', name: '外接备份盘', path: '/volumeUSB', total: 4 * TB, free: Math.round(3.1 * TB), available: false, canWrite: false, enabled: false, writable: false }
  ]

  const LOCAL_DEVICE_ID = 'dev-local-nas'
  function applyLocalPools(selected) {
    for (const pool of localPools) {
      const hit = selected.find((s) => String(s.id) === String(pool.id))
      pool.enabled = !!hit
      pool.writable = hit ? !!hit.writable && pool.canWrite !== false : false
    }
    localRevision = 'local-rev-' + (++localRevisionSeq)
    const enabled = localPools.filter((p) => p.enabled)
    let localDev = findDevice(LOCAL_DEVICE_ID)
    if (!enabled.length) {
      if (localDev) removeDevice(LOCAL_DEVICE_ID)
      return ''
    }
    if (!localDev) {
      localDev = {
        id: LOCAL_DEVICE_ID, name: '中心本机存储', kind: 'local', online: true, writable: false,
        last: nowIso(), volumes: [], volRevision: 1
      }
      devices.push(localDev)
    }
    localDev.volumes = enabled.map((p, i) => ({
      name: p.name, tb: Math.round((p.total / TB) * 100) / 100,
      used: Math.round((1 - p.free / p.total) * 100), readOnly: !p.writable, disk: i + 1
    }))
    localDev.writable = enabled.some((p) => p.writable)
    localDev.last = nowIso()
    const map = new Map()
    for (const v of localDev.volumes) seedVolumeContents(map, v.name)
    maps.set(localDev.id, map)
    trashes.set(localDev.id, [])
    return localDev.id
  }

  function removeDevice(id) {
    const index = devices.findIndex((d) => String(d.id) === String(id))
    if (index < 0) return false
    devices.splice(index, 1)
    maps.delete(id)
    trashes.delete(id)
    return true
  }

  function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify({ data }), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    })
  }

  function errorResponse(status, message) {
    return new Response(JSON.stringify({ error: message }), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    })
  }

  function entryView(item) {
    return { path: item.path, dir: !!item.dir, size: item.dir ? 0 : item.size || 0, modified: item.modified }
  }

  function findFileEntry(dev, p) {
    const map = maps.get(dev.id)
    return map ? map.get(normalizeDir(p)) || null : null
  }

  function makeWavBytes() {
    const sampleRate = 8000, seconds = 2, count = sampleRate * seconds
    const buf = new ArrayBuffer(44 + count * 2)
    const view = new DataView(buf)
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)) }
    writeStr(0, 'RIFF'); view.setUint32(4, 36 + count * 2, true); writeStr(8, 'WAVE')
    writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
    view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true)
    writeStr(36, 'data'); view.setUint32(40, count * 2, true)
    for (let i = 0; i < count; i++) {
      const t = i / sampleRate
      const wave = Math.sin(2 * Math.PI * (330 + 80 * Math.sin(2 * Math.PI * 2 * t)) * t) * 0.25
      view.setInt16(44 + i * 2, Math.round(wave * 32767), true)
    }
    return { bytes: new Uint8Array(buf), mime: 'audio/wav' }
  }

  // 生成一段约 1 秒的 WebM 演示短片（日落海岸移动动画），缓存在内存中。
  const mediaCache = new Map()
  let mediaRecordingPromise = null
  function recordDemoVideo() {
    if (mediaRecordingPromise) return mediaRecordingPromise
    mediaRecordingPromise = (async () => {
      if (typeof MediaRecorder === 'undefined') return null
      const canvas = document.createElement('canvas')
      canvas.width = 640
      canvas.height = 360
      const ctx = canvas.getContext('2d')
      const stream = canvas.captureStream(24)
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm'
      const recorder = new MediaRecorder(stream, { mimeType: mime })
      const chunks = []
      recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data) }
      const finished = new Promise((resolve) => {
        recorder.onstop = async () => {
          const buf = await new Blob(chunks, { type: 'video/webm' }).arrayBuffer()
          resolve({ bytes: new Uint8Array(buf), mime: 'video/webm' })
        }
      })
      recorder.start()
      for (let i = 0; i < 20; i++) {
        ctx.fillStyle = '#5a72ad'; ctx.fillRect(0, 0, 640, 230)
        ctx.fillStyle = '#ffbd84'; ctx.fillRect(0, 180, 640, 60)
        ctx.fillStyle = '#ffeba9'; ctx.beginPath(); ctx.arc(140 + i * 18, 155, 38, 0, Math.PI * 2); ctx.fill()
        ctx.fillStyle = '#447493'; ctx.fillRect(0, 240, 640, 120)
        ctx.fillStyle = '#ffffff'; ctx.font = '22px system-ui, sans-serif'; ctx.fillText('书匣离线预览 · 示例短片', 190, 315)
        await new Promise((r) => setTimeout(r, 45))
      }
      recorder.stop()
      const result = await finished
      for (const track of stream.getTracks()) track.stop()
      return result
    })()
    return mediaRecordingPromise
  }

  function contentBytes(dev, item) {
    if (isImageName(item.path)) {
      const kind = /\.(jpe?g)$/i.test(item.path) ? 'jpeg' : 'png'
      return Promise.resolve(imageBytes(kind))
    }
    if (/\.wav$/i.test(item.path)) return Promise.resolve(makeWavBytes())
    if (/\.(mp4|m4v|webm)$/i.test(item.path)) {
      if (!mediaCache.has('webm')) {
        return recordDemoVideo().then((res) => {
          if (res) mediaCache.set('webm', res)
          return res || makeWavBytes()
        })
      }
      return Promise.resolve(mediaCache.get('webm'))
    }
    const text = item.text !== undefined ? item.text : DOC_TEXT
    return Promise.resolve({ bytes: new TextEncoder().encode(text), mime: 'text/plain; charset=utf-8' })
  }

  function makeBlobUrl(dev, p) {
    const item = findFileEntry(dev, p)
    if (!item || item.dir || !dev.online) return null
    const key = dev.id + '|' + item.path + '|' + item.modified + '|' + item.size
    if (blobUrlCache.has(key)) return blobUrlCache.get(key)
    if (isImageName(item.path)) {
      const kind = /\.(jpe?g)$/i.test(item.path) ? 'jpeg' : 'png'
      const payload = imageBytes(kind)
      const url = URL.createObjectURL(new Blob([payload.bytes], { type: payload.mime }))
      blobUrlCache.set(key, url)
      return url
    }
    if (isMediaName(item.path)) {
      const placeholder = Promise.resolve().then(() => contentBytes(dev, item)).then((payload) => {
        if (!payload) return null
        const url = URL.createObjectURL(new Blob([payload.bytes], { type: payload.mime }))
        blobUrlCache.set(key, url)
        return url
      })
      blobUrlCache.set(key, placeholder)
      return placeholder
    }
    return null
  }
  const blobUrlCache = new Map()

  function contentResponse(dev, reqUrl, init) {
    const query = reqUrl.searchParams
    const item = findFileEntry(dev, query.get('path'))
    if (!dev.online) return Promise.resolve(errorResponse(503, '设备离线，暂不能访问文件内容'))
    if (!item || item.dir) return Promise.resolve(errorResponse(404, '文件不存在'))
    return contentBytes(dev, item).then((payload) => {
      if (!payload) return errorResponse(404, '文件预览内容不可用')
      let body = payload.bytes
      let status = 200
      const headers = {
        'Content-Type': payload.mime,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': (query.get('preview') === '1' ? 'inline' : 'attachment') +
          '; filename="' + encodeURIComponent(baseName(item.path)) + '"'
      }
      const range = init && init.headers && new Headers(init.headers).get('Range')
      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range)
        if (match) {
          const start = Number(match[1])
          const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1
          if (start >= 0 && start <= end && start < body.length) {
            body = body.slice(start, end + 1)
            status = 206
            headers['Content-Range'] = `bytes ${start}-${end}/${payload.bytes.length}`
          }
        }
      }
      headers['Content-Length'] = String(body.byteLength)
      return new Response(body, { status, headers })
    })
  }

  function parseBody(init, input) {
    const raw = init && init.body !== undefined ? init.body : input && typeof input === 'object' ? input.body : undefined
    if (raw == null) return {}
    if (typeof raw === 'string') {
      try { return JSON.parse(raw) } catch { return {} }
    }
    if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return {}
    return typeof raw === 'object' ? raw : {}
  }

  function doFileAction(dev, body) {
    const map = maps.get(dev.id)
    const op = String(body.op || '')
    if (!dev.online) return errorResponse(503, '设备离线，暂不能执行操作')

    if (op === 'mkdir') {
      const parent = normalizeDir(body.path)
      const name = body.name
      if (!validName(name)) return errorResponse(400, '名称无效')
      if (!treeHas(map, parent)) return errorResponse(404, '目标目录不存在')
      if (!writableAt(dev, joinPath(parent, name))) {
        return errorResponse(403, '操作被拒绝：目标位置不可写')
      }
      const full = joinPath(parent, name)
      if (map.has(full)) return errorResponse(409, '同名条目已存在')
      map.set(full, entry(full, true, 0, nowIso()))
      return jsonResponse(deviceInfo(dev))
    }

    if (op === 'restore') {
      const list = trashes.get(dev.id) || []
      const index = list.findIndex((r) => String(r.id) === String(body.record))
      if (index < 0) return errorResponse(404, '回收站记录不存在')
      const rec = list[index]
      const backup = trashBackups.get(rec.id)
      if (!backup) return errorResponse(404, '回收站内容不存在')
      if (map.has(rec.path)) return errorResponse(409, '原位置已存在同名条目')
      const parent = parentOf(rec.path)
      if (!treeHas(map, parent)) return errorResponse(400, '原父目录已不存在，无法恢复')
      if (!writableAt(dev, parent)) return errorResponse(403, '操作被拒绝：原目录不可写')
      // 备份中保存单节点或子树映射（backupTrees）。
      const backupMap = backupTrees.get(rec.id) || new Map([[rec.path, backup]])
      for (const [oldPath, src] of backupMap) {
        const target = rec.path + oldPath.slice(rec.path.length)
        map.set(target, Object.assign({}, clone(src), { path: target }))
      }
      list.splice(index, 1)
      trashBackups.delete(rec.id)
      backupTrees.delete(rec.id)
      return jsonResponse(deviceInfo(dev))
    }

    const targetPath = normalizeDir(body.path)
    const current = map.get(targetPath)
    if (!current) return errorResponse(404, '条目不存在')
    if (!current.dir && body.size !== undefined && body.modified !== undefined &&
        (Number(body.size) !== Number(current.size) || String(body.modified) !== String(current.modified))) {
      return errorResponse(409, '条目已变化，请刷新')
    }
    if (!writableAt(dev, targetPath)) return errorResponse(403, '操作被拒绝：此位置为只读权限')

    if (op === 'rename') {
      const name = body.name
      if (!validName(name)) return errorResponse(400, '名称无效')
      const parent = parentOf(targetPath)
      const nextPath = joinPath(parent, name)
      if (nextPath !== targetPath && map.has(nextPath)) return errorResponse(409, '同名条目已存在')
      if (nextPath !== targetPath && !writableAt(dev, nextPath)) return errorResponse(403, '操作被拒绝')
      movePrefixInMap(map, targetPath, nextPath)
      for (const item of map.values()) {
        if (item.path === nextPath || item.path.startsWith(nextPath + '/')) item.modified = nowIso()
      }
      return jsonResponse(deviceInfo(dev))
    }

    if (op === 'edit') {
      if (current.dir) return errorResponse(400, '不能编辑目录')
      if (byteLength(body.text) > 1024 * 1024) return errorResponse(400, '文本内容无效或过大')
      if (body.version !== undefined && String(body.version) !== String(current.v || 1)) {
        return errorResponse(409, '原件已经变化，未覆盖文件。请保留草稿并重新打开')
      }
      current.text = String(body.text == null ? '' : body.text)
      current.size = byteLength(current.text)
      current.v = (current.v || 1) + 1
      current.modified = nowIso()
      return jsonResponse(deviceInfo(dev))
    }

    if (op === 'trash') {
      if (isProtectedSyntheticDir(activeManagedPrefixes(dev), targetPath)) return errorResponse(403, '操作被拒绝')
      if (!writableAt(dev, parentOf(targetPath) || targetPath)) return errorResponse(403, '操作被拒绝')
      const removed = removePrefixFromMap(map, targetPath)
      const record = { id: nextId('tr').replace(/-/g, '').slice(0, 28), path: targetPath, removed: nowIso(), reason: '' }
      trashes.get(dev.id).unshift(record)
      backupTrees.set(record.id, removed)
      trashBackups.set(record.id, clone(current))
      return jsonResponse(deviceInfo(dev))
    }

    if (op === 'copy' || op === 'move') {
      const dstDev = findDevice(body.to)
      if (!dstDev) return errorResponse(404, '目标设备不存在')
      if (!dstDev.online || !dstDev.writable) return errorResponse(403, '目标设备只读或未上线')
      const targetDir = normalizeDir(body.target)
      const name = body.name
      if (!validName(name)) return errorResponse(400, '名称无效')
      const dstMap = maps.get(dstDev.id)
      if (!treeHas(dstMap, targetDir)) return errorResponse(404, '目标目录不存在')
      const destPath = joinPath(targetDir, name)
      if (dstDev.id === dev.id && destPath === targetPath) return errorResponse(400, '目标位置与原件相同')
      if (map.has(destPath) || dstMap.has(destPath)) return errorResponse(409, '同名条目已存在')
      if (!writableAt(dstDev, destPath) || !writableAt(dstDev, targetDir || destPath)) {
        return errorResponse(403, '操作被拒绝：目标目录不可写')
      }
      const subtree = []
      for (const [key, value] of map.entries()) {
        if (key === targetPath || key.startsWith(targetPath + '/')) subtree.push([key, clone(value)])
      }
      for (const [oldPath, src] of subtree) {
        const next = destPath + oldPath.slice(targetPath.length)
        dstMap.set(next, Object.assign(src, { path: next, modified: nowIso() }))
      }
      if (op === 'move') removePrefixFromMap(map, targetPath)
      return jsonResponse(deviceInfo(dstDev))
    }

    return errorResponse(400, '不支持的操作')
  }

  const backupTrees = new Map()

  function libraryResult(request) {
    if (typeof window.isletLibraryFixture !== 'function') throw new Error('未加载文件库模拟数据')
    window.isletFixtureOptions?.({ platform: 'center', denied: false, canTransfer: true })
    return window.isletLibraryFixture(request)
  }

  function starredPaths(device) {
    try {
      return new Set(libraryResult({ op: 'stars', device }).paths)
    } catch {
      // Independent preview builds can still carry the original saved-only fixture.
      const paths = new Set()
      for (let offset = 0; ; ) {
        const { items, total } = libraryResult({ op: 'saved', offset })
        for (const item of items) if (item.device === device) paths.add(item.path)
        offset += items.length
        if (!items.length || offset >= total) return paths
      }
    }
  }

  // 主 API 路由：返回 null 表示非 API 请求
  function routeApi(method, url, init, input, rawBodyOverride) {
    const pathname = url.pathname
    if (!pathname.startsWith('/api/')) return null
    const upper = String(method || 'GET').toUpperCase()
    let body
    if (rawBodyOverride !== undefined && rawBodyOverride !== null && !(rawBodyOverride instanceof ArrayBuffer) && !ArrayBuffer.isView(rawBodyOverride) && !(rawBodyOverride instanceof Blob)) {
      if (typeof rawBodyOverride === 'string') {
        try { body = JSON.parse(rawBodyOverride) } catch { body = {} }
      } else body = rawBodyOverride
    } else {
      body = parseBody(init, input)
    }
    const deviceMatch = /^\/api\/devices\/([^/]+)\/(list|scan|text|content|trash|upload|action|disks)$/.exec(pathname)
    const singleDeviceMatch = /^\/api\/devices\/([^/]+)$/.exec(pathname)

    if (pathname === '/api/health') {
      return jsonResponse({ name: 'Folio', ready: true, version: '1.5.0' })
    }
    if (pathname === '/api/login' && upper === 'POST') {
      const name = String(body.name || '').trim()
      const password = String(body.password || '')
      const found = users.find((u) => u.name === name)
      if (!found || found.disabled || byteLength(password) < 10 || byteLength(password) > 72) {
        return errorResponse(401, '用户名或密码错误')
      }
      sessionUser = found
      return jsonResponse(publicUser(found))
    }
    if (pathname === '/api/session' && upper === 'GET') {
      if (!sessionUser || sessionUser.disabled) return errorResponse(401, '未登录')
      return jsonResponse(publicUser(sessionUser))
    }
    if (pathname === '/api/logout' && upper === 'POST') {
      sessionUser = null
      return jsonResponse(null)
    }

    if (!sessionUser || sessionUser.disabled) return errorResponse(401, '请先登录')
    const adminOnly = pathname !== '/api/password'
    if (adminOnly && !sessionUser.admin) return errorResponse(403, '需要管理员权限')

    if (pathname === '/api/password' && upper === 'POST') {
      const size = byteLength(body.newPassword || '')
      if (!body.oldPassword || size < 10 || size > 72) {
        return errorResponse(400, '无法修改密码，请检查原密码和新密码')
      }
      sessionUser = null
      return jsonResponse(null)
    }
    if (pathname === '/api/users' && upper === 'GET') {
      return jsonResponse(users.map((u) => ({ id: u.id, name: u.name, admin: !!u.admin, disabled: !!u.disabled })))
    }
    if (pathname === '/api/users' && upper === 'POST') {
      const name = String(body.name || '').trim()
      const size = byteLength(body.password || '')
      if (!name || size < 10 || size > 72 || users.some((u) => u.name === name)) {
        return errorResponse(400, '无法创建用户，请检查用户名和密码')
      }
      const created = { id: nextUserId++, name, admin: !!body.admin, disabled: false }
      users.push(created)
      return jsonResponse({ id: created.id, name: created.name, admin: created.admin, disabled: created.disabled })
    }
    if (pathname === '/api/users/state' && upper === 'POST') {
      const target = users.find((u) => Number(u.id) === Number(body.id))
      if (!target || typeof body.disabled !== 'boolean' || target.id === sessionUser.id) {
        return errorResponse(400, '无法更新用户状态')
      }
      target.disabled = body.disabled
      return jsonResponse(null)
    }

    if (pathname === '/api/devices' && upper === 'GET') {
      return jsonResponse(devices.map(deviceInfo))
    }
    if (pathname === '/api/library' && upper === 'POST') {
      try {
        return jsonResponse(libraryResult(body))
      } catch (err) {
        return errorResponse(400, err.message)
      }
    }

    if (pathname === '/api/local' && upper === 'GET') {
      return jsonResponse({ revision: localRevision, pools: clone(localPools) })
    }
    if (pathname === '/api/local' && upper === 'POST') {
      if (body.revision !== localRevision) return errorResponse(409, '配置已变化，请刷新后重试')
      if (!Array.isArray(body.selected)) return errorResponse(400, '缺少 selected 字段')
      if (body.selected.some((s) => s.writable) && body.confirmWrite !== true) {
        return errorResponse(400, '启用可写前必须确认写入')
      }
      const id = applyLocalPools(body.selected)
      return jsonResponse({ id })
    }

    if (pathname === '/api/endpoint' && upper === 'GET') {
      return jsonResponse({ address: '192.0.2.10:16213' })
    }
    if (pathname === '/api/explorer' && upper === 'POST') {
      const dev = findDevice(body.id)
      if (!dev || dev.kind !== 'agent' || typeof body.enabled !== 'boolean') return errorResponse(403, '无法更新浏览授权')
      dev.explorer = body.enabled
      if (!dev.explorer) dev.transfer = false
      return jsonResponse(null)
    }
    if (pathname === '/api/explorer-transfer' && upper === 'POST') {
      const dev = findDevice(body.id)
      if (!dev || dev.kind !== 'agent' || typeof body.enabled !== 'boolean') return errorResponse(403, '无法更新复制授权')
      if (body.enabled && !dev.explorer) return errorResponse(400, '请先开启客户端浏览')
      dev.transfer = body.enabled
      return jsonResponse(null)
    }
    if (pathname.indexOf('/api/connect/') === 0 && upper === 'POST') {
      const op = pathname.slice('/api/connect/'.length)
      if (op === 'pair') {
        const name = String(body.name || '').trim()
        if (!name) return errorResponse(400, '设备名称无效')
        const address = String(body.address || '192.0.2.10:16213')
        const id = nextId('link')
        devices.push({
          id, name, kind: 'agent', online: false, writable: false, explorer: false,
          last: '0001-01-01T00:00:00Z', volumes: [], volRevision: 1
        })
        maps.set(id, new Map())
        trashes.set(id, [])
        return jsonResponse({ code: address + '|fixture-offline-demo-cert-not-real|one-time-demo-token-' + seq, id })
      }
      if (op === 'probe') {
        const host = String(body.host || '').trim()
        if (!host || !Number(body.port)) return errorResponse(400, '主机或端口无效')
        return jsonResponse({ pin: 'SHA256:FixtureOnlyOfflineFingerprintDemo1234567890' })
      }
      if (op === 'test') {
        if (!body.pin || !body.host) return errorResponse(400, '请先读取并核对主机指纹')
        return jsonResponse({})
      }
      if (op === 'save') {
        const name = String(body.name || '').trim()
        if (!name || !body.pin) return errorResponse(400, '设备连接参数不完整')
        const id = nextId('sftp')
        const writable = !!body.writable
        devices.push({
          id, name, kind: 'sftp', online: true, writable, explorer: false,
          last: nowIso(), volumes: [], volRevision: 1
        })
        const map = new Map()
        seedVolumeContents(map, '共享资料')
        map.set('说明.txt', entry('说明.txt', false, 0, nowIso(), 'SFTP 设备示例目录。\n根路径：' + (body.root || '/')))
        if (!writable) for (const item of map.values()) item.readOnly = true
        maps.set(id, map)
        trashes.set(id, [])
        return jsonResponse({ id })
      }
      if (op === 'remove') {
        const dev = findDevice(body.id)
        if (!dev) return errorResponse(404, '设备不存在')
        if (dev.kind === 'local') return errorResponse(400, '本机存储请通过「本机存储」面板调整')
        removeDevice(dev.id)
        return jsonResponse(null)
      }
      return errorResponse(404, '未知操作')
    }

    if (deviceMatch) {
      const dev = findDevice(decodeURIComponent(deviceMatch[1]))
      if (!dev) return errorResponse(404, '设备不存在')
      const sub = deviceMatch[2]

      if (sub === 'list' && upper === 'GET') {
        const map = maps.get(dev.id)
        const parent = normalizeDir(url.searchParams.get('path') || '')
        const q = String(url.searchParams.get('q') || '').trim().toLowerCase()
        let offset = Number(url.searchParams.get('offset') || 0)
        if (!Number.isFinite(offset) || offset < 0) offset = 0
        if (parent && !map.has(parent)) return jsonResponse({ entries: [], total: 0, info: deviceInfo(dev) })
        const all = []
        for (const item of map.values()) {
          if (q === '') {
            if (parentOf(item.path) === parent) all.push(item)
          } else if ((parent === '' || item.path.startsWith(parent + '/')) &&
                     baseName(item.path).toLowerCase().includes(q)) {
            all.push(item)
          }
        }
        all.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        const slice = all.slice(offset, offset + PAGE_SIZE).map(entryView)
        if (typeof window.isletLibraryFixture === 'function') {
          try {
            const starred = starredPaths(dev.id)
            for (const item of slice) item.starred = starred.has(item.path)
          } catch { /* 新配对的模拟设备可能尚无索引 */ }
        }
        return jsonResponse({ entries: slice, total: all.length, info: deviceInfo(dev) })
      }

      if (sub === 'scan' && upper === 'POST') {
        if (!dev.online) return errorResponse(503, '设备刷新失败：设备当前离线')
        dev.last = nowIso()
        return jsonResponse(deviceInfo(dev))
      }

      if (sub === 'text' && upper === 'GET') {
        const p = url.searchParams.get('path') || ''
        const item = findFileEntry(dev, p)
        if (!dev.online) return errorResponse(503, '设备离线，暂不能读取文件')
        if (!item || item.dir) return errorResponse(404, '文件不存在')
        if (!isTextName(item.path)) return errorResponse(400, '该文件不是文本格式，离线模式请使用图片预览或返回列表')
        if ((item.size || 0) > 1024 * 1024) return errorResponse(400, '文本内容无效或过大')
        return jsonResponse({ text: item.text !== undefined ? item.text : DOC_TEXT, version: String(item.v || 1) })
      }

      if (sub === 'content' && upper === 'GET') {
        return contentResponse(dev, url, init)
      }
      if (sub === 'trash' && upper === 'GET') {
        return jsonResponse(clone(trashes.get(dev.id) || []))
      }

      if (sub === 'action' && upper === 'POST') {
        return doFileAction(dev, body)
      }

      if (sub === 'upload' && upper === 'POST') {
        return doUpload(dev, url, rawBodyOverride)
      }

      if (sub === 'disks' && upper === 'GET') {
        if (!Array.isArray(dev.disks) || !dev.disks.length) return errorResponse(403, '此客户端未上报受管磁盘')
        return jsonResponse({ revision: 'rev-' + (dev.disksRevision || 1), pools: clone(dev.disks), online: !!dev.online })
      }
      if (sub === 'disks' && upper === 'POST') {
        if (!Array.isArray(dev.disks) || !dev.disks.length) return errorResponse(403, '此客户端未上报受管磁盘')
        if (body.revision !== 'rev-' + (dev.disksRevision || 1)) return errorResponse(409, '配置已变化，请刷新后重试')
        if (!Array.isArray(body.selected)) return errorResponse(400, '缺少 selected 字段')
        if (body.selected.some((s) => s.writable) && !body.confirmWrite) {
          return errorResponse(400, '启用可写前必须确认写入')
        }
        for (const pool of dev.disks) {
          const hit = body.selected.find((s) => String(s.id) === String(pool.id))
          pool.enabled = !!hit
          pool.writable = hit ? !!hit.writable && pool.canWrite !== false : false
        }
        dev.disksRevision = (dev.disksRevision || 1) + 1
        maps.set(dev.id, buildManagedTree(dev, maps.get(dev.id)))
        recomputeWritable(dev)
        dev.last = nowIso()
        return jsonResponse({ id: dev.id })
      }
    }

    if (singleDeviceMatch && upper === 'GET') {
      const dev = findDevice(decodeURIComponent(singleDeviceMatch[1]))
      if (!dev) return errorResponse(404, '设备不存在')
      return jsonResponse(deviceInfo(dev))
    }

    return errorResponse(404, '接口不存在')
  }

  async function doUploadAsync(dev, url, bodyPromise) {
    const query = url.searchParams
    const parent = normalizeDir(query.get('path') || '')
    const name = query.get('name') || ''
    if (!validName(name)) return errorResponse(400, '文件名不能为空')
    if (!writableAt(dev, parent) || !writableAt(dev, joinPath(parent, name))) {
      return errorResponse(403, '操作被拒绝：目标位置不可写')
    }
    const map = maps.get(dev.id)
    if (!treeHas(map, parent)) return errorResponse(404, '目标目录不存在')
    const full = joinPath(parent, name)
    if (map.has(full)) return errorResponse(409, '同名条目已存在')
    const raw = await bodyPromise
    let item
    if (raw && (typeof raw.arrayBuffer === 'function' || raw instanceof ArrayBuffer || ArrayBuffer.isView(raw))) {
      let bytes
      if (typeof raw.arrayBuffer === 'function') bytes = new Uint8Array(await raw.arrayBuffer())
      else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw)
      else bytes = new Uint8Array(raw.buffer, raw.byteOffset || 0, raw.byteLength)
      const size = bytes.byteLength
      item = entry(full, false, size, nowIso())
      if (isTextName(name) && size <= 1024 * 1024) {
        item.text = new TextDecoder().decode(bytes)
      }
    } else {
      item = entry(full, false, Number(query.get('bytes')) || 0, nowIso())
    }
    map.set(full, item)
    return jsonResponse(deviceInfo(dev))
  }
  function doUpload(dev, url, raw) {
    return doUploadAsync(dev, url, Promise.resolve(raw))
  }

  // 同源 API 请求拦截（兼容 http/https 与 file:// 离线预览页）
  const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null
  const apiCalls = []

  function parseRequestUrl(input) {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url ? input.url : String(input || '')
    try {
      if (/^\/api(\/|$)/.test(raw)) return new URL(raw, 'http://offline.fixture')
      return new URL(raw, location.href)
    } catch { return null }
  }

  function isApiUrl(url) {
    return !!url && url.pathname.startsWith('/api/')
  }

  window.fetch = function interceptedFetch(input, init) {
    const options = init || {}
    const method = options.method || (input && typeof input === 'object' && input.method) || 'GET'
    let url = parseRequestUrl(input)
    // file:// 下部分相对路径请求会被解析为 file:///api/...，此处统一归一化。
    if (url && url.protocol === 'file:' && url.pathname.startsWith('/api/')) {
      url = new URL('http://offline.fixture' + url.pathname + url.search)
    }
    if (isApiUrl(url)) {
      apiCalls.push({ method: String(method).toUpperCase(), url: url.pathname + url.search, body: options.body && typeof options.body === 'string' ? safeParse(options.body) : undefined })
      const respond = (bodyOverride) => {
        try {
          const result = routeApi(method, url, options, input, bodyOverride)
          return result || errorResponse(404, '接口不存在')
        } catch (err) {
          return errorResponse(500, '离线模拟处理异常：' + (err && err.message ? err.message : String(err)))
        }
      }
      const bodyPromise = options.body !== undefined ? Promise.resolve(options.body) : Promise.resolve(input && typeof input === 'object' && input.clone ? input.clone().arrayBuffer().then((b) => (b.byteLength ? b : undefined)).catch(() => undefined) : undefined)
      return new Promise((resolve) => {
        setTimeout(() => {
          bodyPromise.then((resolvedBody) => resolve(respond(resolvedBody))).catch(() => resolve(respond(undefined)))
        }, 15)
      })
    }
    // 非 API 请求：跨域一律阻断；同源资源（CSS/JS/SVG）交给原生 fetch 或返回离线占位。
    if (url && (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== location.origin) {
      return Promise.reject(new TypeError('离线模式已阻止外部网络请求'))
    }
    if (nativeFetch) {
      return nativeFetch(input, init).catch(() => new Response('Offline fixture asset not available', { status: 404 }))
    }
    return Promise.resolve(new Response('Offline fixture', { status: 404 }))
  }

  function safeParse(text) {
    try { return JSON.parse(text) } catch { return undefined }
  }

  // XHR 拦截：上传通过 XMLHttpRequest 实现，其余同源请求走原生 XHR，外部请求一律拦截。
  const NativeXHR = window.XMLHttpRequest
  class FixtureXHR {
    constructor() {
      this.readyState = 0
      this.status = 0
      this.statusText = ''
      this.responseText = ''
      this.response = ''
      this.responseURL = ''
      this.onload = null
      this.onerror = null
      this.onabort = null
      this.ontimeout = null
      this.onloadend = null
      this.onreadystatechange = null
      this._headers = {}
      this._listeners = { upload: {} }
      this.upload = {
        onprogress: null,
        addEventListener: (type, fn) => { this._listeners.upload[type] = fn },
        removeEventListener: () => {}
      }
      this._delegate = null
      this._aborted = false
    }
    addEventListener(type, fn) {
      if (!this._customListeners) this._customListeners = {}
      if (!this._customListeners[type]) this._customListeners[type] = []
      this._customListeners[type].push(fn)
    }
    removeEventListener() {}
    _emit(type, detail) {
      const event = Object.assign({ type, target: this, lengthComputable: true, loaded: 0, total: 0 }, detail || {})
      const handler = this['on' + type]
      if (typeof handler === 'function') handler.call(this, event)
      const list = (this._customListeners && this._customListeners[type]) || []
      for (const fn of list) fn.call(this, event)
    }
    open(method, url, async = true) {
      this._method = String(method || 'GET').toUpperCase()
      this._url = parseRequestUrl(url)
      if (!this._url || !isApiUrl(this._url)) {
        if (this._url && (this._url.protocol === 'http:' || this._url.protocol === 'https:') && this._url.origin !== location.origin) {
          throw new Error('离线模式已阻止外部网络请求')
        }
        this._delegate = new NativeXHR()
        this._delegate.addEventListener('readystatechange', () => {
          this.readyState = this._delegate.readyState
          this.status = this._delegate.status
          this.statusText = this._delegate.statusText
          this.responseText = this._delegate.responseText
          this.response = this._delegate.response
          this._emit('readystatechange')
        })
        this._delegate.addEventListener('load', () => this._emit('load'))
        this._delegate.addEventListener('error', () => this._emit('error'))
        this._delegate.addEventListener('abort', () => this._emit('abort'))
        this._delegate.open(method, url, async)
        return
      }
      this.readyState = 1
      this._emit('readystatechange')
    }
    setRequestHeader(key, value) {
      this._headers[String(key).toLowerCase()] = value
      if (this._delegate) this._delegate.setRequestHeader(key, value)
    }
    getResponseHeader() { return null }
    getAllResponseHeaders() { return '' }
    abort() {
      this._aborted = true
      if (this._delegate) this._delegate.abort()
      this.readyState = 0
      this._emit('abort')
    }
    send(body) {
      if (this._delegate) {
        this._delegate.send(body)
        return
      }
      const total = body && body.size !== undefined ? body.size : body && body.byteLength !== undefined ? body.byteLength : 0
      const chunks = total > 1 ? 4 : 1
      let step = 0
      const tick = () => {
        if (this._aborted) return
        step += 1
        const loaded = step >= chunks ? total : Math.floor((total * step) / chunks)
        const progressEvent = { lengthComputable: true, loaded, total }
        if (typeof this.upload.onprogress === 'function') this.upload.onprogress(progressEvent)
        if (this._listeners.upload.progress) this._listeners.upload.progress(progressEvent)
        if (step < chunks) {
          setTimeout(tick, 40)
          return
        }
        const url = this._url
        if (url.pathname.endsWith('/upload')) {
          doUploadAsync(findDevice(decodeURIComponent(url.pathname.split('/')[3])), url, Promise.resolve(body))
            .then((resp) => this._finish(resp))
            .catch(() => this._finish(errorResponse(500, '上传模拟失败')))
        } else {
          this._finish(routeApi(this._method, url, { method: this._method, headers: this._headers }, null, body))
        }
      }
      setTimeout(tick, 40)
    }
    _finish(resp) {
      if (this._aborted || !resp) return
      this.status = resp.status
      this.statusText = String(resp.status)
      resp.text().then((text) => {
        this.readyState = 4
        this.responseText = text
        this.response = text
        this.responseURL = this._url ? this._url.href : ''
        this._emit('readystatechange')
        this._emit('load')
        this._emit('loadend')
      })
    }
  }

  window.XMLHttpRequest = function XMLHttpRequest() {
    return new FixtureXHR()
  }
  window.XMLHttpRequest.prototype = FixtureXHR.prototype
  window.XMLHttpRequest.UNSIGNED = NativeXHR.UNSIGNED
  window.XMLHttpRequest.LOADING = NativeXHR.LOADING
  window.XMLHttpRequest.DONE = NativeXHR.DONE

  // 图片与媒体预览：前端通过 <img src="/api/.../content"> 直接加载，浏览器原生加载不走 fetch。
  // 将 content 预览地址转换为内存 blob: URL，确保离线 HTML 预览中图片也能正常显示。
  const originalSetAttribute = Element.prototype.setAttribute
  function rewritePreviewSrc(element, value) {
    if (typeof value !== 'string') return value
    const url = parseRequestUrl(value)
    if (!isApiUrl(url) || !/\/content$/.test(url.pathname)) return value
    const parts = url.pathname.split('/')
    const dev = findDevice(decodeURIComponent(parts[3] || ''))
    if (!dev) return value
    const blobUrl = makeBlobUrl(dev, url.searchParams.get('path') || '')
    return blobUrl || value
  }

  Element.prototype.setAttribute = function patchedSetAttribute(name, value) {
    if (String(name).toLowerCase() === 'src' &&
        (this.tagName === 'IMG' || this.tagName === 'VIDEO' || this.tagName === 'AUDIO')) {
      const mapped = rewritePreviewSrc(this, value)
      if (mapped && typeof mapped.then === 'function') {
        const self = this
        mapped.then((blobUrl) => { if (blobUrl && self.isConnected !== false) originalSetAttribute.call(self, 'src', blobUrl) })
        return originalSetAttribute.call(this, name, 'data:image/gif;base64,R0lGODlhAQABAAAAACw=')
      }
      value = mapped
    }
    return originalSetAttribute.call(this, name, value)
  }

  for (const proto of [window.HTMLImageElement && window.HTMLImageElement.prototype, window.HTMLMediaElement && window.HTMLMediaElement.prototype]) {
    if (!proto) continue
    const desc = Object.getOwnPropertyDescriptor(proto, 'src')
    if (desc && desc.set && desc.get) {
      Object.defineProperty(proto, 'src', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set(value) {
          const mapped = rewritePreviewSrc(this, value)
          if (mapped && typeof mapped.then === 'function') {
            const self = this
            mapped.then((blobUrl) => { if (blobUrl) desc.set.call(self, blobUrl) })
            desc.set.call(this, 'data:audio/wav;base64,UklGRgAAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=')
            return
          }
          desc.set.call(this, mapped)
        }
      })
    }
  }

  // 下载拦截：阻止真实下载，给出友好提示。
  let lastNotice = ''
  function notify(message) {
    lastNotice = message
    try {
      const box = document.createElement('div')
      box.setAttribute('role', 'status')
      box.className = 'toast fixture-notice'
      box.textContent = message
      box.style.cssText = [
        'position:fixed', 'right:20px', 'bottom:20px', 'z-index:2147483647',
        'max-width:min(420px, calc(100vw - 40px))', 'padding:10px 16px', 'border-radius:8px',
        'background:#075c5a', 'color:#fff', 'font:14px/1.5 system-ui,sans-serif',
        'box-shadow:0 8px 24px rgba(0,0,0,.2)', 'cursor:pointer'
      ].join(';')
      box.addEventListener('click', () => box.remove())
      const attach = () => { document.body && document.body.appendChild(box) }
      if (document.body) attach()
      else document.addEventListener('DOMContentLoaded', attach, { once: true })
      setTimeout(() => { if (box.parentNode) box.remove() }, 4500)
    } catch { /* DOM 未就绪时仅记录文本 */ }
  }

  document.addEventListener('click', (event) => {
    const target = event.target && event.target.closest ? event.target.closest('a') : null
    if (!target) return
    const href = target.getAttribute('href') || ''
    const url = parseRequestUrl(href)
    if (isApiUrl(url) || target.hasAttribute('download')) {
      event.preventDefault()
      event.stopPropagation()
      notify('离线预览模式：不执行真实下载。文本或图片文件可点击「预览」直接查看。')
    }
  }, true)

  if (typeof window.open === 'function') {
    const originalOpen = window.open.bind(window)
    window.open = function safeWindowOpen(url) {
      const parsed = url ? parseRequestUrl(String(url)) : null
      if (parsed && (isApiUrl(parsed) || (parsed.origin !== location.origin && parsed.protocol !== 'about:'))) {
        notify('离线预览模式：不打开外部窗口或下载链接。')
        return null
      }
      return originalOpen.apply(null, arguments)
    }
  }

  window.isletFixture = {
    calls: apiCalls,
    get lastNotice() { return lastNotice },
    users: () => users.map((u) => ({ id: u.id, name: u.name, admin: u.admin, disabled: u.disabled })),
    devices: () => devices.map(deviceInfo),
    resetSession(userName = 'admin') {
      sessionUser = users.find((u) => u.name === userName && !u.disabled) || null
    },
    setOnline(id, online) {
      const dev = findDevice(id)
      if (dev) dev.online = !!online
    }
  }
})()
