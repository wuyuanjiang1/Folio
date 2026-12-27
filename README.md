<p align="center">
  <img src="macos/desktop/src-tauri/icons/128x128@2x.png" width="88" alt="Folio">
</p>

<h1 align="center">Folio 书匣</h1>

<p align="center">
  <strong>自托管的跨设备文件管理器。一个窗口，浏览多台电脑和 NAS 的硬盘。</strong>
</p>
<p align="center">
  <a href="https://github.com/wuyuanjiang1/Folio/releases/latest">下载 Folio</a> ·
  <a href="https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Preview.zip">试用离线演示</a> ·
  <a href="center/README.md">搭建中心</a> ·
  <a href="docs/DAILY.md">使用指南</a>
</p>

**坐在 Mac 前，搜到 Windows 电脑里的照片，直接把整个文件夹发到 NAS。** 照片从 Windows 电脑传到 NAS，不占用 Mac 的下载空间。NAS 关机了，也可以先排队。

你可以把 Mac、Windows、Linux 和 NAS 上的磁盘或文件夹接入 Folio。**原文件留在各自的硬盘上**，目录结构照旧，无需提前把几 TB 的资料都同步到一处。

## 只记得文件名，也能找到它在哪台设备

在「全局搜索」里输入 `川西`，工作电脑上的相机原片、NAS 里的旅行短片、Mac 上的游记会一起列出来。每条结果都标明设备和目录。书房电脑即使关了机，也能从上次的索引查到那份备份放在哪块盘。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/search-dark.png">
  <img alt="在 Mac 上搜索川西，结果来自工作电脑、家庭 NAS、Mac、Linux 和离线的书房电脑。已选中工作电脑上的川西自驾原片文件夹。" src="docs/images/search-light.png">
</picture>

## 选好文件，再选它要去的地方

勾选「川西自驾原片」，点 **发送到… → 家庭 NAS → 旅行照片**。确认后，Folio 会在来源和接收设备都在线时传输。支持直连的设备优先走加密局域网连接，直连失败可经你自己的中心转发。目标有同名文件或目录时会保留原件。

![在 Mac 上把工作电脑里的川西自驾原片发到家庭 NAS 的旅行照片收件箱](docs/images/send-to-nas.png)

也可以从 **Finder 服务**或 **Windows 右键 → 发送到 → Folio** 直接发本机文件，无需先共享文件所在的目录。

| 你想做的事 | Folio 怎么处理 |
| --- | --- |
| 从笔记本发照片，NAS 晚上才开机 | 如果中心在线，等本机文件上传完、任务显示「中心投递」，就可以合上笔记本。中心最多代存 7 天，NAS 上线后自动投递 |
| 从 NAS 发给另一台电脑 | 发送已共享的文件时，中心记下来源和目的地。请保留原文件，等两台设备都在线再传 |
| 只想把文件带到当前电脑 | 点「保存到本机」，可以保存到没有共享过的文件夹 |
| 电脑暂时连不上中心 | 可向最近确认过的收件位置排队。看到「已保存在本机」后，可用同一配对或原登录会话恢复 |

[了解断线续传、离线期限与同名冲突](docs/DELIVERY.md)

## 哪些硬盘能看，哪些目录能写，都由你选

![设备文件页列出家庭 NAS、Mac 和工作电脑的共享位置、容量与可用空间](docs/images/devices.png)

- **按设备浏览**。展开一台设备就能看它共享的磁盘、目录和剩余空间。常用文件夹可以固定在侧栏，Windows 还可把设备挂成资源管理器里的只读盘。
- **只开放需要的范围**。例如把「影音库」设为只读，只允许向「旅行照片」收件箱写入。浏览和跨设备复制分开授权。
- **空闲时不做定时全盘扫描**。搜索使用已有的文件名和目录索引。浏览和传输时更新相关目录，需要完整检索时手动点「更新索引」。离线时能查位置，读取内容要等来源上线。
- **临时传一段文字或一张图**。手动选择接收设备，剪贴板内容最多保留 15 分钟。Folio 不会在后台读取剪贴板。

上图均使用演示数据。想先试试？下载[四端交互演示](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Preview.zip)，解压后在浏览器打开 `Folio.html`，可以切换 Mac、Windows、Linux 节点和中心网页，无需连接真实设备。

## 怎么搭起来

准备一台常在线的 **Linux x86_64 主机**运行中心，可以是 NAS 本身。中心提供管理网页，维护设备权限、文件索引和传输队列。电脑装上客户端后既可以共享文件，也可以浏览和接收其他设备的文件。

1. [启动管理中心](center/README.md)。初始化管理员账号，在中心主机打开 [管理网页](http://127.0.0.1:16212)，按指南设置可供设备连接的内网地址。
2. [配对 Mac](macos/README.md) 或 [Windows 电脑](windows/README.md)。在中心生成配对码，在电脑上选一个文件夹共享。NAS 已经提供 SFTP 时，可直接添加指定目录。也可接入 [Linux 节点](center/NODE-WEB.md)。
3. **试发一个小文件**。给发送端开启「客户端浏览」和「跨设备复制」，在接收端选一个可写目录作为[设备收件箱](docs/DAILY.md)。确认传输中心显示「已送达」。

## 下载 v1.5.0

| 平台 | 下载 | 适用场景 |
| --- | --- | --- |
| Linux x86_64 | [管理中心与节点工具](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Linux-x86_64.tar.gz) | 搭建中心、通过浏览器管理文件，或共享 Linux 与 NAS 上的目录 |
| macOS 13+，Apple 芯片 | [Folio.app](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-macOS-arm64.zip) | Dock、菜单栏、Finder 服务 |
| Windows x64 | [普通版](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-Setup-1.5.0-x64-NoWinFsp.exe) | 在应用里浏览和传文件，无需盘符驱动 |
| Windows x64 | [设备盘版](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-Setup-1.5.0-x64.exe) | 在资源管理器挂载只读盘，另需安装 WinFsp |

[发行说明](https://github.com/wuyuanjiang1/Folio/releases/tag/v1.5.0) · [SHA-256 校验值](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/SHA256SUMS) · [对应源码](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Source.tar.gz) · [验收范围](docs/VALIDATION.md)

Mac 应用使用本机签名，未经 Apple 公证。Windows 安装包未做发布者签名，两版均需 WebView2 Runtime。安装前请核对来源和校验值。已有中心请先备份，按[升级说明](center/DEPLOY.md)依次更新中心、节点和客户端。

## 文档与许可

[搜索、收藏和磁盘活动](docs/LIBRARY.md) · [设备收件箱和剪贴板](docs/DAILY.md) · [部署与备份](center/DEPLOY.md) · [从源码构建](docs/DEVELOPMENT.md) · [四端界面开发](docs/UI.md)

Folio 以 [GNU GPL 第 3 版](LICENSE)（`GPL-3.0-only`）发布。保留 Cloudreve Desktop 的 MIT 声明、Cloudreve Link 的 GPL 声明及各组件原有许可。详见 [NOTICE](NOTICE.md) 和[第三方组件说明](docs/LICENSING.md)。

[WinFsp](https://github.com/winfsp/winfsp) - Windows File System Proxy, Copyright (C) Bill Zissimopoulos
