#!/usr/bin/env python3
"""Refresh the build-input checksum list after reviewing an intentional source change."""
from pathlib import Path
import hashlib, os
desktop = Path(__file__).resolve().parents[1] / 'desktop'
target = desktop.parent/'components.sha256'
def included():
    for name in ["Cargo.toml","Cargo.lock","LICENSE","macos/build.sh","macos/Host/Info.plist",
                 "macos/Host/AggregationBridge.swift","macos/Host/Notify.swift","src-tauri/Cargo.toml","src-tauri/build.rs",
                 "src-tauri/tauri.conf.json","src-tauri/tauri.macos.conf.json",
                 "storage/cloudreve-storage-aarch64-apple-darwin"]:
        yield desktop/name
    for name in ["src-tauri/src","src-tauri/capabilities","src-tauri/icons","ui/dist"]:
        for path in (desktop/name).rglob("*"):
            if path.is_file() and not any(x.startswith('.') for x in path.relative_to(desktop).parts):
                yield path
def main():
    items=[]
    for p in sorted(included(),key=lambda p:p.relative_to(desktop).as_posix()):
        rel=p.relative_to(desktop).as_posix()
        if not p.is_file() or p.is_symlink() or desktop.resolve() not in p.resolve().parents or '\n' in rel or '\\' in rel:
            raise SystemExit('Invalid build input '+rel)
        items.append(hashlib.sha256(p.read_bytes()).hexdigest()+'  '+rel+'\n')
    if not (desktop/'ui/dist/index.html').is_file():raise SystemExit('Missing ui/dist/index.html')
    out=target.with_suffix('.sha256.tmp')
    out.write_bytes(''.join(items).encode('utf8'))
    os.replace(out,target)
    print('已更新构建输入清单，共',len(items),'项。')
if __name__=='__main__':main()
