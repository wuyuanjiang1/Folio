import { useLayoutEffect, useRef } from 'react'
import { KeyRound } from 'lucide-react'
import { Empty } from './Controls'
import { join, library, message, queueDownloads, type Entry } from './bridge'
import { mountLibrary, type LibraryEntry, type LibraryStart, type LibraryTab } from './shared/library.js'
import libraryCSS from './shared/library.css?inline'
import { deliveryBridge } from './sendHost'

type Props = {
  paired: boolean
  start: LibraryStart
  navigate: (tab: LibraryTab | 'sharing') => void
  go: (path: string, highlight?: string) => void
  preview: (path: string, entry: Entry) => void
  notify: (message: string) => void
}

function status(item: LibraryEntry) {
  if (item.missing) return '此项目已移动或不再共享，请刷新索引。'
  if (!item.online) return '设备离线，重新上线后即可访问。'
  const parts = [item.label, ...(item.path ? item.path.split('/') : [])]
  if (
    parts.some((part) => !part || part === '..' || part === '.' || /[/\\]/.test(part) || part.includes('\0'))
  )
    return '设备路径不可用，请刷新索引。'
  return ''
}
function modified(item: LibraryEntry) {
  // Go sends RFC3339Nano. The native preview and download checks use whole Unix seconds.
  return Math.floor(Date.parse(item.modified?.replace(/\.\d+(?=Z|[+-])/, '')) / 1000) || 0
}
async function download(entries: LibraryEntry[]) {
  return queueDownloads(
    entries.map((item) => {
      const error = status(item)
      if (error) throw Error(error)
      return {
        path: join(item.label, item.path),
        dir: item.dir,
        size: item.dir ? 0 : item.size,
        modified: modified(item),
      }
    }),
  )
}

export default function Library({ paired, start, navigate, go, preview, notify }: Props) {
  const host = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!paired || !host.current) return
    let active = true
    const cleanup = mountLibrary(host.current, {
      ...start,
      call: library,
      local: deliveryBridge.local,
      send: deliveryBridge.send,
      download,
      navigate,
      open(item) {
        const error = status(item)
        if (error) return notify(error)
        const full = join(item.label, item.path)
        if (item.dir) return go(full)
        preview(full, {
          Name: item.path.split('/').at(-1)!,
          Dir: false,
          Size: item.size,
          Modified: modified(item),
          Capacity: 0,
          Free: 0,
        })
      },
      async reveal({ device, path }) {
        try {
          // Re-resolve stable references so renames, unsharing and offline transitions are respected.
          const { item } = await library<{ item: LibraryEntry }>({ op: 'describe', device, path })
          if (!active) return
          const error = status(item)
          if (error) return notify(error)
          if (!item.path) return go(item.label)
          const parts = join(item.label, item.path).split('/')
          const name = parts.pop()
          go(parts.join('/'), name)
        } catch (e) {
          if (active) notify(message(e))
        }
      },
    })
    return () => {
      active = false
      cleanup()
    }
  }, [paired, start, navigate, go, preview, notify])
  if (!paired)
    return (
      <Empty
        title="连接到书匣"
        icon={<KeyRound />}
        sub="配对后即可搜索设备文件、查看收藏和管理传输。"
        action={
          <button className="primary" onClick={() => navigate('sharing')}>
            前往配对
          </button>
        }
      />
    )
  return (
    <>
      <style data-id-lib-css>{libraryCSS}</style>
      <div className="library-host" ref={host} />
    </>
  )
}
