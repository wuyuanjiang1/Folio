#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd -P)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
  echo "请在原生 Apple Silicon 终端运行。"
  exit 1
fi
case "${1:-check}" in
 check)
  [ -f components.sha256 ] || { echo "尚未生成组件清单，请先运行 bash build-mac.sh。"; exit 1; }
  (cd desktop && shasum -a 256 -c ../components.sha256 > /dev/null)
  plutil -lint desktop/macos/Host/Info.plist
  xcrun swiftc -swift-version 5 -parse-as-library -typecheck -target arm64-apple-macosx13.0 desktop/macos/Host/AggregationBridge.swift desktop/macos/Host/Notify.swift
  xcrun lipo desktop/storage/cloudreve-storage-aarch64-apple-darwin -verify_arch arm64
  /usr/bin/python3 tools/check_worker.py
  ;;
 ui)
  (cd desktop/ui && npm ci --no-fund --no-audit --ignore-scripts && npm run lint && npm run build)
  python3 tools/notices.py
  ;;
 worker)
  mkdir -p "$ROOT/desktop/storage"
  WORKER="$ROOT/desktop/storage/cloudreve-storage-aarch64-apple-darwin"
  export TMPDIR="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
  (cd link && export CGO_ENABLED=0 GOARCH=arm64 GOOS=darwin && go test -mod=readonly -count=1 ./pkg/deviceindex ./cmd/link-desktop && go build -mod=readonly -buildvcs=false -trimpath -ldflags '-s -w' -o "$WORKER.next" ./cmd/link-desktop)
  xcrun lipo "$WORKER.next" -verify_arch arm64
  /usr/bin/python3 tools/check_worker.py "$WORKER.next"
  mv -f "$WORKER.next" "$WORKER"
  echo "存储服务已重建，请检查输出后更新组件清单。"
  ;;
 manifest)
  /usr/bin/python3 tools/manifest.py
  ;;
 *)
  echo "用法  /bin/bash tools/maintain.sh [check|ui|worker|manifest]"
  exit 2
  ;;
esac
