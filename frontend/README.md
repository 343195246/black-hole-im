# Black Hole IM 管理后台

管理后台使用 Vue 3 和 Vite。举报审核页支持按应用查看队列、按状态筛选、搜索已加载举报、查看详情及证据、处理和驳回举报。权限页显示当前运营身份的授权范围。

## 本地启动

在项目根目录执行：

```powershell
npm --prefix frontend ci
npm --prefix frontend run dev
```

开发服务器监听 `127.0.0.1:5173`，默认从后端读取数据。打开 `http://127.0.0.1:5173/?section=users` 或 `?section=channels`，使用本节点的配置管理员账号登录。开发代理默认连接 `http://127.0.0.1:8080`。使用其他后端时，在根目录 `.env` 中设置 `ADMIN_API_TARGET` 并重启前端。原有的 `?mode=live` 链接仍然有效。

开发版可通过「打开演示」或 `?mode=demo` 查看示例。页面顶端显示「演示数据」时，点击「返回节点后台」即可在同一栏目查看节点记录。节点接口返回 501 通常表示正在运行的后端版本较旧，需要应用迁移并重启后端。登录时提示「尚未配置管理员账号或配置密钥」则需要补齐下面的管理员配置。

实际举报审核通过同源 HTTPS 和 OIDC 登录，部署方式见[运营后台身份与审核权限](../docs/security/admin-access.md#部署配置)。服务配置使用独立的配置管理员账号，菜单提供短信、恢复邮件、附件存储、消息推送的草稿、连接测试和启用版本。「消息推送」内分别管理 iOS APNs 与 Android FCM。通过 `?mode=live&section=services` 可直接打开实际配置入口。演示模式的测试操作不会联系服务商。

「用户管理」和「音视频通话」使用同一节点的配置管理员登录。打开 `?mode=live&section=users` 可搜索账号并编辑登录、建群和建频道权限。打开 `?mode=live&section=calls` 可查看媒体配置状态并启停本节点的通话。请通过目标节点自己的后台地址操作。[节点管理操作说明](../docs/engineering/self-hosting.md#管理本节点的账号和通话)

使用实际配置入口前，从仓库根目录运行 `npm --prefix backend run db:init` 应用迁移，在服务端设置配置管理员与主密钥，然后重启联调服务。 [配置与启动步骤](../docs/business-rules/service-configuration.md)

「频道管理」沿用本节点的配置管理员会话，入口为 `?mode=live&section=channels`。可搜索频道、为本节点账号创建加密频道，以及修改频道资料、加入审批和发布状态。[频道管理操作说明](../docs/engineering/self-hosting.md#管理本节点的频道)

「群组管理」入口为 `?section=groups`，可查看普通群组、为本地账号建群，以及调整群资料、加入方式和普通成员发言权限。[群组管理操作说明](../docs/engineering/self-hosting.md#管理本节点的群组)

## 验证和构建

```powershell
npm --prefix frontend test
npm --prefix frontend run build
```

`frontend/dist/` 为静态产物。发布时通过 HTTPS 静态托管，并将 `/v1/admin/*`、`/admin/auth/*`、`/docs` 和 `/openapi.json` 转发给同源后端。发布产物只连接真实接口。

- [管理后台接口](../docs/api/v1.md#运营后台)
- [运营后台身份与审核权限](../docs/security/admin-access.md)
- [项目启动与目录结构](../README.md)
