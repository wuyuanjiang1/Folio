# 从 macOS 交叉构建 Windows x64 安装包

在 Windows 开发机上仍可使用上一级目录的 `build-windows.ps1`。这里的脚本适用于已经备好 LLVM-MinGW 的 macOS 主机，一次构建含设备盘和 NoWinFsp 两种版本。

## 准备工具

在 Apple Silicon 上验证过的组合如下。请将工具加入当前终端的 `PATH`。不需要向系统目录安装 Windows SDK。

- Python 3.9 或更高版本、Go 1.26.5、Rust 和 Cargo 1.95.0。Rust 需要匹配的 `x86_64-pc-windows-gnu` 标准库。
- [LLVM-MinGW 20261215](https://github.com/mstorsjo/llvm-mingw/releases/tag/20261215) 的 UCRT macOS universal 包。将其 `bin` 目录放到 `PATH` 前面，确保 `x86_64-w64-mingw32-gcc`、`x86_64-w64-mingw32-dlltool`、`x86_64-w64-mingw32-windres` 和 `llvm-objdump` 来自同一工具链。
- NSIS 3.13 的 `makensis`、7-Zip 26.06 的 `7zz` 和 `brotli`。若 NSIS 安装在自定义目录，设置 `NSISDIR` 指向其含有 `Include`、`Plugins`、`Stubs` 的 `share/nsis` 目录。

## 构建与核对

在 Windows 工程根目录运行以下命令。工作目录应当专用于本工程，并位于源码目录之外。首次构建需要从 Cargo 和 Go 的公开仓库下载锁定依赖。可通过当前终端的 `GOPROXY` 指定模块代理。

```sh
work="$HOME/Folio-Windows-build"
python3 tools/cross-build.py --work-dir "$work"
(cd "$work/dist" && shasum -a 256 -c SHA256SUMS)
```

如使用独立解压的 Rust 标准库，添加 `--sysroot /path/to/sysroot`，其下须存在 `lib/rustlib/x86_64-pc-windows-gnu/lib`。完整填充本工程的缓存后，可加 `--offline` 禁止依赖下载。

脚本每次在新建的临时目录内复制当前源码和本地界面，输出 `Folio-Setup-<版本>-x64.exe` 与 `Folio-Setup-<版本>-x64-NoWinFsp.exe`，并校验宿主和安装包中的 `Folio 书匣` 版本资源与许可署名 `IsletDrive contributors`。Go、Cargo 和编译缓存保存在工作目录。脚本通过以下检查后，才将两个 EXE、`SHA256SUMS` 和 `verification.json` 写入 `dist`。

- 对两种版本执行 `go vet`，编译 Go 与 Rust 的 Windows 测试程序，核对 Go 模块和 WinFsp 构建开关。
- 确认 Tauri 嵌入的压缩资源存在于宿主中，对照源码检查解压字节，并核对 Tauri 处理后的 HTML 中的资源引用。
- 检查桌面宿主和存储进程的 x64 PE 头、GUI 子系统、ASLR、DEP、版本资源、依赖 DLL 和构建路径。GNU 宿主使用 Cargo 锁定版本的 x64 `WebView2Loader.dll`。NSIS 安装与卸载外壳使用标准的 32 位 Unicode 启动程序，安装载荷为 x64。
- 检查安装包完整性并解包，逐项核对宿主、存储进程、加载器、图标、两份许可文件和修改声明。若源码在构建期间发生变化，本次产物不会替换上次结果。

交叉构建未执行 Windows 测试程序，也未签名。发布前请在 Windows x64 上验证安装、界面、托盘、升级和卸载。两版均需另行安装 Microsoft Edge WebView2 Runtime，默认版使用资源管理器设备盘时另需 WinFsp x64。
