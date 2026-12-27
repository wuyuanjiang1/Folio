import { invoke } from '@tauri-apps/api/core'
import type { LibraryRequest, LibraryTab, LocalRequest } from './shared/library.js'

export interface Entry {
  Name: string
  Dir: boolean
  Size: number
  Modified: number
  Capacity: number
  Free: number
}
export type Volume = { Label: string; Path: string; Identity: string; Write: boolean }
export type Drive = Omit<Volume, 'Write'> & { Kind: string; Total: number; Free: number; System: boolean }
export interface Local {
  address: string
  paired: boolean
  writable: boolean
  deviceNumber?: string
  deliveryKey?: string
  status: 'paused' | 'online' | 'offline' | 'connecting' | 'failed'
  message: string
  shares: Volume[] | null
  disks: Drive[] | null
}
export type Page = 'files' | 'sharing' | 'general' | LibraryTab
export interface Target {
  section: Page
  folder?: string
}
export type MenuTarget = Omit<Target, 'section'> & { section: Page | 'send' }
export type Download = {
  ID: string
  Name: string
  State: 'connecting' | 'working' | 'saving' | 'canceling' | 'done' | 'error' | 'canceled'
  Message: string
  Bytes: number
  Total: number
  BytesPerSecond: number
  RemainingSeconds: number
  Stalled: boolean
}
interface Job {
  ID: string
  State: string
  Message: string
  Rows: Entry[] | null
  Count: number
  Mime: string
  Body: string
}
type Reply<T> = { data: T; error?: string }

export const standalone = location.hostname === '127.0.0.1' && /^#[0-9a-f]{64}$/.test(location.hash)
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
export async function rpc<T>(Op: string, fields: Record<string, unknown> = {}): Promise<T> {
  const payload = { ...fields, Op }
  const reply: Reply<T> = standalone
    ? await (
        await fetch('/api', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Link': location.hash.slice(1) },
          body: JSON.stringify(payload),
        })
      ).json()
    : await invoke<Reply<T>>('disk_sharing', { payload })
  if (reply.error) throw new Error(reply.error)
  return reply.data
}

export async function save(path: string, entry: Entry) {
  const reply = await invoke<Reply<string | null>>('save_device_file', {
    path,
    size: entry.Size,
    modified: entry.Modified,
  })
  if (reply.error) throw new Error(reply.error)
  return reply.data
}

export function library<T>(req: LibraryRequest) {
  return rpc<T>('library', { Code: JSON.stringify(req) })
}

export async function localTasks<T>(req: LocalRequest) {
  if (req.op !== 'tasks' && req.op !== 'control') throw Error('无效的本机任务操作。')
  const params = req.op === 'tasks' ? { op: req.op } : { op: req.op, id: req.id, action: req.action }
  return rpc<T>('localTasks', { Code: JSON.stringify(params) })
}

type QueueItem = { path: string; dir: boolean; size: number; modified: number }
export async function queueDownloads(items: QueueItem[]) {
  if (!items.length || items.length > 100) throw Error('一次可选择 1 至 100 项。')
  // Only the native directory picker can supply the local destination.
  return invoke<true | null>('queue_downloads', { items })
}

// A single request may return several 300-entry snapshots. Release read jobs
// even if a different folder was opened before the first reply arrived.
export async function read(path: string, signal: AbortSignal, entry?: Entry) {
  const id = entry
    ? await rpc<string>('filePreview', { Path: path, Size: entry.Size, Modified: entry.Modified })
    : await rpc<string>('fileList', { Path: path })
  const rows: Entry[] = []
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException('已取消', 'AbortError')
      const job = await rpc<Job>('filePoll', { Job: id, Offset: rows.length })
      if (signal.aborted) throw new DOMException('已取消', 'AbortError')
      if (job.State === 'error' || job.State === 'canceled') throw new Error(job.Message || '读取已取消')
      if (job.State === 'done') {
        rows.push(...(job.Rows || []))
        if (rows.length >= job.Count || !job.Count) return { rows, mime: job.Mime, body: job.Body }
        if (!job.Rows?.length) throw new Error('目录内容已变化，请刷新。')
      } else await new Promise((resolve) => setTimeout(resolve, 115))
    }
  } finally {
    await rpc('fileDone', { Job: id }).catch(() => {})
  }
}

export const join = (folder: string, name: string) => (folder ? folder + '/' + name : name)
export const prettyName = (s: string) => s.replace(/\s*\(本机\)$/, '')
export function bytes(n: number) {
  if (!Number.isFinite(n) || n < 0) return '—'
  const i = Math.min(5, Math.floor(Math.log(Math.max(1, n)) / Math.log(1024)))
  return Number((n / 1024 ** i).toFixed(i ? 1 : 0)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB', 'PB'][i]
}
export function used(total: number, free: number) {
  return total > 0 && free >= 0 && free <= total ? Math.round((100 * (total - free)) / total) : null
}
export function deviceKind(name: string) {
  if (/nas|存储|服务器|群晖|极空间|飞牛|server/i.test(name)) return 'nas'
  if (/book|mac|本机|笔记本|laptop/i.test(name)) return 'laptop'
  return 'screen'
}
export const statusLabel = {
  online: '正在共享',
  connecting: '正在连接',
  paused: '已暂停',
  offline: '正在重连',
  failed: '连接失败',
}
export function localStatus(state: Local) {
  if (state.status === 'failed' || state.status === 'connecting') return statusLabel[state.status]
  if (!state.paired) return '尚未配对'
  return state.shares?.length ? statusLabel[state.status] : '仅配对'
}
