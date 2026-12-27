# Folio 管理中心与 Linux 节点

`islet` 同时提供网页、账号、设备配对、搜索索引和投递队列。通常只需一台中心。同一块磁盘可以共享多个目录，容量按卷统计，重复显示的容量不能相加。

## 第一次运行

在 Linux x86_64 上解压[发行包](https://github.com/wuyuanjiang1/Folio/releases/download/v1.5.0/Folio-1.5.0-Linux-x86_64.tar.gz)，进入解压目录。也可以在本目录运行 `sh tools/build-linux.sh`，进入 `dist/linux-amd64`。

使用普通用户，在 Bash 中为新中心创建私有数据目录。目录必须是绝对路径，父目录已存在，目录本身未创建或为空。密码按 UTF-8 计算，长度为 10 至 72 字节。

```bash
umask 077
data="$HOME/folio-data"
read -rs -p '管理员密码 ' password
printf '\n'
printf '%s\n' "$password" | ./islet init -data "$data" -admin admin
unset password
./islet serve -data "$data"
```

浏览器打开 [本机管理页](http://127.0.0.1:16212)。服务器没有图形界面时，在自己的电脑执行 `ssh -N -L 16212:127.0.0.1:16212 user@server`，把 `user@server` 换成 SSH 登录地址。

```sh
curl -fsS http://127.0.0.1:16212/api/health
```

健康检查应返回 `Folio` 和 `1.5.0`。再次启动时只需执行 `serve` 并提供相同的 `-data`。需要迁移或回退时，先读[备份和升级](DEPLOY.md)。

## 接入一台设备

- **已有 SFTP**。在网页选择「添加设备」，填入允许访问的远程目录，独立核对主机指纹后再保存。建议先使用只读账号。
- **电脑或独立节点**。`-listen` 管理网页，`-link` 处理设备连接。默认两个端口都只监听本机。将 `-link` 改成设备能够访问的内网地址，在网页生成一次性配对码，交给 [macOS](../macos/README.md)、[Windows](../windows/README.md) 客户端或 [Linux 节点](NODE-WEB.md)。
- **中心所在 NAS 的本机卷**。根据[部署说明](DEPLOY.md)配置 `nas-local` 和 Unix 套接字，只开放需要的目录。

例如，假设中心的内网地址是 `192.168.1.10`，在旧进程停止后运行以下命令。防火墙只需允许预期设备访问设备端口。跨网络访问管理页时，使用 SSH 隧道或配置了 HTTPS 的受控入口。

```sh
./islet serve -data "$data" -listen 127.0.0.1:16212 -link 192.168.1.10:16213
```

浏览、跨设备复制和接收目录写入分别授权。文件编辑、移动、回收站操作会作用到原设备。开启写入前请确认路径和备份。

## 常用入口

[设置收件箱](../docs/DAILY.md) · [文件投递与恢复](../docs/DELIVERY.md) · [何时会读盘](../docs/LIBRARY.md#什么时候会读盘) · [开发与测试](../docs/DEVELOPMENT.md) · [许可与来源](PROVENANCE.md)
