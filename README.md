# Black Hole IM

Black Hole IM 的首发目标为 Flutter Android/iOS 与 Electron Windows。当前开发入口使用本机 PostgreSQL，验证手机号注册、设备授权、好友、直接会话和消息传输。产品范围、协议与验收见 [项目文档](docs/README.md)。

## 项目结构

| 目录 | 用途 |
| --- | --- |
| `backend/` | NestJS / TypeScript 服务端，SQL 迁移位于 `backend/migrations/` |
| `frontend/` | [管理后台前端](frontend/README.md) |
| `apps/mobile/` | Flutter 移动端，包含 `android/` 和 `ios/` 两个平台工程 |
| `apps/desktop/` | Electron Windows 桌面端 |
| `contracts/` | 各端共用的 OpenAPI、Protobuf 和测试向量 |

## 启动本机联调

需要 Node.js 22.12 或更新的受支持 LTS 版本、PowerShell 7 和一个本机 PostgreSQL 数据库。Docker Compose 可选。测试 API 只监听回环地址，短信与设备证明使用联调夹具。

```powershell
npm --prefix backend ci
```

项目根目录的 `.env` 由本地启动脚本读取，新工作区可复制 [配置模板](.env.example)。

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

使用本机 PostgreSQL 时，把 `IM_DATABASE_URL` 设为本机开发库的连接串。以有建库权限的数据库账号执行初始化。目标数据库已经由管理员创建时，账号只需有权在其中创建 schema 和表。[数据库迁移](docs/database/migrations.md)

```powershell
pwsh -File scripts/init-db.ps1
```

使用 Docker 时，可保留模板数据库配置并运行以下命令。Compose 只在初始化空卷时执行迁移。更改 `COMPOSE_POSTGRES_*` 时，同步更新服务端的数据库连接串。

```powershell
docker compose --env-file .env -f infrastructure/docker/compose.yaml up -d --wait
```

构建并启动 NestJS 联调服务。

```powershell
npm --prefix backend run dev
```

使用 pnpm 时，从根目录运行 `pnpm --dir backend dev`，或在 `backend/` 目录直接运行 `pnpm dev`。启动命令都通过 PowerShell 脚本读取根目录的 `.env`。

| 在 `backend/` 执行 | 用途 |
| --- | --- |
| `pnpm dev` | 本机开发。可连续获取短信验证码，仍需输入联调码。客户端自动提交设备证明，后端在联调验证成功后激活该设备 |
| `pnpm dev:strict` | 严格联调。启用短信限流和验证码输错次数上限，新增设备由已授权设备审批。跑完整冒烟测试时使用此模式 |
| `pnpm start:prod`（也可用 `pnpm start`） | 生产入口。当前尚未接入正式短信投递和设备证明，命令会报错退出 |

同一地址已有健康的本地联调服务时，再次启动会报告该服务已运行。若端口被占用，可运行 `pnpm --dir backend dev -Port 8081` 或 `npm --prefix backend run dev -- -Port 8081`。监听地址由 `IM_ADDR` 配置并限定在回环地址。修改数据库连接或其他服务端配置后，重启原实例才会应用配置。

在启动服务的终端按 `Ctrl+C` 退出。

数据库连接串按 `-DatabaseUrl`、`.env`、进程环境变量的顺序读取。这样编辑 `.env` 后，之前在 PowerShell 中留下的 `IM_DATABASE_URL` 不会覆盖文件。`-EnvFile` 可指定另一份本地配置。监听端口可以用 `-Port` 指定，其余服务配置仍优先读取进程环境变量。`.env` 已列入 Git 忽略规则。

在严格联调服务运行时，从另一窗口执行双账号端到端冒烟测试。测试会创建临时测试账号、授权设备、接受好友申请，随后检查消息重复发送、历史、离线同步及撤销。

```powershell
npm --prefix tests/integration ci
npm --prefix tests/integration run smoke
```

测试会在本地库留下隔离的测试记录。需要会话在 API 重启后继续有效时，在 `.env` 中配置固定的私有 `IM_SIGNING_KEY`。默认 API 地址是 `http://127.0.0.1:8080`，WebSocket 地址是同一端口的 `/v1/ws`。

浏览器打开 [Swagger UI](http://127.0.0.1:8080/docs) 查看并试调 REST 接口，也可下载 [OpenAPI JSON](http://127.0.0.1:8080/openapi.json)。页面读取仓库的 `contracts/openapi/v1.json`，并使用当前服务端口。需要加载其他 OpenAPI 文件时可通过 `IM_OPENAPI_FILE` 指定绝对路径。文档包含规划接口，当前联调版尚未实现的接口返回 `501`。

## 启动客户端

管理后台可通过 `npm --prefix frontend ci` 和 `npm --prefix frontend run dev` 启动。默认地址是 `http://127.0.0.1:5173`。[管理后台运行说明](frontend/README.md)

各端的联调范围、依赖和测试方法见 [Electron 桌面端](apps/desktop/README.md) 与 [Flutter 移动端](apps/mobile/README.md)。

Electron 桌面端在主进程访问本机 API。启用联调模式后，使用测试手机号和合成消息。

```powershell
npm --prefix apps/desktop ci
pwsh -File scripts/start-local-client.ps1 -Client Desktop
```

在 Flutter Android 模拟器中，调试构建通过 `10.0.2.2` 访问主机的 API。Flutter SDK 和对应平台工具链须已安装。

```powershell
pwsh -File scripts/start-local-client.ps1 -Client Mobile
```

客户端优先使用各自的 API 地址配置，留空时使用 `IM_ADDR` 的端口。Flutter 在 Android 模拟器上仍默认使用 `10.0.2.2`。启动脚本只从 `.env` 读取客户端所需配置传给应用。此阶段的联调消息没有真实端到端加密。正式载荷及跨端安全验收见 [加密验证计划](docs/security/validation.md)。
