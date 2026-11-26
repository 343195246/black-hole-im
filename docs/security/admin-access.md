# Black Hole IM 运营后台身份与审核权限

## 登录与会话

运营后台与 API 同源部署。浏览器访问 `GET /admin/auth/login` 开始 OIDC 授权码流程，由服务端生成并校验 state、nonce 和 PKCE。身份提供方负责多因素认证，部署前验证所配置的登录策略确实要求 MFA。服务端在 `GET /admin/auth/callback` 校验签发方、签名、受众、有效期和 nonce 后，以 `(issuer, subject)` 匹配运营身份。显示名和邮箱可用于界面显示。

身份匹配成功后，服务端建立独立短期会话，浏览器仅收到 `__Host-im_admin` Cookie。Cookie 设置 `Secure`、`HttpOnly`、`SameSite=Lax` 和 `Path=/`。默认会话最长 8 小时，闲置 30 分钟过期，具体值可按部署调低。返回会话与证据的接口使用 `Cache-Control: no-store`。状态变更请求要求同源校验及 `X-CSRF-Token`。运营后台路由只接受后台会话。

## 应用范围与权限

| 权限 | 能力 |
| --- | --- |
| `REPORT_READ` | 按应用读取举报列表和详情摘要 |
| `REPORT_EVIDENCE_READ` | 在拥有 `REPORT_READ` 的应用内读取举报人主动提交的证据 |
| `REPORT_RESOLVE` | 在拥有 `REPORT_READ` 的应用内更新处理状态和结论 |

后台每次请求验证会话状态、运营身份状态、请求 `app_id` 和当前所需授权。应用范围由部署时授权确定。跨应用请求拒绝，且响应不暴露举报是否存在。证据使用独立接口，列表、详情和结论接口不返回证据正文。

部署方通过受审计的运维命令按 `issuer`、`subject`、`app_id` 和权限授予或撤销。首期由部署角色管理授权。撤销对已登录会话的下一次请求生效，无需等待 Cookie 到期。停用运营身份同时终止其后台会话。证据访问、状态变更、授权变更及越权尝试，记录主体、应用、对象、动作、时间和结果。证据读取须在返回前写入审计记录，审计失败时拒绝返回正文。日志排除证据正文、会话令牌和身份提供方令牌。

权限定稿与接受标准见 [后台接口](../api/v1.md#运营后台) 和 [验收用例](../acceptance/mvp.md#功能与故障场景)。

## 部署配置

设置 `IM_ADMIN_ORIGIN` 为管理台的完整 HTTPS 来源，设置 `IM_ADMIN_OIDC_ISSUER`、`IM_ADMIN_OIDC_CLIENT_ID` 和 `IM_ADMIN_OIDC_CLIENT_SECRET`。在身份提供方注册 `<来源>/admin/auth/callback`，采用授权码、PKCE S256 和客户端密钥认证，并为该应用启用 MFA。HTTPS 代理将 `/admin/auth/*` 和 `/v1/admin/*` 转发到同源后端。跨实例须使用同一签名密钥。需要审核的应用共用此签名密钥，以读取已有的证据密文。

应用数据库迁移后，部署角色可使用以下命令。传入身份提供方 ID Token 的 `iss` 和 `sub`，应用需已由服务端初始化。函数默认仅数据库所有者可执行。授权给非所有者时，还需配置其数据库权限，后台运行角色无需获得这些运维权限。

```sql
SELECT im.set_admin_grant('https://id.example.com', 'subject-id', 'local', 'REPORT_READ', true);
SELECT im.set_admin_grant('https://id.example.com', 'subject-id', 'local', 'REPORT_EVIDENCE_READ', false);
SELECT im.disable_admin_subject('https://id.example.com', 'subject-id');
```
