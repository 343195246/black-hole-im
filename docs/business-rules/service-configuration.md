# 管理后台服务配置

「服务配置」管理当前应用的短信、恢复邮件、附件存储和移动消息推送。配置管理员使用部署时配置的独立运营账号。普通聊天账号与举报审核账号不能修改这些配置。

| 服务 | 配置字段 | 测试 |
| --- | --- | --- |
| 短信 | Twilio 账户 SID、发件号码、短信模板、账号令牌。模板通过 `{code}` 填入测试码 | 向管理员填写的测试手机号发送一次短信，记录平台是否接受 |
| SMTP | 主机、端口、TLS 或 STARTTLS、发件邮箱、用户名、密码 | 向管理员填写的测试邮箱发送一封邮件，记录服务器是否接受 |
| MinIO | S3 服务地址、版本化桶、区域、访问密钥 ID、访问密钥 | 检查桶已启用版本控制，写入、读取并清理单独的测试对象 |
| 消息推送 · iOS APNs | Team ID、Key ID、Bundle ID、沙盒或生产环境、APNs 私钥文件（`.p8`） | 向显式填写的 APNs 测试设备令牌发送一条通用通知 |
| 消息推送 · Android FCM | Firebase 目标项目 ID、Google 服务账号 JSON 密钥文件 | 向显式填写的 FCM 测试设备令牌发送一条通用通知 |

## 保存、测试与启用

1. 保存产生独立的草稿版本。页面可以查看草稿和已启用版本的摘要。已有凭证可保留，输入新值会替换。读取接口只返回凭证是否已设置。
2. 管理员显式提交测试。后台只允许访问已配置的 SMTP 和 S3 服务地址。测试结果绑定到被测试的草稿版本。修改配置后应重新测试。
3. 最新草稿测试成功后可启用。启用切换配置版本，保留历史记录。审计记录操作者、服务、版本、动作和结果。凭证、测试号码、邮箱与设备令牌不写入审计。

配置凭证使用部署时设置的独立主密钥加密。后台会话与聊天会话分开，写请求校验来源和 CSRF。开发前端默认连接节点接口，配置管理需管理员登录并完成数据库迁移。开发版可通过 `?mode=demo` 预览示例。

自托管入口通过已启用的 Twilio 和 SMTP 配置投递随机验证码。开发与严格联调入口继续使用合成验证码。启用 MinIO 配置后，新附件绑定对应的配置版本，通过同源上传地址转发到版本化对象存储。确认时重读指定对象版本并校验大小和 SHA-256，下载仍按原配置和固定对象版本读取。已存在的本地附件继续从原位置读取。存储配置切换后，保留原端点、访问权限和配置主密钥，直到其附件全部迁移或到期。

对象存储凭证还需要对 `black-hole-im/attachments/` 前缀写入、按版本读取、列出和清理未绑定对象版本的权限。应用回收超过上传有效期的未绑定对象，保留已绑定对象。备份流程在截取对象清单前，将引用的已验证附件按 `(app_id, attachment_id, backup_id)` 登记到 `im.attachment_backup_holds`，并在确认备份到期后移除相应记录。回收任务跳过已登记附件。对象存储自身的清理策略也须保留这些版本。

在 HTTPS 反向代理后运行时，设置 `IM_MEDIA_ORIGIN` 为 API 的完整 HTTPS 来源，代理需允许不超过附件传输上限的请求及足够的传输时间。

「消息推送」内的 APNs 与 FCM 分别保存、测试和启用版本。密钥文件仅用于保存或替换凭证，读取接口只返回是否已设置。测试设备令牌仅用于当次请求，通知内容固定为通用测试提示。测试通过表示供应商已接受请求。是否在设备上显示仍需真机确认。自托管服务使用当前启用的配置投递通用新消息提醒。设备须先允许通知并登记有效令牌。Windows 本地通知沿用客户端实时事件。 [APNs 请求](https://developer.apple.com/documentation/UserNotifications/sending-notification-requests-to-apns) · [FCM HTTP v1 授权](https://firebase.google.com/docs/cloud-messaging/auth-server)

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

从项目根目录执行 `npm --prefix backend run db:init` 应用追加迁移。消息推送配置需要 `0007`。重启联调服务后，通过 `?mode=live&section=services` 打开配置登录页。配置管理员的会话在服务重启后重新建立。

## HTTP 接口

路径均位于 `/v1/admin/service-configuration`。写操作校验浏览器来源。登录之外的写操作还需提交当前配置会话的 `X-CSRF-Token`。

| 方法和路径 | 功能 |
| --- | --- |
| `POST /session` | 使用配置管理员账号和密码登录，返回身份、会话期限和 CSRF 令牌，并设置 HttpOnly Cookie |
| `GET /session`、`DELETE /session` | 获取或结束配置会话 |
| `GET /` | 返回短信、SMTP、MinIO、APNs 和 FCM 的草稿和启用版本摘要。推送类型为 `apns` 和 `fcm` |
| `PUT /{kind}` | 提交上一版本号、设置字段及可选新凭证，生成新草稿 |
| `POST /{kind}/test` | 测试指定草稿版本。短信、SMTP、APNs 和 FCM 提交测试目标，MinIO 可省略 |
| `POST /{kind}/enable` | 启用通过测试的指定草稿版本 |
