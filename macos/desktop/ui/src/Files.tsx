import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import {
  Archive,
  ArrowDown,
  ArrowDownToLine,
  ArrowLeft,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Copy,
  File,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
  FolderOpen,
  Grid2X2,
  KeyRound,
  List,
  LockKeyhole,
  Pin,
  RefreshCw,
  Search,
  SearchX,
  Send,
  ShieldCheck,
  Star,
  X,
} from 'lucide-react'
import { bytes, join, message, prettyName, read, type Entry, type Local } from './bridge'
import { Capacity, Empty } from './Controls'
import { useFileLibrary } from './useFileLibrary'
import type { LibraryStart } from './shared/library.js'
import { Hardware } from './Art'
import { Dashboard } from './Workspace'
import type { useDownload } from './Download'
import { deliveryBridge } from './sendHost'

type Props = {
  state: Local
  visible: boolean
  path: string
  highlight: string
  showLibrary: (intent: LibraryStart) => void
  preview: (path: string, entry: Entry) => void
  go: (path: string) => void
  refresh: number
  canBack: boolean
  canForward: boolean
  move: (next: boolean) => void
  setDevices: (rows: Entry[]) => void
  pair: () => void
  notify: (text: string) => void
  download: ReturnType<typeof useDownload>
}
type Location = Entry & { device: string }
const sorted = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
function SymbolFile({ entry }: { entry: Entry }) {
  if (entry.Dir) return <Hardware kind={entry.Modified === 1 ? 'drive' : 'folder'} />
  const ext = entry.Name.split('.').pop()?.toLowerCase() || ''
  const [Icon, color] = /^(jpg|jpeg|png|webp|gif|heic|svg)$/.test(ext)
    ? [FileImage, '#14ac87']
    : /^(mp4|mov|avi|mkv)$/.test(ext)
      ? [FileVideo, '#855bea']
      : /^(flac|wav|mp3|m4a)$/.test(ext)
        ? [FileAudio, '#ea568b']
        : /^(7z|zip|tar|gz|rar)$/.test(ext)
          ? [Archive, '#e6a133']
          : /^(md|docx?|txt|csv|json|ts|js|log|pdf)$/.test(ext)
            ? [FileText, ext === 'pdf' ? '#ef605b' : '#508bfa']
            : [File, '#8996aa']
  return <Icon className="file-art" color={color} fill={color + '14'} strokeWidth={1.55} />
}
function date(n: number) {
  if (n <= 1) return '—'
  const d = new Date(n * 1000)
  return (
    d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }) +
    ' ' +
    d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
  )
}
export default function Files({
  state,
  path,
  highlight,
  showLibrary,
  preview,
  visible,
  go,
  refresh,
  move,
  canBack,
  canForward,
  setDevices,
  pair,
  notify,
  download,
}: Props) {
  const [list, setList] = useState<{ at: string; rows: Entry[]; problem?: string }>()
  const [places, setPlaces] = useState<Location[]>([])
  const [pending, setPending] = useState(false)
  const [omitted, setOmitted] = useState(0)
  const [filter, setFilter] = useState('')
  const [grid, setGrid] = useState(false)
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState<{ key: 'Name' | 'Size' | 'Modified'; asc: boolean }>({
    key: 'Name',
    asc: true,
  })
  const [selected, setSelected] = useState(new Set<string>())
  const [spotlight, setSpotlight] = useState('')
  const focusRow = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const root = path === ''
  const parts = path ? path.split('/') : []
  const paired = state.paired
  const data = list?.at === path ? list : undefined
  const actions = useFileLibrary(
    path,
    !!(paired && visible && data && !data.problem),
    selected.size > 0,
    showLibrary,
    notify,
  )
  const accessError = actions.error?.includes('客户端浏览') ? actions.error : ''
  useEffect(() => {
    if (!visible || !paired) return
    if (accessError) {
      setSelected(new Set())
      setDevices([])
    }
    if (!data?.problem?.includes('客户端浏览')) return
    const retry = () => go(path)
    window.addEventListener('focus', retry)
    return () => window.removeEventListener('focus', retry)
  }, [accessError, data?.problem, paired, visible, path, go, setDevices])
  useEffect(() => {
    if (!paired || !visible) return
    const ac = new AbortController()
    const { signal } = ac
    async function load() {
      setList(undefined)
      setSelected(new Set())
      setSpotlight('')
      setPlaces([])
      setOmitted(0)
      setPending(true)
      try {
        const { rows } = await read(path, signal)
        if (signal.aborted) return
        setList({ at: path, rows })
        if (highlight) {
          setFilter('')
          if (rows.some((r) => r.Name === highlight)) setSpotlight(highlight)
          else notify('此项目已移动或不再共享，请刷新索引。')
        }
        if (root) {
          const devices = rows.filter((r) => r.Dir)
          setDevices(devices)
          // Only display synthetic volume entries, never ordinary root files.
          // Keep the viewer pool free for foreground actions.
          for (const d of devices) {
            if (signal.aborted) break
            try {
              const sub = await read(d.Name, signal)
              if (!signal.aborted)
                setPlaces((last) =>
                  last.concat(
                    sub.rows.filter((r) => r.Dir && r.Modified === 1).map((r) => ({ ...r, device: d.Name })),
                  ),
                )
            } catch (e) {
              if (signal.aborted) break
              if (message(e).includes('客户端浏览')) throw e
              setOmitted((n) => n + 1)
            }
          }
        }
      } catch (e) {
        if (!signal.aborted) {
          setList({ at: path, rows: [], problem: message(e) })
          setDevices([])
          setPlaces([])
        }
      } finally {
        if (!signal.aborted) setPending(false)
      }
    }
    void load()
    return () => ac.abort()
  }, [path, root, paired, refresh, visible, setDevices, highlight, notify])
  useEffect(() => {
    setPage(0)
    setFilter('')
    scroller.current?.scrollTo(0, 0)
  }, [path])
  useLayoutEffect(() => {
    if (!spotlight || !focusRow.current) return
    focusRow.current.focus({ preventScroll: true })
    focusRow.current.scrollIntoView({ block: 'center' })
  }, [spotlight, data])
  const selectAll = useEffectEvent(() => setSelected(new Set(paged.map((r) => r.Name))))
  useEffect(() => {
    if (!visible) return
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
      if (path && !(e.target instanceof HTMLInputElement && e.target.type !== 'checkbox')) {
        if (e.metaKey && e.key === 'a') {
          e.preventDefault()
          selectAll()
        }
        if (e.key === 'Escape') setSelected(new Set())
      }
      if (e.metaKey && e.key === 'f') {
        e.preventDefault()
        search.current?.focus()
        search.current?.select()
      }
      if (e.metaKey && e.key === 'r') {
        e.preventDefault()
        go(path)
      }
      if (e.metaKey && e.key === 'ArrowUp' && path) {
        e.preventDefault()
        go(path.split('/').slice(0, -1).join('/'))
      }
      if (e.metaKey && e.key === '[' && canBack) {
        e.preventDefault()
        move(false)
      }
      if (e.metaKey && e.key === ']' && canForward) {
        e.preventDefault()
        move(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, go, path, move, canBack, canForward])
  function open(entry: Entry) {
    const name = join(path, entry.Name)
    if (entry.Dir) return go(name)
    actions.visit(entry)
    preview(name, entry)
  }
  function changeFilter(value: string) {
    setFilter(value)
    changePage(0)
  }
  function changePage(next: number) {
    setSpotlight('')
    setSelected(new Set())
    setPage(next)
    scroller.current?.scrollTo(0, 0)
  }
  function order(key: typeof sort.key) {
    setSort({ key, asc: key === sort.key ? !sort.asc : key === 'Name' })
    changePage(0)
  }
  const query = filter.trim().toLowerCase()
  const rows = (data?.rows || []).filter((e) => e.Name.toLowerCase().includes(query))
  const shared = places.filter((r) => (r.Name + ' ' + r.device).toLowerCase().includes(query))
  if (!root)
    rows.sort(
      (a, b) =>
        Number(b.Dir) - Number(a.Dir) ||
        (sort.asc ? 1 : -1) *
          (sort.key === 'Name' ? sorted.compare(a.Name, b.Name) : a[sort.key] - b[sort.key]),
    )
  const pageSize = 100
  const targetIndex = spotlight ? rows.findIndex((r) => r.Name === spotlight) : -1
  const pageIndex =
    targetIndex >= 0
      ? Math.floor(targetIndex / pageSize)
      : Math.min(page, Math.max(0, Math.ceil(rows.length / pageSize) - 1))
  const paged = rows.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)
  const chosen = accessError ? [] : paged.filter((row) => selected.has(row.Name))
  const selectPage = (
    <input
      className="file-check"
      type="checkbox"
      aria-label="全选本页"
      title="全选本页 ⌘A"
      ref={(el) => {
        if (el) el.indeterminate = chosen.length > 0 && chosen.length < paged.length
      }}
      checked={!!paged.length && chosen.length === paged.length}
      onChange={(event) => setSelected(new Set(event.target.checked ? paged.map((r) => r.Name) : []))}
    />
  )
  const showGrid = grid
  const view = setGrid
  const toggle = (
    <div className="view-switch">
      <button aria-label="网格视图" onClick={() => view(true)} aria-pressed={showGrid}>
        <Grid2X2 />
      </button>
      <button aria-label="列表视图" onClick={() => view(false)} aria-pressed={!showGrid}>
        <List />
      </button>
    </div>
  )
  function sortButton(key: typeof sort.key, label: string) {
    return (
      <button onClick={() => order(key)}>
        {label}
        {sort.key === key && (sort.asc ? <ArrowUp /> : <ArrowDown />)}
      </button>
    )
  }
  function body() {
    if (!paired)
      return (
        <Empty
          icon={<KeyRound />}
          title="连接到书匣"
          sub="使用中心网页生成的一次性配对码连接这台 Mac。仅配对不会共享本机文件。"
          action={
            <button className="primary" onClick={pair}>
              前往配对
            </button>
          }
        />
      )
    if (!data) return <Empty title={root ? '正在获取设备' : '正在读取目录'} />
    const problem = data.problem || accessError
    if (problem) {
      const denied = problem.includes('客户端浏览')
      return (
        <Empty
          icon={denied ? <LockKeyhole /> : <CircleAlert />}
          title={denied ? '等待浏览授权' : '无法读取此位置'}
          sub={problem + (denied && state.deviceNumber ? ' 本机编号 ' + state.deviceNumber : '')}
          action={
            <div className="actions">
              {!root && <button onClick={() => go('')}>所有设备</button>}
              <button className="primary" onClick={() => go(path)}>
                重新加载
              </button>
            </div>
          }
        />
      )
    }
    if (query && !rows.length && (!root || !shared.length))
      return (
        <Empty
          title="没有匹配的项目"
          icon={<SearchX />}
          sub={root ? '按回车可在所有设备中搜索文件。' : undefined}
          action={<button onClick={() => changeFilter('')}>清除搜索</button>}
        />
      )
    if (!rows.length && !query)
      return (
        <Empty
          title={root ? '暂无在线设备' : '这里还没有文件'}
          icon={<FolderOpen />}
          sub={root ? '检查设备是否在线并已开放共享。' : '文件夹为空，或设备尚未开放共享位置。'}
          action={<button onClick={() => go(path)}>刷新</button>}
        />
      )
    if (root)
      return (
        <Dashboard
          devices={data.rows}
          places={places}
          loading={pending}
          omitted={omitted}
          go={go}
          query={query}
        />
      )
    return (
      <>
        <div className="heading">
          <h1 className="cut" title={parts.at(-1)}>
            {prettyName(parts.at(-1)!)}
          </h1>
          <span className="count">{rows.length} 项</span>
          {grid && <label className="grid-select">{selectPage}全选本页</label>}
          {toggle}
        </div>
        <div className={grid ? 'file-grid' : 'file-list'}>
          {!grid && (
            <div className="file-row title">
              {selectPage}
              {sortButton('Name', '名称')}
              {sortButton('Modified', '修改时间')}
              {sortButton('Size', '大小')}
              <span />
            </div>
          )}
          {paged.map((r) => (
            <div
              key={r.Name}
              className={
                'file-row' +
                (selected.has(r.Name) ? ' chosen' : '') +
                (spotlight === r.Name ? ' located' : '')
              }
            >
              <input
                className="file-check"
                type="checkbox"
                aria-label={'选择 ' + r.Name}
                checked={selected.has(r.Name)}
                onChange={(e) => {
                  const next = new Set(selected)
                  if (e.target.checked) next.add(r.Name)
                  else next.delete(r.Name)
                  setSelected(next)
                }}
              />
              <button
                ref={spotlight === r.Name ? focusRow : null}
                className="file-label"
                onClick={() => open(r)}
                title={r.Name}
              >
                <SymbolFile entry={r} />
                <strong className="cut">{r.Name}</strong>
              </button>
              {!grid && (
                <span className="muted">
                  {r.Dir && r.Modified === 1 ? (
                    <Capacity total={r.Capacity} free={r.Free} label={false} />
                  ) : (
                    date(r.Modified)
                  )}
                </span>
              )}
              <span className="muted">
                {r.Dir ? (r.Capacity ? bytes(r.Free) + ' 可用' : grid ? '文件夹' : '—') : bytes(r.Size)}
              </span>
              <div className="row-actions">
                <button
                  className="icon star"
                  disabled={actions.updating(r)}
                  aria-label={(actions.starred(r) ? '取消收藏 ' : '收藏 ') + r.Name}
                  aria-pressed={actions.starred(r)}
                  title={actions.starred(r) ? '取消收藏' : '加入收藏'}
                  onClick={() => void actions.toggleStar(r)}
                >
                  <Star />
                </button>
                <button
                  className="icon save"
                  disabled={r.Dir ? actions.saving : download.active}
                  title={r.Dir ? '下载文件夹到本机' : download.active ? '已有下载正在进行' : '另存到本机'}
                  aria-label={(r.Dir ? '下载文件夹 ' : '另存为 ') + r.Name}
                  onClick={() =>
                    r.Dir ? void actions.save([r]) : void download.start(join(path, r.Name), r)
                  }
                >
                  <ArrowDownToLine />
                </button>
              </div>
            </div>
          ))}
        </div>
        {rows.length > pageSize && (
          <div className="pager">
            <button disabled={!pageIndex} onClick={() => changePage(pageIndex - 1)}>
              上一页
            </button>
            {pageIndex + 1} / {Math.ceil(rows.length / pageSize)}{' '}
            <button
              disabled={(pageIndex + 1) * pageSize >= rows.length}
              onClick={() => changePage(pageIndex + 1)}
            >
              下一页
            </button>
          </div>
        )}
      </>
    )
  }
  return (
    <>
      <header className="toolbar" data-tauri-drag-region>
        <div className="history">
          <button className="icon" disabled={!canBack} aria-label="后退" onClick={() => move(false)}>
            <ChevronLeft />
          </button>
          <button className="icon" disabled={!canForward} aria-label="前进" onClick={() => move(true)}>
            <ChevronRight />
          </button>
        </div>
        <div className="crumbs" data-tauri-drag-region>
          <button className="home" onClick={() => go('')} title="设备文件">
            设备文件
          </button>
          {parts.map((p, i) => (
            <span key={i} className={i < parts.length - 2 ? 'earlier' : ''}>
              <ChevronRight />
              <button className="cut" title={p} onClick={() => go(parts.slice(0, i + 1).join('/'))}>
                {prettyName(p)}
              </button>
            </span>
          ))}
        </div>
        <label className="search">
          <Search />
          <input
            ref={search}
            value={filter}
            placeholder={root ? '搜索设备或位置' : '搜索此文件夹'}
            title={root ? '输入筛选设备或位置，按回车全局搜索' : '搜索此文件夹'}
            onChange={(e) => changeFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Escape') changeFilter('')
              if (root && e.key === 'Enter') {
                e.preventDefault()
                showLibrary({ tab: 'search', query: filter.trim() })
              }
            }}
          />
          {filter ? (
            <>
              {root && (
                <button
                  className="text global-submit"
                  title="全局搜索 ↵"
                  aria-label="在所有设备中搜索"
                  onClick={() => showLibrary({ tab: 'search', query: filter.trim() })}
                >
                  全局 ↵
                </button>
              )}
              <button className="icon" aria-label="清除" onClick={() => changeFilter('')}>
                <X />
              </button>
            </>
          ) : (
            <kbd>⌘ F</kbd>
          )}
        </label>
        {!root && paired && !accessError && data && !data.problem && (
          <button
            type="button"
            className={'icon pin-place-btn' + (actions.pinned ? ' pinned' : '')}
            aria-label={actions.pinned ? '取消常用位置' : '固定到常用位置'}
            aria-pressed={actions.pinned === true}
            disabled={actions.pinning || actions.pinned === undefined}
            title={actions.pinned ? '从常用位置取消固定' : '固定到侧栏常用位置'}
            onClick={() => void actions.togglePin()}
          >
            <Pin />
          </button>
        )}
        <button className="icon" aria-label="刷新" title="刷新 ⌘R" onClick={() => go(path)}>
          <RefreshCw className={pending ? 'spin' : ''} />
        </button>
        {paired && (
          <button
            type="button"
            className="send-files-btn"
            aria-label="发送文件"
            title="发送本机文件或文件夹到其他设备"
            onClick={() => deliveryBridge.send()}
          >
            <Send />
            <span>发送文件</span>
          </button>
        )}
      </header>
      <div className="scroll" ref={scroller}>
        {!root && (
          <button className="up text" onClick={() => go(parts.slice(0, -1).join('/'))}>
            <ArrowLeft />
            上一级
          </button>
        )}
        {body()}
      </div>
      {!!chosen.length && (
        <div className="file-selection">
          <div className="line">
            <span aria-live="polite">已选 {chosen.length} 项</span>
            <button
              className="icon"
              title="取消选择 Esc"
              aria-label="取消选择"
              onClick={() => setSelected(new Set())}
            >
              <X />
            </button>
            <button
              className="save-selection"
              disabled={actions.saving}
              onClick={() => void actions.save(chosen)}
            >
              <ArrowDownToLine />
              保存到本机
            </button>
            <button
              disabled={!actions.canTransfer || actions.copying}
              onClick={() => void actions.copy(chosen)}
            >
              <Copy />
              跨设备复制
            </button>
            <button
              className="send-selection"
              disabled={!actions.canTransfer || actions.sending}
              title="将已选项目发送到其他设备，离线时自动排队"
              onClick={() => void actions.send(chosen)}
            >
              <Send />
              发送到…
            </button>
          </div>
          {(actions.error || actions.canTransfer === false) && (
            <small role="status">
              {actions.error || '请在中心网页为这台 Mac 单独开启「跨设备复制」授权。'}
            </small>
          )}
        </div>
      )}
      {paired && (
        <div className="status-bar">
          <ShieldCheck />
          只读浏览{actions.canTransfer ? ' · 已授权跨设备复制' : ''}
          <span>本机编号 {state.deviceNumber}</span>
        </div>
      )}
    </>
  )
}
