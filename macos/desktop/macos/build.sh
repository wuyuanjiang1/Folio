#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(cd .. && pwd -P)"
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || { echo "请在 Apple 芯片的 Mac 上运行。"; exit 1; }
export MACOSX_DEPLOYMENT_TARGET=13.0
export TAURI_ENV_TARGET_TRIPLE=aarch64-apple-darwin
export CARGO_TARGET_DIR="$PWD/target"
WORKER="$PWD/storage/cloudreve-storage-aarch64-apple-darwin"
MAIN="$CARGO_TARGET_DIR/aarch64-apple-darwin/release/cloudreve-desktop"
[ -s ui/dist/index.html ] && [ -s "$WORKER" ] || { echo "缺少界面资源或共享服务，请完整解压构建包。"; exit 1; }
plutil -lint macos/Host/Info.plist
xcrun lipo "$WORKER" -verify_arch arm64
xcrun swiftc -swift-version 5 -parse-as-library -typecheck -target arm64-apple-macosx13.0 macos/Host/AggregationBridge.swift macos/Host/Notify.swift
echo "3/5  编译主程序、菜单栏和 Finder 服务"
cargo build --locked --release --target aarch64-apple-darwin -p cloudreve-desktop --bin cloudreve-desktop --features tauri/custom-protocol
xcrun lipo "$MAIN" -verify_arch arm64
echo "4/5  生成应用、进行本机签名并校验"
mkdir -p "$ROOT/交付"
OUT="$(mktemp -d "$ROOT/交付/Build-$(date +%Y%m%d-%H%M%S)-XXXXXX")"
APP="$OUT/Folio.app"
MACOS="$APP/Contents/MacOS"
mkdir -p "$MACOS" "$APP/Contents/Resources"
install -m 755 "$MAIN" "$MACOS/cloudreve-desktop"
install -m 755 "$WORKER" "$MACOS/cloudreve-storage"
install -m 644 src-tauri/icons/icon.icns "$APP/Contents/Resources/icon.icns"
install -m 644 macos/Host/Info.plist "$APP/Contents/Info.plist"
# Menu bar support must not hide Folio from the Dock or the app switcher.
python3 -c 'import sys, plistlib, pathlib
bundle = pathlib.Path(sys.argv[1]) / "Contents"
info = plistlib.loads((bundle / "Info.plist").read_bytes())
if info.get("LSUIElement") or info.get("LSBackgroundOnly") or not (bundle / "Resources" / info["CFBundleIconFile"]).is_file():
    sys.exit("Folio 缺少 Dock 图标或被配置成后台应用")' "$APP"
mkdir "$APP/Contents/Resources/Notices"
cp "$ROOT"/许可/* "$APP/Contents/Resources/Notices/"
cp "$ROOT/LICENSE-IsletDrive" "$APP/Contents/Resources/Notices/Link-MIT"
cp "$ROOT/LICENSE" "$APP/Contents/Resources/Notices/Folio-LICENSE"
cp "$ROOT/NOTICE.md" "$APP/Contents/Resources/Notices/Folio-NOTICE.md"
cp LICENSE "$APP/Contents/Resources/Notices/Desktop-LICENSE"
codesign --force --sign - --timestamp=none --identifier local.cloudreve.desktop.link.storage "$MACOS/cloudreve-storage"
codesign --force --sign - --timestamp=none "$APP"
codesign --verify --strict --verbose=2 "$MACOS/cloudreve-storage"
codesign --verify --deep --strict --verbose=2 "$APP"
[ "$(xcrun lipo -archs "$MACOS/cloudreve-desktop")" = arm64 ]
[ "$(xcrun lipo -archs "$MACOS/cloudreve-storage")" = arm64 ]
[ ! -d "$APP/Contents/PlugIns" ]
# Store Unicode notice names with the ZIP UTF-8 flag, preserving Unix file modes.
python3 -m zipfile -c "$OUT/Folio-1.5.0-arm64.zip" "$APP"
echo "5/5  已生成 $APP"
echo "测试版未安装。切换前请先退出旧版，避免同一身份同时连接。"
echo "已生成 $OUT/Folio-1.5.0-arm64.zip"
