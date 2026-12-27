// Real shared UI modules in an isolated browser origin. A synthetic day of
// inactivity must not refresh indexes, enumerate disks, or read stored payloads.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {existsSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
const require = createRequire(import.meta.url)
const {chromium} = process.env.PLAYWRIGHT_CORE ? await import(process.env.PLAYWRIGHT_CORE)
  : require(require.resolve('playwright-core', {paths: [fileURLToPath(new URL('../../macos/desktop/ui/', import.meta.url)), process.cwd()]}))
const executablePath = [process.env.TEST_BROWSER, process.env.EDGE_PATH,
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'].find(v => v && existsSync(v))
const browser = await chromium.launch({executablePath, headless:true})
try {
  const page = await browser.newPage()
  const issues = []
  page.on('pageerror', e=>issues.push(e.message))
  const origin = 'https://folio.test'
  await page.route('**/*',async route=>{
    const url = new URL(route.request().url())
    if (url.origin === origin) {
      if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html><body><aside></aside></body>'})
      if (/^\/[\w-]+\.js$/.test(url.pathname)) {
        const file = new URL('../ui'+url.pathname, import.meta.url)
        return route.fulfill({contentType:'text/javascript',body:await readFile(file)})
      }
    }
    issues.push('unexpected request '+url.pathname)
    return route.abort()
  })
  await page.clock.install()
  await page.goto(origin)
  await page.evaluate(async()=>{
    const {createDelivery} = await import('./delivery.js')
    const counts = window.counts = {transactions:0,reads:0,writes:0,changes:0,rpc:[],native:[],downloads:0}
    const hook=(obj,key,count)=>{
      const original=obj[key]
      obj[key]=function(...args){counts[count]++;return original.apply(this,args)}
    }
    hook(IDBDatabase.prototype,'transaction','transactions')
    hook(Storage.prototype,'getItem','reads')
    hook(Storage.prototype,'setItem','writes')
    window.addEventListener('folio-tasks-changed',()=>++counts.changes)
    const pins = ['部门甲/报表','部门乙/报表'].map(path=>({device:'nas',name:'NAS',path,title:'报表',online:true}))
    const delivery = window.delivery = createDelivery({
      pairingKey:'a'.repeat(64),
      call:async req=>{
        counts.rpc.push(req.op)
        if(req.op==='places')return {pins,inboxes:[],generation:'b'.repeat(64),canTransfer:true}
        if(req.op==='events')return {events:[]}
        throw new Error('unexpected call')
      },
      invoke:async cmd=>{counts.native.push(cmd);return false},
      local:async()=>{counts.downloads++;return {tasks:[]}}
    })
    delivery.mountQuick(document.querySelector('aside'))
    await delivery.places()
  })
  await page.waitForFunction(()=>counts.transactions>0)
  await page.waitForTimeout(400)
  const labels = await page.locator('.folio-pin').allTextContents()
  assert.equal(labels.length,2)
  assert.notEqual(labels[0],labels[1],'same device and basename need different captions')
  await page.clock.runFor(1000)
  await page.waitForTimeout(150)
  const first = await page.evaluate(()=>counts)
  assert.ok(first.rpc.length>=1 && first.rpc.every(op=>op==='places'))
  assert.deepEqual(first.native,[])
  await page.clock.runFor(24*3600*1000)
  await page.waitForTimeout(300)
  const last=await page.evaluate(()=>counts)
  assert.deepEqual(last,first,'idle delivery controller performed new work')
  console.log('PASS synthetic 24h with no pending work, no new storage transactions, RPCs, disk enumeration, clipboard reads or permission requests')
  await page.locator('.folio-quick-config').click()
  await page.locator('.fq-switch').click()
  await page.waitForFunction(()=>document.querySelector('.fq-switch').getAttribute('aria-checked')==='true')
  const before=await page.evaluate(()=>counts)
  await page.clock.runFor(65000)
  const after=await page.evaluate(()=>counts)
  const ops = after.rpc.slice(before.rpc.length)
  assert.ok(ops.length>=3 && ops.every(op=>op==='events'),JSON.stringify(ops))
  assert.ok(after.downloads>before.downloads)
  assert.deepEqual(after.native,['notification_permission'])
  await page.evaluate(()=>delivery.dispose())
  await page.clock.runFor(60000)
  assert.deepEqual(await page.evaluate(()=>counts.rpc),after.rpc)
  assert.deepEqual(issues,[])
  console.log('PASS opt-in alerts only read task events and local progress, dispose stopped all checks')
  const hints=await page.evaluate(async()=>{
    const {createSendPlaces}=await import('./send-places.js')
    const key='c'.repeat(64)
    const target={op:'sendList',device:'dev',path:'收件',offset:0}
    const a=createSendPlaces(async req=>({...req,writable:true,online:true,canTransfer:true,destinationTag:'1'.repeat(64),generation:'2'.repeat(64)}),key)
    await a.list(target,{confirm:true,name:'NAS'})
    a.dispose()
    const b=createSendPlaces(async()=>{throw Object.assign(new Error('offline'),{status:503})},key)
    const saved=await b.list(target)
    const parent=await b.list({...target,path:''})
    b.dispose()
    return [saved.cached,saved.destinationTag,saved.generation,parent.writable,parent.destinationTag||'']
  })
  assert.deepEqual(hints,[true,'1'.repeat(64),'2'.repeat(64),false,''])
  console.log('PASS encrypted offline hint preserves exact destination and grant identity, never implies parent write access')
  // A transient /places failure is different from an explicit revocation.
  // Seed the real journal, reload the host with missing metadata, then reconnect.
  await page.clock.resume()
  for (const desktop of [true, false]) {
    await page.goto(origin)
    await page.evaluate(async desktop=>{
      const {createSender}=await import('./sender.js')
      const key=(desktop?'d':'e').repeat(64)
      const generation='9'.repeat(64)
      const offline=()=>Promise.reject(Object.assign(new Error('offline'),{status:503}))
      window.sent=[]
      window.resumeOnline=false
      window.seed=createSender({journalKey:key,generation:desktop?async()=>generation:undefined,call:offline})
      await seed.enqueue({to:'receiver',target:'收件',generation:desktop?generation:undefined,
        destinationTag:'8'.repeat(64),entries:[{device:'nas',path:'Reports/2026.pdf'}]})
    },desktop)
    await page.waitForFunction(async()=>{
      const [task]=(await seed.local({op:'tasks'})).tasks
      return task?.persistent && task.state==='waiting'
    },null,{timeout:10000})
    await page.evaluate(()=>seed.dispose())
    await page.reload()
    await page.evaluate(async desktop=>{
      const {createDelivery}=await import('./delivery.js')
      const key=(desktop?'d':'e').repeat(64)
      window.sent=[]
      window.calls=0
      window.resumeOnline=false
      window.host=createDelivery({pairingKey:desktop?key:undefined,
        local:async()=>({tasks:[]}),
        call:async req=>{
          if(req.op==='places'){
            window.calls++
            if(!desktop && !resumeOnline)throw Object.assign(new Error('offline'),{status:503})
            return {pins:[],inboxes:[],canTransfer:true,queueKey:desktop?undefined:key,
              generation:desktop && resumeOnline?'9'.repeat(64):undefined}
          }
          if(req.op==='sendRefs'){
            sent.push(req)
            return {sealed:true,id:'center-id'}
          }
          throw new Error('unexpected '+req.op)
        }
      })
    },desktop)
    await page.waitForFunction(()=>calls>0)
    if (desktop) {
      await page.waitForFunction(async()=> (await host.local({op:'tasks'})).tasks.length>0)
      const [pending]=await page.evaluate(async()=> (await host.local({op:'tasks'})).tasks)
      assert.notEqual(pending.state,'failed','a missing generation must not invalidate the retained task')
    }
    assert.deepEqual(await page.evaluate(()=>sent),[])
    await page.evaluate(()=>{window.resumeOnline=true;window.dispatchEvent(new Event('online'))})
    await page.waitForFunction(()=>sent.length>0,null,{timeout:15000})
    await page.waitForFunction(async()=> !(await host.local({op:'tasks'})).tasks.length)
    const sent=await page.evaluate(()=>{host.dispose({forget:true});return window.sent})
    assert.equal(sent.length,1)
    assert.equal(sent[0].generation,desktop?'9'.repeat(64):undefined)
    assert.equal(sent[0].destinationTag,'8'.repeat(64))
    assert.equal(sent[0].items[0].path,'Reports/2026.pdf')
    console.log('PASS',desktop?'deferred authorization':'unreachable web journal key','recovers on reconnect with exactly one submission')
  }

  // A stale browser session may never be opened again. Only expired
  // metadata and parts may be reaped. Current snapshots stay intact.
  await page.goto(origin)
  const oldDb = await page.evaluate(async()=>{
    window.oldNames=(await indexedDB.databases()).map(e=>e.name)
    const {createSendJournal}=await import('./send-journal.js')
    const journal=createSendJournal({journalKey:'aa'.repeat(32)})
    await journal.ready
    const {name}= (await indexedDB.databases()).find(({name})=>name.startsWith('folio-send-journal-v1-v1:') && !window.oldNames.includes(name))
    for(const id of ['expired','active']) {
      const created = Date.now()-(id==='expired'?8:1)*86400000
      const part=await journal.putBlobPart(id,0,0,new Uint8Array([44,59,19]),created+7*86400000)
      if(!part.ok)throw Error('snapshot not saved')
      const saved=await journal.putTask({v:1,rev:1,id,created})
      if(!saved.ok)throw Error('task not saved')
    }
    journal.close()
    return name
  })
  await page.reload()
  await page.evaluate(async name=>{
    window.forbidden=[]
    for(const key of ['openCursor','getAll','get']) {
      const orig=IDBObjectStore.prototype[key]
      IDBObjectStore.prototype[key]=function(...args) {
        if(this.transaction.db.name===name)forbidden.push(key)
        return orig.apply(this,args)
      }
    }
    const {createSendJournal}=await import('./send-journal.js')
    window.activeSession=createSendJournal({journalKey:'bb'.repeat(32)})
    await activeSession.ready
    window.checkRows=async()=> {
      const get=req=>new Promise((res,rej)=>{req.onsuccess=()=>res(req.result);req.onerror=()=>rej(req.error)})
      const db=await get(indexedDB.open(name))
      const keys=await Promise.all(['tasks','blobs'].map(tbl=>get(db.transaction(tbl).objectStore(tbl).getAllKeys())))
      db.close()
      return keys
    }
  },oldDb)
  await page.waitForFunction(async()=> (await checkRows()).every(keys=>keys.length===1),null,{timeout:5000})
  assert.deepEqual(await page.evaluate(()=>checkRows()),[['active'],['active:0:0']])
  assert.deepEqual(await page.evaluate(()=>{activeSession.close();return forbidden}),[])
  console.log('PASS obsolete browser login reaps expired keys without reading private content or removing active tasks')
  assert.deepEqual(issues,[])
} finally {
  await browser.close()
}
