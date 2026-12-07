<p align="center"><img src="docs/assets/readme/banner.svg" width="1080" alt="石墨色背景上的 Black Hole IM 铜金色事件视界徽记"></p>

# Black Hole IM

**Your Server. Your Space. Your Conversations.**

掌控自己的通信基础设施。

[![许可证：AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-b87951)](LICENSE)
![项目状态：预发布开发](https://img.shields.io/badge/status-pre--release-454752)
[![Flutter 和 Electron 客户端](https://img.shields.io/badge/clients-Flutter_%C2%B7_Electron-454752)](#支持平台)

[English](README.md) · 简体中文

Black Hole IM 是一个开源、可独立部署的即时通信系统，面向希望自行运营通信基础设施的团队与社区。你可以用自己的域名部署服务器，设置谁能连接与注册，也可以用同一应用访问其他独立服务器。支持相应协议的自托管实例中，新建单聊、群组和频道默认使用端到端加密（E2EE）。

[核心功能](#核心功能) · [界面截图](#界面截图) · [系统架构](#系统架构) · [支持平台](#支持平台) · [快速部署](#快速部署) · [安全与隐私](#安全与隐私) · [参与开发](#参与开发) · [产品路线图](#产品路线图)

## 核心功能

- **自托管（Self-hosting）。** 使用 Docker Compose 部署。各实例拥有持久化身份、可选的连接密钥和独立的注册策略。默认仅凭邀请注册，且使用 Twilio 验证短信。
- **多服务器连接（Multi-server）。** 保存多个 HTTPS 服务器，在移动端切换实例，在 Windows 上分窗口连接。账号、设备身份、待发队列和缓存按实例隔离。当前未实现联邦通信（Federation）、跨服务器消息或点对点消息（P2P）。
- **消息。** 使用单聊、群组、频道和联系人，发送图片、视频和文件，在服务端规定的时限内撤回消息，并查看送达和已读状态。
- **同步与通知。** 重连后补齐离线消息，支持授权设备间同步。Android 通过 FCM 推送，iOS 通过 APNs 推送，均依赖供应商和构建配置。Windows 在应用运行时显示本地通知。移动真机推送验收和 Windows 托盘驻留仍待完成。
- **加密会话。** 通过 OpenMLS 实现消息层安全协议（Messaging Layer Security，MLS），保护消息和附件。支持设备指纹核验、设备审批与撤销。跨端发布验收与独立安全审计待完成。
- **音视频通话。** 单独配置 LiveKit 媒体服务后，可按实例启用云单聊和云群聊通话。后台来电与媒体端到端加密仍在路线图中。
- **节点管理。** 管理账号权限和停用状态，对群组和频道暂停发布或封禁，并配置服务供应商及通话。注册策略及邀请码通过实例命令行管理。举报审核通过单独配置 OpenID Connect（OIDC）且按应用授权的运营后台处理。

## 界面截图

Windows 客户端的深色「事件视界」主题，使用本地联调节点和合成会话采集。

![Windows 客户端深色事件视界主题下的会话列表和聊天](output/playwright/event-horizon/desktop-horizon-dark.png)

<details>
<summary>Flutter 聊天界面和浏览器管理后台</summary>

<p><img src="output/playwright/event-horizon/mobile-horizon-light.png" width="270" alt="Flutter 浅色事件视界主题聊天界面，使用联调数据"></p>

<p><img src="output/playwright/ui-admin-08/review-1440.png" width="900" alt="使用演示数据的浏览器举报审核后台"></p>

</details>

[更多主题与开屏演示](docs/design/UI_REFACTOR_PLAN.md#事件视界皮肤与品牌开屏) · [截图来源](docs/design/UI_REFACTOR_PLAN.md#readme-截图来源)

## 系统架构

每套部署都运行自己的 NestJS API、WebSocket 网关、PostgreSQL 和持久化附件卷，由 Caddy 提供 HTTPS 入口。Flutter 在设备本地运行 OpenMLS。Electron 用本地工作进程运行共享 Dart/OpenMLS 包。客户端通过 HTTPS REST 请求与同步，通过 WebSocket（WSS）传输二进制 Protobuf 事件帧。

```mermaid
flowchart TB
  Mobile["Flutter · Android / iOS<br/>OpenMLS on device"]
  Desktop["Electron · Windows<br/>Local Dart / OpenMLS worker"]
  Admin["Browser · Vue 3 admin console"]
  Mobile --> Link["HTTPS REST + WSS (Protobuf)<br/>Choose server by origin + instance UUID"]
  Desktop --> Link
  Admin -->|"HTTPS · same origin"| A1
  Admin -->|"HTTPS · same origin"| B1
  Link --> A1
  Link --> B1
  subgraph A["Instance A"]
    A1["Caddy · TLS + admin assets"] --> A2["NestJS API + WebSocket gateway"]
    A2 --> A3[("PostgreSQL A")]
    A2 --> A4[("Attachment volume A")]
  end
  subgraph B["Instance B"]
    B1["Caddy · TLS + admin assets"] --> B2["NestJS API + WebSocket gateway"]
    B2 --> B3[("PostgreSQL B")]
    B2 --> B4[("Attachment volume B")]
  end
```

各实例可配置启用版本控制的 MinIO/S3 兼容存储、短信、邮件（SMTP）和推送供应商。启用通话时，客户端连接独立部署的 LiveKit 媒体服务。默认 Compose 栈包含 API、一次性数据库迁移、PostgreSQL 和 Caddy，Vue 3 管理后台由 Caddy 提供。[部署配置](infrastructure/self-hosted/compose.yaml) · [系统设计](docs/architecture/system-design.md)

## 支持平台

项目处于预发布开发阶段，可按各端指南从源码构建体验。[GitHub Releases 页面](https://github.com/343195246/black-hole-im/releases)目前没有发布安装包。

| 平台 | 客户端 | 构建与验证 |
| --- | --- | --- |
| Android | Flutter | [构建与设备配置](apps/mobile/README.md#android-发布与系统通知) |
| iOS | Flutter | [Xcode、签名和模拟器配置](apps/mobile/README.md#ios-构建与验收) |
| Windows x64 | Electron | [本地打包和签名](apps/desktop/README.md#构建-windows-客户端) |
| 浏览器 | Vue 3 管理后台 | [后台开发与构建](frontend/README.md) |

## 快速部署

启动 Docker，确认 Compose 插件支持 `up --wait` 和 `config --environment`。将公网域名解析到主机，开放入站 TCP 80 和 443，由 Caddy 提供 HTTPS。

```bash
git clone https://github.com/343195246/black-hole-im.git
cd black-hole-im
bash deploy.sh
```

1. 输入域名，选择连接时是否要求实例访问密钥。保存首次显示的 `admin` 密码和访问密钥（如有）。
2. 打开脚本输出的 HTTPS 管理后台地址，配置并启用 Twilio 短信，再用脚本输出的命令签发邀请。默认仅凭邀请注册。
3. 在客户端的服务器选择器输入 HTTPS 地址，核对实例信息。连接私有实例时输入访问密钥，注册时按实例策略另行填写邀请码。添加其他服务器时重复此步骤。

Windows 下使用 Docker Desktop 的 Linux 容器，安装 Git for Windows 后在仓库根目录运行 [`deploy.cmd`](deploy.cmd)。[部署、升级和备份](docs/engineering/self-hosting.md) · [客户端操作手册](docs/client-guide.md)

## 安全与隐私

- **MLS 加密会话。** 参与设备在上传前加密正文、附件描述和文件。设备身份私钥在本机生成并由设备保护。新增设备由已授权设备批准。收到提示时，通过独立可信渠道核对完整指纹。撤销会阻断设备的后续访问，已经下载的内容可能仍留在设备上。
- **云聊天（Cloud Chat）。** 服务端处理会话内容，并以部署方控制的密钥加密存储正文。部署方可以解密云聊天正文和附件描述。
- **服务器与设备的信任边界。** 服务端能看到会话标识、成员关系、角色、时间与密文长度等路由元数据。恶意部署方可拒绝或延迟投递，也能操纵业务成员关系和角色。已解锁或失陷的设备可能泄露明文和密钥。经用户主动提交的举报证据可由获授权的审核人员查看。
- **发布验收。** 仓库提供原生 MLS 集成测试和跨端验证矩阵。正式发布需要独立安全审计记录，以及 Android/iOS 真机、Windows 安装包、跨端互操作、私钥存储、设备撤销、恢复及附件加密的验收记录。仓库中没有独立安全审计记录。

[加密与威胁模型](docs/security/e2ee.md) · [验证矩阵](docs/security/validation.md) · [发布门槛](docs/acceptance/release.md) · [漏洞报告](SECURITY.md)

## 参与开发

| 目录 | 内容 |
| --- | --- |
| [`backend/`](backend/) | NestJS 和 TypeScript API、网关、业务服务与 SQL 迁移 |
| [`apps/mobile/`](apps/mobile/) · [`apps/desktop/`](apps/desktop/) | Flutter Android/iOS 与 Electron Windows 客户端 |
| [`frontend/`](frontend/) · [`packages/mls_client/`](packages/mls_client/) | Vue 管理后台与共享 Dart/OpenMLS 客户端 |
| [`contracts/`](contracts/) · [`tests/integration/`](tests/integration/) | OpenAPI、Protobuf、测试夹具和集成测试 |
| [`infrastructure/`](infrastructure/) · [`scripts/`](scripts/) | Compose 配置与开发脚本 |

[本地配置、环境变量和测试](docs/engineering/development.md) · [数据库迁移](docs/database/migrations.md) · [API 参考](docs/api/v1.md) · [项目文档索引](docs/README.md) · [贡献指南](CONTRIBUTING.md)

## 产品路线图

以下里程碑来自[产品需求文档](docs/prd/mvp.md#发布路线)，描述发布目标，日期与验收结果待定。

| 里程碑 | 目标 |
| --- | --- |
| V0.4 | 完成移动端、桌面端与管理后台联调，积累预发布证据 |
| V1.0 | 完成安全与发布验收后，正式发布首个稳定版加密即时通信系统 |
| V1.1 | 验收现有 LiveKit 通话，补齐后台来电和媒体端到端加密 |
| V1.2 | 应用凭证、SDK、Webhook、配额与开发者控制台 |
| V2.0 | 授权机器人、AI 智能体与企业知识库 |
| V3.0 | 大群与企业私有化能力 |

## 社区与许可证

普通 Bug 和功能建议可通过 Issue 提交，安全漏洞请按安全策略报告。[贡献指南](CONTRIBUTING.md) · [社区行为准则](CODE_OF_CONDUCT.md) · [安全策略](SECURITY.md)

Black Hole IM 采用 [GNU Affero General Public License v3.0](LICENSE)。
