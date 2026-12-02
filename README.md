# Black Hole IM

Black Hole IM 是可独立部署的加密聊天系统。Flutter 移动端与 Electron Windows 客户端可以保存多个服务器地址，并分别管理各实例的账号和设备密钥。部署者可选择公开连接或凭实例密钥连接，并单独设置公开注册或邀请码注册。新建单聊、群组和频道默认使用 MLS 端到端加密。部署自己的服务器见[自托管指南](docs/engineering/self-hosting.md)，产品范围、协议与验收见[项目文档](docs/README.md)。

## 一键部署服务端

在服务器上启动 Docker 并安装 Compose 插件，将域名指向该主机，开放 TCP 80、443。在仓库根目录运行以下命令，按提示输入域名并选择是否需要连接密钥。Windows 安装 Git for Windows 后也可以双击 [deploy.cmd](deploy.cmd)。

```sh
bash deploy.sh
```

首次请保存终端显示的管理员密码，随后打开脚本给出的管理后台地址配置注册短信。默认凭邀请注册。再次执行同一命令会复用已有配置和数据卷。[完整部署、签发邀请与备份步骤](docs/engineering/self-hosting.md)

部署者可在本节点后台的「用户管理」调整账号登录、建群与建频道权限，在「音视频通话」启停本节点的通话。[节点管理操作说明](docs/engineering/self-hosting.md#管理本节点的账号和通话)

「频道管理」可查询本节点频道、为本地账号创建加密频道、修改公开名称及加入审批，或暂停和恢复频道发布。[频道管理操作说明](docs/engineering/self-hosting.md#管理本节点的频道)

「群组管理」可查找本节点的普通群组、为本地账号创建加密群组，以及调整群资料、加入审批和普通成员发言权限。[群组管理操作说明](docs/engineering/self-hosting.md#管理本节点的群组)

## 项目结构

| 目录 | 用途 |
| --- | --- |
| `backend/` | NestJS / TypeScript 服务端，SQL 迁移位于 `backend/migrations/` |
| `frontend/` | [管理后台前端](frontend/README.md) |
| `apps/mobile/` | Flutter 移动端，包含 `android/` 和 `ios/` 两个平台工程 |
| `apps/desktop/` | Electron Windows 桌面端 |
| `contracts/` | 各端共用的 OpenAPI、Protobuf 和测试向量 |

## 启动本机联调

需要 Node.js 22.12 或更新的受支持 LTS 版本和一个本机 PostgreSQL 数据库。Docker Compose 可选。测试 API 默认监听回环地址，短信与设备证明使用联调夹具。

```sh
npm --prefix backend ci
```

后端联调和数据库初始化会读取项目根目录的 `.env`。新工作区可将 [配置模板](.env.example) 复制为 `.env`。

使用本机 PostgreSQL 时，把 `IM_DATABASE_URL` 设为本机开发库的连接串。以有建库权限的数据库账号执行初始化。目标数据库已经由管理员创建时，账号只需有权在其中创建 schema 和表。[数据库迁移](docs/database/migrations.md)

```sh
npm --prefix backend run db:init
```

使用 Docker 时，可保留模板数据库配置并运行以下命令。Compose 只在初始化空卷时执行迁移。更改 `COMPOSE_POSTGRES_*` 时，同步更新服务端的数据库连接串。

```sh
docker compose --env-file .env -f infrastructure/docker/compose.yaml up -d --wait
```

构建并启动 NestJS 联调服务。

```sh
npm --prefix backend run dev
```

使用 pnpm 时，从根目录运行 `pnpm --dir backend dev`，或在 `backend/` 目录直接运行 `pnpm dev`。

| 在 `backend/` 执行 | 用途 |
| --- | --- |
| `pnpm dev` | 本机开发。可连续获取短信验证码，仍需输入联调码。客户端自动提交设备证明，后端在联调验证成功后激活该设备 |
| `pnpm dev:strict` | 严格联调。启用短信限流和验证码输错次数上限，新增设备由已授权设备审批。跑完整冒烟测试时使用此模式 |
| `pnpm start:prod`（也可用 `pnpm start`） | 自托管入口，读取进程环境，使用随机验证码和 Ed25519 设备签名。[部署步骤](docs/engineering/self-hosting.md) |

回环地址已有健康的本地联调服务时，重复运行 `pnpm dev` 会报告该服务已运行。在受信任的局域网联调时，从 `backend/` 运行 `pnpm dev --host`，让测试 API 在当前终端监听所有 IPv4 网卡（`0.0.0.0`），按 `Ctrl+C` 可停止。该命令沿用 `IM_ADDR` 配置的端口。如果已有实例占用端口，启动器会报错。可在原终端按 `Ctrl+C` 停止已有实例，或运行 `pnpm dev --host --port 8081` 启动独立实例。修改数据库连接或其他服务端配置后，重启原实例才会应用配置。

在启动服务的终端按 `Ctrl+C` 退出。

数据库连接串按 `--database-url`、`.env`、进程环境变量的顺序读取。`--env-file` 可指定另一份本地配置，其相对路径以运行命令时所在的目录为准。监听端口可以用 `--port` 指定，其余服务配置优先读取进程环境变量。`.env` 已列入 Git 忽略规则。

构建后端并完成本地数据库迁移后，从仓库根目录执行冒烟测试。测试命令会启动两个独立的严格联调节点，每次分配新的应用 ID 和回环端口。合成账号和消息写入这两个测试应用。

```sh
npm --prefix tests/integration ci
npm --prefix tests/integration run smoke
```

测试进程退出后，测试记录仍按应用 ID 隔离保存在测试使用的数据库中。日常联调 API 的默认地址是 `http://127.0.0.1:8080`，WebSocket 地址是同一端口的 `/v1/ws`。需要会话在 API 重启后继续有效时，在 `.env` 中配置固定的私有 `IM_SIGNING_KEY`。

默认测试覆盖跨应用凭证、历史、发送、附件授权、同步游标和快照分页令牌。复用已有的测试节点时，用 `IM_TEST_API` 和 `IM_TEST_APP_ID` 一起指定主节点。指定第二个节点时，同样提供 `IM_TEST_SECOND_API` 和 `IM_TEST_SECOND_APP_ID`。测试在注册前核对节点身份。[联调说明](docs/engineering/development.md)

设置 `IM_TEST_ATTACHMENT_LIMIT=1` 可追加 100 MB 附件完整收发及超限拒绝测试。

浏览器打开 [Swagger UI](http://127.0.0.1:8080/docs) 查看并试调 REST 接口，也可下载 [OpenAPI JSON](http://127.0.0.1:8080/openapi.json)。页面读取仓库的 `contracts/openapi/v1.json`，并使用当前服务端口。需要加载其他 OpenAPI 文件时可通过 `IM_OPENAPI_FILE` 指定绝对路径。文档包含规划接口，当前联调版尚未实现的接口返回 `501`。

## 服务器注册准入

每个实例拥有独立、持久的 UUID。自托管模板默认凭邀请码注册，普通联调实例默认公开注册。可选择在所有聊天连接上启用实例访问密钥；此时发现、登录、附件传输和 WebSocket 都要求持钥。取得访问权后，邀请模式会在注册页面额外要求邀请码。注册策略切换立即生效。

部署者在服务端本机执行以下命令。命令从项目根目录的 `.env` 或进程环境读取 `IM_DATABASE_URL` 和 `IM_APP_ID`。可在首次启动 API 前执行第一条命令，将实例设为仅邀请注册。

```sh
npm --prefix backend run instance -- mode INVITE
npm --prefix backend run instance -- issue 1 24
```

第二条命令签发一张 24 小时内可注册 1 个账号的邀请，返回管理用的 `id` 和给受邀者的 `invite_code`。请通过私密渠道发送邀请码。运行 `npm --prefix backend run instance -- revoke <id>` 可撤销邀请，运行 `npm --prefix backend run instance -- mode PUBLIC` 可恢复公开注册。Compose 部署在 API 容器中执行相同的管理操作。[自托管部署](docs/engineering/self-hosting.md)

## 启动客户端

第一次连接自托管实例、邀请好友或创建频道时，可按[聊天客户端操作手册](docs/client-guide.md)操作。

管理后台可通过 `npm --prefix frontend ci` 和 `npm --prefix frontend run dev` 启动。默认地址是 `http://127.0.0.1:5173`。[管理后台运行说明](frontend/README.md)

各端的联调范围、依赖和测试方法见 [Electron 桌面端](apps/desktop/README.md) 与 [Flutter 移动端](apps/mobile/README.md)。

Electron 桌面端在主进程访问本机 API。启用联调模式后，使用测试手机号和合成消息。

```powershell
npm --prefix apps/desktop ci
pwsh -File scripts/start-local-client.ps1 -Client Desktop
```

在 Flutter Android 模拟器中，调试构建通过 `10.0.2.2` 访问主机的 API。Flutter SDK 和对应平台工具链须已安装。

使用实体手机时，见 [Android 真机调试](apps/mobile/android-device-debugging.md)。

```powershell
pwsh -File scripts/start-local-client.ps1 -Client Mobile
```

客户端优先使用各自的 API 地址配置，留空时使用 `IM_ADDR` 的端口。Flutter 在 Android 模拟器上仍默认使用 `10.0.2.2`。启动脚本只从 `.env` 读取客户端所需配置传给应用。此阶段的联调消息没有真实端到端加密。正式载荷及跨端安全验收见 [加密验证计划](docs/security/validation.md)。
