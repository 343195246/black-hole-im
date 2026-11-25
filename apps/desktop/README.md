# Black Hole IM Electron

Electron Windows 客户端的首轮联调实现。提供短信注册、密码登录、设备验证、好友申请、单聊文本、历史分页及已读。当前会话定期通过 REST 获取历史。服务端与跨端测试的整体步骤见[工程文档](../../docs/engineering/development.md)。

## 本地联调

先按[项目 README](../../README.md)配置根目录的 `.env` 并启动 NestJS 联调服务。Windows 下从仓库根目录运行以下命令。

```powershell
npm --prefix apps/desktop ci
npm --prefix apps/desktop run check
npm --prefix apps/desktop test
pwsh -File scripts/start-local-client.ps1 -Client Desktop
```

在 `apps/desktop` 目录运行 `pnpm dev`，开发窗口中按 `F12` 可打开 Chromium 开发者工具。普通启动使用 `pnpm start` 或 `npm start`。未打包的桌面端会读取项目根目录的 `.env`，同名进程环境变量优先。联调模式下，`BLACK_HOLE_IM_API_URL` 留空时使用 `IM_ADDR` 对应的 HTTP 地址。启动前可访问 `http://127.0.0.1:8080/healthz` 检查默认端口上的服务。

联调环境使用服务端配置的测试短信验证码，默认 `012345`。各注册账号先独立激活首台设备，在联系人中搜索完整用户名或 ID，并通过好友申请建立单聊。另一台设备启用时需由原设备批准。

`pnpm dev` 下，F12 的 **Console** 和启动终端会显示以 `[API]` 开头的请求摘要，包括请求方法、脱敏路径、HTTP 状态和耗时。API 请求由主进程发出。请求头、请求体、响应体和查询参数均排除在日志之外。

测试设备证明和 Base64 文本仅适用于显式启用夹具的本机开发服务。打包后的应用禁用夹具。登录令牌只保留在主进程内存。开发配置只保存设备 ID，消息草稿和当前设备发送的模拟文本在退出后清除。正式设备证明、消息加密、客户端持久化同步和 WebSocket 客户端仍待接入。
