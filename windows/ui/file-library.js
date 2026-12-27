// Adapter for the center index, the local task queue and Windows SFTP paths.
import {rpc, invoke, go} from './core.js';

export const BATCH_LIMIT = 100;

export function libraryCall(req) {
  return rpc('library', {Code: JSON.stringify(req)});
}

export async function localCall(req) {
  if (req?.op !== 'tasks' && req?.op !== 'control') throw new Error('不支持的本机任务操作。');
  const task = req.op === 'tasks' ? {op: 'tasks'} : {op: 'control', id: req.id, action: req.action};
  return rpc('localTasks', {Code: JSON.stringify(task)});
}

// The native picker is the sole source of a local destination. Keep the payload
// identical for live listings and index results, including whole Unix seconds.
export async function queueDownloads(items) {
  if (!items.length || items.length > BATCH_LIMIT) throw new Error(`每次可下载 1 至 ${BATCH_LIMIT} 项。`);
  return invoke('queue_downloads', {items});
}

function remotePath(entry) {
  if (entry.missing) throw new Error('文件已移动或删除，请刷新索引。');
  if (!entry.online) throw new Error('设备已离线，重新上线后才能打开或下载文件。');
  const {label, path} = entry;
  if (!label || /[/\\]/.test(label) || typeof path !== 'string'
      || [label, ...(path ? path.split('/') : [])].some(s => !s || s === '.' || s === '..' || /[\\\x00]/.test(s))) {
    throw new Error('设备路径不可用，请刷新索引。');
  }
  return path ? label + '/' + path : label;
}

function nativeItem(entry) {
  const path = remotePath(entry);
  const seconds = Math.floor(Date.parse(entry.modified) / 1000);
  return {
    path, dir: !!entry.dir, size: entry.dir ? 0 : entry.size,
    modified: Number.isFinite(seconds) ? seconds : 0
  };
}

export function libraryOptions(access, extras = {}) {
  const extra = extras && typeof extras === 'object' ? extras : {};
  return {
    call: libraryCall,
    local: typeof extra.local === 'function' ? extra.local : localCall,
    ...(typeof extra.send === 'function' ? {send: extra.send} : {}),
    download: entries => queueDownloads(entries.map(nativeItem)),
    open(entry) {
      const {path, dir, size, modified} = nativeItem(entry);
      if (dir) return go('files', {path});
      return access.preview({Name: path.split('/').pop(), Dir: false, Size: size, Modified: modified}, path);
    },
    reveal(entry) {
      const path = remotePath(entry);
      if (!entry.path) return go('files', {path});
      const parent = path.slice(0, path.lastIndexOf('/'));
      go('files', {path: parent, reveal: path.slice(parent.length + 1)});
    }
  };
}
