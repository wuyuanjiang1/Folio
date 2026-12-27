import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDownToLine } from 'lucide-react'
import { bytes, message, read, type Entry } from './bridge'
import { Empty, Modal } from './Controls'
import type { useDownload } from './Download'

type Preview = {
  path: string
  entry: Entry
  value?: { mime: string; body: string }
  error?: string
}

// Keep the preview above both browsers so closing it preserves the query, sort and selection.
export function usePreview(notify: (text: string) => void, download: ReturnType<typeof useDownload>) {
  const [peek, setPeek] = useState<Preview>()
  const request = useRef<AbortController | null>(null)
  const close = useCallback(() => {
    request.current?.abort()
    setPeek(undefined)
  }, [])
  useEffect(() => () => request.current?.abort(), [])
  const open = useCallback(
    async (path: string, entry: Entry) => {
      const ac = new AbortController()
      request.current?.abort()
      request.current = ac
      if (entry.Size > 256 * 1024 ** 2) {
        setPeek({ path, entry, error: '文件超过 256 MB，请另存到本机查看。' })
        return
      }
      setPeek({ path, entry })
      try {
        const value = await read(path, ac.signal, entry)
        if (ac.signal.aborted) return
        if (!value.mime) {
          setPeek(undefined)
          notify('已打开快速查看')
          return
        }
        if (!/^(text\/plain|image\/(png|gif|jpeg|webp))$/.test(value.mime))
          throw Error('此类型无法在应用内预览。')
        setPeek({ path, entry, value })
      } catch (e) {
        if (!ac.signal.aborted) setPeek({ path, entry, error: message(e) })
      }
    },
    [notify],
  )
  const modal = peek && (
    <Modal title={peek.entry.Name} close={close} wide>
      {peek.error ? (
        <p>{peek.error}</p>
      ) : peek.value ? (
        peek.value.mime === 'text/plain' ? (
          <pre>{peek.value.body}</pre>
        ) : (
          <img
            className="image-preview"
            src={'data:' + peek.value.mime + ';base64,' + peek.value.body}
            alt={peek.entry.Name}
          />
        )
      ) : (
        <Empty title="正在打开预览" />
      )}
      <footer>
        <span className="muted">{bytes(peek.entry.Size)}</span>
        <button
          disabled={download.active}
          className="primary"
          onClick={() => {
            close()
            void download.start(peek.path, peek.entry)
          }}
        >
          <ArrowDownToLine />
          另存为
        </button>
      </footer>
    </Modal>
  )
  return { open, close, modal }
}
