#!/usr/bin/env python3
"""Sync static resources and the common test fixture. No production build imports a fixture."""
import argparse
import json
from pathlib import Path

base = Path(__file__).resolve().parents[1]
args = argparse.ArgumentParser()
args.add_argument("--mac", type=Path, default=base / "macos", help="Path to the Apple Silicon project")
args.add_argument("--check", action="store_true")
opt = args.parse_args()
if not (opt.mac / 'desktop/ui/src/App.tsx').is_file():
    args.error("No Mac project in that location")

windows = base / 'windows/ui'
hub = base / 'center/internal/httpui/web'
node = base / 'center/cmd/link-node/web'
mac = opt.mac / 'desktop/ui/src/shared'
errors = []
todo = []
art = (windows / 'mark.svg').read_text(encoding='utf-8').strip()
stylekit = windows / 'stylekit.js'
lines = stylekit.read_text(encoding='utf-8').splitlines(keepends=True)
asset, = (i for i, line in enumerate(lines) if line.startswith("const folioArtwork = "))
generated = "const folioArtwork = " + json.dumps(art, ensure_ascii=False) + "\n"
if lines[asset] != generated:
    if opt.check:
        errors.append(str(stylekit))
    else:
        lines[asset] = generated
        stylekit.write_text("".join(lines), encoding='utf-8')
for path in (hub / 'mark.svg', node / 'mark.svg', opt.mac / 'desktop/ui/public/islet.svg'):
    todo.append((windows / 'mark.svg', path))
for dest in (hub, node, mac):
    for name in ('stylekit.js', 'stylekit.css', 'library.js', 'library.css', 'delivery.js', 'send-places.js', 'sender.js', 'send-journal.js', 'send.js', 'send.css', 'quick.js', 'quick.css', 'clipboard.js', 'clipboard.css', 'alerts.js'):
        todo.append((windows/name, dest/name))
for name in ('harbor.js', 'harbor.css'):
    todo.append((windows/name, mac/name))
todo.append((hub/'browser-downloads.js', node/'browser-downloads.js'))
for root in (base/'center', base/'windows', opt.mac):
    todo.append((base/'tools/library-fixture.js', root/'tests/library-fixture.js'))

# Snapshot each input once. Reject a test runner accidentally saved over a
# production module before writing any of the three copies.
inputs = {source: source.read_bytes() for source in dict.fromkeys(src for src, _ in todo)}
for source, content in inputs.items():
    if source.suffix != '.js' or source.parent == base / 'tools':
        continue
    if b"'node:" in content or b'"node:' in content:
        raise SystemExit(f"Node-only import in browser module: {source}")
    if source.name == 'sender.js' and b'export function createSender(' not in content:
        raise SystemExit(f"Missing shared sender entry point: {source}")

for source, dest in todo:
    content = inputs[source]
    if dest.is_file() and dest.read_bytes() == content:
        continue
    if opt.check:
        errors.append(str(dest))
    else:
        dest.parent.mkdir(exist_ok=True, parents=True)
        dest.write_bytes(content)
# These sources are intentionally mirrored in the independently buildable
# projects. Check only full checkouts and never overwrite native code.
if opt.check and all((base / root / 'go.mod').is_file()
                     for root in ('center', 'windows/storage')) and (opt.mac / 'link/go.mod').is_file():
    for name in ('lan_agent.go', 'lan_control.go', 'lan_wire.go', 'lan_push.go', 'library_wire.go'):
        common = (base / 'center/pkg/deviceindex' / name).read_text(encoding='utf-8')
        for dest, pkg in ((opt.mac / 'link/pkg/deviceindex' / name, 'deviceindex'),
                          (base / 'windows/storage/internal/link' / name, 'link')):
            expected = common.replace('\npackage deviceindex\n', f'\npackage {pkg}\n', 1)
            if not dest.is_file() or dest.read_text(encoding='utf-8') != expected:
                errors.append(str(dest))
    for source, dest in (
        (opt.mac / 'desktop/src-tauri/src/send_files.rs', base / 'windows/host/src/send_files.rs'),
        (opt.mac / 'link/cmd/link-desktop/localqueue.go', base / 'windows/storage/cmd/islet-storage/localqueue.go'),
    ):
        if not dest.is_file() or source.read_text(encoding='utf-8') != dest.read_text(encoding='utf-8'):
            errors.append(str(dest))
if errors:
    raise SystemExit("Out of sync: " + ', '.join(errors))
