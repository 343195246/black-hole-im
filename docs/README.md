# Black Hole IM 项目文档

版本 v0.4 · 研发评审稿

[English project overview](../README.md) · [简体中文项目主页](../README.zh-CN.md)

Black Hole IM 支持独立部署聊天服务器，部署者可以分别设置连接是否需要密钥、注册是否需要邀请码。Flutter Android/iOS 和 Electron Windows 客户端可切换服务器，在各自实例中使用单聊、群组和频道。新建会话默认使用端到端加密。

| 文档 | 用途 |
| --- | --- |
| [自托管部署与运维指南](engineering/self-hosting.md) | 部署服务器、切换连接和注册策略、签发邀请、轮换密钥、备份与恢复 |
| [聊天客户端操作手册](client-guide.md) | 连接和切换服务器、注册和批准设备、发起单聊、建群或建频道、核对设备指纹 |
| [产品需求文档](prd/mvp.md) | 首期范围、角色、功能需求、发布路线和待定事项 |
| [REST 与 WebSocket 接口](api/v1.md) | 鉴权、请求字段、事件、错误码和客户端重试规则 |
| [业务流程与规则](business-rules/flows.md) | 设备、好友、单聊、群聊、消息、同步、附件及举报流程 |
| [系统架构与数据模型](architecture/system-design.md) | 服务边界、数据约束、事务及部署 |
| [语音与视频通话设计](architecture/voice-video-calls.md) | 单聊与群内通话、双端交互、状态同步、媒体部署和验收 |
| [端到端加密与隐私](security/e2ee.md) | 密钥生命周期、会话安全、设备撤销和发布门槛 |
| [运营后台身份和授权](security/admin-access.md) | OIDC 会话、逐应用审核授权、证据访问及审计 |
| [管理后台服务配置](business-rules/service-configuration.md) | 短信、SMTP、MinIO 配置与启用流程 |
| [设备通知与免打扰](business-rules/notifications.md) | 移动推送、Windows 通知、令牌轮换和同步回退 |
| [测试与验收](acceptance/mvp.md) | 关键场景、指标口径及需求追踪 |
| [工程启动与本地联调](engineering/development.md) | 工程结构、契约分工、首期开发顺序和联调门槛 |
| [运行参数与协议约定](api/runtime.md) | 分页、限流、超时、跨通道幂等及版本规则 |
| [数据库迁移设计](database/migrations.md) | PostgreSQL 建表迁移、事务锁顺序和演进规则 |
| [客户端页面与交互](prototypes/client-flows.md) | 首发端建议、页面与接口映射、异常状态和恢复动作 |
| [加密组件验证计划](security/validation.md) | 跨端验证矩阵、测试夹具和契约冻结条件 |
| [发布、回滚与验收环境](acceptance/release.md) | 部署、数据生命周期、故障回滚、压测和审计门槛 |

需求使用 `FR-xxx`，业务流程使用 `BF-xxx`，验收用例使用 `AC-xxx`。[验收追踪表](acceptance/mvp.md#需求追踪) 串联三者。字段结构见 [OpenAPI](../contracts/openapi/v1.json) 和 [WebSocket Protobuf](../contracts/protobuf/blackhole/im/v1/ws.proto)，业务语义见 [接口说明](api/v1.md)。V0.2 联调默认值已列出，[待决策项](prd/mvp.md#待决策项) 保留产品和上线范围。

方案来源：[IM 即时通信平台项目设计方案 V1.0](https://chatgpt.com/s/t_6b06569be5148191b887e884d7970686)。
