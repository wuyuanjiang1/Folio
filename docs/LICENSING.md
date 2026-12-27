# 许可与对应源码

Folio 1.5.0 的整体发行许可为 [GNU General Public License 第 3 版](../LICENSE)（`GPL-3.0-only`）。版权和修改说明见 [NOTICE](../NOTICE.md)。上游及单独标注许可的文件保留各自条款和署名。此处的发行选择不改变既有副本已经取得的授权。

[下载本版源码](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Source.tar.gz) · [查看标签](https://github.com/wuyuanjiang1/Folio/tree/v1.5.0) · [构建说明](DEVELOPMENT.md)

源码包包含四端程序、共享协议、原生桥接、安装脚本、测试与依赖锁文件。依赖按各工程的 `go.mod` 与 `go.sum`、`Cargo.lock` 以及 `package-lock.json` 获取。发布附件在同一个 [Release](https://github.com/wuyuanjiang1/Folio/releases/tag/v1.5.0) 提供校验值。重新分发前请核对 [GPLv3 原文](https://www.gnu.org/licenses/gpl-3.0.html)，尤其是第 4 至 6 节关于声明、修改和对应源码的要求。

## 代码来源

| 部分 | 保留的声明 |
| --- | --- |
| 管理中心、Linux 节点与工具 | [来源与兼容说明](../center/PROVENANCE.md)、[Go 和数据库依赖](../center/THIRD_PARTY_NOTICES.txt) |
| macOS 原生程序 | 基于 [Cloudreve Desktop](https://github.com/cloudreve/desktop/blob/afde98a403d280c5d374476d98e077572f4eb924/LICENSE) 的部分保留 [Cloudreve 2025 MIT 原文](../macos/desktop/LICENSE) |
| macOS 存储进程 | 保留 [Link 原 GPLv3](../macos/link/LICENSE) 和 [随包副本](../macos/许可/Link-LICENSE)，修改说明见 [Mac 声明](../macos/NOTICE.md) |
| 共享协议和带 MIT 文件头的实现 | [IsletDrive contributors 的 MIT 声明](../macos/LICENSE-IsletDrive)。同一声明也随中心和 Windows 发行包提供 |
| macOS 依赖 | [Go 与 Rust 组件](../macos/许可/第三方许可.txt)、[前端依赖](../macos/许可/前端依赖.txt) |
| Windows 依赖、工具链和安装器 | [第三方声明](../windows/THIRD_PARTY_NOTICES.txt)、[修改及来源](../windows/NOTICE.md) |

文件级 MIT 标记保留在 `lan_agent.go`、`lan_control.go`、`lan_wire.go`、`lan_push.go`、`library_wire.go` 的各平台副本，以及 Mac 存储进程的 `browser.go`、`progress.go` 与 `progress_test.go`。`macos/desktop/LICENSE` 记录上游许可，Folio 整体的适用条款见根目录 `LICENSE`。

## 桌面组件

下列未修改的 Rust crate 采用 [MPL 2.0](https://www.mozilla.org/MPL/2.0/)。两端第三方声明包含许可正文。对应版本的源代码可直接下载。

[cssparser 0.36.0](https://crates.io/api/v1/crates/cssparser/0.36.0/download) · [cssparser-macros 0.6.1](https://crates.io/api/v1/crates/cssparser-macros/0.6.1/download) · [dtoa-short 0.3.5](https://crates.io/api/v1/crates/dtoa-short/0.3.5/download) · [option-ext 0.2.0](https://crates.io/api/v1/crates/option-ext/0.2.0/download) · [selectors 0.36.1](https://crates.io/api/v1/crates/selectors/0.36.1/download)

macOS 的 WebKit 和系统框架由操作系统提供。应用包的 `Contents/Resources/Notices/` 目录包含整体 GPL、上游原声明和依赖文本。Mac 前端使用 React、React DOM、Scheduler、Tauri API 与 Lucide 图标。预览包引用同一前端。

### Windows 设备盘

**WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos**

支持设备盘的版本使用 [cgofuse 1.6.0](https://github.com/winfsp/cgofuse/blob/v1.6.0/LICENSE.txt) 的 MIT 绑定，运行时使用另行安装的 [WinFsp](https://github.com/winfsp/winfsp)。按所安装版本的[许可条款](https://github.com/winfsp/winfsp/blob/master/License.txt)使用。NoWinFsp 版排除该绑定与挂载功能。两版均不附带驱动或驱动安装器。

### WebView2 与安装器

Windows 端使用系统的 [WebView2 Runtime](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)。GNU 构建包含来自 `webview2-com-sys 0.38.2` 的 x64 `WebView2Loader.dll`，与 [Microsoft.Web.WebView2 1.0.3650.58](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3650.58) 中的加载器一致。微软许可和 NOTICE 随包提供。MSVC 构建采用静态加载器。两版安装包均未打包 WebView2 Runtime。

发行版使用 LLVM-MinGW 和 NSIS 构建。Windows 第三方声明保留了工具链的运行库说明和 [NSIS 的许可及 LZMA 例外](https://nsis.sourceforge.io/License)。

## 中心数据库

`modernc.org/libc v1.50.9` 和 `modernc.org/sqlite v1.30.0` 的部分平台生成文件保留了系统头文件的声明。以下是按模块目录列出的相关文件。

| 目标 | 文件 |
| --- | --- |
| Linux amd64 | `libc/sys/types/types_linux_amd64.go`、`libc/uuid/uuid/uuid_linux_amd64.go` |
| Windows amd64 | `libc/limits/limits_windows_amd64.go`、`libc/pthread/pthread_windows_amd64.go`、`sqlite/lib/sqlite_windows.go` |
| Darwin arm64 | `libc/limits/limits_darwin_arm64.go` |

相关条款见 [GCC Runtime Library Exception 3.1](https://github.com/gcc-mirror/gcc/blob/master/COPYING.RUNTIME) 与 [GNU LGPL 2.1](https://github.com/bminor/glibc/blob/release/2.31/master/COPYING.LIB)。中心第三方声明还包含所用 Go 模块、标准库、musl 与 SQLite 的相关许可。
