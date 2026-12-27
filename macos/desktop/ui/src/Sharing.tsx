import { useEffect, useEffectEvent, useRef, useState } from 'react'
import {
  ArrowRight,
  Check,
  ChevronRight,
  CircleAlert,
  FolderPlus,
  KeyRound,
  Laptop,
  LoaderCircle,
  Pause,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react'
import { Hardware } from './Art'
import { Capacity, Modal } from './Controls'
import {
  localStatus,
  message,
  rpc,
  standalone,
  type Drive,
  type Local,
  type Target,
  type Volume,
} from './bridge'

type Props = {
  state: Local
  issue: boolean
  downloading: boolean
  load: (scan?: boolean) => Promise<Local | undefined>
  target?: Target
  consumed: () => void
  notify: (text: string) => void
  browse: () => void
  visible: boolean
}
const identity = (v: Drive | Volume) => JSON.stringify([v.Path, v.Identity])
const same = (a: Volume | Drive, b: Volume | Drive) => identity(a) === identity(b)
const asVolume = ({ Label, Path, Identity }: Drive): Volume => ({ Label, Path, Identity, Write: false })
const includes = (parent: string, path: string) =>
  path === parent || (parent === '/' ? !path.startsWith('/Volumes/') : path.startsWith(parent + '/'))
function conflict(list: Volume[]) {
  for (let i = 0; i < list.length; i++) {
    const a = list[i],
      label = a.Label
    if (!label.trim() || label.startsWith('.') || /[/:\\]/.test(label))
      return '请检查共享名称，不能以点开头或包含斜线和冒号。'
    for (const b of list.slice(0, i)) {
      if (label.trim().toLowerCase() === b.Label.trim().toLowerCase())
        return '共享名称重复，请为每一项指定不同名称。'
      if (a.Path === '/' || b.Path === '/')
        return '当前版本无法同时共享整个系统盘和其他位置。请选择一个范围，或改为单独共享多个文件夹。'
      if (includes(a.Path, b.Path) || includes(b.Path, a.Path))
        return '已选的共享范围有重叠，请只保留其中一项。'
    }
  }
  return ''
}

export default function Sharing({
  state,
  issue,
  downloading,
  load,
  target,
  consumed,
  notify,
  browse,
  visible,
}: Props) {
  const [draft, setDraft] = useState<Volume[] | null>(null)
  const [added, setAdded] = useState<Drive[]>([])
  const [code, setCode] = useState('')
  const [changing, setChanging] = useState(false)
  const previousDraft = useRef<Volume[] | null>(null)
  const segments = code.trim().split('|')
  const destination = segments.length === 3 && /^[^\s/|@]+:\d{1,5}$/.test(segments[0]) ? segments[0] : ''
  function changeCenter(start: boolean) {
    if (start) previousDraft.current = draft
    setDraft(start ? [] : previousDraft.current)
    setChanging(start)
    setProblem('')
    setCode('')
  }
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<'apply' | 'pause'>()
  const [problem, setProblem] = useState('')
  const offerRef = useRef<Target | undefined>(undefined)
  const stored = state.shares || []
  const selection = draft ?? stored
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(stored)
  const disks: Drive[] = [...(state.disks || [])]
  for (const d of added) if (!disks.some((v) => same(v, d))) disks.push(d)
  for (const item of selection)
    if (!disks.some((v) => same(v, item)))
      disks.push({ ...item, Kind: 'missing', Free: 0, Total: 0, System: item.Path === '/' })
  const missing = disks.some((d) => d.Kind === 'missing' && selection.some((v) => same(v, d)))
  const error =
    conflict(selection) ||
    (missing && state.disks ? '有位置未连接。请接入原磁盘，或取消选择后再应用。' : '')
  const pairing = !state.paired || changing
  const paused = state.status === 'paused'
  const connecting = state.status === 'connecting'
  const blocked = busy || issue || connecting
  const systemWrite = selection.some((v) => v.Write && v.Path === '/')
  const writeCount = selection.filter((v) => v.Write).length
  const canApply =
    !blocked &&
    !error &&
    !!state.disks &&
    (!changing || (!downloading && !!destination)) &&
    (dirty || changing || (paused && selection.length > 0) || state.status === 'failed') &&
    (selection.length > 0 ? !pairing || code.trim() !== '' : stored.length > 0 && !changing)
  const actionLabel =
    !changing && !selection.length && stored.length
      ? '取消全部共享'
      : pairing
        ? '配对并共享'
        : paused && !dirty && selection.length
          ? '恢复共享'
          : '应用共享'
  function edit(d: Drive, v?: Volume) {
    setProblem('')
    setDraft(
      v
        ? selection.some((x) => same(x, d))
          ? selection.map((x) => (same(x, d) ? v : x))
          : [...selection, v]
        : selection.filter((x) => !same(x, d)),
    )
  }
  function add(d: Drive) {
    setAdded((prev) => (prev.some((x) => same(x, d)) ? prev : [...prev, d]))
    if (selection.some((v) => includes(v.Path, d.Path))) {
      notify('已选范围包含此位置，未更改权限。')
    } else {
      edit(d, asVolume(d))
      notify('已加入待确认列表，应用后才会共享。')
    }
  }
  const receiveFolder = useEffectEvent((path: string) => {
    setBusy(true)
    void rpc<Drive>('offer', { Path: path })
      .then(add)
      .catch((e) => setProblem(message(e)))
      .finally(() => {
        setBusy(false)
        consumed()
      })
  })
  useEffect(() => {
    if (!visible || !target?.folder || offerRef.current === target || busy || confirm) return
    offerRef.current = target
    receiveFolder(target.folder)
  }, [visible, target, busy, confirm])
  async function perform(op: 'pairOnly' | 'import' | 'pick' | 'apply' | 'pause' | 'refresh') {
    if (busy) return
    setProblem('')
    setConfirm(undefined)
    setBusy(true)
    try {
      if (op === 'pick') {
        const d = await rpc<Drive | null>('pick')
        if (d) add(d)
        return
      }
      if (op === 'refresh') {
        await load(true)
        return
      }
      if (op === 'pairOnly') await rpc(op, { Code: code.trim() })
      if (op === 'import' && !(await rpc<boolean>(op))) return
      if (op === 'pause') await rpc(op)
      if (op === 'apply') {
        await rpc(op, {
          Shares: selection,
          ConfirmSystemWrite: systemWrite,
          Code: pairing ? code.trim() : '',
        })
        setDraft(null)
      }
      setChanging(false)
      setCode('')
      const next = await load(true)
      if (next && next.status !== 'failed')
        notify(
          op === 'pause'
            ? '已暂停对外共享'
            : next.status === 'connecting'
              ? '正在连接中心…'
              : op === 'apply'
                ? '共享设置已更新'
                : '配对成功，请在中心网页开启客户端浏览。',
        )
    } catch (e) {
      setProblem(message(e))
    } finally {
      setBusy(false)
    }
  }
  const pairControls = (
    <div className="pair-box">
      <div className="pair-top">
        <KeyRound />
        <strong>{changing ? '更换配对' : '连接中心'}</strong>
        {changing && (
          <button className="text" onClick={() => changeCenter(false)}>
            取消更换
          </button>
        )}
      </div>
      <p>
        {changing
          ? '粘贴新中心的一次性配对码，重新选择要共享的位置与权限。'
          : '在中心网页添加设备，复制一次性配对码。仅配对不会开放本机文件。'}
      </p>
      <div className="line">
        <input
          value={code}
          placeholder="粘贴一次性配对码"
          aria-label="一次性配对码"
          type="password"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setCode(e.target.value)}
          disabled={blocked}
        />
        {!state.paired && !standalone && (
          <button
            className="primary"
            disabled={blocked || !code.trim()}
            onClick={() => void perform('pairOnly')}
          >
            仅配对
            <ArrowRight />
          </button>
        )}
        {!state.paired && (
          <button disabled={blocked} onClick={() => void perform('import')}>
            导入配对
          </button>
        )}
      </div>
      {changing && (
        <p className="caution">
          {downloading
            ? '请在下载结束后更换配对。'
            : destination
              ? '新中心 ' + destination + '。连接成功后将替换原配对。'
              : code.trim()
                ? '请检查配对码格式。'
                : '新中心不会自动获得原有共享权限。'}
        </p>
      )}
    </div>
  )
  return (
    <>
      <header className="toolbar" data-tauri-drag-region>
        <b>磁盘共享</b>
        <div className="grow" data-tauri-drag-region />
        <button
          className="icon"
          title="刷新磁盘"
          aria-label="刷新磁盘"
          disabled={busy}
          onClick={() => void perform('refresh')}
        >
          <RefreshCw className={busy ? 'spin' : ''} />
        </button>
      </header>
      <div className="scroll">
        <div className="heading">
          <h1>本机共享</h1>
          {state.paired && !standalone && (
            <button className="text" onClick={browse}>
              浏览设备
              <ChevronRight />
            </button>
          )}
        </div>
        {pairing ? (
          pairControls
        ) : (
          <div className="pair-box paired">
            <div className="mac-mark">
              <Laptop />
            </div>
            <div className="grow">
              <div className="pair-top">
                <strong>这台 Mac</strong>
                <span className="chip">
                  <i className={'dot ' + state.status} />
                  {localStatus(state)}
                </span>
              </div>
              <div className="muted small cut" title={state.address}>
                中心 {state.address} · 本机编号 {state.deviceNumber}
              </div>
            </div>
            <button
              className="text"
              title={downloading ? '下载结束后可更换配对' : undefined}
              disabled={blocked || downloading}
              onClick={() => changeCenter(true)}
            >
              更换配对
            </button>
          </div>
        )}
        {(problem || state.message) && (
          <div className="banner error" role="alert">
            <CircleAlert />
            {problem || state.message}
          </div>
        )}
        <div className="heading locations">
          <h2>共享位置</h2>
          <span className="count">{selection.length} 项已选</span>
          <button disabled={blocked} onClick={() => void perform('pick')}>
            <FolderPlus />
            添加文件夹
          </button>
        </div>
        <div className="sheet drives">
          {!state.disks && (
            <div className="line scanning">
              <LoaderCircle className="spin" />
              正在获取磁盘…
            </div>
          )}
          {state.disks && !disks.length && <div className="scanning">没有可选磁盘，可以添加文件夹。</div>}
          {state.disks &&
            disks.map((d) => {
              const v = selection.find((s) => same(s, d))
              const absent = d.Kind === 'missing'
              return (
                <div className={'drive-row' + (v ? ' selected' : '')} key={identity(d)}>
                  <label className="check">
                    <input
                      type="checkbox"
                      aria-label={'选择 ' + d.Label}
                      checked={!!v}
                      disabled={blocked || (absent && !v)}
                      onChange={(e) => edit(d, e.target.checked ? asVolume(d) : undefined)}
                    />
                    <span>
                      <Check />
                    </span>
                  </label>
                  <Hardware kind={d.Kind === 'folder' ? 'folder' : 'drive'} />
                  <div className="drive-name grow">
                    {v && !absent ? (
                      <input
                        disabled={blocked}
                        className="edit"
                        value={v.Label}
                        aria-label={d.Label + ' 共享名称'}
                        title="编辑共享名称"
                        onChange={(e) => edit(d, { ...v, Label: e.target.value })}
                      />
                    ) : (
                      <strong className="cut">{d.Label}</strong>
                    )}
                    <span className="muted small cut" title={d.Path}>
                      {absent ? '未连接 · ' : d.System ? '系统盘 · ' : ''}
                      {d.Path}
                    </span>
                  </div>
                  {!!d.Total && !absent && <Capacity total={d.Total} free={d.Free} />}
                  <select
                    aria-label={d.Label + ' 权限'}
                    disabled={blocked || !v || absent}
                    className={v?.Write ? 'writing' : ''}
                    value={v?.Write ? 'write' : 'read'}
                    onChange={(e) => {
                      if (v) edit(d, { ...v, Write: e.target.value === 'write' })
                    }}
                  >
                    <option value="read">只读</option>
                    <option value="write" disabled={!pairing && !state.writable}>
                      读写
                    </option>
                  </select>
                </div>
              )
            })}
        </div>
        {error && (
          <div className="banner error">
            <CircleAlert />
            {error}
          </div>
        )}
        <div className="note">
          <ShieldCheck />
          <span>
            新位置默认只读。系统目录、应用和隐藏文件受保护。开启读写后，中心管理员可以修改或删除共享范围内的原文件。
          </span>
        </div>
      </div>
      <div className="action-bar">
        {!changing && state.paired && stored.length > 0 && !paused && (
          <button disabled={busy || issue} onClick={() => setConfirm('pause')}>
            <Pause />
            暂停共享
          </button>
        )}
        {dirty && !changing && (
          <button
            className="text"
            disabled={busy}
            onClick={() => {
              setDraft(null)
              setProblem('')
            }}
          >
            撤销更改
          </button>
        )}
        <div className="grow" />
        <span className="small muted">{writeCount} 项读写</span>
        <button disabled={!canApply} className="primary" onClick={() => setConfirm('apply')}>
          {actionLabel}
        </button>
      </div>
      {visible && confirm && (
        <Modal
          title={confirm === 'pause' ? '暂停共享？' : systemWrite ? '确认系统盘读写' : actionLabel}
          close={() => setConfirm(undefined)}
        >
          {confirm === 'pause' ? (
            <p>其他设备将无法访问本机文件。已选位置及权限会保留，你仍可浏览已授权的设备。</p>
          ) : (
            <>
              <p>
                {!selection.length
                  ? '其他设备将无法访问本机文件，已保存的共享选择会被清空。'
                  : pairing
                    ? destination
                      ? '请核对新中心 ' + destination + ' 和下列共享范围。'
                      : '请核对配对码来源和下列共享范围。'
                    : '下列位置将共享给中心 ' + state.address + '。'}
              </p>
              <div className="confirm-list">
                {selection.map((v) => (
                  <div key={identity(v)}>
                    <span>
                      {v.Label}
                      <small>{v.Path}</small>
                    </span>
                    <b className={v.Write ? 'caution' : ''}>{v.Write ? '读写' : '只读'}</b>
                  </div>
                ))}
              </div>
              {writeCount > 0 && (
                <p className="caution">
                  {systemWrite ? '系统盘读写将开放 macOS 允许访问的个人文件，包括桌面、下载和文稿。' : ''}
                  中心管理员可以更改、移动和删除原文件。
                </p>
              )}
            </>
          )}
          <footer>
            <button onClick={() => setConfirm(undefined)}>取消</button>
            <button
              disabled={issue || busy || (confirm === 'apply' && !canApply)}
              className={
                confirm === 'apply' && (writeCount > 0 || !selection.length) ? 'danger' : 'primary'
              }
              onClick={() => void perform(confirm)}
            >
              {confirm === 'pause' ? '确认暂停' : systemWrite ? '确认系统盘读写' : '确认' + actionLabel}
            </button>
          </footer>
        </Modal>
      )}
    </>
  )
}
