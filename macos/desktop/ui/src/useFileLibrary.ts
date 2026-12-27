import { useCallback, useEffect, useRef, useState } from 'react'
import { join, library, message, prettyName, queueDownloads, type Entry } from './bridge'
import type { LibraryEntry, LibraryStart } from './shared/library.js'
import { deliveryBridge } from './sendHost'

type Stars = { device: string; paths: string[]; canTransfer: boolean }
type Snapshot = { at: string; stars?: Stars; error?: string }

export function useFileLibrary(
  path: string,
  visible: boolean,
  selecting: boolean,
  show: (intent: LibraryStart) => void,
  notify: (text: string) => void,
) {
  const [label, ...parts] = path.split('/')
  const parent = parts.join('/')
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [saving, setSaving] = useState(false)
  const [copying, setCopying] = useState(false)
  const [sending, setSending] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [pinned, setPinned] = useState<boolean>()
  const [pending, setPending] = useState(new Set<string>())
  const active = useRef(0)
  const sequence = useRef(0)
  const lastVisit = useRef('')
  const current = visible && snapshot?.at === path ? snapshot : undefined
  const stars = current?.stars
  const refresh = useCallback(async () => {
    const id = ++sequence.current
    const generation = active.current
    try {
      const result = await library<Stars>({ op: 'stars', label })
      if (id === sequence.current && generation === active.current) setSnapshot({ at: path, stars: result })
      return result
    } catch (error) {
      if (id === sequence.current && generation === active.current)
        setSnapshot({ at: path, error: message(error) })
      return undefined
    }
  }, [path, label])

  // Fetch a single device's favorites, including permission, regardless of folder size.
  useEffect(() => {
    if (!visible || !path) return
    const generation = active.current
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      active.current = generation + 1
      window.removeEventListener('focus', refresh)
    }
  }, [path, visible, refresh])
  useEffect(() => {
    if (!visible || !path || !selecting) return
    void refresh()
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, 4000)
    return () => window.clearInterval(timer)
  }, [path, visible, selecting, refresh])
  useEffect(() => {
    if (!parent) {
      lastVisit.current = ''
      return
    }
    if (!visible || !stars || lastVisit.current === path) return
    lastVisit.current = path
    void library({ op: 'visit', device: stars.device, path: parent }).catch(() => {})
  }, [path, parent, visible, stars])

  // Native folder pin state. places uses device IDs and paths relative to the
  // device root (without the Explorer label prefix). Offline failures never
  // disturb folder browsing; deliveryBridge emits folio-places-changed on updates.
  useEffect(() => {
    if (!visible || !path || !stars?.device) {
      setPinned(undefined)
      return
    }
    let alive = true
    const sync = () => {
      deliveryBridge
        .places()
        .then((snapshot) => {
          if (alive)
            setPinned(snapshot.pins.some((p) => p.device === stars.device && p.path === parent))
        })
        .catch(() => {})
    }
    sync()
    window.addEventListener('folio-places-changed', sync)
    return () => {
      alive = false
      window.removeEventListener('folio-places-changed', sync)
    }
  }, [path, parent, visible, stars?.device])

  async function togglePin() {
    if (pinning) return
    const id = active.current
    setPinning(true)
    try {
      const source = stars ?? (await refresh())
      if (!source?.device) throw Error(current?.error || '暂时无法确认设备，请稍后重试。')
      if (id !== active.current) return
      const next = !pinned
      await deliveryBridge.pin({ device: source.device, path: parent }, next)
      if (id === active.current) setPinned(next)
    } catch (e) {
      if (id === active.current) notify(message(e))
    } finally {
      if (id === active.current) setPinning(false)
    }
  }

  function visit(row: Entry) {
    const id = active.current
    void (async () => {
      const source = stars ?? (await refresh())
      if (source && active.current === id)
        await library({ op: 'visit', device: source.device, path: join(parent, row.Name) })
    })().catch(() => {})
  }
  function starred(row: Entry) {
    return !!stars?.paths?.includes(join(parent, row.Name))
  }
  async function toggleStar(row: Entry) {
    const name = join(parent, row.Name)
    const id = active.current
    setPending((old) => new Set(old).add(name))
    try {
      const source = stars ?? (await refresh())
      if (id !== active.current) return
      if (!source) throw Error(current?.error || '暂时无法读取收藏，请稍后重试。')
      const enabled = !source.paths?.includes(name)
      await library({ op: 'star', device: source.device, path: name, enabled })
      if (id !== active.current) return
      sequence.current++
      setSnapshot((prev) => {
        const state = prev?.at === path && prev.stars?.device === source.device ? prev.stars : source
        const paths = new Set(state.paths)
        if (enabled) paths.add(name)
        else paths.delete(name)
        return { at: path, stars: { ...state, paths: [...paths] } }
      })
    } catch (e) {
      if (id === active.current) notify(message(e))
    } finally {
      setPending((old) => {
        const next = new Set(old)
        next.delete(name)
        return next
      })
    }
  }
  async function save(rows: Entry[]) {
    const id = active.current
    setSaving(true)
    try {
      const queued = await queueDownloads(
        rows.map((r) => ({
          path: join(path, r.Name),
          dir: r.Dir,
          size: r.Dir ? 0 : r.Size,
          modified: r.Modified,
        })),
      )
      if (queued && id === active.current) show({ tab: 'transfers' })
    } catch (e) {
      if (id === active.current) notify(message(e))
    } finally {
      setSaving(false)
    }
  }
  async function resolveSelection(rows: Entry[]) {
    // A read grant does not imply transfer permission. Recheck before opening a target picker.
    const { item, canTransfer } = await library<{ item: LibraryEntry; canTransfer: boolean }>({
      op: 'resolve',
      label,
      path: '',
    })
    if (!canTransfer) {
      sequence.current++
      if (stars) setSnapshot({ at: path, stars: { ...stars, canTransfer: false } })
      else void refresh()
      return undefined
    }
    if (!item.online || item.missing) throw Error('源设备离线或已停止共享，请刷新后重试。')
    if (stars && item.device !== stars.device) throw Error('设备已变更，请刷新后重新选择。')
    return rows.map((r) => ({
      device: item.device,
      name: item.name || prettyName(label),
      label,
      path: join(parent, r.Name),
      dir: r.Dir,
      size: r.Dir ? 0 : r.Size,
      modified: new Date(r.Modified * 1000).toISOString(),
      last: item.last,
      online: true,
      writable: false,
      starred: starred(r),
    }))
  }
  async function sendSelection(rows: Entry[]) {
    const id = active.current
    setSending(true)
    try {
      const selection = await resolveSelection(rows)
      if (selection && id === active.current) deliveryBridge.send({ entries: selection })
    } catch (e) {
      if (id === active.current) {
        notify(message(e))
        void refresh()
      }
    } finally {
      setSending(false)
    }
  }
  async function copy(rows: Entry[]) {
    const id = active.current
    setCopying(true)
    try {
      const selection = await resolveSelection(rows)
      if (selection && id === active.current) show({ tab: 'transfers', selection })
    } catch (e) {
      if (id === active.current) {
        notify(message(e))
        void refresh()
      }
    } finally {
      setCopying(false)
    }
  }
  return {
    visit,
    starred,
    toggleStar,
    save,
    copy,
    send: sendSelection,
    pinned,
    togglePin,
    pinning,
    saving,
    copying,
    sending,
    updating: (row: Entry) => pending.has(join(parent, row.Name)),
    canTransfer: stars?.canTransfer,
    error: current?.error,
  }
}
