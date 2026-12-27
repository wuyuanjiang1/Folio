# Folio 书匣

**把电脑和 NAS 里的文件放在一个视图里，按需查找，双向投递。** 文件留在各自的设备上，你决定共享哪些目录、谁能浏览、哪里可以写入。

[下载 v1.5.0](https://github.com/wuyuanjiang1/Folio/releases/tag/v1.5.0) · [离线交互预览](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Preview.zip) · [日常使用](docs/DAILY.md) · [安装中心](center/README.md) · [从源码构建](docs/DEVELOPMENT.md)

![Folio 设备文件页，集中显示家庭 NAS、Mac 和工作电脑的共享目录与容量。截图使用演示数据。](docs/images/devices.png)

## 试一次离线投递

在 Mac 上选一组照片，通过 Finder 的「用 Folio 发送文件」投到家庭 NAS。NAS 关机时，可以按上次索引选择收件目录。等传输中心显示「中心投递」，本机文件已交给中心，你可以合上电脑。NAS 恢复在线后，中心会重新检查权限并完成写入。

反过来，在 NAS 的文件列表中选中项目，点「发送到…」就能投到电脑。若要带走一份副本，直接点「保存到本机」，下载目录无需设为共享。

- **查看离线目录**。搜索读取已保存的索引。浏览和传输只更新相关目录。空闲时不会周期性遍历整盘，需要完整搜索时可手动点「更新索引」。
- **按网络状况传输**。支持直传的设备在同一可达局域网内优先使用加密直传，直连失败可经中心转发。投递遇到同名文件或文件夹会保留原件。
- **把常用操作放在手边**。为设备设置收件箱，固定常用目录，按需开启完成提醒。跨设备剪贴板由你手动发送，内容最多保留 15 分钟。

> 中心接管的投递最多排队 7 天。来源为已共享文件时，中心保存的是文件引用，送达前请保留源文件，传输时两端都要在线。看到「仅本次会话」时请保持应用或网页打开。[查看队列状态和恢复方法](docs/DELIVERY.md)

## 下载

| 运行环境 | 选择哪个包 | 用途 |
| --- | --- | --- |
| Linux x86_64 | [中心和节点工具](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Linux-x86_64.tar.gz) | 自托管中心、浏览器管理页和 Linux 存储节点 |
| macOS 13 及以上，Apple 芯片 | [Folio.app](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-macOS-arm64.zip) | Dock、菜单栏和 Finder 服务 |
| Windows x64 | [普通版](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-Setup-1.5.0-x64-NoWinFsp.exe) | 在应用内浏览和收发文件，无需盘符驱动 |
| Windows x64，需要设备盘 | [带盘符支持的版本](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-Setup-1.5.0-x64.exe) | 可借助另装的 WinFsp 把设备显示为只读盘 |

只想看看界面时，解压[四端预览包](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Preview.zip)，在浏览器打开 HTML 即可。预览使用模拟设备和文件。

[校验文件](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/SHA256SUMS) · [本版验收范围](docs/VALIDATION.md) · [对应源码](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Source.tar.gz)

Mac 包使用本机签名，未做 Apple 公证。Windows 安装包未做发布者签名，两版均需 WebView2 Runtime。安装前请核对来源和 SHA-256。

## 搭建自己的中心

选一台能持续在线的 Linux 主机。首次安装时把状态目录放在所有共享目录之外。下面的 Bash 命令只在本机开放管理页和设备通道。

```bash
tar -xzf Folio-1.5.0-Linux-x86_64.tar.gz
cd Folio-1.5.0-Linux-x86_64
umask 077
data="$HOME/folio-data"
read -r -s -p '设置管理员密码（10 至 72 字节） ' password
printf '\n'
printf '%s\n' "$password" | ./islet init -data "$data" -admin admin
unset password
./islet serve -data "$data"
```

1. 在中心主机打开 [管理页](http://127.0.0.1:16212)，使用 `admin` 登录。无桌面环境时可用 SSH 转发管理端口。
2. 给其他设备配对前，停掉上面的服务，在启动命令末尾加上 `-link <中心的内网IP>:16213`，将占位符换成实际地址。管理页仍保留在回环地址。也可以直接添加 SFTP 设备。
3. 在「添加设备」中生成配对码。打开 [Mac](macos/README.md) 或 [Windows](windows/README.md) 客户端完成配对，或接入 [Linux 节点](center/NODE-WEB.md)。先共享一个专用测试目录。
4. 在中心给发送方打开「客户端浏览」和「跨设备复制」，在接收端选一个可写目录当收件箱，发送一个小文件验证。

已有中心请跳过 `init`，先备份再按[部署与升级](center/DEPLOY.md)操作。请勿向公网直接开放管理端口。

## 使用与开发

| 想了解 | 文档 |
| --- | --- |
| 如何设置收件箱、固定目录和发送剪贴板内容 | [日常使用](docs/DAILY.md) |
| 如何续传、排查离线任务和同名冲突 | [电脑与 NAS 互传](docs/DELIVERY.md) |
| 什么时候读盘，离线搜索能看到什么 | [索引、收藏与传输](docs/LIBRARY.md) |
| 怎样修改共享界面、复现测试或打包 | [开发指南](docs/DEVELOPMENT.md) · [四端界面](docs/UI.md) |

## 许可

Folio 以 [GNU GPL 第 3 版](LICENSE)（`GPL-3.0-only`）发布。保留 Cloudreve Desktop 的 MIT 声明、Cloudreve Link 的 GPL 声明以及各组件原有许可。详见 [NOTICE](NOTICE.md) 和[第三方组件说明](docs/LICENSING.md)。

[WinFsp](https://github.com/winfsp/winfsp) - Windows File System Proxy, Copyright (C) Bill Zissimopoulos
