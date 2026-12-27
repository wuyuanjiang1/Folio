#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export MACOSX_DEPLOYMENT_TARGET=13.0 TAURI_ENV_TARGET_TRIPLE=aarch64-apple-darwin
export CARGO_BUILD_JOBS=4 CARGO_PROFILE_RELEASE_OPT_LEVEL=1 CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 CARGO_PROFILE_RELEASE_STRIP=debuginfo
export TMPDIR="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
# Prevent local paths from leaking through Rust panic locations in release builds.
if [[ -z "${RUSTFLAGS:-}" && -z "${CARGO_ENCODED_RUSTFLAGS:-}" ]]; then
  export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$HOME=/home/builder"$'\x1f'"--remap-path-prefix=$PWD=/build/folio/macos"
fi
echo "1/5  重建前端"
bash tools/maintain.sh ui
python3 tools/preview.py
echo "2/5  测试并编译存储进程"
bash tools/maintain.sh worker
bash tools/maintain.sh manifest
(cd desktop && cargo test --locked --release --target aarch64-apple-darwin --lib --features tauri/custom-protocol)
bash desktop/macos/build.sh
