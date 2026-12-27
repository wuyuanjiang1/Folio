// Local browser preview only. All changes live in memory and disappear at reload.
// Simulates Linux console account login (HttpOnly cookie session kept in closure memory,
// never in localStorage/cookies, so sandboxed srcdoc previews work too) and original states.
// Demo account only: admin / islet-demo. Any other credential is rejected and never stored.
(() => {
  if (typeof window === 'undefined' || window.__isletNodeFixtureInstalled) return
  window.__isletNodeFixtureInstalled = true

  const params = new URLSearchParams(location.search)
  const initial = params.get('state') || ''
  const DEMO_NAME = 'admin'
  const DEMO_PASS = 'islet-demo'
  const DEMO_HINT = '演示账号 admin · 密码 islet-demo'
  const LOCAL_DEMO_KEY = '0'.repeat(64)

  let center = initial === 'readonly' ? 'ro' : 'rw'
  let n = 1
  const disk = {id:'test-system', name:'Ubuntu SSD', path:'/', system:true, available:true,
    total:2**40, free:Math.round(2**40*.58), center,
    roots:['/home/islet','/srv','/media','/mnt'].map((path,i)=>({
      id:'demo-'+i,path,canWrite:i<2,mode:['ro','rw','off','off'][i]
    }))}
  const data = {name:'Ubuntu Server', disks:[disk], online:initial!=='offline', adapter:true, pending:false,
    inherited:true, paused:initial==='paused', revision:'1'}

  // Session cookie jar simulation (HttpOnly semantics: UI must not read it, only send credentials).
  let authed = false // Preview defaults to logged out.
  let keyRequired = initial === 'key' || params.get('key') === '1'
  let keyUnlocked = false
  let rateLimited = initial === 'ratelimit'
  let loginFailures = 0
  const lockedDevice = initial === 'locked'

  const result = (d, status=200, extraHeaders={}) =>
    new Response(JSON.stringify(d), {status, headers:{'Content-Type':'application/json', ...extraHeaders}})

  function response() {
    disk.center = data.online ? center : 'off'
    for (const r of disk.roots) r.effective = !data.online || data.paused || disk.center==='off' || r.mode==='off' ? 'off' :
      disk.center==='rw' && r.mode==='rw' && r.canWrite ? 'rw' : 'ro'
    data.reconfirm = disk.roots.some(r => r.mode==='rw')
    data.revision = String(n)
    return result(data)
  }

  function headerValue(init, name) {
    const h = init.headers
    if (!h) return ''
    if (typeof h.get === 'function') return h.get(name) || ''
    for (const [k, v] of Object.entries(h)) if (k.toLowerCase() === name.toLowerCase()) return String(v)
    return ''
  }

  function parseBody(init) {
    if (init.body == null) return null
    if (typeof init.body === 'string') { try { return JSON.parse(init.body) } catch { return null } }
    if (typeof init.body === 'object') return init.body
    return null
  }

  async function handleApi(pathname, method, init) {
    // All console APIs require the custom node header.
    if (headerValue(init, 'X-Islet-Node') !== '1')
      return result({code:'origin', error:'请求来源不符，请重新打开本机管理页。'}, 403)

    // Original ?state=locked device gate.
    if (lockedDevice)
      return result({code:'device', error:'请使用管理员的 Tailscale 设备访问。'}, 403)

    // Optional extra transport key (Authorization: Bearer <demo local key>), checked before login like web.go.
    const bearerOk = headerValue(init, 'Authorization') === 'Bearer ' + LOCAL_DEMO_KEY
    if (keyRequired && bearerOk) keyUnlocked = true
    if (keyRequired && !keyUnlocked)
      return result({code:'key', error:'请输入本机管理密钥。'}, 401)

    if (pathname === '/api/login') {
      if (method !== 'POST') return result({code:'method', error:'请求方式不支持。'}, 405)
      if (rateLimited || loginFailures >= 5)
        return result({code:'rate', error:'登录尝试过于频繁，请稍后再试。'}, 429)
      if (!data.online)
        return result({code:'unavailable', error:'暂时无法向中心验证账号，请稍后重试。'}, 503)
      const body = parseBody(init)
      const name = body && typeof body.name === 'string' ? body.name.trim() : ''
      const password = body && typeof body.password === 'string' ? body.password : ''
      if (!name || !password)
        return result({code:'invalid', error:'请输入有效的用户名和密码。'}, 400)
      const okDemo = name === DEMO_NAME && password === DEMO_PASS
      if (!okDemo) {
        loginFailures++
        if (loginFailures >= 5) rateLimited = true
        return result({code:'login', error:'用户名、密码或管理员权限不正确。'}, 401)
      }
      loginFailures = 0
      authed = true
      return result({name:'admin', admin:true}, 200, {
        'Set-Cookie':'islet_node_session=demo; HttpOnly; SameSite=Strict; Path=/'
      })
    }

    if (pathname === '/api/logout') {
      if (method !== 'POST') return result({code:'method', error:'请求方式不支持。'}, 405)
      authed = false
      keyUnlocked = false
      return result({ok:true}, 200)
    }

    // Session cookie is only sent with same-origin/include credentials (never 'omit').
    const sendsCookie = init.credentials !== 'omit'
    if (pathname === '/api/session') {
      if (method !== 'GET') return result({code:'method', error:'请求方式不支持。'}, 405)
      if (!authed || !sendsCookie)
        return result({code:'login', error:'请使用中心管理员账号登录。'}, 401)
      return result({name:'admin', admin:true}, 200)
    }

    if (pathname === '/api/library') {
      if (method !== 'POST') return result({error:'仅接受 POST 请求。'}, 405)
      if (!authed || !sendsCookie) return result({code:'login', error:'请先登录。'}, 401)
      if (!window.isletLibraryFixture) return result({error:'文件索引样例未加载。'}, 503)
      try {
        window.isletFixtureOptions({platform:'linux',denied:false,canTransfer:true})
        return result({data:window.isletLibraryFixture(parseBody(init))},200)
      } catch(e) { return result({error:e.message},400) }
    }

    if (pathname === '/api/shares') {
      if (!authed || !sendsCookie)
        return result({code:'login', error:'请使用中心管理员账号登录。'}, 401)
      if (method !== 'POST') return response()
      const change = parseBody(init)
      if (!change) return result({error:'配置格式不正确。'}, 400)
      if (change.revision !== String(n)) return result({error:'配置已变化，请重新读取后再修改。'}, 409)
      if ((change.roots?.some(r=>r.mode==='rw') || change.paused===false && data.reconfirm) && !change.confirmWrite)
        return result({error:'读写需要确认。'}, 403)
      if (change.paused != null) data.paused = change.paused
      if (change.roots) {
        for (const r of disk.roots) r.mode = change.roots.find(x=>x.id===r.id)?.mode || 'off'
        data.inherited = false
      }
      n++
      return response()
    }

    return result({error:'离线预览不支持此请求。'}, 404)
  }

  window.fetch = async (input, options={}) => {
    const rawUrl = typeof input === 'string' || input instanceof URL ? String(input) : input.url
    const origin = String(location.origin || '')
    const base = /^https?:\/\//i.test(origin) ? origin : 'http://127.0.0.1'
    let url
    try { url = new URL(rawUrl, base) } catch { return result({error:'离线预览不支持此请求。'}, 404) }
    const method = String(options.method || input?.method || 'GET').toUpperCase()
    const isLocal = url.origin === base || (base !== 'http://127.0.0.1' && url.origin === origin)
    if (isLocal || url.pathname.startsWith('/api/'))
      return handleApi(url.pathname, method, options)
    return result({error:'离线预览不支持此请求。'}, 404)
  }

  // Demo-only hint and one-shot autofill on the simulated account login page.
  // Never records or retains user input; stops auto-filling once a real user edits a field.
  let touched = false
  let filledForMount = false
  let scheduled = false

  function nativeSet(input, value) {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const desc = Object.getOwnPropertyDescriptor(proto, 'value')
    if (desc && desc.set) desc.set.call(input, value)
    else input.value = value
    input.dispatchEvent(new Event('input', {bubbles:true}))
    input.dispatchEvent(new Event('change', {bubbles:true}))
  }

  function findLoginForm() {
    const scope = document.getElementById('console') || document.body
    if (!scope) return null
    const headings = Array.from(scope.querySelectorAll('h1, h2, h3'))
    const heading = headings.find(h => (h.textContent || '').includes('登录共享管理'))
    if (!heading) return null
    const card = heading.closest('.login, .access, .login-box, .login-card, form, main, section, div') || scope
    const password = Array.from(scope.querySelectorAll('input[type="password"]')).find(i => !i.hidden && i.type === 'password')
    const textInputs = Array.from(scope.querySelectorAll('input')).filter(i =>
      !i.hidden && ['text', 'email', ''].includes(i.type) && !i.disabled)
    const username = textInputs.find(i => /user|name/i.test(i.name || i.id || i.autocomplete || '')) || textInputs[0]
    if (!password || !username || password === username) return null
    const form = username.form || password.form || heading.closest('main, section, .login-card, .login-box, .access-box') || scope
    // Avoid mistaking the single-field local management key screen for account login.
    if (password === document.querySelector('input[aria-label="管理密钥"]') && !username.form) return null
    return {heading, username, password, form, card}
  }

  function setupLoginDemo() {
    const found = findLoginForm()
    if (!found) {
      if (!document.querySelector('h1, h2, h3')?.textContent?.includes('登录共享管理')) {
        touched = false
        filledForMount = false
      }
      return false
    }
    const {username, password, form, heading} = found
    // Only show the demo account hint inside the simulated login view.
    if (!document.querySelector('[data-fixture-demo-hint]')) {
      const hint = document.createElement('p')
      hint.setAttribute('data-fixture-demo-hint', '1')
      hint.className = 'auth-hint fixture-demo-hint'
      hint.textContent = DEMO_HINT
      const anchor = heading.parentElement || form
      if (form && form.parentElement) form.after(hint)
      else anchor.append(hint)
    }
    if (!touched && !filledForMount && !username.value && !password.value) {
      filledForMount = true
      nativeSet(username, DEMO_NAME)
      nativeSet(password, DEMO_PASS)
      return true
    }
    return false
  }

  document.addEventListener('input', (e) => {
    if (e.isTrusted && (e.target?.type === 'password' || e.target instanceof HTMLInputElement)) touched = true
  }, true)
  document.addEventListener('keydown', (e) => {
    if (e.isTrusted && e.target instanceof HTMLInputElement) touched = true
  }, true)

  const scheduleSetup = () => {
    if (scheduled) return
    scheduled = true
    setTimeout(() => { scheduled = false; setupLoginDemo() }, 20)
  }
  const observer = new MutationObserver(scheduleSetup)
  if (document.documentElement) observer.observe(document.documentElement, {childList:true, subtree:true})
  else addEventListener('DOMContentLoaded', () => observer.observe(document.documentElement, {childList:true, subtree:true}), {once:true})
  scheduleSetup()

  window.fixture = {
    conflict(){n++},
    center(value){center=value},
    online(value){data.online=!!value},
    state(){return JSON.parse(JSON.stringify(data))},
    expire(){authed=false},
    rateLimit(value=true){rateLimited=!!value; loginFailures=0},
    localKey(value=true){keyRequired=!!value; keyUnlocked=false},
    autofill(){return setupLoginDemo()},
    demo:{name:DEMO_NAME, password:DEMO_PASS, hint:DEMO_HINT, localKey:LOCAL_DEMO_KEY},
  }
})()
