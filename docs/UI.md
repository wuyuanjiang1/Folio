# Folio 书匣四端界面联调

所有入口共用「浅色」「深色」「跟随系统」三项配色，默认浅色。配色改变时保留当前目录、搜索和正在进行的操作。侧栏、列表或网格、可收起的设备详情沿用同一布局。单个应用保留自己的登录和设备状态。

## 源文件

- 四端投递界面以 `windows/ui/` 为主本。`send.js` 和 `send.css` 管理候选文件、拖放和目的地，`sender.js` 管理分块发送，`delivery.js` 管理会话与任务切换，`send-places.js` 保存最近确认的收件位置。传输中心的「本机发送」和「中心投递」区分交接前后的任务。操作说明见[电脑与 NAS 互传](DELIVERY.md)。

- `windows/ui/stylekit.{js,css}` 管理配色、共同图标、设备线稿与外观弹窗。`harbor.{js,css}` 管理桌面首页和设备详情。
- `windows/ui/library.{js,css}` 是资料库组件的主本。`center/internal/httpui/web/browser-downloads.js` 是中心和 Linux 的网页下载实现。`tools/library-fixture.js` 为四端模拟数据，生产入口不加载它。
- `windows/ui/mark.svg` 是彩色图标的原稿，Mac 菜单栏另用 `macos/desktop/src-tauri/icons/tray.svg`。应用图标变动时，在安装前端依赖后用 `node tools/build-icons.mjs` 生成原生资源，随后重新构建各端。
- `center/internal/httpui/web` 与 `center/cmd/link-node/web` 各自用 Go embed 打包。前者是管理中心，后者是独立 Linux 控制台。
- `macos/desktop/ui/src/shared` 保存 Mac 的共享界面资源，保留原组件许可。Mac 应用通过 Tauri 调用自己的存储程序。

改动共享文件后，从仓库根目录运行下列命令。脚本默认同步至仓库内的 `macos/`，如需对照其他目录，可传入 `--mac 路径`。带 `--check` 的命令只验证一致性。完整仓库还会核对三端的局域网协议和资料库通信代码，以及两个桌面端的发送授权和下载队列。脚本不会覆盖原生代码。

```sh
python3 tools/sync-design.py
python3 tools/sync-design.py --check
```

## 离线交互预览

以下命令在 Apple Silicon Mac 上从仓库根目录运行，默认在 `build/preview/` 生成单文件预览。下面的脚本需要 Mac 前端依赖中的 esbuild、playwright-core 和本机 Chromium 内核浏览器。可用 `TEST_BROWSER` 指定浏览器可执行文件。

```sh
(cd macos && bash tools/maintain.sh ui)
node tools/preview.mjs
node tools/test-preview.mjs
node tools/test-delivery.mjs
node tools/test-quick.mjs
```

预览只使用测试目录下的虚构文件和内存接口。网页禁止外部连接。Linux 入口默认显示登录页，并且仅在模拟环境预填演示账号。不要向预览输入真实凭据。真实安装包只打包各自的生产资源。

## 快捷功能

共享的 `quick.js` 和 `quick.css` 提供侧栏、收件箱和通知设置。`clipboard.js` 和 `clipboard.css` 管理手动粘贴与收取，`alerts.js` 管理完成事件。`send-journal.js` 管理本机发送队列。上传完成、等待中心确认时暂时禁用暂停和取消，以免误报操作结果。应用切页应保持实例，退出登录或换绑时应清除旧身份的队列。浏览器预览用内存模拟这些功能，不请求系统授权。重建 Mac 前端后再导出预览。

## 单独验证

```sh
node macos/tests/ui.mjs
node windows/tests/ui.mjs
node windows/tests/library-view.mjs
node windows/tests/sender.mjs
node windows/tests/send-journal.mjs
node windows/tests/clipboard.mjs
node windows/tests/alerts.mjs
node windows/tests/quick-host.mjs
node windows/tests/quick-idle.mjs
node macos/tests/quick-host.mjs
node tools/test-quick-fixture.mjs
node center/tests/quick-live.mjs --nas center/islet
node windows/tests/send-view.mjs
node windows/tests/delivery-host.mjs
node macos/tests/send-host.mjs
node tools/test-send-fixture.mjs
node center/tests/send-live.mjs --nas center/islet
node center/tests/web-permissions.mjs
node center/tests/browser-downloads.mjs
node center/tests/node-library.mjs
node center/tests/library-live.mjs --nas center/islet
python3 center/tests/managed_node.py
```

浏览器测试可直接使用上述命令安装在 `macos/desktop/ui` 下的 playwright-core，也可以在测试环境中单独安装该包。真实中心测试先按[开发指南](DEVELOPMENT.md)生成 center/islet，登录及读写限定在临时中心。最后一项需要 Go 1.26.5 和 Unix 套接字。它临时加载 `tests/testdata/node` 中的测试代码，通过真实配对与中心账号库验证登录和实际读写，不需要预先创建任何账号。测试仅使用隔离目录和回环连接。

Windows 的托盘、安装、卸载及 WinFsp 挂载，Mac 的系统菜单、下载面板及登录项仍需在目标系统上验收。
