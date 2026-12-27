import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  CircleAlert,
  Clock3,
  FolderClosed,
  HardDrive,
  ArrowDownUp,
  Laptop,
  Monitor,
  Search,
  Server,
  Settings,
  Star,
  X,
  WifiOff,
} from 'lucide-react'
import {
  localStatus,
  localTasks,
  prettyName,
  rpc,
  standalone,
  deviceKind,
  type Local,
  type Target,
  type MenuTarget,
  type Entry,
  type Page,
} from './bridge'
import { Empty } from './Controls'
import { useDownload } from './Download'
import { usePreview } from './Preview'
import Library from './Library'
import type { LibraryStart, LibraryTab } from './shared/library.js'
import Files from './Files'
import { Mark, SwitchLook } from './Workspace'
import Sharing from './Sharing'
import Preferences from './Preferences'
import {
  acquireDelivery,
  deliveryBridge,
  forgetDestinations,
  releaseDelivery,
  setDeliveryHandlers,
} from './sendHost'
import type { Place } from './shared/delivery.js'

const libraryNames = { search: '全局搜索', saved: '我的收藏', recent: '最近访问', transfers: '传输中心' }
const names = { files: '设备文件', ...libraryNames, sharing: '磁盘共享', general: '设置' }
const isLibrary = (page: Page): page is LibraryTab => Object.hasOwn(libraryNames, page)
const isPageSection = (value: string): value is Page => Object.hasOwn(names, value)

// Dedupe a cold-start menu target re-read after the settings-target event fires.
function readMenuTarget(): Promise<MenuTarget | null> {
  const value = invoke<MenuTarget | null>('take_settings_target').catch(() => null)
  return Promise.race([
    value,
    new Promise<MenuTarget | null>((resolve) => setTimeout(() => resolve(null), 1200)),
  ])
}

export default function App() {
  const identity = useRef('')
  const [local, setLocal] = useState<Local>()
  const [issue, setIssue] = useState(false)
  const [page, setPage] = useState<Page>(standalone ? 'sharing' : 'files')
  const [start, setStart] = useState<LibraryStart>({ tab: 'search' })
  const [highlight, setHighlight] = useState('')
  const [queueActive, setQueueActive] = useState(false)
  const [target, setTarget] = useState<Target>()
  const [devices, setDevices] = useState<Entry[]>([])
  const [route, setRoute] = useState({ path: '', back: [] as string[], forward: [] as string[] })
  const [toast, setToast] = useState('')
  const expires = useRef(0)
  const [refresh, setRefresh] = useState(0)
  const version = useRef(0)
  const notify = useCallback((text: string) => {
    setToast(text)
    clearTimeout(expires.current)
    expires.current = window.setTimeout(() => setToast(''), 4800)
  }, [])
  const download = useDownload(notify)
  const { open: preview, close: closePreview, modal } = usePreview(notify, download)
  const showLibrary = useCallback((intent: LibraryStart) => {
    setStart(intent)
    setPage(intent.tab)
  }, [])
  const pairedRef = useRef<boolean | undefined>(undefined)
  const pendingMenuSend = useRef(false)
  const promptPairBeforeSend = useCallback(() => {
    notify('请先完成配对，再发送文件。')
    setPage('sharing')
  }, [notify])
  const onSent = useCallback(() => {
    showLibrary({ tab: 'transfers' })
  }, [showLibrary])
  // Common places and notice clicks open the shared library folder view (search
  // tab) and keep the latest online/offline and Explorer label info.
  const openFolder = useCallback(
    (folder: Omit<Place, 'dir'> & { dir?: boolean }) => {
      showLibrary({
        tab: 'search',
        folder: {
          device: folder.device,
          path: folder.path,
          label: folder.label || folder.name || folder.device,
          online: folder.online,
        },
      })
    },
    [showLibrary],
  )
  useEffect(() => {
    setDeliveryHandlers({ notify, onSent, onFolder: openFolder })
  }, [notify, onSent, openFolder])
  // One delivery instance per pairing identity. Never depend on the whole `local`
  // object: routine state polls must not dispose in-flight uploads.
  const paired = !!local?.paired
  // Mac desktops pass the 64-hex deliveryKey as pairingKey (contract 2/host.md).
  // Until the local bridge reports deliveryKey, no persistent identity exists.
  const deliveryKey = paired ? local?.deliveryKey : ''
  const pairingKey = deliveryKey && /^[a-f0-9]{64}$/i.test(deliveryKey) ? deliveryKey.toLowerCase() : ''
  // Pairing changes run inside one effect lifetime:
  // - unpair disposes any active instance with { forget: true } (erases persisted journal/tickets).
  // - switching directly A -> B lets acquireDelivery(B) dispose A with { forget: true }.
  // - real App unmount or pagehide uses forget=false so in-flight work resumes next launch.
  const quickHost = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // An unresolved startup status must not erase the saved offline targets.
    if (!pairingKey || standalone) {
      releaseDelivery({ forget: local?.paired === false })
      return
    }
    const instance = acquireDelivery(pairingKey)
    const host = quickHost.current
    const unmount = host ? instance.mountQuick(host) : undefined
    return () => {
      unmount?.()
    }
  }, [pairingKey, local?.paired])
  useLayoutEffect(
    () => () => {
      releaseDelivery()
    },
    [],
  )
  useEffect(() => {
    pairedRef.current = local?.paired
    if (local === undefined || !pendingMenuSend.current) return
    // Deliver a cold-start menu event once the pairing's bridge is mounted.
    const deferred = window.setTimeout(() => {
      if (!pendingMenuSend.current) return
      pendingMenuSend.current = false
      if (paired) void deliveryBridge.fromMenu()
      else promptPairBeforeSend()
    }, 0)
    return () => window.clearTimeout(deferred)
  }, [local, paired, promptPairBeforeSend])
  useEffect(closePreview, [page, closePreview])
  const load = useCallback(
    async (scan = false) => {
      const seq = ++version.current
      try {
        const result = await rpc<Local>('state', scan ? { Code: 'refresh' } : {})
        if (seq === version.current) {
          if (!result.paired) forgetDestinations()
          const key = JSON.stringify([result.paired, result.address, result.deviceNumber, result.deliveryKey])
          const changed = key !== identity.current
          if (changed) {
            identity.current = key
            setDevices([])
            setHighlight('')
            setStart({ tab: 'search' })
            setPage((current) => (isLibrary(current) ? 'files' : current))
            setQueueActive(false)
            closePreview()
            setRoute({ path: '', back: [], forward: [] })
          }
          setLocal((prev) => ({
            ...result,
            disks: scan ? result.disks || [] : changed ? null : prev?.disks || null,
          }))
          setIssue(false)
        }
        return result
      } catch {
        if (seq === version.current) setIssue(true)
        return undefined
      }
    },
    [closePreview],
  )
  useEffect(() => {
    if (standalone || !paired || (page !== 'sharing' && page !== 'general')) return
    let active = true,
      timer = 0
    async function checkQueue() {
      try {
        const { tasks } = await localTasks<{ tasks: { state: string }[] | null }>({ op: 'tasks' })
        if (active)
          setQueueActive(
            !!tasks?.some((t) => ['queued', 'running', 'paused', 'waiting', 'verifying'].includes(t.state)),
          )
      } catch {
        // The original single-file download guard still applies if the queue is unavailable.
      }
      if (active) timer = window.setTimeout(checkQueue, 3000)
    }
    void checkQueue()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [page, paired, local?.address, local?.deviceNumber])
  useEffect(() => {
    let alive = true,
      timer = 0,
      needScan = page === 'sharing'
    // Poll in-memory state every 3s. Only the first entry into the sharing page
    // (once visible) enumerates disks; manual refresh and share apply/pause/pair
    // actions already call load(true) in Sharing.
    const poll = async () => {
      const scan = needScan && !document.hidden
      if (scan) needScan = false
      await load(scan)
      if (alive) timer = window.setTimeout(poll, 3000)
    }
    void poll()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [page, load])
  useEffect(() => {
    if (standalone) return
    let menuSendInFlight = false
    const openDelivery = () => {
      if (pairedRef.current === undefined) pendingMenuSend.current = true
      else if (!pairedRef.current) promptPairBeforeSend()
      else if (!menuSendInFlight) {
        menuSendInFlight = true
        void deliveryBridge
          .fromMenu()
          .catch(() => {})
          .finally(() => {
            menuSendInFlight = false
          })
      }
    }
    const take = async () => {
      const t = await readMenuTarget()
      if (!t || typeof t.section !== 'string') return
      if (t.section === 'send') {
        openDelivery()
        return
      }
      if (isPageSection(t.section)) {
        if (isLibrary(t.section)) showLibrary({ tab: t.section })
        else setPage(t.section)
        if (t.folder) setTarget({ section: t.section, folder: t.folder })
      }
    }
    const unsub = listen('settings-target', () => void take())
    void unsub.then(take).catch(() => notify('菜单栏连接暂时不可用。'))
    return () => {
      void unsub.then((cleanup) => cleanup()).catch(() => {})
    }
  }, [notify, promptPairBeforeSend, showLibrary])
  const open = useCallback((path: string, focus = '') => {
    setHighlight(focus)
    setPage('files')
    setRoute((old) =>
      old.path === path ? old : { path, back: [...old.back.slice(-49), old.path], forward: [] },
    )
    setRefresh((n) => n + 1)
  }, [])
  function move(forward: boolean) {
    setHighlight('')
    setRoute(({ path, back, forward: next }) =>
      forward
        ? { path: next.at(-1) ?? path, back: [...back, path], forward: next.slice(0, -1) }
        : { path: back.at(-1) ?? path, back: back.slice(0, -1), forward: [...next, path] },
    )
  }
  const select = (next: Page) => {
    if (isLibrary(next)) showLibrary({ tab: next })
    else if (next === 'files' && page === 'files') open('')
    else setPage(next)
  }
  const nav = (p: Page, icon: React.ReactNode) => (
    <button aria-current={page === p ? 'page' : undefined} onClick={() => select(p)}>
      {icon}
      <span>{names[p]}</span>
    </button>
  )
  const branding = (
    <div className="brand" data-tauri-drag-region>
      <Mark />
      <b>Folio</b>
      <span>书匣</span>
    </div>
  )
  return (
    <div className="shell">
      <nav className="sidebar" aria-label="主导航" data-tauri-drag-region>
        <div data-tauri-drag-region className="drag" />
        {branding}
        <div className="nav-pages">
          {!standalone && nav('files', <FolderClosed />)}
          {!standalone && nav('search', <Search />)}
          {!standalone && nav('saved', <Star />)}
          {!standalone && nav('recent', <Clock3 />)}
          {!standalone && nav('transfers', <ArrowDownUp />)}
          {nav('sharing', <HardDrive />)}
          {!standalone && nav('general', <Settings />)}
        </div>
        {pairingKey && !standalone && <div ref={quickHost} className="quick-sidebar-host" />}
        {paired && !issue && devices.length > 0 && (
          <div className="device-nav">
            <div className="side-label">
              在线设备<span>{devices.length}</span>
            </div>
            {devices.map((d) => {
              const Icon = { nas: Server, laptop: Laptop, screen: Monitor }[deviceKind(d.Name)]
              return (
                <button
                  key={d.Name}
                  title={d.Name}
                  className={page === 'files' && route.path.split('/')[0] === d.Name ? 'current-device' : ''}
                  onClick={() => open(d.Name)}
                >
                  <Icon />
                  <span className="cut">{prettyName(d.Name)}</span>
                  <i className="dot" />
                </button>
              )
            })}
          </div>
        )}
        <div data-tauri-drag-region className="side-space" />
        <SwitchLook />
        <div className="side-tail">
          <button className="this-mac" onClick={() => setPage('sharing')} title="查看本机共享状态">
            <span className="mac-mark">
              <Laptop />
            </span>
            <span className="mac-caption">
              <strong>这台 Mac</strong>
              <span>
                <i className={'dot ' + (issue ? 'offline' : local?.status)} />
                {issue ? '服务不可用' : local ? localStatus(local) : '正在启动'}
              </span>
            </span>
          </button>
        </div>
      </nav>
      <main>
        {issue && local && (
          <div className="banner error">
            <WifiOff size={16} />
            存储服务连接中断，正在重试。<button onClick={() => void load(page === 'sharing')}>重试</button>
          </div>
        )}
        {!local ? (
          <Empty
            title={issue ? '无法连接存储服务' : '正在连接'}
            icon={issue ? <CircleAlert /> : undefined}
            action={issue ? <button onClick={() => void load()}>重试</button> : null}
          />
        ) : (
          <>
            {!standalone && (
              <section hidden={page !== 'files'} className="page">
                <Files
                  key={paired ? local.address + '/' + local.deviceNumber : 'new'}
                  state={local}
                  visible={page === 'files'}
                  path={route.path}
                  highlight={highlight}
                  go={open}
                  showLibrary={showLibrary}
                  preview={preview}
                  refresh={refresh}
                  canBack={!!route.back.length}
                  canForward={!!route.forward.length}
                  move={move}
                  setDevices={setDevices}
                  pair={() => setPage('sharing')}
                  notify={notify}
                  download={download}
                />
              </section>
            )}
            {!standalone && isLibrary(page) && (
              <section className="page">
                <Library
                  paired={paired}
                  start={start}
                  navigate={setPage}
                  go={open}
                  preview={preview}
                  notify={notify}
                />
              </section>
            )}
            <section hidden={page !== 'sharing'} className="page">
              <Sharing
                key={local.address + '/' + (local.deviceNumber || 'unpaired')}
                downloading={download.active || queueActive}
                state={local}
                issue={issue}
                load={load}
                target={target}
                consumed={() => setTarget(undefined)}
                notify={notify}
                browse={() => open('')}
                visible={page === 'sharing'}
              />
            </section>
            {!standalone && page === 'general' && (
              <section className="page">
                <Preferences state={local} downloading={download.active || queueActive} notify={notify} />
              </section>
            )}
          </>
        )}
        {download.bar}
        {modal}
        {toast && (
          <div className="toast" role="status">
            {toast}
            <button className="icon" onClick={() => setToast('')} aria-label="关闭提示">
              <X />
            </button>
          </div>
        )}
      </main>
    </div>
  )
}
