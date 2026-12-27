import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, ArrowDownToLine, CircleAlert, X } from 'lucide-react'
import { bytes, message, rpc, save, standalone, type Download, type Entry } from './bridge'
import { Modal } from './Controls'

function duration(seconds: number) {
  if (seconds < 0) return ''
  if (seconds < 60) return seconds + ' 秒'
  if (seconds < 3600) return Math.ceil(seconds / 60) + ' 分钟'
  return Math.floor(seconds / 3600) + ' 小时 ' + Math.floor((seconds % 3600) / 60) + ' 分钟'
}
const labels = {
  connecting: '正在连接',
  working: '正在下载',
  saving: '正在保存',
  canceling: '正在取消',
  done: '已保存',
  canceled: '已取消',
  error: '下载失败',
}
export function useDownload(notify: (text: string) => void) {
  const [d, setD] = useState<Download | null>(null)
  const [ask, setAsk] = useState('')
  const [saving, setSaving] = useState(false)
  const [trouble, setTrouble] = useState(false)
  const sequence = useRef(0)
  const sync = useCallback(async () => {
    const req = ++sequence.current
    try {
      const next = await rpc<Download | null>('downloadStatus')
      if (req === sequence.current) {
        setD(next)
        setTrouble(false)
      }
    } catch {
      if (req === sequence.current) setTrouble(true)
    }
  }, [])
  const terminal = !!d && ['done', 'error', 'canceled'].includes(d.State)
  const active = saving || (!!d && !terminal)
  useEffect(() => {
    if (standalone) return
    let alive = true,
      timer = 0
    const poll = async () => {
      await sync()
      if (alive) timer = window.setTimeout(poll, active ? 450 : 2200)
    }
    void poll()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [sync, active])
  async function start(path: string, entry: Entry) {
    if (active) return
    setSaving(true)
    try {
      const id = await save(path, entry)
      if (id) await sync()
    } catch (e) {
      notify(message(e))
    } finally {
      setSaving(false)
    }
  }
  async function finish(cancel: boolean) {
    if (!d) return
    setAsk('')
    try {
      await rpc(cancel ? 'fileCancel' : 'fileDone', { Job: d.ID })
      await sync()
    } catch (e) {
      notify(message(e))
    }
  }
  if (!d) return { active, start, bar: null }
  const pct = d.State === 'done' ? 100 : d.Total ? Math.min(99, Math.floor((100 * d.Bytes) / d.Total)) : 0
  const transfer = d.State === 'working'
  const bar = (
    <aside className={'download ' + d.State} aria-label="下载进度">
      <div className="dl-icon">
        {d.State === 'done' ? <Check /> : d.State === 'error' ? <CircleAlert /> : <ArrowDownToLine />}
      </div>
      <div className="dl-info">
        <div className="line">
          <strong className="cut" title={d.Name}>
            {d.Name}
          </strong>
          <span>{trouble ? '暂时无法获取进度' : d.Stalled && transfer ? '等待网络' : labels[d.State]}</span>
        </div>
        {!terminal && (
          <div className="track">
            <i style={{ width: pct + '%' }} />
          </div>
        )}
        <div className="line small muted">
          <span>
            {d.Message ||
              (terminal ? bytes(d.Bytes) : pct + '% · ' + bytes(d.Bytes) + ' / ' + bytes(d.Total))}
          </span>
          {transfer && !trouble && (
            <span>
              {d.BytesPerSecond > 0 && !d.Stalled ? bytes(d.BytesPerSecond) + '/s' : '—'}
              {d.RemainingSeconds >= 0 && !d.Stalled ? ' · 剩余 ' + duration(d.RemainingSeconds) : ''}
            </span>
          )}
        </div>
      </div>
      <button
        className="icon"
        disabled={!terminal && ['saving', 'canceling'].includes(d.State)}
        aria-label={terminal ? '关闭下载提示' : '取消下载'}
        onClick={() => (terminal ? void finish(false) : setAsk(d.ID))}
      >
        <X />
      </button>
      {ask === d.ID && !terminal && (
        <Modal title="取消下载？" close={() => setAsk('')}>
          <p>「{d.Name}」未下载完的内容将被清除。</p>
          <footer>
            <button onClick={() => setAsk('')}>继续下载</button>
            <button className="danger" onClick={() => void finish(true)}>
              确认取消
            </button>
          </footer>
        </Modal>
      )}
    </aside>
  )
  return { active, start, bar }
}
