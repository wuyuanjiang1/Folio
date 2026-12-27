"""Build a standalone mockup. No test scripts or sample records enter the app."""
from pathlib import Path
import base64
import re

root = Path(__file__).resolve().parents[1]
dist = root / "desktop/ui/dist"
out = root / "交付" / "1.5.0"
out.mkdir(exist_ok=True, parents=True)
# Match the stylesheets that Vite actually linked, in source order. Other
# CSS assets can be dynamically injected by the library component.
index = (dist / "index.html").read_text()
styles = re.findall(r'href="/?([^"]+\.css)"', index)
if not styles:
    raise SystemExit("未找到前端样式表")
style = "\n".join((dist / name).read_text() for name in styles)
js, = (dist / "assets").glob("*.js")
icon = "data:image/svg+xml;base64," + base64.b64encode((dist / "islet.svg").read_bytes()).decode()
script = js.read_text().replace("/islet.svg", icon)
fixture = (root / "tests/library-fixture.js").read_text() + "\n;window.isletFixtureOptions({platform:'mac'});\n" + (root / "tests/browser-fixture.js").read_text()
fixture = fixture.replace("window.calls.push(structuredClone({ cmd, args, op: args.payload?.Op ?? cmd }))", "")
html = """<!DOCTYPE html>
<html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'">
<title>Folio 书匣 · 离线交互预览</title>
<style>""" + style + """
body {min-width:700px;overflow:auto}
.shell {height:calc(100vh - 28px);min-height:490px}
#sample {height:28px;background:var(--active);color:var(--accent);display:grid;place-items:center;font-size:12px}
</style>
<body><div id="sample">离线预览 · 使用示例数据，所有操作仅在本页模拟</div><div id="root"></div>
<script>
for (const k of ['indexedDB','BroadcastChannel','Notification']) try {Object.defineProperty(window,k,{value:undefined,configurable:true})} catch {}
try {Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true})} catch {}
try {Object.defineProperty(document,'execCommand',{value:()=>false,configurable:true})} catch {}
""" + fixture + """</script><script type="module">""" + script.replace("</script",r"<\/script") + """</script>
</body></html>"""
(out / "Folio-交互预览.html").write_text(html, encoding="utf-8")
