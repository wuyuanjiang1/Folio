// Builds an offline preview, outside all four applications.
// Uses esbuild from the Mac UI build in macos/desktop/ui.
import { readFileSync as read, writeFileSync as write, readdirSync as files, mkdirSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mac = resolve(process.argv[2] || join(root, 'macos'))
const out = resolve(process.argv[3] || join(root, 'build/preview'))
const esbuild = createRequire(join(mac, 'desktop/ui/package.json'))('esbuild')
const source = (file) => read(file, 'utf8')
const embedded = (file) => 'data:image/svg+xml;base64,' + read(file).toString('base64')
const escapeScript = (str) => str.replace(/<\/script/gi, '<\\/script')
const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src blob: data:; connect-src 'none'; base-uri 'none'; form-action 'none'"
// Even if the browser allows a native picker, this document only operates
// on examples. Keep real browser downloads and durable storage out of it.
const mockDownloads = {
  name: 'offline-downloads',
  setup(build) {
    build.onLoad({ filter: /[/\\]browser-downloads\.js$/ }, () => ({
      loader: 'js',
      contents: `export function createBrowserDownloads() {
        return {
          async local(req) { return window.isletLocalFixture(req) },
          async download(entries) {
            return window.isletQueueFixture(entries.map(e => ({
              path: [e.label || e.name, e.path].filter(Boolean).join('/'),
              size: e.size, dir: e.dir, modified: e.modified
            })))
          },
          dispose() {}
        }
      }`,
    }))
  },
}
const pages = {}
for (const [id, dir, test] of [
  ['mac', join(mac, 'desktop/ui/dist'), join(mac, 'tests/browser-fixture.js')],
  ['windows', join(root, 'windows/ui'), join(root, 'windows/tests/browser-fixture.js')],
  ['linux', join(root, 'center/cmd/link-node/web'), join(root, 'center/tests/node-fixture.js')],
  ['center', join(root, 'center/internal/httpui/web'), join(root, 'center/tests/browser-fixture.js')],
]) {
  const index = source(join(dir, 'index.html'))
  const body = index.match(/<body[^>]*>([\s\S]*?)<\/body>/i)[1].replace(/<script[\s\S]*?<\/script>/gi, '')
  let css = Array.from(index.matchAll(/href="\/?([^"]+\.css)"/g), (x) => source(join(dir, x[1]))).join('\n')
  const entry = index.match(/src="\/?([^"]+\.js)"/)[1]
  let js
  if (id === 'mac') {
    js = source(join(dir, entry))
    for (const file of files(join(dir, 'assets')).filter((s) => s.endsWith('.svg')))
      css = css.replaceAll('/assets/' + file, embedded(join(dir, 'assets', file)))
    js = js.replaceAll('/islet.svg', embedded(join(dir, 'islet.svg')))
    css +=
      '\n.demo-lights{position:absolute;z-index:19;left:13px;top:13px;width:12px;height:12px;border-radius:50%;background:#ff6159;box-shadow:20px 0 #ffbe2f,40px 0 #2acb40;pointer-events:none}'
  } else {
    const script = await esbuild.build({
      absWorkingDir: dir,
      entryPoints: [entry],
      bundle: true,
      write: false,
      treeShaking: true,
      plugins: [mockDownloads],
      legalComments: 'none',
      format: 'iife',
      target: 'es2022',
      minify: true,
      define: id === 'center' ? { 'window.location.origin': '"http://offline.fixture"' } : {},
    })
    js = script.outputFiles[0].text
    if (id !== 'linux') js = js.replaceAll('/mark.svg', embedded(join(dir, 'mark.svg')))
  }
  const fixture = source(join(root, 'tools/library-fixture.js')) + '\n;window.isletFixtureOptions({platform:' + JSON.stringify(id) + '});\n' + source(test)
  const demo = `(() => {
    const styles=['light','dark','auto']
    let start=window.name
    const data=new Map([['islet-theme',styles.includes(start)?start:'light']])
    const mem={getItem:k=>data.get(k)||null,setItem:(k,v)=>data.set(k,String(v)),removeItem:k=>data.delete(k)}
    for(const k of ['localStorage','sessionStorage'])try{Object.defineProperty(window,k,{value:mem})}catch{}
    // All four samples use disposable state. Never show a real notification,
    // synchronize with a signed-in tab, or read the system clipboard.
    for(const k of ['indexedDB','BroadcastChannel','Notification'])try{Object.defineProperty(window,k,{value:undefined,configurable:true})}catch{}
    try{Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true})}catch{}
    try{Object.defineProperty(document,'execCommand',{value:()=>false,configurable:true})}catch{}
    addEventListener('message',e=>{
      if(e.source!==parent||!styles.includes(e.data?.mode))return
      data.set('islet-theme',e.data.mode)
      window.dispatchEvent(new StorageEvent('storage',{key:'islet-theme',newValue:e.data.mode}))
    })
    window.addEventListener('islet-theme',e=>{
      if(window.parent!==window)parent.postMessage({previewMode:e.detail.mode},'*')
    })
    window.addEventListener('beforeunload',e=>e.stopImmediatePropagation(),true)
  })();`
  pages[id] =
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${CSP}"><style data-id-lib-css>${css}</style></head>
  <body>${id === 'mac' ? '<div class="demo-lights"></div>' : ''}${body}<script>${demo}\n${escapeScript(fixture)}\n</script><script type="module">${escapeScript(js)}\n</script></body></html>`
}
mkdirSync(out, { recursive: true })
const output = source(join(root, 'tools/preview-shell.html')).replace('<!-- FOLIO_MARK -->', () => source(join(root, 'windows/ui/mark.svg'))).replace('/* RAW_PAGES */null', () =>
  escapeScript(JSON.stringify(pages)),
)
write(join(out, '四端交互预览.html'), output)
console.log('Created ' + Buffer.byteLength(output) + ' byte offline preview.')
