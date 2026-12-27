// 浏览器批量下载 / 文件夹打包下载 / 暂停续传（中心网页与 Linux 网页端共用）。
// 无外部依赖、无外部网络请求、不使用 innerHTML 注入。
// 优先使用 File System Access 直接流式写入用户选定的目标文件；
// 普通 HTTP 内网无 picker 时使用会话内临时 IndexedDB 分块暂存（有界内存），完成后以原生 Blob 交给浏览器保存。
// 所有元数据与临时字节仅属于当前登录会话的本实例；dispose 立即中止任务、关闭句柄并删除临时库。

const CHUNK_SIZE = 1048576; // 服务端 read 单次上限 1 MiB
const PAGE_SIZE = 60; // children 每页 60
const MAX_ZIP_ENTRIES = 50000; // 单任务打包条目上限
const MEMORY_FALLBACK_LIMIT = 256 * 1024 * 1024; // IndexedDB 不可用时的硬内存上限
const MAX_CONCURRENT = 3;
const MAX_NETWORK_RETRIES = 8;
const OBJECT_URL_TTL = 60 * 1000;

const VALID_STATES = new Set(['queued', 'running', 'paused', 'done', 'failed', 'canceled', 'verifying', 'waiting']);

class FlowSignal extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind; // 'pause' | 'cancel' | 'stale'
  }
}

function failError(message, noRetry = false) {
  const err = new Error(String(message || '下载失败'));
  if (noRetry) err.noRetry = true;
  return err;
}

// 源内容变化 / 摘要缺失导致的完整性失败：绝不重试拼接、绝不降级、绝不发布。
function sourceVerifyFail(message) {
  const err = failError(message, true);
  err.sourceChanged = true;
  return err;
}

function normalizeDigest(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (!s) return null;
  return /^[0-9a-f]{64}$/.test(s) ? s : false; // false 表示存在但格式非法
}

function flowError(kind) {
  return new FlowSignal(kind);
}

function isFlow(err, kind) {
  return err instanceof FlowSignal && (!kind || err.kind === kind);
}

function randomToken(bytes = 8) {
  try {
    const a = new Uint8Array(bytes);
    crypto.getRandomValues(a);
    return Array.from(a, (x) => x.toString(16).padStart(2, '0')).join('');
  } catch {
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function rootLabelOf(entry) {
  const raw = String(entry.label || entry.name || entry.device || '设备').replace(/\s*\(本机\)\s*$/, '').trim();
  return raw || String(entry.device || '设备');
}

function normalizeRelPath(value, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw failError('文件路径无效', true);
  if (value.includes('\0') || value.includes('\\')) throw failError('文件路径包含非法字符', true);
  const trimmed = value.replace(/^\/+|\/+$/g, '');
  if (!trimmed) {
    if (allowEmpty) return '';
    throw failError('文件路径为空', true);
  }
  const parts = trimmed.split('/');
  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..') throw failError('文件路径包含非法目录穿越', true);
    if (/^[a-zA-Z]:$/.test(seg)) throw failError('文件路径包含非法盘符', true);
  }
  return parts.join('/');
}

function rawBase(path) {
  const p = String(path || '').replace(/\/+$/g, '');
  const idx = p.lastIndexOf('/');
  return idx < 0 ? p : p.slice(idx + 1);
}

const encoder = new TextEncoder();

function safeSegment(raw) {
  let s = String(raw ?? '')
    .replace(/\\/g, '_')
    .replace(/[\x00-\x1f\x7f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^ +/, '')
    .replace(/[. ]+$/g, '');
  if (!s || s === '.' || s === '..') s = '_';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(s)) s = '_' + s;
  const chars = Array.from(s);
  while (chars.length > 1 && encoder.encode(chars.join('')).length > 180) chars.pop();
  return chars.join('');
}

// 完整路径不覆盖去重：同名冲突时自动改为 "name (n).ext"，绝不覆盖已生成的条目。
function uniqueZipPath(desired, usedLower) {
  const lower = desired.toLowerCase();
  if (!usedLower.has(lower)) {
    usedLower.add(lower);
    return desired;
  }
  const slash = desired.lastIndexOf('/');
  const prefix = slash >= 0 ? desired.slice(0, slash + 1) : '';
  const base = slash >= 0 ? desired.slice(slash + 1) : desired;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  for (let n = 1; ; n++) {
    const cand = prefix + stem + ' (' + n + ')' + ext;
    const key = cand.toLowerCase();
    if (!usedLower.has(key)) {
      usedLower.add(key);
      return cand;
    }
  }
}

const MIME_MAP = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4',
  '.mov': 'video/quicktime', '.zip': 'application/zip', '.gz': 'application/gzip'
};

function mimeFor(name) {
  const m = /\.[a-z0-9]{1,8}$/i.exec(name);
  return (m && MIME_MAP[m[0].toLowerCase()]) || 'application/octet-stream';
}

// ---- 无压缩 ZIP (STORED) 编码：UTF-8 文件名 + data descriptor 单遍流式写入，支持 ZIP64 ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc, bytes) {
  let c = crc;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

function dosDateTime(value) {
  let t = Date.parse(String(value || ''));
  if (!Number.isFinite(t)) t = Date.now();
  const d = new Date(t);
  let year = d.getFullYear();
  if (year < 1980) year = 1980;
  if (year > 2107) year = 2107;
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

function put16(v, o, n) { v.setUint16(o, n, true); }
function put32(v, o, n) { v.setUint32(o, n >>> 0, true); }
function put64(v, o, n) {
  const hi = Math.floor(n / 4294967296);
  v.setUint32(o, n >>> 0, true);
  v.setUint32(o + 4, hi >>> 0, true);
}

const ZIP_FLAG = 0x0808; // bit3 data descriptor + bit11 UTF-8

function zipLocalHeader(item) {
  const nameBytes = encoder.encode(item.zipPath);
  const zip64 = item.size >= 0xffffffff;
  const extraLen = zip64 ? 20 : 0;
  const out = new Uint8Array(30 + nameBytes.length + extraLen);
  const v = new DataView(out.buffer);
  put32(v, 0, 0x04034b50);
  put16(v, 4, zip64 ? 45 : 20);
  put16(v, 6, ZIP_FLAG);
  put16(v, 8, 0);
  put16(v, 10, item.dosTime);
  put16(v, 12, item.dosDate);
  put32(v, 14, 0);
  put32(v, 18, zip64 ? 0xffffffff : 0);
  put32(v, 22, zip64 ? 0xffffffff : 0);
  put16(v, 26, nameBytes.length);
  put16(v, 28, extraLen);
  out.set(nameBytes, 30);
  if (zip64) {
    const o = 30 + nameBytes.length;
    put16(v, o, 1);
    put16(v, o + 2, 16);
    put64(v, o + 4, 0);
    put64(v, o + 12, 0);
  }
  return out;
}

function zipDataDescriptor(crc, size) {
  const zip64 = size >= 0xffffffff;
  const out = new Uint8Array(zip64 ? 24 : 16);
  const v = new DataView(out.buffer);
  put32(v, 0, 0x08074b50);
  put32(v, 4, crc >>> 0);
  if (zip64) {
    put64(v, 8, size);
    put64(v, 16, size);
  } else {
    put32(v, 8, size);
    put32(v, 12, size);
  }
  return out;
}

function zipCentralHeader(meta) {
  const nameBytes = encoder.encode(meta.zipPath);
  const needZip64Size = meta.size >= 0xffffffff;
  const needZip64Offset = meta.localOffset >= 0xffffffff;
  const zip64 = needZip64Size || needZip64Offset;
  const extraDataLen = (needZip64Size ? 16 : 0) + (needZip64Offset ? 8 : 0);
  const extraLen = zip64 ? 4 + extraDataLen : 0;
  const out = new Uint8Array(46 + nameBytes.length + extraLen);
  const v = new DataView(out.buffer);
  put32(v, 0, 0x02014b50);
  put16(v, 4, zip64 ? 45 : 20);
  put16(v, 6, zip64 ? 45 : 20);
  put16(v, 8, ZIP_FLAG);
  put16(v, 10, 0);
  put16(v, 12, meta.dosTime);
  put16(v, 14, meta.dosDate);
  put32(v, 16, meta.crc >>> 0);
  put32(v, 20, needZip64Size ? 0xffffffff : meta.size);
  put32(v, 24, needZip64Size ? 0xffffffff : meta.size);
  put16(v, 28, nameBytes.length);
  put16(v, 30, extraLen);
  put16(v, 32, 0);
  put16(v, 34, 0);
  put16(v, 36, 0);
  put32(v, 38, meta.isDir ? 0x10 : 0);
  put32(v, 42, needZip64Offset ? 0xffffffff : meta.localOffset);
  out.set(nameBytes, 46);
  if (zip64) {
    let o = 46 + nameBytes.length;
    put16(v, o, 1);
    put16(v, o + 2, extraDataLen);
    o += 4;
    if (needZip64Size) {
      put64(v, o, meta.size);
      put64(v, o + 8, meta.size);
      o += 16;
    }
    if (needZip64Offset) put64(v, o, meta.localOffset);
  }
  return out;
}

function zipEndRecords(entryCount, centralSize, centralOffset) {
  const zip64 = entryCount >= 0xffff || centralSize >= 0xffffffff || centralOffset >= 0xffffffff;
  if (!zip64) {
    const out = new Uint8Array(22);
    const v = new DataView(out.buffer);
    put32(v, 0, 0x06054b50);
    put16(v, 8, entryCount);
    put16(v, 10, entryCount);
    put32(v, 12, centralSize);
    put32(v, 16, centralOffset);
    return out;
  }
  const out = new Uint8Array(56 + 20 + 22);
  const v = new DataView(out.buffer);
  put32(v, 0, 0x06064b50);
  put64(v, 4, 44);
  put16(v, 12, 45);
  put16(v, 14, 45);
  put64(v, 24, entryCount);
  put64(v, 32, entryCount);
  put64(v, 40, centralSize);
  put64(v, 48, centralOffset);
  put32(v, 56, 0x07064b50);
  put64(v, 64, centralOffset + centralSize);
  put32(v, 72, 1);
  const e = 76;
  put32(v, e, 0x06054b50);
  put16(v, e + 8, Math.min(0xffff, entryCount));
  put16(v, e + 10, Math.min(0xffff, entryCount));
  put32(v, e + 12, Math.min(0xffffffff, centralSize));
  put32(v, e + 16, Math.min(0xffffffff, centralOffset));
  return out;
}

function concatBytes(list) {
  let len = 0;
  for (const b of list) len += b.byteLength;
  const out = new Uint8Array(len);
  let o = 0;
  for (const b of list) {
    out.set(b, o);
    o += b.byteLength;
  }
  return out;
}

function decodeBase64(b64) {
  if (typeof b64 !== 'string') throw failError('服务器返回的文件数据格式无效', true);
  const clean = b64.replace(/[\r\n\t ]/g, '');
  let bin;
  try {
    bin = atob(clean);
  } catch {
    throw failError('服务器返回的文件数据编码无效', true);
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function isNonRetryableMessage(msg) {
  return /无权限|权限不足|没有权限|未授权|未登录|请先登录|登录已失效|登录状态|未通过认证|鉴权|认证失败|禁止访问|离线|不存在|已删除|已移除|大小已变化|版本已变化|文件已变化|路径无效|非法|格式无效|编码无效|不完整|超过上限|超出.*上限|数量超过|盘符|穿越|unauthorized|forbidden|permission denied|access denied|\b401\b|\b403\b|\b404\b/i.test(msg);
}

function isAuthMessage(msg) {
  return /未授权|未登录|请先登录|登录已失效|登录状态|未通过认证|鉴权|认证失败|禁止访问|unauthorized|\b401\b/i.test(msg);
}

function isNetworkMessage(msg) {
  return /网络|断线|断开|连接失败|连接中断|连接重置|连接超时|请求超时|超时|network|fetch failed|failed to fetch|socket|timeout|econn|http 5\d\d|\b5\d\d\b|\b429\b/i.test(msg);
}

// 会话内临时分块存储：每个 createBrowserDownloads 实例独占一个临时库，dispose 时关闭并整库删除。
function createTempDb(dbName, getDisposed) {
  let dbRef = null;
  let opening = null;

  function open() {
    if (dbRef) return Promise.resolve(dbRef);
    if (opening) return opening;
    if (getDisposed()) return Promise.reject(new Error('下载会话已关闭'));
    if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB 不可用'));
    opening = new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(dbName, 1);
      } catch (err) {
        opening = null;
        reject(err);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks');
      };
      req.onsuccess = () => {
        const db = req.result;
        opening = null;
        if (getDisposed()) {
          try { db.close(); } catch { /* ignore */ }
          try { indexedDB.deleteDatabase(dbName); } catch { /* ignore */ }
          reject(new Error('下载会话已关闭'));
          return;
        }
        dbRef = db;
        db.onversionchange = () => {
          try { db.close(); } catch { /* ignore */ }
          if (dbRef === db) dbRef = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        opening = null;
        reject(req.error || new Error('临时下载存储打开失败'));
      };
      req.onblocked = () => {
        opening = null;
        reject(new Error('临时下载存储被占用'));
      };
    });
    return opening;
  }

  async function put(taskId, seq, bytes) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('chunks', 'readwrite');
      tx.objectStore('chunks').put(bytes, [taskId, seq]);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('临时存储写入失败'));
      tx.onabort = () => reject(tx.error || new Error('临时存储写入已中止'));
    });
  }

  async function get(taskId, seq) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('chunks', 'readonly');
      const req = tx.objectStore('chunks').get([taskId, seq]);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('临时存储读取失败'));
    });
  }

  async function clear(taskId) {
    let db;
    try {
      db = await open();
    } catch {
      return;
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction('chunks', 'readwrite');
        tx.objectStore('chunks').delete(
          IDBKeyRange.bound([taskId, 0], [taskId, Number.MAX_SAFE_INTEGER])
        );
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  function closeAndDelete() {
    if (dbRef) {
      try { dbRef.close(); } catch { /* ignore */ }
      dbRef = null;
    }
    if (typeof indexedDB !== 'undefined') {
      try { indexedDB.deleteDatabase(dbName); } catch { /* ignore */ }
    }
    if (opening) {
      opening.then((db) => {
        try { db.close(); } catch { /* ignore */ }
        try { indexedDB.deleteDatabase(dbName); } catch { /* ignore */ }
      }).catch(() => {});
    }
  }

  return { open, put, get, clear, closeAndDelete };
}

export function createBrowserDownloads({ call, notify, retryBaseMs } = {}) {
  const callApi = typeof call === 'function'
    ? call
    : async () => { throw failError('下载接口未配置', true); };
  const safeNotify = (msg, kind = 'info') => {
    if (typeof notify !== 'function' || !msg) return;
    try { notify(String(msg), kind); } catch { /* 宿主通知失败不影响下载 */ }
  };
  const retryBase = Number.isFinite(Number(retryBaseMs)) ? Math.max(20, Number(retryBaseMs)) : 600;

  const tasks = new Map();
  const order = [];
  const objectUrls = new Set();
  const revokeTimers = new Set();
  let idSeq = 0;
  let disposed = false;
  const dbName = 'islet-webdl-' + randomToken(10);
  const tempDb = createTempDb(dbName, () => disposed);

  function isCurrent(task, gen) {
    return !disposed && !task.canceled && task.generation === gen && tasks.get(task.id) === task;
  }

  function checkFlow(task, gen) {
    if (disposed || task.canceled || tasks.get(task.id) !== task) throw flowError('cancel');
    if (task.generation !== gen) throw flowError('stale');
    if (task.paused) throw flowError('pause');
  }

  function wakeTask(task) {
    for (const fn of Array.from(task.wake)) {
      try { fn(); } catch { /* ignore */ }
    }
    task.wake.clear();
  }

  function wakeableSleep(task, ms, gen) {
    return new Promise((resolve, reject) => {
      if (!isCurrent(task, gen)) { reject(flowError('cancel')); return; }
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        task.wake.delete(wake);
        if (typeof window !== 'undefined') window.removeEventListener('online', onOnline);
        if (err) reject(err); else resolve();
      };
      const wake = () => finish(null);
      const onOnline = () => finish(null);
      const timer = setTimeout(() => finish(null), ms);
      task.wake.add(wake);
      if (typeof window !== 'undefined') window.addEventListener('online', onOnline);
      if (task.paused || task.canceled || !isCurrent(task, gen)) wake();
    });
  }

  function recordProgress(task, addedBytes) {
    const now = Date.now();
    task.bytes += addedBytes;
    task.samples.push({ t: now, b: addedBytes });
    task.samples = task.samples.filter((s) => now - s.t <= 4000);
    let sum = 0;
    for (const s of task.samples) sum += s.b;
    const spanMs = now - task.samples[0].t;
    task.speed = spanMs >= 50 ? sum / (spanMs / 1000) : sum * 2;
  }

  function resetStreamCursor(task) {
    task.outPos = 0;
    task.bytes = 0;
    task.completed = 0;
    task.singleOffset = 0;
    task.zeroVerified = false;
    task.zipIndex = 0;
    task.zipStage = 'header';
    task.zipFileOffset = 0;
    task.zipCrc = 0xffffffff;
    task.zipCentralIdx = 0;
    task.central = [];
    task.centralStartOffset = null;
    task.endWritten = false;
    task.samples = [];
    task.speed = 0;
    task.idbSeq = 0;
    task.memParts = [];
    task.memBytes = 0;
    if (task.singleItem) {
      task.singleItem.chunks = [];
      task.singleItem.hasDigest = false;
      task.singleItem.verifiedCount = 0;
    }
    if (Array.isArray(task.zipItems)) {
      for (const it of task.zipItems) {
        if (!it) continue;
        delete it.zeroChecked;
        it.chunks = [];
        it.hasDigest = false;
        it.verifiedCount = 0;
      }
    }
  }

  // ---- Sink ----

  async function ensureWritable(task) {
    if (task.writable) return task.writable;
    if (!task.pickerHandle || typeof task.pickerHandle.createWritable !== 'function') {
      throw failError('保存文件句柄不可用', true);
    }
    // 每次成功开始/重试都创建全新临时写入流；只有最终 close() 成功才发布覆盖目标文件。
    // 不保留旧临时流（避免把旧断点片段与重试后字节混合），outPos 始终从 0 完整写入。
    const gen = task.generation;
    const stream = await task.pickerHandle.createWritable();
    // A native picker may finish opening after its owner was canceled or signed out.
    if (!isCurrent(task, gen)) {
      try { await stream.abort(); } catch { /* Never commit an orphaned stream. */ }
      throw flowError('stale');
    }
    task.writable = stream;
    task.writableCursor = 0;
    return task.writable;
  }

  async function openSink(task) {
    if (task.sinkMode) return;
    if (task.pickerHandle) {
      task.sinkMode = 'picker';
      await ensureWritable(task);
      return;
    }
    try {
      await tempDb.open();
      task.sinkMode = 'idb';
    } catch {
      task.sinkMode = 'memory';
    }
  }

  async function writeSink(task, data) {
    if (!data || data.byteLength === 0) return;
    if (task.sinkMode === 'picker') {
      const w = await ensureWritable(task);
      if (task.writableCursor !== task.outPos) {
        if (typeof w.truncate === 'function') await w.truncate(task.outPos);
        if (typeof w.seek === 'function') await w.seek(task.outPos);
        task.writableCursor = task.outPos;
      }
      await w.write(data);
      task.writableCursor = task.outPos + data.byteLength;
    } else if (task.sinkMode === 'idb') {
      await tempDb.put(task.id, task.idbSeq, data);
      task.idbSeq += 1;
    } else {
      if (task.memBytes + data.byteLength > MEMORY_FALLBACK_LIMIT) {
        throw failError('当前浏览器临时存储不可用，内容超过 256MB 内存缓存上限，请改用支持直接选择保存位置的浏览器下载', true);
      }
      task.memParts.push(data);
      task.memBytes += data.byteLength;
    }
    task.outPos += data.byteLength;
  }

  function triggerBrowserSave(blob, filename) {
    const doc = typeof document !== 'undefined' ? document : null;
    if (!doc || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      throw new Error('当前环境不支持浏览器文件保存');
    }
    const url = URL.createObjectURL(blob);
    objectUrls.add(url);
    const a = doc.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    (doc.body || doc.documentElement).appendChild(a);
    try {
      a.click();
    } finally {
      a.remove();
    }
    const timer = setTimeout(() => {
      revokeTimers.delete(timer);
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
      objectUrls.delete(url);
    }, OBJECT_URL_TTL);
    revokeTimers.add(timer);
  }

  async function readStagedBlob(task, gen) {
    const parts = [];
    if (task.sinkMode === 'idb') {
      for (let s = 0; s < task.idbSeq; s++) {
        const chunk = await tempDb.get(task.id, s);
        checkFlow(task, gen);
        if (!chunk) throw failError('临时存储中的分块已丢失，请重新下载');
        parts.push(new Blob([chunk]));
      }
    } else {
      for (const p of task.memParts) parts.push(new Blob([p]));
    }
    return new Blob(parts, { type: task.mime });
  }

  async function finalizeSink(task, gen) {
    if (task.sinkMode === 'picker') {
      const w = task.writable;
      task.writable = null;
      task.writableCursor = 0;
      if (!w) throw failError('保存流不存在，未完成文件写入，未发布覆盖原文件');
      task.committing = true;
      try {
        await w.close();
      } catch (err) {
        // close 失败绝不视为完成：尽力 abort 并抛出可重试错误；retry 将重建流完整重写
        try { await w.abort(); } catch { /* ignore */ }
        const detail = cleanText(err && err.message ? err.message : String(err || ''));
        throw failError('保存文件时关闭写入流失败' + (detail ? '：' + detail : '') + '，未完成发布');
      } finally {
        task.committing = false;
      }
      task.savedTriggered = true;
      return;
    }
    const blob = await readStagedBlob(task, gen);
    checkFlow(task, gen);
    if (blob.size !== task.outPos) throw failError('暂存数据长度不符，请重新下载');
    triggerBrowserSave(blob, task.name);
    task.savedTriggered = true;
    if (task.sinkMode === 'idb') await tempDb.clear(task.id);
    task.idbSeq = 0;
    task.memParts = [];
    task.memBytes = 0;
  }

  async function releaseTaskStorage(task, { reset = true } = {}) {
    const w = task.writable;
    task.writable = null;
    task.writableCursor = 0;
    if (w) {
      // 绝不 fallback 到 w.close()：abort 异常时 close 会把临时半成品提交覆盖原文件
      try { await w.abort(); } catch { /* ignore */ }
    }
    if (task.idbSeq > 0 || task.sinkMode === 'idb') {
      try { await tempDb.clear(task.id); } catch { /* ignore */ }
    }
    task.memParts = [];
    task.memBytes = 0;
    if (reset) resetStreamCursor(task);
  }

  function scheduleRelease(task, resetNow) {
    if (resetNow) {
      const w = task.writable;
      task.writable = null;
      task.writableCursor = 0;
      resetStreamCursor(task);
      task.cleanupChain = task.cleanupChain.then(async () => {
        if (w) {
          try { await w.abort(); } catch { /* ignore */ }
        }
        try { await tempDb.clear(task.id); } catch { /* ignore */ }
      });
    } else {
      task.cleanupChain = task.cleanupChain.then(() => releaseTaskStorage(task, { reset: false }));
    }
    return task.cleanupChain;
  }

  // ---- 目录展开（保留层级与空目录） ----

  function validateInputEntry(raw) {
    if (!raw || typeof raw !== 'object') throw failError('所选项目格式无效', true);
    const device = String(raw.device || '').trim();
    if (!device) throw failError('所选项目缺少设备标识', true);
    const dir = Boolean(raw.dir);
    const path = normalizeRelPath(String(raw.path ?? ''), { allowEmpty: true });
    if (!dir && !path) throw failError('文件路径为空，无法下载', true);
    const size = Number(raw.size || 0);
    if (!Number.isFinite(size) || size < 0 || Math.floor(size) !== size) throw failError('文件大小信息无效', true);
    if (raw.online === false) throw failError('设备离线，无法下载：' + rootLabelOf(raw), true);
    const base = dir
      ? (path ? safeSegment(rawBase(path)) : safeSegment(rootLabelOf(raw)))
      : safeSegment(rawBase(path));
    return {
      device, path, dir, size, base,
      modified: raw.modified || '',
      label: rootLabelOf(raw),
      online: raw.online !== false
    };
  }

  async function fetchChildren(task, dirPath, gen) {
    const out = [];
    let offset = 0;
    let revision = null; // 首页若返回 revision:string，后续分页原样回传以保持快照一致
    let totalExpected = null;
    for (;;) {
      checkFlow(task, gen);
      const pageOffset = offset;
      let res;
      try {
        res = await callRetryable(task, () => callApi({
          op: 'children', device: task.currentDevice, path: dirPath, offset,
          ...(revision !== null ? { revision } : {})
        }), gen, 'children');
      } catch (err) {
        if (isFlow(err)) throw err;
        const msg = cleanText(err && err.message || '无权限或目录不可用');
        throw failError('无法访问目录「' + (dirPath || rawBase(task.entries[0].path) || rootLabelOf(task.entries[0])) + '」：' + msg, true);
      }
      checkFlow(task, gen);
      if (res && typeof res.revision === 'string' && res.revision !== '') {
        if (revision !== null && res.revision !== revision) {
          throw failError('目录「' + (dirPath || '/') + '」在读取过程中发生变化（revision 不一致），请重试下载', true);
        }
        if (revision === null) revision = res.revision;
      }
      const items = res && Array.isArray(res.items) ? res.items : [];
      const total = res && res.total !== undefined && res.total !== null && Number.isFinite(Number(res.total))
        ? Number(res.total) : null;
      if (totalExpected !== null && total !== null && total !== totalExpected) {
        throw failError('目录「' + (dirPath || '/') + '」文件数量在读取过程中发生变化（total 不一致），请重试下载', true);
      }
      if (total !== null && totalExpected === null) totalExpected = total;
      for (const item of items) out.push(item);
      offset += items.length;
      if (items.length === 0) {
        if (total !== null && offset < total) {
          throw failError('目录「' + (dirPath || '/') + '」分页返回数量不足，已中止防止漏文件', true);
        }
        break;
      }
      if (total !== null && offset >= total) break;
      if (total === null) {
        if (items.length < PAGE_SIZE) break;
      }
      if (offset > MAX_ZIP_ENTRIES * 20) throw failError('目录条目数量异常，已停止遍历', true);
    }

    // 服务端提供 revision 时，末尾用 offset=0 + revision 再次校验目录快照未变化
    if (revision !== null) {
      checkFlow(task, gen);
      let verify;
      try {
        verify = await callRetryable(task, () => callApi({
          op: 'children', device: task.currentDevice, path: dirPath, offset: 0, revision
        }), gen, 'children');
      } catch (err) {
        if (isFlow(err)) throw err;
        throw failError('目录「' + (dirPath || '/') + '」一致性校验失败：' + cleanText(err && err.message || '请重试'), true);
      }
      checkFlow(task, gen);
      const vRev = verify && typeof verify.revision === 'string' && verify.revision !== '' ? verify.revision : null;
      if (vRev !== null && vRev !== revision) {
        throw failError('目录「' + (dirPath || '/') + '」末尾校验发现已发生变化，请重试下载', true);
      }
      const vTotal = verify && Number.isFinite(Number(verify.total)) ? Number(verify.total) : null;
      if (vTotal !== null && totalExpected !== null && vTotal !== totalExpected) {
        throw failError('目录「' + (dirPath || '/') + '」末尾校验文件总数不一致，请重试下载', true);
      }
    }
    return out;
  }

  async function expandEntries(task, gen) {
    const usedPaths = new Set();
    const items = [];
    const single = task.single;

    const pushDir = (zipDirPath) => {
      const clean = zipDirPath.replace(/\/+$/g, '');
      if (!clean) return clean;
      const unique = uniqueZipPath(clean, usedPaths);
      items.push({ zipPath: unique + '/', isDir: true, size: 0, dos: dosDateTime(null) });
      return unique;
    };

    const addFile = (desiredZipPath, meta) => {
      const zipPath = uniqueZipPath(desiredZipPath, usedPaths);
      items.push({
        zipPath,
        isDir: false,
        size: meta.size,
        source: { device: meta.device, path: meta.path, modified: meta.modified, size: meta.size },
        dos: dosDateTime(meta.modified)
      });
    };

    for (const entry of task.entries) {
      checkFlow(task, gen);
      task.currentDevice = entry.device;
      task.currentLabel = entry.label;
      if (single) {
        task.singleItem = {
          zipPath: entry.base, isDir: false, size: entry.size,
          source: { device: entry.device, path: entry.path, modified: entry.modified, size: entry.size },
          dos: dosDateTime(entry.modified)
        };
        continue;
      }
      if (!entry.dir) {
        addFile(entry.base, entry);
        continue;
      }
      const rootZip = pushDir(entry.base);
      if (!rootZip) continue;

      const walk = async (dirPathRel, zipDirPath) => {
        checkFlow(task, gen);
        const children = await fetchChildren(task, dirPathRel, gen);
        checkFlow(task, gen);
        for (const child of children) {
          checkFlow(task, gen);
          if (!child || typeof child.path !== 'string') throw failError('目录列表返回了无效条目', true);
          const cp = normalizeRelPath(child.path, { allowEmpty: false });
          const prefix = dirPathRel ? dirPathRel + '/' : '';
          if (!cp.startsWith(prefix) || cp === dirPathRel) {
            throw failError('目录列表返回了越界路径，已拒绝下载', true);
          }
          const rel = cp.slice(prefix.length);
          if (!rel) continue;
          const segs = rel.split('/').map((s) => safeSegment(s));
          const childZip = zipDirPath + '/' + segs.join('/');
          const childSize = Number(child.size || 0);
          if (!Number.isFinite(childSize) || childSize < 0 || Math.floor(childSize) !== childSize) {
            throw failError('目录内文件大小无效：' + cp, true);
          }
          if (child.online === false) throw failError('设备离线，无法下载：' + cp, true);
          if (child.dir) {
            const uniqueDir = pushDir(childZip);
            await walk(cp, uniqueDir);
          } else {
            addFile(childZip, {
              device: entry.device, path: cp, size: childSize, modified: child.modified || entry.modified
            });
          }
          if (items.length > MAX_ZIP_ENTRIES) {
            throw failError('单次打包文件与目录数量超过上限（' + MAX_ZIP_ENTRIES + '），请分批下载', true);
          }
        }
      };

      await walk(entry.path, rootZip);
    }

    items.sort((a, b) => (a.zipPath < b.zipPath ? -1 : a.zipPath > b.zipPath ? 1 : 0));
    const totalBytes = items.reduce((acc, it) => acc + (it.isDir ? 0 : it.size), 0);
    const fileCount = items.filter((it) => !it.isDir).length;
    return { items, totalBytes, fileCount };
  }

  // ---- 带断点保留的重试读取 ----

  async function callRetryable(task, fn, gen, mode = 'read') {
    let attempt = 0;
    let notifiedWait = false;
    for (;;) {
      checkFlow(task, gen);
      try {
        const res = await fn();
        if (!isCurrent(task, gen)) throw flowError('stale');
        if (task.paused) throw flowError('pause');
        if (task.state === 'waiting') task.state = task.paused ? 'paused' : 'running';
        task.retryAttempt = 0;
        return res;
      } catch (err) {
        if (isFlow(err)) throw err;
        if (!isCurrent(task, gen)) throw flowError('stale');
        if (task.paused) throw flowError('pause');
        const msg = cleanText(err && err.message ? err.message : String(err || '')) || '读取失败';
        if (err && err.sourceChanged) throw err;
        if (mode === 'verify' && ((err && err.noRetry) || isNonRetryableMessage(msg))) {
          throw sourceVerifyFail('源文件在完整性核对时发生变化或不可读（' + msg + '），已停止发布，请重新选择文件下载');
        }
        if (err && err.noRetry) throw failError(msg, true);
        if (isNonRetryableMessage(msg)) throw failError(msg, true);

        attempt += 1;
        task.retryAttempt = attempt;
        const networkErr = isNetworkMessage(msg);
        const maxRetries = mode === 'children'
          ? (networkErr ? 3 : 1)
          : (networkErr ? MAX_NETWORK_RETRIES : 2);
        const baseMs = networkErr ? retryBase : Math.min(400, retryBase);
        const delay = Math.min(5000, baseMs * Math.pow(2, attempt - 1));

        if (attempt > maxRetries) {
          if (mode === 'verify') {
            throw sourceVerifyFail('源摘要核对多次失败（已停止发布）：' + msg + '，请重新选择文件下载');
          }
          throw failError(
            (networkErr ? '连接多次中断仍未恢复（已保留断点，可手动重试）：' : '读取失败：') + msg,
            true
          );
        }
        if (!task.canceled && !disposed) {
          if (!task.paused) {
            task.state = 'waiting';
            task.speed = 0;
            task.message = '连接中断，正在从断点自动重试…';
            if (!notifiedWait && networkErr) {
              notifiedWait = true;
              safeNotify('「' + task.name + '」连接中断，正在保留已读断点自动重试');
            }
          }
          await wakeableSleep(task, delay, gen);
          // 唤醒后若处于暂停或取消，下一轮 checkFlow 立即响应
        }
      }
    }
  }

  async function readVerifiedChunk(task, item, offset, wantLen, gen) {
    const length = Math.max(1, Math.min(CHUNK_SIZE, Math.floor(wantLen)));
    const src = item.source || item;
    const res = await callRetryable(task, () => callApi({
      op: 'read',
      device: src.device,
      path: src.path,
      modified: src.modified,
      size: src.size,
      offset,
      length
    }), gen, 'read');
    checkFlow(task, gen);
    if (!res || typeof res !== 'object') throw failError('服务器读取响应无效', true);
    if (res.size !== undefined && res.size !== null && Number(res.size) !== Number(src.size)) {
      throw failError('文件大小已变化（期望 ' + src.size + '，实际 ' + res.size + '），请刷新索引后重试', true);
    }
    const bytes = decodeBase64(res.body);
    const expected = Math.min(length, Math.max(0, Number(src.size) - offset));
    if (bytes.byteLength !== expected) {
      throw failError('文件读取不完整（偏移 ' + offset + '，期望 ' + expected + ' 字节，收到 ' + bytes.byteLength + ' 字节）', true);
    }
    const digest = normalizeDigest(res.digest);
    if (digest === false) {
      throw sourceVerifyFail('源文件分块摘要格式无效，已中止下载，请重新选择文件');
    }
    // 已开始使用 digest 协议的文件（或本次会话已确认服务端支持 digest）中途不得降级为无摘要
    if (digest === null && item.hasDigest) {
      throw sourceVerifyFail('源文件分块摘要中途缺失，拒绝降级下载，请重新选择文件');
    }
    // 同一文件前半段无摘要、后半段突然出现摘要属于不一致协议行为，拒绝混用
    if (digest !== null && Array.isArray(item.chunks) && item.chunks.some((c) => !c.digest)) {
      throw sourceVerifyFail('源文件分块摘要返回不一致，已中止下载，请重新选择文件');
    }
    return { bytes, digest };
  }

  // 写完一个实际数据块后记录 {offset, length, digest}（仅记录用于完整性复核，不重复保存字节）
  function noteWrittenChunk(item, offset, bytes, digest) {
    if (!Array.isArray(item.chunks)) item.chunks = [];
    if (digest !== null) {
      item.hasDigest = true;
    }
    item.chunks.push({ offset, length: bytes.byteLength, digest });
  }

  // 多块文件在完成时（单文件 finalize 前 / ZIP 条目 descriptor 前）用 verify:true 依序复核源摘要。
  // 复核请求只取 {size,digest}，不计下载进度与速度；支持暂停后继续从 verifiedCount 接着核对。
  async function verifyFileChunks(task, item, gen) {
    if (!item.hasDigest || !Array.isArray(item.chunks) || item.chunks.length <= 1) return;
    const src = item.source || item;
    if (typeof item.verifiedCount !== 'number') item.verifiedCount = 0;
    task.speed = 0;
    if (!task.paused) task.state = 'verifying';
    task.message = '正在核对源文件分块一致性…';
    while (item.verifiedCount < item.chunks.length) {
      checkFlow(task, gen);
      const c = item.chunks[item.verifiedCount];
      if (!c || !c.digest) throw sourceVerifyFail('源文件分块缺少记录摘要，已中止，请重新选择文件');
      const res = await callRetryable(task, () => callApi({
        op: 'read',
        device: src.device,
        path: src.path,
        modified: src.modified,
        size: src.size,
        offset: c.offset,
        length: c.length,
        verify: true
      }), gen, 'verify');
      checkFlow(task, gen);
      if (!res || typeof res !== 'object') throw sourceVerifyFail('源摘要核对响应无效，已停止发布，请重新选择文件');
      if (res.size !== undefined && res.size !== null && Number(res.size) !== Number(src.size)) {
        throw sourceVerifyFail('源文件大小在下载过程中已变化，已停止发布，请重新选择文件');
      }
      const d = normalizeDigest(res.digest);
      if (!d || d !== c.digest) {
        throw sourceVerifyFail('源文件内容在下载过程中已变化或摘要不一致，已停止发布，请重新选择文件下载');
      }
      item.verifiedCount += 1; // 不调用 recordProgress，不改变 task.bytes / completed
    }
    task.message = '';
    if (!task.paused) task.state = 'running';
  }

  // ---- 单文件与 ZIP 流循环 ----

  async function runSingle(task, gen) {
    if (!task.paused) task.state = 'running';
    if (!task.singleItem) {
      const e = task.entries[0];
      task.singleItem = {
        zipPath: e.base, isDir: false, size: e.size,
        source: { device: e.device, path: e.path, modified: e.modified, size: e.size },
        dos: dosDateTime(e.modified)
      };
    }
    const item = task.singleItem;
    task.total = item.size;
    task.files = 1;
    if (item.size === 0) {
      if (!task.zeroVerified) {
        // 零字节文件同样验证版本、权限与存在性（length 合法范围 1..1048576）
        await readVerifiedChunk(task, item, 0, 1, gen);
        task.zeroVerified = true;
      }
      task.completed = 1;
      return;
    }
    while (task.singleOffset < item.size) {
      checkFlow(task, gen);
      const want = Math.min(CHUNK_SIZE, item.size - task.singleOffset);
      const { bytes, digest } = await readVerifiedChunk(task, item, task.singleOffset, want, gen);
      checkFlow(task, gen);
      await writeSink(task, bytes);
      if (!isCurrent(task, gen)) throw flowError('stale');
      noteWrittenChunk(item, task.singleOffset, bytes, digest);
      task.singleOffset += bytes.byteLength;
      recordProgress(task, bytes.byteLength);
      // completed 在完整性核对通过后才标记为 1
    }
    await verifyFileChunks(task, item, gen);
    task.completed = 1;
  }

  async function runZipStream(task, gen) {
    const list = task.zipItems;
    task.files = task.fileCount;
    while (task.zipIndex < list.length) {
      checkFlow(task, gen);
      const entry = list[task.zipIndex];
      if (task.zipStage === 'header') {
        if (!task.paused) task.state = 'running';
        entry.localOffset = task.outPos;
        await writeSink(task, zipLocalHeader(entry));
        if (!isCurrent(task, gen)) throw flowError('stale');
        task.zipFileOffset = 0;
        task.zipCrc = 0xffffffff;
        entry.chunks = [];
        entry.hasDigest = false;
        entry.verifiedCount = 0;
        task.zipStage = 'data';
        continue;
      }
      if (task.zipStage === 'data') {
        if (entry.isDir) {
          task.zipStage = 'descriptor';
          continue;
        }
        if (entry.size === 0 && !entry.zeroChecked) {
          await readVerifiedChunk(task, entry, 0, 1, gen);
          entry.zeroChecked = true;
        }
        while (task.zipFileOffset < entry.size) {
          checkFlow(task, gen);
          const want = Math.min(CHUNK_SIZE, entry.size - task.zipFileOffset);
          const { bytes, digest } = await readVerifiedChunk(task, entry, task.zipFileOffset, want, gen);
          checkFlow(task, gen);
          await writeSink(task, bytes);
          if (!isCurrent(task, gen)) throw flowError('stale');
              noteWrittenChunk(entry, task.zipFileOffset, bytes, digest);
          task.zipCrc = crc32Update(task.zipCrc, bytes);
          task.zipFileOffset += bytes.byteLength;
          recordProgress(task, bytes.byteLength);
          if (!task.paused) task.state = 'running';
        }
        // 必须在写 descriptor 之前核对完所有源分块摘要
        await verifyFileChunks(task, entry, gen);
        task.zipStage = 'descriptor';
        continue;
      }
      if (task.zipStage === 'descriptor') {
        const crc = (task.zipCrc ^ 0xffffffff) >>> 0;
        await writeSink(task, zipDataDescriptor(crc, entry.size));
        if (!isCurrent(task, gen)) throw flowError('stale');
        task.central.push({
          zipPath: entry.zipPath, isDir: entry.isDir, size: entry.size,
          crc, localOffset: entry.localOffset, dosTime: entry.dos.time, dosDate: entry.dos.date
        });
        task.zipIndex += 1;
        task.zipStage = 'header';
        task.completed = task.central.filter((m) => !m.isDir).length;
        continue;
      }
    }

    checkFlow(task, gen);
    if (!task.paused) task.state = 'verifying';
    if (task.centralStartOffset == null) task.centralStartOffset = task.outPos;
    while (task.zipCentralIdx < task.central.length) {
      checkFlow(task, gen);
      const batch = [];
      const end = Math.min(task.central.length, task.zipCentralIdx + 128);
      for (let i = task.zipCentralIdx; i < end; i++) batch.push(zipCentralHeader(task.central[i]));
      await writeSink(task, concatBytes(batch));
      if (!isCurrent(task, gen)) throw flowError('stale');
      task.zipCentralIdx = end;
    }
    if (!task.endWritten) {
      const centralOffset = task.centralStartOffset;
      const centralSize = task.outPos - centralOffset;
      await writeSink(task, zipEndRecords(task.central.length, centralSize, centralOffset));
      if (!isCurrent(task, gen)) throw flowError('stale');
      task.endWritten = true;
    }
  }

  async function runTask(task, gen) {
    try {
      await task.cleanupChain;
      checkFlow(task, gen);
      await openSink(task);
      checkFlow(task, gen);

      if (task.single && !task.singleItem) {
        const e = task.entries[0];
        task.singleItem = {
          zipPath: e.base, isDir: false, size: e.size,
          source: { device: e.device, path: e.path, modified: e.modified, size: e.size },
          dos: dosDateTime(e.modified)
        };
        task.total = e.size;
      }

      if (!task.single && task.zipItems === null) {
        task.state = 'verifying';
        task.message = '正在读取目录结构…';
        const expanded = await expandEntries(task, gen);
        checkFlow(task, gen);
        task.zipItems = expanded.items;
        task.fileCount = expanded.fileCount;
        task.total = expanded.totalBytes;
        task.completed = 0;
        task.message = '';
      }

      if (task.sinkMode === 'memory' && task.total > 128 * 1024 * 1024 && !task.warnedLarge) {
        task.warnedLarge = true;
        safeNotify('下载内容较大且临时存储受限，请保持页面打开直到浏览器开始保存');
      }

      if (task.single) await runSingle(task, gen);
      else await runZipStream(task, gen);

      checkFlow(task, gen);
      if (task.paused) throw flowError('pause');
      task.state = 'verifying';
      task.speed = 0;
      task.message = '正在保存文件…';
      await finalizeSink(task, gen);
      if (!isCurrent(task, gen)) return;
      task.bytes = task.total;
      task.completed = task.files;
      task.state = 'done';
      task.speed = 0;
      task.message = task.sinkMode === 'picker' ? '已保存到所选位置' : '已交给浏览器保存';
      safeNotify('「' + task.name + '」下载完成', 'success');
    } catch (err) {
      if (isFlow(err, 'stale')) return;
      if (disposed || task.canceled || isFlow(err, 'cancel') || tasks.get(task.id) !== task) {
        if (!disposed) {
          task.state = 'canceled';
          task.speed = 0;
          task.message = '已取消';
          scheduleRelease(task, true);
        }
        return;
      }
      if (task.paused || isFlow(err, 'pause')) {
        task.state = 'paused';
        task.speed = 0;
        task.message = '已暂停（已保留断点）';
        return;
      }
      const msg = cleanText(err && err.message ? err.message : String(err || '下载失败')) || '下载失败';
      task.state = 'failed';
      task.speed = 0;
      task.message = msg;
      task.completed = 0;
      task.samples = [];
      task.speed = 0;
      // 任何失败（读取错误、版本变化、摘要核对失败、close 失败等）一律 abort 未完成的写入流，
      // 绝不 close 发布半成品，并重置断点（pause/cancel/dispose 同样不 close）。
      scheduleRelease(task, true);
      if (err && err.sourceChanged) {
        // 源文件已变化 / 摘要核对失败：额外禁止后续 retry 盲目拼接旧断点
        task.sourceBroken = true;
      }
      safeNotify('「' + task.name + '」下载失败：' + msg);
    } finally {
      if (task.activeGen === gen) {
        task.active = false;
        task.runningLoop = false;
        pump();
      }
    }
  }

  function pump() {
    if (disposed) return;
    let activeCount = 0;
    for (const id of order) {
      const t = tasks.get(id);
      if (t && t.active && !['done', 'failed', 'canceled'].includes(t.state)) activeCount++;
    }
    for (const id of order) {
      if (activeCount >= MAX_CONCURRENT) break;
      const task = tasks.get(id);
      if (!task) continue;
      if (task.active || task.runningLoop || task.canceled || task.paused) continue;
      if (['done', 'failed', 'canceled'].includes(task.state)) continue;
      task.active = true;
      task.runningLoop = true;
      task.activeGen = task.generation;
      activeCount += 1;
      void runTask(task, task.generation);
    }
  }

  function resetForFreshRun(task) {
    resetStreamCursor(task);
    task.zipItems = null;
    task.singleItem = null;
    task.writableCursor = 0;
    task.message = '';
  }

  async function pickTarget(suggestedName, single) {
    if (typeof window === 'undefined' || typeof window.showSaveFilePicker !== 'function') return null;
    const ext = /\.[a-z0-9]{1,10}$/i.exec(suggestedName)?.[0] || (single ? '' : '.zip');
    const opts = { suggestedName };
    if (ext) {
      opts.types = [{
        description: single ? '文件' : 'ZIP 压缩包',
        accept: { [mimeFor(suggestedName)]: [ext] }
      }];
    }
    try {
      return await window.showSaveFilePicker(opts);
    } catch (err) {
      if (err && err.name === 'AbortError') return false; // 用户在系统保存对话框主动取消
      // 无用户手势 / 非安全上下文 / 跨域策略限制 -> 回退后台暂存 + Blob 保存
      return null;
    }
  }

  async function download(entries) {
    if (disposed) throw failError('下载会话已关闭，请重新登录后再试', true);
    if (!Array.isArray(entries) || entries.length === 0) throw failError('请先选择要下载的文件或文件夹', true);
    if (entries.length > 1000) throw failError('单次下载项目过多，请分批下载', true);

    const normalized = [];
    const seen = new Set();
    for (const raw of entries) {
      const e = validateInputEntry(raw);
      const key = e.device + '\0' + (e.dir ? 'd:' : 'f:') + e.path;
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push(e);
    }
    if (!normalized.length) throw failError('没有可下载的有效项目', true);

    const single = normalized.length === 1 && !normalized[0].dir;
    let name;
    if (single) {
      name = normalized[0].base;
    } else if (normalized.length === 1) {
      name = safeSegment(normalized[0].base.replace(/\.zip$/i, '')) + '.zip';
    } else {
      name = safeSegment(normalized[0].base.slice(0, 40)) + '-等' + normalized.length + '项.zip';
    }
    const firstPath = normalized[0].path ? '/' + normalized[0].path : '';
    const source = normalized.length === 1
      ? normalized[0].label + firstPath
      : normalized[0].label + firstPath + ' 等 ' + normalized.length + ' 项';

    let pickerHandle = null;
    const picked = await pickTarget(name, single);
    if (disposed) throw failError('下载会话已关闭，请重新登录后再试', true);
    if (picked === false) return null; // 用户在系统对话框取消
    pickerHandle = picked && typeof picked.createWritable === 'function' ? picked : null;
    if (pickerHandle && pickerHandle.name) name = safeSegment(pickerHandle.name);

    const id = 'bdl-' + Date.now().toString(36) + '-' + (++idSeq) + '-' + randomToken(3);
    const task = {
      id,
      name,
      source,
      target: name,
      mime: single ? mimeFor(name) : 'application/zip',
      state: 'queued',
      bytes: 0,
      total: estimateSize(normalized),
      speed: 0,
      message: '',
      created: new Date().toISOString(),
      files: single ? 1 : 0,
      completed: 0,
      entries: normalized,
      single,
      zipItems: null,
      singleItem: null,
      fileCount: single ? 1 : 0,
      singleOffset: 0,
      zeroVerified: false,
      zipIndex: 0,
      zipStage: 'header',
      zipFileOffset: 0,
      zipCrc: 0xffffffff,
      zipCentralIdx: 0,
      central: [],
      centralStartOffset: null,
      endWritten: false,
      outPos: 0,
      idbSeq: 0,
      memParts: [],
      memBytes: 0,
      samples: [],
      paused: false,
      canceled: false,
      generation: 1,
      activeGen: 0,
      active: false,
      runningLoop: false,
      cleanupChain: Promise.resolve(),
      wake: new Set(),
      pickerHandle,
      writable: null,
      writableCursor: 0,
      sinkMode: '',
      savedTriggered: false,
      retryAttempt: 0,
      warnedLarge: false,
      sourceBroken: false,
      currentDevice: normalized[0].device,
      currentLabel: normalized[0].label
    };
    tasks.set(id, task);
    order.push(id);
    pump();
    safeNotify('已开始下载「' + name + '」，可在传输页查看进度', 'info');
    return true;
  }

  function estimateSize(list) {
    let sum = 0;
    for (const e of list) if (!e.dir) sum += e.size;
    return sum;
  }

  function controlTask(task, action) {
    // Once close() starts the OS may already be replacing the file. Wait for
    // the real outcome rather than reporting that an irreversible save stopped.
    if (task.committing || task.savedTriggered && task.state !== 'done') {
      throw failError('正在完成保存，请稍候');
    }
    switch (action) {
      case 'pause': {
        if (['done', 'failed', 'canceled'].includes(task.state)) return { ok: true };
        task.paused = true;
        task.state = 'paused';
        task.speed = 0;
        task.message = '已暂停（已保留断点）';
        wakeTask(task);
        return { ok: true };
      }
      case 'resume': {
        if (!task.paused && task.state !== 'paused') return { ok: true };
        task.paused = false;
        task.message = '';
        task.state = 'queued';
        wakeTask(task);
        pump();
        return { ok: true };
      }
      case 'cancel': {
        if (task.state === 'done' || task.savedTriggered) return { ok: true }; // 已完成的不回退为已取消
        task.canceled = true;
        task.paused = false;
        task.generation += 1;
        task.speed = 0;
        task.state = 'canceled';
        task.message = '已取消';
        wakeTask(task);
        scheduleRelease(task, true);
        return { ok: true };
      }
      case 'retry': {
        if (task.state === 'done' || task.savedTriggered) return { ok: true }; // 不重复已完成任务
        if (!['failed', 'canceled'].includes(task.state)) return { ok: false };
        if (task.sourceBroken) {
          // 源变化/摘要缺失导致完整性失败：拒绝盲目重试拼接，保持已存在目标文件不被覆盖
          const msg = '源文件已变化或未通过完整性校验，不能续传旧断点，请重新选择文件下载';
          task.state = 'failed';
          task.message = msg;
          throw failError(msg, true);
        }
        task.paused = false;
        task.canceled = false;
        task.retryAttempt = 0;
        task.message = '正在重试…';
        task.generation += 1;
        wakeTask(task);

        // 失败/取消/close 失败后重试：旧流已全部 abort，必须从头重新建流、完整写入并复核摘要，
        // 只有最终 close() 成功（非 picker 则触发浏览器保存成功）后才标 done。
        scheduleRelease(task, true).then(() => {
          if (disposed || task.canceled) return;
          task.sinkMode = '';
          resetForFreshRun(task);
          task.state = 'queued';
          pump();
        });
        return { ok: true };
      }
      case 'dismiss': {
        task.canceled = true;
        task.paused = false;
        task.generation += 1;
        wakeTask(task);
        scheduleRelease(task, true);
        tasks.delete(task.id);
        const idx = order.indexOf(task.id);
        if (idx >= 0) order.splice(idx, 1);
        pump();
        return { ok: true };
      }
      default:
        throw failError('不支持的下载控制操作：' + String(action), true);
    }
  }

  async function local(req) {
    if (!req || typeof req !== 'object') throw failError('请求格式不正确', true);
    if (req.op === 'tasks') {
      if (disposed) return { tasks: [] };
      const list = [];
      for (const id of order) {
        const t = tasks.get(id);
        if (t) list.push(taskJson(t));
      }
      return { tasks: list };
    }
    if (req.op === 'control') {
      if (disposed) return { ok: false };
      const task = tasks.get(String(req.id || ''));
      if (!task) return { ok: false };
      return controlTask(task, String(req.action || ''));
    }
    throw failError('不支持的本机下载操作：' + String(req.op), true);
  }

  function taskJson(task) {
    return {
      id: task.id,
      name: task.name,
      source: task.source,
      target: task.target,
      state: VALID_STATES.has(task.state) ? task.state : 'running',
      bytes: Math.max(0, Math.floor(task.bytes || 0)),
      total: Math.max(0, Math.floor(task.total || 0)),
      speed: task.state === 'running' ? Math.max(0, Math.round(task.speed || 0)) : 0,
      message: String(task.message || ''),
      created: task.created,
      files: Math.max(0, task.files || 0),
      completed: Math.max(0, task.completed || 0)
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const timer of revokeTimers) clearTimeout(timer);
    revokeTimers.clear();
    for (const task of tasks.values()) {
      task.canceled = true;
      task.paused = false;
      task.generation += 1;
      wakeTask(task);
      const w = task.writable;
      task.writable = null;
      if (w) {
        try { const p = w.abort(); if (p && p.catch) p.catch(() => {}); } catch { /* ignore */ }
      }
      task.memParts = [];
      task.central = [];
      task.zipItems = null;
    }
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const url of objectUrls) {
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
      }
    }
    objectUrls.clear();
    tasks.clear();
    order.length = 0;
    tempDb.closeAndDelete();
  }

  return { download, local, dispose };
}
