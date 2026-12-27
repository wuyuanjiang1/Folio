// Shared sidebar and preferences. Never enumerates volumes to populate pins.
import {make, glyph, vector} from './stylekit.js'

const paths = {
  clipboard: 'M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M9 3h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM8 12h8M8 16h5',
  settings: 'M3 8h4m4 0h10M3 16h10m4 0h4M11 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0m6 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  plus: 'M12 5v14M5 12h14',
  inbox: 'M4 13h5l1.5 3h3l1.5-3h5M3 14l3-9h12l3 9v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  bell: 'M5 10a7 7 0 0 1 14 0v4l2 3H3l2-3ZM10 20a2.5 2.5 0 0 0 4 0',
}

function icon(name, size = 17) {
  if (!paths[name]) return glyph(name, size)
  const img = vector('svg', {width:size, height:size, viewBox:'0 0 24 24', stroke:'currentColor', fill:'none',
    'stroke-width':'1.7', 'stroke-linecap':'round', 'stroke-linejoin':'round', 'aria-hidden':'true'})
  img.append(vector('path',{d:paths[name]}))
  return img
}

function button(cls, label, action, symbol, text = '') {
  const b = make('button', cls)
  b.type = 'button'
  b.title = label
  b.setAttribute('aria-label',label)
  if (symbol) b.append(icon(symbol))
  if (text) b.append(make('span','folio-cut',text))
  b.addEventListener('click', action)
  return b
}

const fullName = p => [p.name, p.path].filter(Boolean).join(' / ')

export function quickSidebar({open, clipboard, choose, change, notify, load, alerts}) {
  let preferences, reminder, dismissTimer, closed = false
  let data = {pins:[], inboxes:[]}
  const root = make('section','folio-quick')
  root.setAttribute('aria-label','快捷操作')
  const actions = make('div','folio-qr')
  actions.append(button('folio-clipboard','跨设备剪贴板', clipboard, 'clipboard','剪贴板'),
    button('folio-sq folio-quick-config','收件箱与通知',configure,'settings'))
  const head = make('div','folio-qr folio-qr-title')
  head.append(make('span','','常用位置'),
    button('folio-sq folio-pin-add','添加常用位置',()=>choose('pin'),'plus'))
  const list = make('div','folio-pin-list')
  root.append(actions,head,list)
  function render(snapshot) {
    if (closed) return
    data = snapshot
    list.replaceChildren()
    for (const p of data.pins) {
      const label = fullName(p)
      const row = make('div','folio-qr folio-pin-row')
      const peers = data.pins.filter(other => other !== p && other.title === p.title)
      let name = p.title
      if (peers.length) {
        // Use the shortest distinguishing parent path on the same device.
        let suffix = p.name
        const same = peers.filter(other => other.name === p.name)
        if (same.length) {
          const parents = (place, depth) => place.path.split('/').slice(-depth - 1, -1).join('/')
          for (let n = 1; n <= p.path.split('/').length; n++) {
            const context = parents(p, n)
            if (!same.some(other => parents(other, n) === context)) {
              suffix = context || p.name
              break
            }
          }
        }
        name += ' · ' + suffix
      }
      const pin = button('folio-pin',label + (p.online ? '' : ' · 离线'),()=>open(p),'folder',name)
      if (!p.online) pin.append(make('i','folio-pin-off'))
      const remove = button('folio-sq folio-pin-remove','取消固定 ' + label,
        async () => {
          remove.disabled=true
          try { await change('pin',p,false) }
          catch(e) {notify(e.message); remove.disabled=false}
        },'close')
      row.append(pin,remove)
      list.append(row)
    }
    head.lastElementChild.disabled = data.pins.length >= 12
    if (preferences?.open) renderInboxes()
  }
  function renderInboxes() {
    const box = preferences.querySelector('.fq-box')
    const add = preferences.querySelector('.fq-choose')
    const info = preferences.querySelector('.fq-policy')
    const current = data.admin ? data.inboxes : data.inboxes.filter(p=>p.device===data.self)
    box.replaceChildren()
    if (!current.length) box.append(make('p','fq-empty',data.admin?'还没有设备设置收件箱':'这台设备还没有设置收件箱'))
    for (const p of current) {
      const row=make('div','fq-inbox')
      const title=make('div','fq-grow')
      title.append(make('strong','',p.name),make('small','',p.path || '根目录'))
      title.title=fullName(p)
      const status=make('span',p.online?'fq-ok':'fq-quiet',p.online?'在线':'离线')
      const remove=button('fq-remove','移除收件箱 '+p.name,async()=>{
        remove.disabled=true
        try{await change('inbox',p,false)}
        catch(e){info.textContent=e.message;remove.disabled=false}
      },null,'移除')
      row.append(icon('folder',18),title,status,remove)
      box.append(row)
    }
    add.disabled=!data.canTransfer
    info.textContent=data.canTransfer
      ? '每台设备可指定一个已共享的可写目录。移除收件箱会保留文件和共享设置。'
      : '请先在管理中心为本机开启跨设备复制。'
  }
  function clearReminder() {
    clearTimeout(dismissTimer)
    document.removeEventListener('visibilitychange', expireReminder)
    reminder?.remove()
    reminder = null
  }
  function expireReminder() {
    clearTimeout(dismissTimer)
    if (!document.hidden) dismissTimer = setTimeout(clearReminder, 10000)
  }
  function notice(message, _kind, view) {
    if (closed) return
    clearReminder()
    reminder = make('div','folio-reminder')
    reminder.setAttribute('role','status')
    const visit = button('fq-visit','查看传输',() => {
      clearReminder()
      view()
    },'bell', message)
    const close = button('fq-close','关闭提醒',clearReminder,'close')
    reminder.append(visit, close)
    document.body.append(reminder)
    document.addEventListener('visibilitychange', expireReminder)
    expireReminder()
  }
  function configure() {
    if (closed || preferences) return
    const d = make('dialog','folio-config')
    preferences=d
    d.setAttribute('aria-label','收件箱与通知')
    const row=make('header','fq-row')
    row.append(make('h2','fq-grow','收件箱与通知'),button('folio-sq','关闭',()=>d.close(),'close'))
    const body=make('div','fq-body')
    const heading=make('div','fq-row')
    const add=button('fq-choose','设置收件箱',()=>{d.close();choose('inbox')},'plus','设置收件箱')
    heading.append(icon('inbox',19),make('h3','fq-grow','设备收件箱'),add)
    const policy=make('p','fq-policy')
    const box=make('div','fq-box')
    const arow=make('section','fq-row fq-alerts')
    const explanation=make('div','fq-grow')
    const note=make('small')
    explanation.append(make('h3','','传输完成通知'),note)
    const toggle=button('fq-switch','传输完成通知',async()=>{
      const a=alerts()
      if (!a) return
      toggle.disabled=true
      try { await a.enable(!a.enabled()); if (!a.enabled()) clearReminder() }
      catch {notify('未能更新通知设置')}
      redraw()
    })
    toggle.setAttribute('role','switch')
    function redraw(){
      const a=alerts()
      toggle.disabled=!a
      toggle.setAttribute('aria-checked', String(!!a?.enabled()))
      note.textContent=!a?.enabled() ? '发送、接收或下载完成后提醒我。'
        : a.system()?'点击系统通知即可查看位置。通知会隐藏文件名。':'当前仅在应用内提醒。系统通知需要系统授权及受支持的浏览器。'
    }
    arow.append(icon('bell',19),explanation,toggle)
    body.append(heading,policy,box,arow)
    const foot=make('footer','fq-row')
    foot.append(icon('shield',15),make('small','fq-grow','同一局域网优先直传，无法直连时由中心转发。'))
    d.append(row,body,foot)
    d.addEventListener('close',()=>{if(preferences===d) preferences=null; d.remove()},{once:true})
    document.body.append(d)
    d.showModal()
    renderInboxes()
    redraw()
    void load().then(redraw).catch(e=>{if(d.open)policy.textContent=e.message||'无法连接中心'})
  }
  return {
    render, configure, notice,
    mount(host) {
      if (closed || !host) return ()=>{}
      if (root.parentNode!==host) host.append(root)
      return ()=>{if(root.parentNode===host) root.remove()}
    },
    dispose() {closed=true; clearReminder(); preferences?.close();root.remove()}
  }
}
