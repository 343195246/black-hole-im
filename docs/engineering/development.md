# Black Hole IM 工程启动与本地联调

## 工程边界

采用单仓库。服务端、管理后台和客户端分别位于独立的顶层目录。协议契约、启动脚本和联调测试由各端共用。

| 目录 | 负责内容 |
| --- | --- |
| `backend` | NestJS API、WebSocket 网关和进程内 Outbox Worker，共用消息写入及授权入口 |
| `backend/migrations` | PostgreSQL 迁移，供本地数据库及 Docker 初始化 |
| `frontend` | Web 管理后台，承载 OIDC 登录、举报审核与审计 |
| `apps/mobile` | Flutter 项目，面向 Android 与 iOS |
| `apps/desktop` | Electron 项目，包含主进程、预加载脚本和渲染进程 |
| `packages/mls_client` | Flutter 与 Electron 本地工作进程共用的 Dart/OpenMLS 实现 |
| `contracts` | OpenAPI、Protobuf 及跨端测试向量 |
| `infrastructure/docker`、`tests/integration` | Compose、初始化及端到端联调 |

现有可用于开工的输入是 [OpenAPI](../../contracts/openapi/v1.json)、[Protobuf](../../contracts/protobuf/blackhole/im/v1/ws.proto) 和 [PostgreSQL 迁移](../database/migrations.md)。客户端和服务端共用字段定义，网关与业务服务共用事件编号。接口变更应同批更新业务说明、契约和示例。生成器及依赖版本由首批工程初始化固定，并以可重复生成作为该任务的验收条件。

## 本地联调拓扑

| 模块 | 本机地址或配置 |
| --- | --- |
| API、WS | 本机开发进程在 `http://127.0.0.1:8080` 提供 REST，在 `ws://127.0.0.1:8080/v1/ws` 提供长连接。集成环境使用 HTTPS/WSS |
| PostgreSQL | Compose 在回环端口 55432 提供联调数据库。自带数据库可设置独立回环端口，运行时角色配置为少权限 |
| S3 兼容存储 | 独立测试桶并启用版本化，验证版本响应、SHA-256 检查、定版本下载和版本回收 |
| 短信与邮件 | 注册使用测试短信收件箱，恢复使用测试邮件收件箱。投递替身仅在隔离环境启用，验证码不进入业务 API 响应 |
| 后台身份提供方 | 集成 OIDC 应用启用 MFA，配置回调与允许的签发方、受众。测试身份分别具备不同应用及权限 |
| 推送 | 联调用可模拟超时、重复和永久失效的供应商替身。预发环境接入真实 APNs 与选定 Android 渠道并用真机验证 |
| 配置 | 联调数据库连接串依次取 `--database-url`、本地配置文件、进程环境变量。其余配置优先读取进程环境变量。数据库凭证和签名密钥仅用于服务端启动配置 |

先按数据库迁移文档初始化空库，随后启动实现后的 API、网关和任务服务。联调时启动 Flutter 应用及 Electron 应用，用同一账号跨端验证同步，再用另一个账号验证双向收发。Android 模拟器、iOS 模拟器和真机分别配置可达的 API、WS 及对象存储地址。运营后台另准备一名审核人员。会话、消息、对象与密钥夹具须可重复生成并归属于测试应用空间。工程初始化任务需交付两端启动及打包命令、依赖锁定配置和健康检查。

Flutter 真机通过 HTTPS/WSS 访问集成环境。Electron 可直接使用上表的本机回环地址。生成的 Dart 与 TypeScript 类型应分别用单聊和群聊测试向量验证编码及幂等指纹。

## 启动本机联调

安装 Node.js 22.12 或更新的受支持 LTS 版本。在仓库根目录把 [`.env.example`](../../.env.example) 复制为 `.env`，并安装后端依赖。`.env` 已在 Git 忽略规则中。

```sh
npm --prefix backend ci
```

使用本机 PostgreSQL 时，将 `IM_DATABASE_URL` 指向本机开发库并执行迁移。目标库尚未创建时，账号需有建库权限。管理员已创建目标库时，账号需有权在其中创建 schema 和表。[数据库迁移](../database/migrations.md)

```sh
npm --prefix backend run db:init
```

也可用模板数据库配置启动开发 Compose。Compose 仅在初始化空卷时执行迁移。已有卷需要在更新代码后运行 `db:init`。更改 `COMPOSE_POSTGRES_*` 时，同步更新服务端数据库连接串。

```sh
docker compose --env-file .env -f infrastructure/docker/compose.yaml up -d --wait
```

```sh
npm --prefix backend run dev
```

默认 API 地址是 `http://127.0.0.1:8080`，同端口的 `/v1/ws` 提供 WebSocket。需要会话在 API 重启后继续有效时，在本地配置固定的私有 `IM_SIGNING_KEY`。用 `--env-file` 可指定另一份本地配置，相对路径以执行命令时所在的目录解析。用 `--port` 可覆盖监听端口。

使用 pnpm 时，从根目录运行 `pnpm --dir backend dev`，或进入 `backend/` 运行 `pnpm dev`。受信任的局域网联调可用 `pnpm dev --host` 监听所有 IPv4 网卡。回环地址已有同模式健康服务时，重复运行普通 `pnpm dev` 会报告服务已运行。`--host` 遇到端口已占用时，在原终端按 `Ctrl+C` 停止原服务，或用 `pnpm dev --host --port 8081` 启动另一个实例。变更配置后重启原服务才会生效。

浏览器可打开 [Swagger UI](http://127.0.0.1:8080/docs) 或下载 [OpenAPI JSON](http://127.0.0.1:8080/openapi.json)。默认契约位于 [`contracts/openapi/v1.json`](../../contracts/openapi/v1.json)，可用 `IM_OPENAPI_FILE` 指定其他契约绝对路径。契约覆盖规划接口，联调版未实现的路由返回 `501`。

### 启动客户端和管理后台

管理后台用 `npm --prefix frontend ci` 和 `npm --prefix frontend run dev` 启动，默认地址为 `http://127.0.0.1:5173`。[后台运行与构建](../../frontend/README.md)

Windows 下从仓库根目录运行以下命令。Electron 在主进程访问本机 API。Flutter Android 模拟器通过 `10.0.2.2` 访问主机，iOS 构建需要 macOS 与 Xcode。

```powershell
npm --prefix apps/desktop ci
pwsh -File scripts/start-local-client.ps1 -Client Desktop
pwsh -File scripts/start-local-client.ps1 -Client Mobile
```

启动脚本只向应用传入根目录 `.env` 中的客户端配置。各端优先使用各自的 API 地址，未指定时使用 `IM_ADDR` 的端口以及各平台的默认主机地址。使用合成账号和消息，夹具信封只验证联调传输。[桌面端](../../apps/desktop/README.md) · [移动端](../../apps/mobile/README.md) · [Android 真机调试](../../apps/mobile/android-device-debugging.md)

### 本地注册准入

普通联调实例默认公开注册，自托管模板默认凭邀请注册。下面的命令读取根目录 `.env` 或进程环境中的 `IM_DATABASE_URL` 和 `IM_APP_ID`。第一条可在首次启动 API 前设置为仅邀请注册，第二条签发一张 24 小时内可注册 1 个账号的邀请。

```sh
npm --prefix backend run instance -- mode INVITE
npm --prefix backend run instance -- issue 1 24
```

将 `invite_code` 私下发给注册者，保留 `id` 用于 `npm --prefix backend run instance -- revoke <id>`。用 `npm --prefix backend run instance -- mode PUBLIC` 即时恢复公开注册。生产实例的访问密钥另行控制发现、登录、附件传输和 WebSocket 等连接入口。[自托管准入指南](self-hosting.md#配置短信和发放注册邀请)

## NestJS 后端

后端使用 NestJS 12、TypeScript 和 PostgreSQL。HTTP 控制器处理 REST 路由，WebSocket 网关在同一 HTTP 监听器上接收原生二进制帧。身份与设备、社交关系、会话与消息、同步分别由服务处理。REST 与 WS 复用身份校验、发送事务和已读游标更新，SQL 通过 `pg` 执行。[NestJS 版本兼容性](https://docs.nestjs.com/faq/versions) · [WebSocket 适配器](https://docs.nestjs.com/websockets/adapter)

在 `backend/` 下运行 `pnpm dev` 启动联调服务，或运行 `pnpm dev --port 8081` 指定回环监听端口。单独编译使用 `npm --prefix backend run build`，契约测试使用 `npm --prefix backend test`。从仓库根目录运行 `npm --prefix backend run db:init` 初始化数据库，服务启动时检查应用表。已有联调库可直接连接，历史记录与迁移文件校验值沿用原格式。

普通开发放开短信发送和输错次数限制，保留验证码内容、有效期与单次消费校验。Flutter 和 Electron 在普通开发模式下会尝试自动完成联调设备验证，失败时可手动重试。手动测试限流和跨设备审批时可使用 `pnpm dev:strict`。两个联调入口仅连接本机 PostgreSQL，API 默认绑定回环地址。添加 `--host` 可监听所有 IPv4 网卡，供受信任的局域网联调使用。在同一个数据库和应用空间切换模式时，已有设备授权会继续生效。自托管入口使用独立实例、随机验证码和签名设备证明。[自托管部署](self-hosting.md)

应用数据库迁移后，从根目录安装并运行集成测试。

```sh
npm --prefix tests/integration ci
npm --prefix tests/integration run smoke
```

冒烟命令读取进程环境或根目录 `.env` 中的 `IM_DATABASE_URL`，在两个随机回环端口启动严格夹具。每次运行使用两个新的 `smoke-<UUID>` 应用空间。测试完成后夹具进程退出，合成账号和消息仍按应用 ID 保存在测试库。日常节点可同时运行。默认覆盖跨实例凭证、历史、发送、附件授权、同步游标及快照分页令牌。设置 `IM_TEST_ATTACHMENT_LIMIT=1` 可追加 100 MB 附件完整收发及超限拒绝测试。

复用专门的测试服务时，设置 `IM_TEST_API` 和该服务的 `IM_TEST_APP_ID`。跨节点测试还可指定 `IM_TEST_SECOND_API` 和 `IM_TEST_SECOND_APP_ID`。两台服务需使用不同的测试应用 ID。冒烟测试会在注册前检查各目标的回环地址、夹具模式和应用 ID，拒绝 `local` 或日常节点的应用空间。

本机联调可在启动器与冒烟测试进程中设置同一组六位数字 `IM_DEV_RECOVERY_MAIL_CODE`，验证首次绑定恢复邮箱、恢复码轮换、密码重置、旧会话失效和设备身份保留。夹具直接校验测试码，仅处理合成邮箱。清空该变量可关闭邮件恢复夹具。自托管实例可配置 SMTP 投递，账号身份恢复使用已绑定邮箱和离线恢复码，旧加密历史仍依赖旧密钥。[设备和恢复边界](../security/e2ee.md#设备身份与密钥生命周期)

### 本地通话联调

先执行 `npm --prefix backend run db:init`。使用官方 LiveKit 服务二进制启动媒体节点，并通过进程环境传入 `LIVEKIT_KEYS`，值为 `<API key>: <API secret>`。使用现场生成的随机密钥。 [LiveKit 安装](https://github.com/livekit/livekit#install)

```powershell
livekit-server --config infrastructure/livekit/livekit.yaml --bind 127.0.0.1
```

在后端环境中设置相同的 `LIVEKIT_API_KEY`、`LIVEKIT_API_SECRET`，将 `IM_CALLS_URL` 设置为客户端能够访问的信令地址。同机 Electron 联调可使用 `ws://127.0.0.1:7880`。手机和电脑在同一网络联调时，优先配置可验证证书的 `wss://` 地址。手机访问电脑使用电脑可达地址。

设置 `IM_TEST_CALLS=1` 后运行 `npm --prefix tests/integration run smoke`，用已启用通话的联调后端验证重复请求、多设备抢接、席位授权和历史记录。

需要校验媒体加入资格的部署，把 LiveKit 的 7880 端口放在私网，并接入信令代理的授权子请求。将客户端地址指向该 HTTPS 域名对应的 `wss://`，`IM_CALLS_INTERNAL_URL` 指向私网 LiveKit 服务。单独开放媒体 ICE 端口并按需配置 TURN/TLS。媒体令牌属于短期凭证，代理日志应避免记录完整查询串和授权头。 [信令入口示例](../../infrastructure/livekit/nginx-location.conf) · [LiveKit 媒体端口](https://docs.livekit.io/transport/self-hosting/ports-firewall/)

## 开发顺序与完成条件

### V1.0 联调进度

客户端操作覆盖取消已发出的待处理好友申请、移除联系人、拉黑与解除拉黑、会话置顶与免打扰、单聊撤回和为自己删除。Flutter 与 Electron 联调版按服务地址和设备保存同步游标、最近一页事件及待确认的送达记录。重启后恢复增量补拉，并从服务端查询当前列表和历史。游标失效时重新取快照。待发请求在提交前落盘，提交结果不明时可使用原消息 ID 和请求体重试。此状态存储用于合成联调数据。

单聊历史分页也会为尚未确认送达的接收设备登记回执。客户端先把待上报记录写入同步检查点，再通过 WebSocket 上报。重启时恢复未确认的回执任务。

联调入口新建单聊默认云聊天，已授权设备按账号同步历史。后端用独立密钥加密云消息正文，未配置时联调启动器在 `backend/build/cloud-content.key` 生成本地密钥。跨实例或保留数据库的部署在 `IM_CLOUD_CONTENT_KEY` 配置同一稳定的 32 字节十六进制密钥，并与数据库一起规划备份恢复。切换或丢失该密钥会导致已有云正文无法读取。

后端进程内的 Outbox Worker 批量领取到期事件，以 PostgreSQL 通知唤醒各实例中对应账号的网关连接。网关以同一同步流作为实时和增量恢复的数据源，并保留轮询，在 Worker 暂停、连接中断或进程重启时继续补齐。保留任务按用户流清理已分发且超过 7 天的连续前缀，并在同一事务内推进最早可恢复水位。旧游标返回 `410 CURSOR_EXPIRED`，客户端通过快照和增量恢复；已确认消息仍可从授权历史读取。

Electron 和 Flutter 连接自托管实例时，默认创建 MLS 群组和频道。两端支持成员邀请、邀请链接、公开名称查找和加入审批。联调实例默认创建云群组，云群支持话题、回复和慢速模式，云频道支持管理员发布、编辑文字帖子和绑定讨论群。历史加密群保留成员管理和待群密钥更新状态。更新后运行 `npm --prefix backend run db:init`，再启动新版服务。

Electron 左侧导航和 Flutter 底栏都设有「会话」「联系人」「设置」。单聊点击聊天标题查看个人资料，群聊和频道点击标题查看成员、话题及管理操作。Electron 从右侧打开资料面板，Flutter 推入独立资料页。两端从「设置」进入个人资料，先查看资料，再按「编辑资料」进入编辑。

会话列表的「发起会话」集中提供联系好友、新建群聊或频道、查找或加入及群邀请。Flutter 长按消息打开底部操作菜单，Electron 可右键消息或使用消息旁的更多按钮。撤回、删除和退出等操作在独立确认弹窗完成。

语音录制沿用联调消息开关。Electron 点击麦克风开始录音，点击「完成录音」后可试听、取消或发送。Flutter 可点按开始免提录音，也可按住录音、左滑取消、上滑锁定。解除按住或结束锁定录音后先进入试听。单条录音最长 2 分钟，发送后的气泡可在聊天内播放。

联调模式下，已验证设备会用系统安全存储保留登录状态。Electron 和 Flutter 在重启后可以从 SQLite 读取已缓存的云会话列表和最近消息，联网后继续从同一游标补拉。最多缓存 500 条会话摘要和 100 个已打开会话的主时间线，每个会话最多 50 条且正文页不超过 768 KiB。更早的历史、话题及评论专页继续按需联网读取。秘密聊天未纳入云聊天历史库。

同步页与本地游标一起提交。撤回、自删和退出会话时清理关联内容。游标过期时丢弃旧历史和媒体缓存并重新取快照。已读取的资料头像、图片和语音共享 128 MiB 媒体额度，媒体按最近访问时间淘汰，超过 7 天的副本在读写时按过期处理。可在两端「设置」清理媒体缓存。待发送记录仍由原有发件箱负责。

本地服务支持推送令牌登记和停用，用 `IM_ANDROID_PUSH_PROVIDERS` 配置 Android 渠道允许列表，`IM_PUSH_ENVIRONMENT` 配置环境命名空间。冒烟测试覆盖重复登记、跨设备冲突、令牌撤销和隔离同步。自托管实例支持 APNs 和 FCM 消息任务，发布时仍需验证真机送达及 Windows 托盘驻留。

用户举报接口支持提交和查询本人举报状态，主动附带的证据需明确同意并独立加密存储。运营审核支持同源 OIDC 和逐应用授权。自托管实例支持 Twilio 短信和已配置的 MinIO 存储。支持 `MLS_1` 的实例默认用 OpenMLS 创建端到端加密单聊、群组和频道。实际服务商环境、真机、安装包及跨端安全仍按发布要求验收。[自托管指南](self-hosting.md) · [加密验证计划](../security/validation.md)

| 顺序 | 任务 | 可以进入下一项的条件 |
| --- | --- | --- |
| 1 | 初始化工程、数据库和测试数据 | 可在空环境迁移并启动健康检查，契约可解析和生成客户端类型 |
| 2 | 实现手机号注册、账号恢复、设备及应用隔离 | 可用测试短信注册、用测试邮件恢复。两个应用空间资源互不可见，未验证和被撤销设备被阻断 |
| 3 | 实现可靠消息、历史、事件流和同步 | 用隔离的固定密文字节贯通 REST/WS。丢 ACK、网关重启及重复分发能覆盖 AC-001 至 AC-005 |
| 4 | 补齐好友、群、附件、已读、审核授权和设备通知 | Flutter 与 Electron 通过 REST/WS 联调关键路径。后台按应用验证权限，移动端覆盖推送降级到补拉 |
| 5 | 接入选定的加密组件 | 按[加密组件验证计划](../security/validation.md)冻结载荷和测试向量，再进入面向实际用户的预发布测试 |

联调时可使用契约示例中的固定字节测试路由、重放、落盘和分发，测试数据限隔离环境。应用逻辑应支持替换协议适配器，正式发布包只启用通过安全评审的协议实现。
