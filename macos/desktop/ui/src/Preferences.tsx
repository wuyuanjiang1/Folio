import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { AppWindow, Laptop, MonitorCog, Moon, Power, Sun } from 'lucide-react'
import { setAppearance } from './appearance'
import { Mark } from './Workspace'
import { message, type Local } from './bridge'
import { Modal } from './Controls'

export default function Preferences({
  state,
  downloading,
  notify,
}: {
  state: Local
  downloading: boolean
  notify: (s: string) => void
}) {
  const [start, setStart] = useState<boolean>()
  const [busy, setBusy] = useState(false)
  const [ask, setAsk] = useState(false)
  const [theme, setTheme] = useState(document.documentElement.dataset.mode || 'auto')
  useEffect(() => {
    const sync = () => setTheme(document.documentElement.dataset.mode || 'auto')
    window.addEventListener('islet-theme', sync)
    const load = () =>
      invoke<boolean>('get_auto_start_enabled')
        .then(setStart)
        .catch((e) => notify(message(e)))
    void load()
    window.addEventListener('focus', load)
    return () => {window.removeEventListener('focus', load);window.removeEventListener('islet-theme', sync)}
  }, [notify])
  async function change() {
    setBusy(true)
    try {
      const enabled = await invoke<boolean>('set_auto_start', { enabled: !start })
      setStart(enabled)
      if (enabled === start) notify('请在系统设置的「通用 → 登录项」中检查书匣的权限。')
    } catch (e) {
      notify(message(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <header className="toolbar" data-tauri-drag-region>
        <b>设置</b>
      </header>
      <div className="scroll settings">
        <div className="heading">
          <h1>通用设置</h1>
        </div>
        <div className="sheet">
          <div className="setting">
            <Power />
            <div className="grow">
              <strong>登录时启动</strong>
              <p>登录 Mac 后静默驻留菜单栏，恢复已开启的共享。</p>
            </div>
            <button
              className="switch"
              role="switch"
              aria-checked={!!start}
              aria-label="登录时启动"
              disabled={start === undefined || busy}
              onClick={() => void change()}
            >
              <i />
            </button>
          </div>
          <div className="setting">
            <AppWindow />
            <div>
              <strong>关闭窗口后继续运行</strong>
              <p>下载和共享会在后台继续。点按菜单栏图标可重新打开窗口。</p>
            </div>
          </div>
          <div className="setting">
            <MonitorCog />
            <div className="grow">
              <strong>外观</strong>
            </div>
            <div className="view-switch">
              {[
                ['auto', '自动', Laptop],
                ['light', '浅色', Sun],
                ['dark', '深色', Moon],
              ].map(([id, title, Icon]) => (
                <button
                  key={String(id)}
                  aria-pressed={theme === id}
                  onClick={() => {
                    setAppearance(String(id))
                    setTheme(String(id))
                  }}
                >
                  <Icon />
                  {String(title)}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="heading locations">
          <h2>关于书匣</h2>
        </div>
        <div className="sheet setting about">
          <Mark/>
          <div className="grow">
            <strong>Folio 书匣</strong>
            <p>1.5.0 · Apple Silicon</p>
          </div>
          <button onClick={() => setAsk(true)}>退出书匣</button>
        </div>
      </div>
      {ask && (
        <Modal title="退出书匣？" close={() => setAsk(false)}>
          <p>
            {state.shares?.length && state.status !== 'paused' ? '退出后本机共享会停止。' : ''}
            {downloading ? '当前下载将中断。' : ''}再次打开应用可恢复连接。
          </p>
          <footer>
            <button onClick={() => setAsk(false)}>取消</button>
            <button
              className="danger"
              onClick={() => void invoke('quit_app').catch((e) => notify(message(e)))}
            >
              确认退出
            </button>
          </footer>
        </Modal>
      )}
    </>
  )
}
