# Folio for macOS

支持 Apple 芯片的 Mac，最低 macOS 13。[下载 v1.5.0](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-macOS-arm64.zip) · [校验值](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/SHA256SUMS)

## 安装和打开

1. 校验下载的 ZIP，解压后将 `Folio.app` 移入「应用程序」。本版使用本机签名，未经 Apple 公证。若系统拦截，请先核实来源及校验值，再按系统提示决定是否打开。
2. 打开 Folio，在「磁盘共享」输入中心给出的配对码。只需接收或共享某个目录时，使用「添加文件夹」。首次共享建议保持只读。
3. 在管理中心开启这台 Mac 的「客户端浏览」。需要发送到其他设备时，再开启「跨设备复制」。若要接收投递，请把专用收件目录设为读写。

运行时 **Dock 和菜单栏都能打开 Folio**。关窗会隐藏主窗口，保留共享和后台传输。再次点 Dock 图标可回到窗口。希望退出后仍有入口，可右键单击 Dock 图标，选「选项 → 在程序坞中保留」。菜单栏的「退出 Folio」会停止后台服务。

## 收发文件

- 在 Finder 选中文件或文件夹，使用「服务 → 用 Folio 发送文件」。也可用菜单栏的「发送文件…」或直接拖入发送窗口。核对目标并确认后才开始发送。
- 在「设备文件」勾选其他设备上的文件或文件夹。点「保存到本机」可保存到未共享的位置。点「发送到…」可投递到另一台设备，接收端暂时离线也能排队。
- Mac 客户端可以指定自己的收件箱。要给其他设备设置收件箱，需使用管理中心。完成通知由你主动开启，系统不允许时会退回应用内提醒。
- 共享目录与原生发送入口都会检查访问范围。用 Finder 发送时请保留原文件及挂载卷，直到任务完成交接。队列的本机文件票据保存在应用私有数据目录的 `send-tickets-v1` 下，最长 7 天，包含本机路径。

详见[日常使用](../docs/DAILY.md)、[投递状态](../docs/DELIVERY.md)和[批量下载](../docs/LIBRARY.md)。

## 从旧版本升级

先升级[管理中心](../center/DEPLOY.md)，再退出旧应用并替换应用包。等未完成任务交接后再操作。勿同时运行使用同一配对身份的两份应用。Bundle ID `local.cloudreve.desktop.link`、主程序 `cloudreve-desktop` 和存储进程 `cloudreve-storage` 沿用旧标识。替换程序无需删除配对配置。

## 构建与校验

在 Apple 芯片 Mac 上安装 Apple 命令行开发工具、Rust、Go 1.26.5、Node.js、npm 和 Python 3。在本目录执行以下命令。

```sh
bash build-mac.sh
bash tools/maintain.sh check
```

生成的 `交付/Build-*/` 内含应用和 ZIP。脚本会重建前端，检查 Go 存储进程和 Rust 宿主，编译 Swift 桥接，打包后验证签名。测试使用未配对的临时配置。`desktop/storage/`、`desktop/ui/dist/` 和 `components.sha256` 都由构建生成。

[开发指南](../docs/DEVELOPMENT.md) · [验收范围](../docs/VALIDATION.md) · [应用声明](NOTICE.md) · [组件许可](../docs/LICENSING.md)
