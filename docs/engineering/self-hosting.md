# 自托管聊天服务器

每个部署独立持有实例 UUID、账号、附件、PostgreSQL 数据和签名密钥。部署包运行 NestJS、PostgreSQL、同源管理后台和 Caddy。首次部署默认仅凭邀请注册。新单聊、群组和频道默认使用端到端加密。云聊天由用户显式选择，部署者持有其存储密钥，可以解密云聊天正文。正式实例拒绝联调设备证明。

## 一键部署

准备已指向服务器的公网域名，允许 TCP 80、443 进入这台主机，并确认这两个端口可供 Caddy 使用。启动 Docker Engine 和 Compose 插件（需支持 `up --wait` 与 `config --environment`）。在仓库根目录的 Bash 终端运行以下命令。Windows 使用 Docker Desktop 的 Linux 容器，安装 Git for Windows 后可直接双击 [deploy.cmd](../../deploy.cmd)，也可在 PowerShell 运行 `.\deploy.cmd`。Node.js 及应用依赖在镜像内安装。

```sh
bash deploy.sh
```

首次按提示输入域名，选择是否要求连接密钥。脚本会生成 `.env.hosted`，启动 PostgreSQL、迁移数据库、构建管理后台并等待 API 健康检查。把终端首次显示的管理员密码和私有实例访问密钥保存到密码管理器。请备份 `.env.hosted`，仅向部署者开放文件访问权限，Windows 上请核对目录 ACL。

也可在命令中指定域名。下面两行分别是公开连接和密钥连接的首次安装示例，请按需执行其中一行。两者都默认凭邀请码注册。

```sh
bash deploy.sh chat.example.org
bash deploy.sh chat.example.org --require-access-key
```

打开 `https://你的域名/healthz` 验证公网 HTTPS，再访问脚本给出的后台地址。证书尚未就绪时，可检查域名解析、端口转发及 Caddy 日志。容器健康检查在服务器内部执行。[Caddy HTTPS 部署](https://caddyserver.com/docs/quick-starts/reverse-proxy)

中断或修正配置后重跑同一命令即可。脚本复用已有配置、凭据和卷。如果项目已有数据卷但找不到配置，先从备份恢复原配置。此前按下节手动部署的实例也可以沿用此入口。使用自定义部署时，传入原来的配置路径（`--env-file`）、覆盖文件（`--override`）和项目名（`COMPOSE_PROJECT_NAME`）。脚本会输出适用于当前工程的邀请命令。直接调用 `docker compose` 时用 `-f` 添加覆盖文件，用 `-p` 指定项目名。默认项目的状态与近期日志可用以下命令查看。

```sh
docker compose --env-file .env.hosted -f infrastructure/self-hosted/compose.yaml ps -a
docker compose --env-file .env.hosted -f infrastructure/self-hosted/compose.yaml logs --tail 80 migrate api ingress
```

## 手动启动

需要分别执行配置和启动步骤时，可在主机安装 Node.js 24 后运行：

```sh
npm --prefix backend ci
node backend/scripts/configure-self-hosted.mjs chat.example.org .env.hosted
docker compose --env-file .env.hosted -f infrastructure/self-hosted/compose.yaml up -d --build
```

## 配置短信和发放注册邀请

公开连接的实例可用浏览器访问 `https://chat.example.org/v1/instance` 查看实例 UUID 和准入方式。私有实例需在请求头中携带访问密钥。打开 `https://chat.example.org/?mode=live&section=services`，以 `admin` 登录，配置 Twilio 发件号码、模板与凭证，测试并启用。连接测试会向指定号码发送真实短信。正式注册采用随机六位码，默认每个实例每小时最多受理 60 次注册短信。部署者可在配置中调整 `IM_SMS_HOURLY_LIMIT`。邮箱恢复需要启用 SMTP 并将目标加入 `IM_SERVICE_CONFIG_TEST_DESTINATIONS`。[服务配置说明](../business-rules/service-configuration.md)

签发一次性、24 小时有效的邀请。将输出中的 `invite_code` 私下发送给受邀者，保留 `id` 用于撤销。

```sh
docker compose --env-file .env.hosted -f infrastructure/self-hosted/compose.yaml exec api node scripts/instance.mjs issue 1 24
```

将末尾命令换为 `revoke <id>` 可撤销邀请。使用 `mode PUBLIC` 开放注册，使用 `mode INVITE` 要求新用户凭邀请注册，切换立即生效。环境变量 `IM_INITIAL_ACCESS_MODE` 只设置实例首次创建时的注册策略。两种注册策略都可以搭配下节的连接密钥。

## 管理本节点的账号和通话

用部署时生成的配置管理员账号登录目标节点的管理后台。各节点分别保存账号权限和通话策略。连接同一数据库并使用同一 `IM_APP_ID` 的 API 副本属于同一个逻辑节点，设置会在这些副本间生效。独立部署使用各自的数据库，共用数据库的独立实例应使用不同的 `IM_APP_ID`。

| 任务 | 操作及结果 |
| --- | --- |
| 查看或调整账号权限 | 打开 `https://你的域名/?section=users`，按用户名、显示名或完整用户 ID 搜索。在「编辑权限」中勾选允许的操作并保存。建群与建频道可分别授权，变更只约束后续创建。 |
| 核对已归档的测试账号 | 在「用户管理」切换到「已归档测试账号」，可搜索账号并查看归档时间。只有明确归档的账号才出现在这里。普通停用账号仍在「当前账号」中。归档账号已停用，历史消息和成员记录保留。 |
| 停用或恢复账号 | 在同一处关闭「允许登录」并保存，该账号在本节点的会话和推送登记随即失效，已有聊天记录保留。在线桌面端和移动端会弹出停用提示，点击「确定」后回到本节点登录页。停用期间输入正确密码也会收到停用提示。重新允许登录后，用户可重新登录。 |
| 开启或关闭音视频通话 | 打开 `https://你的域名/?mode=live&section=calls`，修改开关并保存。关闭会结束本节点正在响铃及进行中的通话，阻止发起、接听和领取媒体令牌。重新开启后可发起新通话。 |

首次接入媒体服务时，在该节点的部署环境文件（默认 `.env.hosted`）设置客户端可访问的 `IM_CALLS_URL=wss://你的媒体域名`、`LIVEKIT_API_KEY` 和 `LIVEKIT_API_SECRET`。若 API 容器通过内网访问媒体控制面，额外设置 `IM_CALLS_INTERNAL_URL`。重跑部署命令使环境配置生效，之后在网页修改开关即可。页面中的「已配置」表示 API 已取得媒体配置，实际呼叫还需要可用的 LiveKit 服务。现有通话支持云单聊和云群聊。[媒体部署与准入要求](../architecture/voice-video-calls.md)

## 管理本节点的群组

用配置管理员账号登录目标节点的后台，打开「群组管理」（`/?section=groups`）。按群名、公开名或完整群组 ID 查找目标，核对所有者和成员数，再操作该行的开关。

| 开关 | 开启后 | 关闭后 |
| --- | --- | --- |
| 暂停发布 | 成员可进入会话和阅读已有消息。所有者、管理员和普通成员均无法发布新消息。 | 原先有发言权限的成员可继续发布。 |
| 封禁 | 成员点击会话时会看到封禁提示，无法进入。已打开该会话的客户端收到状态更新后也会退出会话。 | 成员可重新进入，已有消息仍按原有历史权限显示。 |

两个开关独立保存。需要解封后继续只读时，保持「暂停发布」开启，再关闭「封禁」。修改仅作用于目标节点的这一个群组。客户端打开群组或频道时需要连接节点，以确认最新状态。

## 管理本节点的频道

打开目标节点的「频道管理」（`/?section=channels`），按频道名称、公开名或完整频道 ID 搜索。每行同样提供「暂停发布」和「封禁」。暂停时订阅者可以阅读历史，频道所有者和管理员也无法发帖。封禁时成员无法打开频道。再次点击对应开关即可恢复。

## 私有实例的连接密钥

创建私有实例时，在一键部署或手动生成配置的命令末尾加 `--require-access-key`。生成器在终端显示一次访问密钥，将 SHA-256 摘要保存在 `IM_INSTANCE_ACCESS_KEY_SHA256`。请通过私密渠道把访问密钥交给使用者。客户端在首次连接时提示输入，并按 HTTPS 来源和实例身份保存。实例 UUID、用户口令和注册邀请码各自用于不同的检查。

为已有实例启用或轮换连接密钥时，在运行中的 API 容器内生成新密钥。保存输出的访问密钥，将对应摘要写入该实例环境文件的 `IM_INSTANCE_ACCESS_KEY_SHA256`，再重跑一键部署命令。旧连接随服务重启断开，客户端随后需输入新密钥。清空摘要并重跑可恢复公开连接。管理后台、健康检查及媒体服务器回调使用各自的访问规则。

```sh
docker compose --env-file .env.hosted -f infrastructure/self-hosted/compose.yaml exec api node scripts/configure-self-hosted.mjs --new-access-key
```

将服务器 HTTPS 地址和[聊天客户端操作手册](../client-guide.md)发给使用者。私有实例还需私下交付访问密钥；仅邀请注册的实例需向新用户单独签发注册邀请码。

## 升级和恢复

升级前备份 PostgreSQL、附件卷、外部对象存储的附件版本以及部署配置，保管好管理员密码。更新代码后重新执行启动命令。迁移容器会核对既有 SQL 摘要并依序迁移，成功后启动 API。保留证书卷可以复用已有 TLS 证书。

在独立主机恢复时，使用相同的备份、应用 ID 和部署密钥。旧实例下线后再切换域名。若复用域名部署全新数据库，客户端需要确认新的实例身份。每台服务器各自生成部署配置。用同一台主机运行多个部署时，为每套 Compose 工程使用独立项目名和卷，并通过同一 HTTPS 入口按域名转发。

本地恢复演练可从仓库根目录运行 `node tests/integration/compose-recovery.mjs`。脚本通过一键入口部署公开和密钥实例，HTTPS 仅监听回环地址，使用测试 CA。它注册合成账号，重跑部署并核对账号和附件，随后把数据库和本地附件卷恢复到独立工程，验证实例 UUID、登录、已消费的邀请码和卷内文件。短信投递使用本地替身。结束后移除本次演练的容器和卷。外部对象存储需要单独备份及恢复所引用的对象版本。

## 原生运行

使用独立数据库和系统服务时，构建 `backend`，通过 `node backend/dist/main.js --db-init --env-file <配置文件>` 迁移，再通过 `node --env-file=<配置文件> backend/dist/main.js --production` 启动。原生配置需要显式设置 `IM_DATABASE_URL`、`IM_MEDIA_ORIGIN=https://你的域名`、`IM_SERVICE_ADMIN_ORIGIN` 及上述密钥。保持默认回环监听，将 HTTPS 反向代理指向该监听地址。配置文件中的 `IM_DEV_FIXTURES=1`、固定短信码和固定恢复邮件码会阻止正式入口启动。

已有联调数据库中的应用会标记为联调实例。为自托管服务创建独立数据库，可避免测试设备、测试验证码和真实账号混用。

## 常见问题

| 现象 | 检查项 |
| --- | --- |
| HTTPS 地址无法访问 | 确认公网 DNS 指向目标主机、TCP 80/443 可从公网访问且未被其他进程占用，再查看 Caddy 日志 |
| 客户端能连接但无法注册 | 在目标节点确认 Twilio 已启用且通过投递测试，核对注册策略和邀请码剩余次数 |
| 通话页面显示已配置但无法接通 | 检查 LiveKit 的 WSS 地址、入会代理和媒体端口，再确认本节点通话开关和会话类型 |
| 重跑部署提示已有数据卷 | 先恢复与这些卷对应的原配置，或用 `--env-file` 指定它的位置 |
