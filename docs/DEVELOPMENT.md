# 从源码构建 Folio

下载 [v1.5.0 对应源码](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Source.tar.gz)，或在干净目录执行以下命令。本文未标出工作目录的命令均从仓库根目录运行。

```sh
git clone --branch v1.5.0 --depth 1 https://github.com/wuyuanjiang1/Folio.git
cd Folio
python3 tools/sync-design.py --check
```

| 目录 | 作用 | 主要依赖 |
| --- | --- | --- |
| [center](../center/) | 管理中心、网页、Linux 节点与迁移工具 | Go 1.26.5 |
| [macos](../macos/) | Apple 芯片桌面端与存储进程 | Xcode 命令行工具、Go、Rust、Node.js、npm、Python 3 |
| [windows](../windows/) | x64 桌面端、存储进程与安装器 | Windows SDK、MSVC、Go、Rust、NSIS |
| [tools](../tools/) | 共享组件同步、演示数据和交互预览 | Python 3、Node.js、Chromium 内核浏览器 |

本版使用 Go 1.26.5、Rust 1.95.0 和 Node.js 26。首次构建需联网获取锁定依赖。保留各模块的 `go.sum`、`Cargo.lock` 与 `package-lock.json`。工程内的旧模块名、程序名和数据目录供升级兼容使用。

## 中心与 Linux

只构建 Linux x86_64 发行包时，执行 `sh center/tools/build-linux.sh`。脚本在 `center/dist/linux-amd64/` 写入五个静态程序和许可文件。运行方式见[中心快速上手](../center/README.md)和[节点控制台](../center/NODE-WEB.md)。

在当前开发机上联调时，为测试建一个专用临时目录。目录及其祖先路径不要以点开头，路径尽量短，便于创建 Unix 套接字。测试只应使用临时配置和合成数据。

```bash
export TMPDIR="$(mktemp -d "$PWD/FolioTestXXXXXX")"
export ISLET_TEST_SCRATCH="$TMPDIR" LOCALQUEUE_TEST_ROOT="$TMPDIR"
(
  cd center
  go vet ./...
  go test -race -count=1 -timeout=8m ./...
  python3 tests/managed_node.py -race
  CGO_ENABLED=0 go test -count=1 -timeout=8m ./...
  CGO_ENABLED=0 go build -buildvcs=false -trimpath -o islet ./cmd/islet
  CGO_ENABLED=0 go build -buildvcs=false -trimpath -o islet-import ./cmd/islet-import
)
python3 center/tests/smoke.py "$PWD/center/islet"
python3 center/tests/init_parallel.py "$PWD/center/islet"
python3 center/tests/migration.py "$PWD/center/islet" "$PWD/center/islet-import"
```

`-race` 需要 C 编译器和启用 CGO 的原生 Go 工具链。`managed_node.py` 在支持 Unix 套接字的平台上通过 Go overlay 加入测试用的节点配置。

## macOS

使用 Apple 芯片 Mac 的原生终端。下面的构建包括前端依赖安装、静态检查、Go 与 Rust 测试、Swift 桥接编译、打包和本机签名。生成的应用和 ZIP 位于 `macos/交付/Build-*/`。

```bash
(cd macos/link && go vet ./... && go test -race -count=1 -timeout=8m ./...)
(cd macos && bash build-mac.sh && bash tools/maintain.sh check)
```

完成上面的原生中心构建后，可用刚生成的存储进程做端到端验证。脚本会启动独立的临时中心。

```bash
worker="$PWD/macos/desktop/storage/cloudreve-storage-aarch64-apple-darwin"
for test in center_send center_downloads center_library
do
  python3 "macos/tests/$test.py" --nas "$PWD/center/islet" \
    --worker "$worker" --smoke-dir "$PWD/center/tests" || exit 1
done
```

## Windows

在 x64 开发者 PowerShell 进入 `windows`，分别运行 `.\build-windows.ps1` 和 `.\build-windows.ps1 -WithoutWinFsp`。也可在 Apple 芯片 Mac 上按[交叉构建指南](../windows/tools/CROSS-BUILD.md)生成这两种安装文件。程序运行时需要 WebView2 Runtime。只有使用只读盘符时才需要安装 WinFsp。

在 Windows x64 上对两个存储进程配置分别执行测试。将 `LOCALQUEUE_TEST_ROOT` 设到新建的普通本地测试目录，避开真实共享及系统路径。路径保护测试需要测试账号能在该目录创建文件和目录的符号链接。

```powershell
Push-Location windows\storage
go test -count=1 ./...
go test -count=1 -tags without_winfsp ./...
Pop-Location
Push-Location windows\host
cargo test --locked
cargo test --locked --features without-winfsp
Pop-Location
python windows\tests\installer_static.py
```

在 Windows 本机完成构建后，可额外验证从临时中心下载文件。以下命令在仓库根目录执行。

```powershell
Push-Location center
go build -trimpath -o islet.exe ./cmd/islet
Pop-Location
python windows\tests\downloads.py --nas center\islet.exe --smoke-dir center\tests --new windows\payload\islet-storage.exe
python windows\tests\downloads.py --nas center\islet.exe --smoke-dir center\tests --new windows\build\without-winfsp\payload\islet-storage.exe
```

[盘符迁移测试](../windows/tests/migration.py)另需准备兼容的旧版存储进程、WinFsp 和空闲盘符。请在测试机运行，传入同样的 `--nas`、`--smoke-dir`，用 `--old` 指向旧版、`--new` 指向新版支持盘符的存储进程。

## 四端界面

改动共享资源先看[四端界面说明](UI.md)。仅运行前端测试时，先在 `macos/desktop/ui` 执行 `npm ci --no-fund --no-audit --ignore-scripts`、`npm run lint` 和 `npm run build`。已跑完 Mac 构建可直接执行下面的命令。按本机环境修改浏览器路径。

```bash
export TEST_BROWSER="/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
export PLAYWRIGHT_CORE="$PWD/macos/desktop/ui/node_modules/playwright-core/index.mjs"
export PLAYWRIGHT_CORE_MODULE="$PLAYWRIGHT_CORE"
npm test
for test in windows/tests/*.mjs macos/tests/*.mjs
do
  node "$test" || exit 1
done
for test in browser-downloads web-permissions node-login node-library library-live send-live quick-live
do
  node "center/tests/$test.mjs" --nas "$PWD/center/islet" --browser "$TEST_BROWSER" || exit 1
done
node tools/preview.mjs
node tools/test-preview.mjs
node tools/test-delivery.mjs
node tools/test-quick.mjs
```

最后三项用同一份预览检查四端交互。`*-live.mjs` 使用本机中心和随机端口。结束后可以清理本次创建的临时目录、`build/` 和各端构建输出。请先留好发行文件及其校验值。

## 汇总发行附件

先从同一份代码构建三个平台，跑完测试并导出四端预览。在干净的 Git 工作树中使用 Python 3.9 或更新版本运行下面的命令。请将 Mac ZIP 路径和 Windows 交叉构建目录改为实际位置。

```bash
python3 tools/package-release.py \
  --mac "macos/交付/Build-日期与编号/Folio-1.5.0-arm64.zip" \
  --windows "$HOME/Folio-Windows-build/dist"
(cd dist/1.5.0 && shasum -a 256 -c SHA256SUMS)
```

脚本从 `HEAD` 导出源码，检查版本、平台和许可文件，把两个 Windows 安装包、Mac ZIP、Linux 工具包、离线预览、源码及 SHA-256 清单写入新目录。默认读取 `center/dist/linux-amd64/` 和 `build/preview/四端交互预览.html`，可用 `--linux`、`--preview`、`--out` 指定其他位置。打包只生成本地文件。

[本版验收记录](VALIDATION.md) · [组件来源与许可](LICENSING.md)
