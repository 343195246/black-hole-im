# 自托管聊天服务器

每个部署独立持有实例 UUID、账号、附件、PostgreSQL 数据和签名密钥。部署包运行 NestJS、PostgreSQL、同源管理后台和 Caddy。首次部署默认仅凭邀请注册。新单聊、群组和频道默认使用端到端加密。云聊天由用户显式选择，部署者持有其存储密钥，可以解密云聊天正文。正式实例拒绝联调设备证明。

## 启动一个实例

准备可公网解析的域名，将其指向这台主机，并将 TCP 80 和 443 转发到 Caddy。HTTPS 入口同时承载 API、WebSocket 和管理页面。命令从仓库根目录运行，需要 Docker Compose 和 Node.js 24。生成配置时，最后一个参数指向新文件。将文件放在仅部署者可访问的位置，尤其要在 Windows 上检查目录 ACL。生成器会显示一次配置管理员密码。[Caddy HTTPS 部署](https://caddyserver.com/docs/quick-starts/reverse-proxy)

```sh
npm --prefix backend ci
node backend/scripts/configure-self-hosted.mjs chat.example.org .env.hosted
docker compose --env-file .env.hosted -f infrastructure/self-hosted/compose.yaml up -d --build
```

公开连接的实例可用浏览器访问 `https://chat.example.org/v1/instance` 查看实例 UUID 和准入方式。私有实例需在请求头中携带访问密钥。打开 `https://chat.example.org/?mode=live&section=services`，以 `admin` 登录，配置 Twilio 发件号码、模板与凭证，测试并启用。连接测试会向指定号码发送真实短信。正式注册采用随机六位码，默认每个实例每小时最多受理 60 次注册短信。部署者可在配置中调整 `IM_SMS_HOURLY_LIMIT`。邮箱恢复需要启用 SMTP 并将目标加入 `IM_SERVICE_CONFIG_TEST_DESTINATIONS`。[服务配置说明](../business-rules/service-configuration.md)

签发一次性、24 小时有效的邀请。将输出中的 `invite_code` 私下发送给受邀者，保留 `id` 用于撤销。

```sh
docker compose --env-file .env.hosted -f infrastructure/self-hosted/compose.yaml exec api node scripts/instance.mjs issue 1 24
```

将末尾命令换为 `revoke <id>` 可撤销邀请。使用 `mode PUBLIC` 开放注册，使用 `mode INVITE` 要求新用户凭邀请注册，切换立即生效。环境变量 `IM_INITIAL_ACCESS_MODE` 只设置实例首次创建时的注册策略。两种注册策略都可以搭配下节的连接密钥。

## 私有实例的连接密钥

创建私有实例时，在配置生成命令末尾加 `--require-access-key`。生成器在终端显示一次访问密钥，将 SHA-256 摘要保存在 `IM_INSTANCE_ACCESS_KEY_SHA256`。请通过私密渠道把访问密钥交给使用者。客户端在首次连接时提示输入，并按 HTTPS 来源和实例身份保存。实例 UUID、用户口令和注册邀请码各自用于不同的检查。

轮换时运行 `node backend/scripts/configure-self-hosted.mjs --new-access-key`，把新的摘要写入该实例环境文件，再运行 `docker compose --env-file .env.hosted -f infrastructure/self-hosted/compose.yaml up -d --force-recreate api`。旧连接随服务重启断开，客户端随后需输入新密钥。清空摘要并重建 API 可恢复公开连接。管理后台、健康检查及媒体服务器回调使用各自的访问规则。

将服务器 HTTPS 地址和[聊天客户端操作手册](../client-guide.md)发给使用者。私有实例还需私下交付访问密钥；仅邀请注册的实例需向新用户单独签发注册邀请码。

## 升级和恢复

升级前备份 PostgreSQL、附件卷、外部对象存储的附件版本以及部署配置，保管好管理员密码。更新代码后重新执行启动命令。迁移容器会核对既有 SQL 摘要并依序迁移，成功后启动 API。保留证书卷可以复用已有 TLS 证书。

在独立主机恢复时，使用相同的备份、应用 ID 和部署密钥。旧实例下线后再切换域名。若复用域名部署全新数据库，客户端需要确认新的实例身份。每台服务器各自生成部署配置。用同一台主机运行多个部署时，为每套 Compose 工程使用独立项目名和卷，并通过同一 HTTPS 入口按域名转发。

本地恢复演练可从仓库根目录运行 `node tests/integration/compose-recovery.mjs`。脚本创建两个临时 Compose 工程，HTTPS 仅监听回环地址，使用测试 CA。它在第一个实例注册合成账号，暂停写入后导出 PostgreSQL 与本地附件卷，再在第二个实例验证 UUID、登录、已消费的邀请码和卷内文件。短信投递使用本地替身。结束后移除本次演练的容器和卷。外部对象存储需要单独备份及恢复所引用的对象版本。

## 原生运行

使用独立数据库和系统服务时，构建 `backend`，通过 `node backend/dist/main.js --db-init --env-file <配置文件>` 迁移，再通过 `node --env-file=<配置文件> backend/dist/main.js --production` 启动。原生配置需要显式设置 `IM_DATABASE_URL`、`IM_MEDIA_ORIGIN=https://你的域名`、`IM_SERVICE_ADMIN_ORIGIN` 及上述密钥。保持默认回环监听，将 HTTPS 反向代理指向该监听地址。配置文件中的 `IM_DEV_FIXTURES=1`、固定短信码和固定恢复邮件码会阻止正式入口启动。

已有联调数据库中的应用会标记为联调实例。为自托管服务创建独立数据库，可避免测试设备、测试验证码和真实账号混用。
