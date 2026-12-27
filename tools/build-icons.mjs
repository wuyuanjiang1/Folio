// Render the approved SVGs into native resources. Run on macOS after npm ci in macos/desktop/ui.
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { chromium } = createRequire(join(root, 'macos/desktop/ui/package.json'))('playwright-core')
const mac = join(root, 'macos/desktop/src-tauri/icons')
const win = join(root, 'windows/host/icons')
const artwork = readFileSync(join(root, 'windows/ui/mark.svg'), 'utf8')
const tray = readFileSync(join(mac, 'tray.svg'), 'utf8')

function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(images.length, 4)
  let pos = head.length
  for (const [i, { size, png }] of images.entries()) {
    const offset = 6 + 16 * i
    head[offset] = head[offset + 1] = size === 256 ? 0 : size
    head.writeUInt16LE(1, offset + 4)
    head.writeUInt16LE(32, offset + 6)
    head.writeUInt32LE(png.length, offset + 8)
    head.writeUInt32LE(pos, offset + 12)
    pos += png.length
  }
  return Buffer.concat([head, ...images.map(({ png }) => png)])
}

const browser = await chromium.launch({
  executablePath: process.env.TEST_BROWSER || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  headless: true,
})
const temp = mkdtempSync(join(tmpdir(), 'folio-art-'))
try {
  const page = await browser.newPage()
  async function render(svg, size, inset = 0, shadow = false) {
    const data = await page.evaluate(async ({ svg, size, inset, shadow }) => {
      const scale = size <= 256 ? 4 : 2
      const side = size * scale
      const image = new Image()
      // Render the vector at the requested supersampled resolution.
      const xml = svg.replace(/<svg[^>]+>/, tag =>
        tag.replace(/ (width|height)="\d+"/g, (_, k) => ' ' + k + '="' + side + '"'),
      )
      image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml)
      await image.decode()
      const high = document.createElement('canvas')
      high.width = high.height = side
      const pen = high.getContext('2d')
      if (shadow) {
        pen.shadowColor = 'rgba(15,39,47,.24)'
        pen.shadowBlur = side * .03
        pen.shadowOffsetY = side * .018
      }
      pen.drawImage(image, side * inset, side * inset, side * (1 - 2 * inset), side * (1 - 2 * inset))
      const native = document.createElement('canvas')
      native.width = native.height = size
      const ctx = native.getContext('2d')
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(high, 0, 0, size, size)
      const edges = [0, size - 1]
      const alpha = (x, y) => ctx.getImageData(x, y, 1, 1).data[3]
      if (edges.some(x => edges.some(y => alpha(x, y) > 8)) || alpha(size / 2, size / 2) < 180)
        throw Error('Icon transparency check failed at ' + size)
      return native.toDataURL().split(',')[1]
    }, { svg, size, inset, shadow })
    return Buffer.from(data, 'base64')
  }
  const images = []
  for (const size of [16, 20, 24, 32, 40, 48, 64, 128, 256]) images.push({ size, png: await render(artwork, size) })
  writeFileSync(join(win, 'icon.ico'), ico(images))
  writeFileSync(join(win, 'icon.png'), images.at(-1).png)
  const set = join(temp, 'Folio.iconset')
  mkdirSync(set)
  const retina = new Map()
  for (const size of [16, 32, 64, 128, 256, 512, 1024])
    retina.set(size, await render(artwork, size, .088, true))
  for (const size of [16, 32, 128, 256, 512]) {
    const name = 'icon_' + size + 'x' + size
    writeFileSync(join(set, name + '.png'), retina.get(size))
    writeFileSync(join(set, name + '@2x.png'), retina.get(size * 2))
  }
  for (const [name, size] of Object.entries({ '32x32': 32, '64x64': 64, '128x128': 128, '128x128@2x': 256, icon: 512 }))
    writeFileSync(join(mac, name + '.png'), retina.get(size))
  writeFileSync(join(mac, 'tray-macos-template.png'), await render(tray, 44, .06))
  execFileSync('iconutil', ['-c', 'icns', set, '-o', join(mac, 'icon.icns')])
} finally {
  rmSync(temp, { recursive: true, force: true })
  await browser.close()
}
