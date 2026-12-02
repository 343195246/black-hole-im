# 自托管聊天服务器

每个部署独立持有实例 UUID、账号、附件、PostgreSQL 数据和签名密钥。部署包运行 NestJS、PostgreSQL、同源管理后台和 Caddy。首次部署默认仅凭邀请注册。新单聊、群组和频道默认使用端到端加密。云聊天由用户显式选择，部署者持有其存储密钥，可以解密云聊天正文。正式实例拒绝联调设备证明。

## 启动一个实例

准备可公网解析的域名，将其指向这台主机，并将 TCP 80 和 443 转发到 Caddy。HTTPS 入口同时承载 API、WebSocket 和管理页面。命令从仓库根目录运行，需要 Docker Compose 和 Node.js 24。生成配置时，最后一个参数指向新文件。将文件放在仅部署者可访问的位置，尤其要在 Windows 上检查目录 ACL。生成器会显示一次配置管理员密码。[Caddy HTTPS 部署](https://caddyserver.com/docs/quick-starts/reverse-proxy)

```sh
npm --prefix backend ci
node backend/scripts/configure-self-hosted.mjs chat.example.org .env.hosted
docker compose --env-file .env.hosted -f infrastructure/self-hosted/compose.yaml up -d --build
```

浏览器访问 `https://chat.example.org/v1/instance` 查看实例 UUID 和准入方式。打开 `https://chat.example.org/?mode=live&section=services`，以 `admin` 登录，配置 Twilio 发件号码、模板与凭证，测试并启用。连接测试会向指定号码发送真实短信。正式注册采用随机六位码，默认每个实例每小时最多受理 60 次注册短信。部署者可在配置中调整 `IM_SMS_HOURLY_LIMIT`。邮箱恢复需要启用 SMTP 并将目标加入 `IM_SERVICE_CONFIG_TEST_DESTINATIONS`。[服务配置说明](../business-rules/service-configuration.md)

签发一次性、24 小时有效的邀请。将输出中的 `invite_code` 私下发送给受邀者，保留 `id` 用于撤销。

```sh
docker compose --env-file .env.hosted -f infrastructure/self-hosted/compose.yaml exec api node scripts/instance.mjs issue 1 24
```

将末尾命令换为 `revoke <id>` 可撤销邀请，换为 `mode PUBLIC` 或 `mode INVITE` 可切换准入。切换立即生效。环境变量 `IM_INITIAL_ACCESS_MODE` 只控制首次创建实例时的模式。

## 升级和恢复

升级前备份 PostgreSQL、附件卷、外部对象存储的附件版本以及部署配置，保管好管理员密码。更新代码后重新执行启动命令。迁移容器会核对既有 SQL 摘要并依序迁移，成功后启动 API。保留证书卷可以复用已有 TLS 证书。

在独立主机恢复时，使用相同的备份、应用 ID 和部署密钥。旧实例下线后再切换域名。若复用域名部署全新数据库，客户端需要确认新的实例身份。每台服务器各自生成部署配置。用同一台主机运行多个部署时，为每套 Compose 工程使用独立项目名和卷，并通过同一 HTTPS 入口按域名转发。

## 原生运行

使用独立数据库和系统服务时，构建 `backend`，通过 `node backend/dist/main.js --db-init --env-file <配置文件>` 迁移，再通过 `node --env-file=<配置文件> backend/dist/main.js --production` 启动。原生配置需要显式设置 `IM_DATABASE_URL`、`IM_MEDIA_ORIGIN=https://你的域名`、`IM_SERVICE_ADMIN_ORIGIN` 及上述密钥。保持默认回环监听，将 HTTPS 反向代理指向该监听地址。配置文件中的 `IM_DEV_FIXTURES=1`、固定短信码和固定恢复邮件码会阻止正式入口启动。

已有联调数据库中的应用会标记为联调实例。为自托管服务创建独立数据库，可避免测试设备、测试验证码和真实账号混用。
