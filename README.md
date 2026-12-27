<p align="center">
  <img src="macos/desktop/src-tauri/icons/128x128@2x.png" width="88" alt="Folio">
</p>

<h1 align="center">Folio 书匣</h1>

<p align="center">
  <strong>自托管的跨设备文件管理器。在一个窗口里浏览、搜索和收发多台电脑上的文件。</strong>
</p>
<p align="center">
  <a href="https://github.com/wuyuanjiang1/Folio/releases/latest">下载 Folio</a> ·
  <a href="https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Preview.zip">试用离线演示</a> ·
  <a href="center/README.md">搭建中心</a> ·
  <a href="docs/DAILY.md">使用指南</a>
</p>

**记得文件名，却忘了存在哪台电脑？** 打开 Folio，搜一次就能看到各台设备上的匹配结果。找到后，可以保存到手边的电脑，也可以把整个文件夹发往另一台设备。

你决定每台 Mac、Windows 电脑或 Linux 主机共享哪些目录。文件留在原来的位置，无需提前同步。

## 一次搜索，找到分散在各处的文件

在 Mac 上搜索 **川西**，工作电脑里的相机原片、客厅电脑里的旅行短片和本机的游记就会一起列出来。每条结果都标有设备和路径。书房电脑关了机，也能从上次的索引查到备份放在哪块盘。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/search-dark.png">
  <img alt="在 Mac 上搜索川西，勾选工作电脑上的川西自驾原片文件夹。搜索结果也包含离线的书房电脑。" src="docs/images/search-light.png">
</picture>

## 从搜索结果直接发送

要在 Mac 上修图，勾选工作电脑上的「川西自驾原片」，点 **发送到…**，选「MacBook Pro · 旅行照片」收件箱，再点「确认发送」。两台电脑都在线时，Folio 就会把这个文件夹复制到 Mac。遇到同名文件或目录，会保留原件并提示冲突。

![把工作电脑上的川西自驾原片发到 MacBook Pro 的旅行照片收件箱](docs/images/send-to-mac.png)

本机文件也可以直接从 **Finder 服务**或 **Windows 右键 → 发送到 → Folio** 发出，无需先共享文件所在的目录。设备在同一局域网且支持直连时，Folio 优先加密直传。直连失败时可由你自己的中心转发。

### 对方电脑没开机，能先发吗？

可以。从上次的目录索引中选好收件位置，任务会排队等待。什么时候可以关掉发送电脑，取决于你发的是什么。

| 发送方式 | 什么时候会送达 |
| --- | --- |
| 从本机选择文件上传 | 任务显示「中心投递」后就可以合上笔记本。中心最多代存 7 天，接收设备上线后自动投递 |
| 在共享目录或搜索结果中选择文件 | 中心记下来源和目的地，等两台设备都在线再传。请保留原文件和共享权限 |

中心暂时连不上时，可向最近确认过的收件位置排队。任务显示「已保存在本机」后，可用同一配对或原登录会话恢复。[了解断线续传和离线排队](docs/DELIVERY.md)

## 哪些硬盘能看，哪些目录能写，都由你选

![设备文件页列出客厅电脑、Mac 和工作电脑的共享位置、容量与可用空间](docs/images/devices.png)

- **按设备浏览**。展开一台设备就能看它共享的磁盘、目录和剩余空间。常用文件夹可以固定在侧栏，Windows 还可把设备挂成资源管理器里的只读盘。
- **只开放需要的范围**。例如把「影音库」设为只读，只允许向「旅行照片」收件箱写入。浏览和跨设备复制分开授权。
- **空闲时不做定时全盘扫描**。搜索使用已有的文件名和目录索引。浏览和传输时更新相关目录，需要完整检索时手动点「更新索引」。离线时能查位置，读取内容要等来源上线。
- **临时传一段文字或一张图**。手动选择接收设备，剪贴板内容最多保留 15 分钟。Folio 不会在后台读取剪贴板。

上图均使用演示数据。想先试试？下载[四端交互演示](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Preview.zip)，解压后在浏览器打开 `Folio.html`，可以切换 Mac、Windows、Linux 节点和中心网页，无需连接真实设备。

## 怎么搭起来

在一台常在线的 **Linux x86_64** 电脑上运行 Folio 中心。它提供管理网页，负责设备配对、权限、索引和传输队列。

1. [启动管理中心](center/README.md)。初始化管理员账号，在中心主机打开[管理网页](http://127.0.0.1:16212)，按指南设置设备可访问的内网地址。
2. **接入设备**。在中心生成配对码，连接 [Mac](macos/README.md)、[Windows 电脑](windows/README.md) 或 [Linux 节点](center/NODE-WEB.md)，选择要共享的文件夹。如果已有支持 SFTP 的 NAS，也可以接入。
3. **试发一个小文件**。给发送端开启「客户端浏览」和「跨设备复制」，在接收端选一个可写目录作为[设备收件箱](docs/DAILY.md)。确认传输中心显示「已送达」。

## 下载 v1.5.0

| 平台 | 下载 | 适用场景 |
| --- | --- | --- |
| Linux x86_64 | [管理中心与节点工具](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Linux-x86_64.tar.gz) | 搭建中心、通过浏览器管理文件，或共享 Linux 主机上的目录 |
| macOS 13+，Apple 芯片 | [Folio.app](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-macOS-arm64.zip) | Dock、菜单栏、Finder 服务 |
| Windows x64 | [普通版](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-Setup-1.5.0-x64-NoWinFsp.exe) | 在应用里浏览和传文件，无需盘符驱动 |
| Windows x64 | [设备盘版](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-Setup-1.5.0-x64.exe) | 在资源管理器挂载只读盘，另需安装 WinFsp |

[发行说明](https://github.com/wuyuanjiang1/Folio/releases/tag/v1.5.0) · [SHA-256 校验值](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/SHA256SUMS) · [对应源码](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Source.tar.gz) · [验收范围](docs/VALIDATION.md)

Mac 应用使用本机签名，未经 Apple 公证。Windows 安装包未做发布者签名，两版均需 WebView2 Runtime。安装前请核对来源和校验值。已有中心请先备份，按[升级说明](center/DEPLOY.md)依次更新中心、节点和客户端。

## 文档与许可

[搜索、收藏和磁盘活动](docs/LIBRARY.md) · [设备收件箱和剪贴板](docs/DAILY.md) · [部署与备份](center/DEPLOY.md) · [从源码构建](docs/DEVELOPMENT.md) · [四端界面开发](docs/UI.md)

Folio 以 [GNU GPL 第 3 版](LICENSE)（`GPL-3.0-only`）发布。保留 Cloudreve Desktop 的 MIT 声明、Cloudreve Link 的 GPL 声明及各组件原有许可。详见 [NOTICE](NOTICE.md) 和[第三方组件说明](docs/LICENSING.md)。

[WinFsp](https://github.com/winfsp/winfsp) - Windows File System Proxy, Copyright (C) Bill Zissimopoulos
