# 中心与节点的来源及兼容性

Folio 的设备聚合功能源于围绕 Cloudreve 和 Link 进行的开发。当前中心用 Go 实现，带有自己的账号库、设备清单、网页、索引和传输队列。构建入口位于 [cmd](cmd)，运行所需模块由 [go.mod](go.mod) 和 [go.sum](go.sum) 固定。中心和节点不要求另行部署 Cloudreve 服务端。

## 保留的兼容标识

| 范围 | 标识与用途 |
| --- | --- |
| 程序与数据 | `islet`、`islet-import`、`nas-local`、`link-node`、`link-volumes`。账号库为 `accounts.db`，设备清单及配对状态沿用 `devices.json` 和 `.link.*` 等文件 |
| 浏览和投递 | 桌面 `islet-library/1`，Linux 控制台 `islet-node-library/1`。原浏览协议 `cloudreve-explorer/1` 继续用于设备访问 |
| 局域网传输 | `folio-local-control/1` 和 `folio-local-data/1` 负责协商与传输。授权与任务管理由中心处理 |
| 受管卷 | [兼容模板](deploy/compat) 保留服务名、配置路径和 `/run/cloudreve-node-volumes.sock`。部署前需按实际环境核对权限、目录及 FSID |

## 许可

本发行版采用 [GPLv3](LICENSE)。保留上游原声明与文件级 MIT 声明。参见 [Cloudreve 服务端原许可](https://github.com/cloudreve/cloudreve/blob/4ed77c12b03fc4bba6b42cc06b941e35166aa2ad/LICENSE)、[随包第三方声明](THIRD_PARTY_NOTICES.txt)及[整个项目的来源说明](../docs/LICENSING.md)。

[部署与升级](DEPLOY.md) · [源码构建](../docs/DEVELOPMENT.md) · [验收范围](../docs/VALIDATION.md)
