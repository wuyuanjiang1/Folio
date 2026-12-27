# Folio for Windows

Windows x64，两版都需要 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。请选择一个版本安装。

| 文件 | 何时使用 |
| --- | --- |
| [Folio-Setup-1.5.0-x64-NoWinFsp.exe](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-Setup-1.5.0-x64-NoWinFsp.exe) | 只在应用里浏览、收发和下载文件。无需 WinFsp |
| [Folio-Setup-1.5.0-x64.exe](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-Setup-1.5.0-x64.exe) | 需要在资源管理器显示只读设备盘。启用盘符时需另装 WinFsp x64 |

安装程序未做发布者签名。下载后在 PowerShell 运行 `Get-FileHash .\Folio-Setup-1.5.0-x64-NoWinFsp.exe -Algorithm SHA256`，使用实际文件名，与 [SHA256SUMS](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/SHA256SUMS) 核对。

## 开始使用

1. 在「磁盘共享」输入[中心](../center/README.md)生成的配对码。按需要选择共享位置及读写权限。给这台电脑开启「客户端浏览」后，即可在「设备文件」查看可访问的目录。
2. 发送文件还需要中心授予「跨设备复制」。资源管理器右键选择「发送到 → Folio」，或点托盘「发送文件…」。核对目标目录再确认。右键只带入候选文件，不会自动发送。
3. 在「设备文件」勾选文件或文件夹，点「发送到…」投到另一台设备的可写共享目录。也可点「保存到本机」另选未共享的本机目录。盘符始终只读。
4. 在「收件箱与通知」中设置本机收件箱或开启完成提醒。系统通知不可用时还可使用托盘气泡或应用内提醒。退出前请留意尚未交接的任务。

[第一次投递](../docs/DAILY.md) · [离线队列、冲突和恢复](../docs/DELIVERY.md)

## 升级与兼容

先升级中心，等旧版的传输交接完成，再从托盘退出并安装新版。安装路径沿用 `%LOCALAPPDATA%\Programs\IsletDrive`，配对配置保存在 `%APPDATA%\IsletDrive`。原有设备盘偏好保留。安装器只维护目标与本次安装匹配的快捷方式，已有同名快捷方式请先核对指向。

从更早的 Cloudreve Link 迁移时，首次启动会检查旧配置目录，保留原文件。请勿将个人配对配置、`local-queue.json` 或 `send-tickets-v1` 一同打包。

## 开发

在配置好 MSVC、Windows SDK、Go 1.26.5、Rust 和 NSIS 的 x64 开发者 PowerShell 中，从本目录运行。

```powershell
.\build-windows.ps1
.\build-windows.ps1 -WithoutWinFsp
```

依赖缓存齐备后可以增加 `-Offline`。在 Mac 上请参阅[交叉构建说明](tools/CROSS-BUILD.md)。两版的安装、升级、卸载和路径保护检查见 [installer_static.py](tests/installer_static.py)。[本版验收范围](../docs/VALIDATION.md)另列真机验证边界。

## 许可

[GPLv3](LICENSE) · [源码与修改声明](NOTICE.md) · [第三方许可](THIRD_PARTY_NOTICES.txt)

[WinFsp](https://github.com/winfsp/winfsp) - Windows File System Proxy, Copyright (C) Bill Zissimopoulos

驱动与安装器由 [WinFsp 项目](https://winfsp.dev/) 单独提供，参见[原许可](https://github.com/winfsp/winfsp/blob/master/License.txt)。设备盘版使用 [cgofuse](https://github.com/winfsp/cgofuse) 绑定。两版都没有打包 WinFsp 驱动。
