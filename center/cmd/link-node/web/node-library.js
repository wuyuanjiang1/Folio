import { createDelivery } from "./delivery.js"
import { mountLibrary } from './library.js'
import { createBrowserDownloads } from './browser-downloads.js'
import { make, glyph } from './stylekit.js'

const formats = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
const texts = new Set(['txt', 'md', 'log', 'json', 'csv', 'tsv', 'srt', 'vtt', 'yaml', 'yml', 'ini', 'toml', 'xml', 'html', 'css', 'js', 'ts', 'py', 'go', 'rs'])
const block = 1024 * 1024

// The download manager belongs to one login. Replacing a panel only releases
// its polling and preview handles, while sign-out drops the data as well.
export function nodeLibrary({ call, notify, navigate, select, bytes }) {
  let disposed = false
  let removeView
  let preview
  const downloads = createBrowserDownloads({ call, notify })
  const delivery = createDelivery({
    call, notify, local: downloads.local,
    onFolder: folder => { if (!disposed) navigate('search', { folder }) },
    onSent: () => { if (!disposed) navigate('transfers') },
  })

  function leave() {
    preview?.close()
    preview = null
    removeView?.()
    removeView = null
  }
  function dispose(forget = true) {
    disposed = true
    leave()
    delivery.dispose({forget})
    downloads.dispose()
  }

  async function open(entry) {
    if (disposed || !entry.online || entry.dir) return
    preview?.close()
    const filename = entry.path.split('/').pop()
    const ext = filename.split('.').pop().toLowerCase()
    const dialog = make('dialog', 'node-preview')
    dialog.setAttribute('aria-label', filename)
    preview = dialog
    const title = make('b', '', filename)
    title.title = entry.path
    const close = make('button', 'btn icon')
    close.setAttribute('aria-label', '关闭预览')
    close.append(glyph('close', 18))
    close.onclick = () => dialog.close()
    const head = make('div', 'node-preview-head')
    head.append(title, close)
    const body = make('div', 'node-preview-body', '正在读取…')
    const foot = make('div', 'node-preview-foot')
    const save = make('button', 'btn primary', '下载到本机')
    save.onclick = async () => {
      save.disabled = true
      try {
        const added = await downloads.download([entry])
        if (added && !disposed && dialog.open) {
          dialog.close()
          navigate('transfers')
        }
      } catch (e) {
        if (!disposed) notify(e.message)
      } finally { save.disabled = false }
    }
    foot.append(make('span', '', entry.name + ' · ' + bytes(entry.size)), save)
    dialog.append(head, body, foot)
    let url
    dialog.onclose = () => {
      if (url) URL.revokeObjectURL(url)
      if (preview === dialog) preview = null
      dialog.remove()
    }
    document.body.append(dialog)
    dialog.showModal()
    const image = Object.hasOwn(formats, ext) ? formats[ext] : null
    if (!(image || texts.has(ext)) || entry.size > (image ? 12 : 1) * block) {
      body.textContent = '此文件可下载到本机后打开。'
      return
    }
    try {
      const chunks = []
      let offset = 0
      do {
        const length = Math.max(1, Math.min(entry.size - offset, block))
        const data = await call({ op: 'read', device: entry.device, path: entry.path,
          size: entry.size, modified: entry.modified, offset, length })
        if (disposed || !dialog.open) return
        const raw = atob(data.body)
        if (data.size !== entry.size || raw.length !== Math.min(length, entry.size - offset)) throw Error('文件已经变化，请刷新后重试。')
        const chunk = new Uint8Array(raw.length)
        for (let i = 0; i < raw.length; i++) chunk[i] = raw.charCodeAt(i)
        chunks.push(chunk)
        offset += chunk.length
      } while (offset < entry.size)
      if (image) {
        url = URL.createObjectURL(new Blob(chunks, { type: image }))
        const img = make('img')
        img.alt = filename
        img.onerror = () => { body.textContent = '图片无法预览，请下载后打开。' }
        img.src = url
        body.replaceChildren(img)
      } else {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(chunks[0])
        body.replaceChildren(make('pre', '', text || '空文件'))
      }
    } catch (e) {
      if (!disposed && dialog.open) body.textContent = e instanceof TypeError ? '此文件无法以纯文本显示。' : e.message
    }
  }

  function show(host, tab, { folder, query, selection } = {}) {
    leave()
    removeView = mountLibrary(host, { tab, folder, query, selection, call, open, navigate: select,
      download: downloads.download, local: delivery.local, send: delivery.send })
  }
  return { show, leave, dispose, send: delivery.send, mountQuick: delivery.mountQuick }
}
