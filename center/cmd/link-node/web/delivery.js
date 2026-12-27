// One sender per signed-in account or pairing. Navigating out of the transfer
// view must not release OS file handles or interrupt an upload.
import { quickSidebar } from './quick.js'
import { openClipboard } from './clipboard.js'
import { createAlerts } from './alerts.js'
import { createSender } from './sender.js'
import { openSend } from './send.js'
import { createSendPlaces } from './send-places.js'
export { forgetDestinations } from './send-places.js'

export function createDelivery({ call, invoke, local: downloads, pairingKey, notify = () => {}, onSent, onFolder, listen }) {
  let disposed = false
  let dialog = null
  let timer = null
  let pending = false
  const incoming = []
  const places = createSendPlaces(call, pairingKey)
  let activeAlerts, clip, loading, revision = 0
  let latest = null, snapshotText = ''
  const validKey = v => typeof v === 'string' && /^[a-f0-9]{64}$/i.test(v)
  const desktop = validKey(pairingKey)
  const quick = quickSidebar({
    open: openFolder, notify, alerts: () => activeAlerts, load, change, clipboard,
    choose(kind) { send({pickOnly: kind}) }
  })
  function openFolder(p) {
    if (disposed) return
    if (!p?.device || !onFolder) { onSent?.(); return }
    onFolder({...p, dir:true})
  }
  async function openEvent(item) {
    if (disposed) return
    if (!item?.device || item.local) { onSent?.(); return }
    const folder = String(item.path || '').split('/').slice(0,-1).join('/')
    try {
      const dir = await call({op:'describe',device:item.device,path:folder})
      if (disposed) return
      const entry=dir.entry || dir.item || dir
      if (!entry?.dir) { onSent?.(); return }
      openFolder({...entry, device:item.device,path:folder})
    } catch { if (!disposed) onSent?.() }
  }
  function setupAlerts(key) {
    if (!disposed && !activeAlerts) activeAlerts = createAlerts({call,invoke,listen,local,notify:quick.notice,key,open:openEvent})
  }
  function apply(next, ver) {
    if (disposed) throw new Error('会话已结束')
    if (!next || !Array.isArray(next.pins) || !Array.isArray(next.inboxes)) throw new Error('请更新管理中心后再使用快捷功能')
    if (revision===ver) {
      latest=next
      const signature = JSON.stringify([next.self,next.admin,next.canTransfer,next.pins,next.inboxes])
      if (signature !== snapshotText) {
        snapshotText = signature
        quick.render(next)
        window.dispatchEvent(new Event('folio-places-changed'))
      }
      if (!next.canTransfer) places.revoke()
      if (!desktop && validKey(next.queueKey)) setupAlerts(next.queueKey)
    }
    return next
  }
  function load() {
    if (disposed) return Promise.reject(new Error('会话已结束'))
    if (loading) return loading
    const ver=revision
    const pending=Promise.resolve().then(() => {
      if(disposed) throw new Error('会话已结束')
      return call({op:'places'})
    }).then(data=>apply(data,ver)).catch(err=>{
      if (!disposed && ver===revision && (err?.status===403 || err?.status===401 || /授权|配对|登录/.test(err?.message))) {
        places.revoke()
        latest=null
        snapshotText=''
        quick.render({pins:[],inboxes:[]})
        window.dispatchEvent(new Event('folio-places-changed'))
      }
      throw err
    }).finally(()=>{if(loading===pending) loading=null})
    loading=pending
    return pending
  }
  async function change(kind,p,enabled=true) {
    if (disposed || !p?.device || typeof p.path!=='string') throw new Error('请选择文件夹')
    const ver=++revision
    loading=null
    const result=await call({op:kind,device:p.device,path:p.path,enabled})
    const data=apply(result,ver)
    notify(kind==='pin' ? enabled?'已固定到常用位置':'已取消固定' : enabled?'收件箱已设置':'收件箱已移除')
    return data
  }
  function clipboard() {
    if (disposed || clip) return
    clip=openClipboard({call,send,notify,onClose:()=>{clip=null}})
  }
  // Reuse the first places request. A transient failure must not leave a
  // signed-in web tab without access to its journal for the rest of the session.
  void load().catch(()=>{})
  const journalKey = desktop ? pairingKey : async () => {
    const data = validKey(latest?.queueKey) ? latest : await load()
    return validKey(data?.queueKey) && !disposed ? data.queueKey : ''
  }
  if (desktop) setupAlerts(pairingKey)
  const sender = createSender({journalKey, generation:desktop?async()=>{
    const data=await load()
    if (data?.canTransfer === false) return 'revoked'
    // Missing metadata on a slow/older center is not evidence of revocation.
    return data?.canTransfer === true && validKey(data.generation) ? data.generation : null
  }:undefined, call: async req => {
    try {
      return await call(req)
    } catch (error) {
      if (error?.status === 403 || error?.status === 401 || /权限|授权|配对|登录/.test(String(error?.message ?? error))) places.revoke()
      throw error
    }
  }, invoke, notify, changed})

  function changed() {
    if (disposed || timer !== null) return
    timer = setTimeout(async () => {
      timer = null
      const result = await sender.local({op: 'tasks'})
      if (disposed) return
      pending = result.tasks.some(t => !t.persistent && !['done', 'canceled', 'failed'].includes(t.state))
      window.dispatchEvent(new Event('folio-tasks-changed'))
    }, 250)
  }
  function send(options = {}) {
    if (disposed) return
    if (dialog) {
      if (options.initial?.length) {
        incoming.push(options)
        notify?.('已收到另一批文件，关闭当前窗口后可确认')
      }
      return
    }
    dialog = openSend({
      browser: !invoke, initial: options.initial, entries: options.entries,
      to: options.to, target: options.target, call: options.pickOnly==='pin'?call:places.list, sender, notify,
      places:load, pickOnly:options.pickOnly,
      onPick: p=>change(options.pickOnly, p),
      onSent() {
        if (disposed) return
        pending = true
        changed()
        onSent?.()
      },
      onClose() {
        dialog = null
        if (!disposed && incoming.length) {
          queueMicrotask(() => {
            if (!disposed && !dialog && incoming.length) send(incoming.shift())
          })
        }
      },
    })
  }
  async function fromMenu() {
    if (disposed || !invoke) return
    try {
      const result = await invoke('take_send_files')
      const files = result?.files || []
      if (disposed) { sender.release(files); return }
      if (result?.error) {
        notify?.(result.error)
        if (!files.length) return
      }
      send({initial: files})
    } catch {
      if (!disposed) notify?.('无法读取所选文件，请在发送窗口重新选择')
    }
  }
  async function local(req) {
    if (req.op === 'control') {
      if (req.id?.startsWith('send-local-')) return sender.local(req)
      return downloads(req)
    }
    const [sendTasks, other] = await Promise.all([
      sender.local(req), Promise.resolve().then(() => downloads(req)).catch(error => ({downloadError: String(error?.message || error || '本机下载服务暂时不可用')})),
    ])
    return {...(other?.downloadError ? {downloadError: other.downloadError} : {}), tasks: [...sendTasks.tasks, ...(Array.isArray(other) ? other : other?.tasks || other?.Tasks || [])]}
  }
  function guard(event) {
    if (event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files')) event.preventDefault()
  }
  function beforeUnload(event) {
    if (pending) { event.preventDefault(); event.returnValue = true }
  }
  window.addEventListener('drop', guard)
  window.addEventListener('dragover', guard)
  window.addEventListener('beforeunload', beforeUnload)
  function quickActions(event) {
    if (disposed || typeof event?.detail?.accept!=='function') return
    event.detail.accept({data:latest, change, load})
  }
  const refreshPlaces = () => { if (!disposed && !document.hidden) void load().catch(()=>{}) }
  window.addEventListener('folio-folder-actions',quickActions)
  window.addEventListener('online',refreshPlaces)
  document.addEventListener('visibilitychange',refreshPlaces)
  function dispose({forget=false}={}) {
    if (disposed) return
    disposed = true
    clearTimeout(timer)
    window.removeEventListener('drop', guard)
    window.removeEventListener('dragover', guard)
    window.removeEventListener('beforeunload', beforeUnload)
    window.removeEventListener('folio-folder-actions',quickActions)
    window.removeEventListener('online',refreshPlaces)
    document.removeEventListener('visibilitychange',refreshPlaces)
    clip?.()
    quick.dispose()
    activeAlerts?.dispose()
    dialog?.()
    for (const item of incoming.splice(0)) sender.release(item.initial)
    places.dispose()
    sender.dispose({forget})
  }
  return {send, fromMenu, local, dispose, clipboard, configure:quick.configure, mountQuick:quick.mount, places:load,
    pin:(p,enabled=true)=>change('pin',p,enabled),inbox:(p,enabled=true)=>change('inbox',p,enabled)}
}
