# 管理后台服务配置

「服务配置」管理当前应用的短信、恢复邮件和附件存储连接。配置管理员使用部署时配置的独立运营账号。普通聊天账号与举报审核账号不能修改这些配置。

| 服务 | 配置字段 | 测试 |
| --- | --- | --- |
| 短信 | Twilio 账户 SID、发件号码、短信模板、账号令牌。模板通过 `{code}` 填入测试码 | 向管理员填写的测试手机号发送一次短信，记录平台是否接受 |
| SMTP | 主机、端口、TLS 或 STARTTLS、发件邮箱、用户名、密码 | 向管理员填写的测试邮箱发送一封邮件，记录服务器是否接受 |
| MinIO | S3 服务地址、版本化桶、区域、访问密钥 ID、访问密钥 | 检查桶已启用版本控制，写入、读取并清理单独的测试对象 |

## 保存、测试与启用

1. 保存产生独立的草稿版本。页面可以查看草稿和已启用版本的摘要。已有凭证可保留，输入新值会替换。读取接口只返回凭证是否已设置。
2. 管理员显式提交测试。后台只允许访问已配置的 SMTP 和 S3 服务地址。测试结果绑定到被测试的草稿版本。修改配置后应重新测试。
3. 最新草稿测试成功后可启用。启用切换配置版本，保留历史记录。审计记录操作者、服务、版本、动作和结果。凭证、测试号码与邮箱不写入审计。

配置凭证使用部署时设置的独立主密钥加密。后台会话与聊天会话分开，写请求校验来源和 CSRF。开发前端默认使用演示数据。真实模式通过 `?mode=live` 进入，配置管理需管理员登录并完成数据库迁移。

当前 NestJS 仅启动联调服务。启用的版本保留为部署配置，联调注册、恢复邮箱与附件收发继续使用既有夹具。正式短信和邮件投递、生产存储读取及切换仍待接入。接入后，附件必须记录写入的存储版本，以便新附件切换到新存储时，旧附件仍可读取原位置。

## 开发环境设置

在服务端的 `.env` 中设置 `IM_SERVICE_ADMIN_USER`、`IM_SERVICE_ADMIN_PASSWORD_HASH` 和 `IM_SERVICE_CONFIG_KEY`。密码哈希使用 bcrypt，主密钥为 Base64 编码的 32 字节随机值。保留该密钥，后续启动才能读取已有凭证。使用 HTTPS 代理时，把 `IM_SERVICE_ADMIN_ORIGIN` 设置为后台的完整来源。默认接受通过当前回环来源发出的写请求。

安装后端依赖后，可以从项目根目录生成密码哈希和主密钥。先输入配置管理员密码，将输出的两行分别填入密码哈希和主密钥字段。

```powershell
$serviceAdminPassword = Read-Host '配置管理员密码' -MaskInput
$serviceAdminPassword | node -e 'const bcrypt = require("./backend/node_modules/bcryptjs"); let value = ""; process.stdin.on("data", part => value += part); process.stdin.on("end", () => { value = value.replace(/\r?\n$/, ""); if (!value || Buffer.byteLength(value) > 72) process.exit(1); console.log(bcrypt.hashSync(value, 12)); });'
Remove-Variable serviceAdminPassword
node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64"))'
```

`IM_SERVICE_CONFIG_TEST_DESTINATIONS` 是以逗号分隔的 `主机:端口` 列表，限制 SMTP 和 MinIO 测试可连接的目标。Twilio 测试只连接其官方 API。配置测试会发送一条测试短信或邮件。MinIO 测试需要桶版本检查权限，以及 `black-hole-im/config-test/` 前缀下的写入、按版本读取和清理权限。 [Twilio 短信接口](https://www.twilio.com/docs/messaging/api/message-resource) · [SMTP TLS 参数](https://nodemailer.com/smtp) · [S3 版本化操作](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/s3/)

从项目根目录执行 `pwsh -File scripts/init-db.ps1` 应用追加迁移，再启动联调服务。管理后台运行后，通过 `?mode=live&section=services` 打开配置登录页。配置管理员的会话在服务重启后重新建立。

## HTTP 接口

路径均位于 `/v1/admin/service-configuration`。写操作校验浏览器来源。登录之外的写操作还需提交当前配置会话的 `X-CSRF-Token`。

| 方法和路径 | 功能 |
| --- | --- |
| `POST /session` | 使用配置管理员账号和密码登录，返回身份、会话期限和 CSRF 令牌，并设置 HttpOnly Cookie |
| `GET /session`、`DELETE /session` | 获取或结束配置会话 |
| `GET /` | 返回三种服务的草稿和启用版本摘要 |
| `PUT /{kind}` | 提交上一版本号、设置字段及可选新凭证，生成新草稿 |
| `POST /{kind}/test` | 测试指定草稿版本。短信和 SMTP 提交测试目标，MinIO 可省略 |
| `POST /{kind}/enable` | 启用通过测试的指定草稿版本 |
