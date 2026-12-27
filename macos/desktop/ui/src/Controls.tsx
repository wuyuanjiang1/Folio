import { useEffect, useRef, type ReactNode } from 'react'
import { LoaderCircle, X } from 'lucide-react'
import { bytes, used } from './bridge'

export function Capacity({ total, free, label = true }: { total: number; free: number; label?: boolean }) {
  const percent = used(total, free)
  if (percent === null) return <span className="muted small">容量未知</span>
  return (
    <div className="capacity">
      <div className={'track' + (percent > 90 ? ' warn' : '')} title={'已用 ' + percent + '%'}>
        <i style={{ width: percent + '%' }} />
      </div>
      {label && (
        <div className="measure">
          <span>{bytes(free)} 可用</span>
          <span>共 {bytes(total)}</span>
        </div>
      )}
    </div>
  )
}
export function Modal({
  title,
  close,
  children,
  wide = false,
}: {
  title: string
  close: () => void
  children: ReactNode
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      className={wide ? 'wide' : ''}
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <h2 title={title}>{title}</h2>
          <button className="icon" aria-label="关闭" onClick={close}>
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}
export function Empty({
  title,
  sub,
  icon,
  action,
}: {
  title: string
  sub?: string
  icon?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="empty" role="status">
      <div className="empty-art">{icon || <LoaderCircle className="spin" />}</div>
      <h2>{title}</h2>
      {sub && <p>{sub}</p>}
      {action}
    </div>
  )
}
