# Black Hole IM PostgreSQL 迁移设计

## 使用 .env 初始化

先启动 PostgreSQL，运行 `npm --prefix backend ci`，在项目根目录的 `.env` 设置 `IM_DATABASE_URL`，再执行以下命令。可用 `npm --prefix backend run db:init -- --env-file <路径>` 指定其他配置文件。使用默认配置时，若根目录的 `.env` 未设置连接串，则读取进程环境变量 `IM_DATABASE_URL`。

```sh
npm --prefix backend run db:init
```

命令连接配置指定的数据库。目标库不存在时，尝试使用同一账号创建。账号没有 `CREATEDB` 权限时，由 PostgreSQL 管理员先创建空库。

初始化命令按文件名排序，并在 `im.schema_migrations` 记录文件名与 SHA-256。每次运行先核对已有迁移，再在同一事务内执行和记录追加的迁移。已执行文件的名称、顺序或摘要不一致时，命令会停止。若已有 `im` schema 且缺少迁移记录，命令也会停止，包括此前直接通过 Compose 或 `psql` 初始化的库。事务失败后可重试，初始化时创建的空数据库会保留。

## 迁移顺序

| 文件 | 创建内容 |
| --- | --- |
| [0001 账户及关系](../../backend/migrations/0001_identity_and_relationships.sql) | 应用、账户、设备、认证、好友和拉黑 |
| [0002 会话及消息](../../backend/migrations/0002_conversations_and_messages.sql) | 群、会话、成员历史区间、消息、信封、回执、附件 |
| [0003 同步密钥及举报](../../backend/migrations/0003_sync_keys_and_reports.sql) | 同步流和快照、Outbox、公开密钥、群更新、举报及审计 |
| [0004 手机注册、账号恢复及附件版本](../../backend/migrations/0004_phone_recovery_and_attachment_versions.sql) | 已验证手机号、用途隔离的验证码、恢复码、身份代次和不可变对象版本 |
| [0005 后台授权与移动通知](../../backend/migrations/0005_admin_access_and_notifications.sql) | OIDC 主体、独立会话、逐应用审核授权、令牌代次和异步投递 |
| [0006 服务配置](../../backend/migrations/0006_service_configuration.sql) | 短信、SMTP、MinIO 的草稿、测试结果和启用版本 |
| [0007 消息推送配置](../../backend/migrations/0007_push_service_configuration.sql) | 将 APNs 和 FCM 纳入服务配置版本管理 |
| [0008 同步保留索引](../../backend/migrations/0008_sync_retention_indexes.sql) | 支持按事件检查同步流引用及清理过期事件和快照 |
| [0009 运营后台登录与授权](../../backend/migrations/0009_admin_login_flows.sql) | 一次性 OIDC 登录流程及带审计的授权和停用命令 |
| [0010 附件存储配置版本](../../backend/migrations/0010_attachment_storage_revision.sql) | 新附件可绑定启用时的 MinIO 配置版本，存量附件继续使用本地存储 |
| [0011 附件备份保留记录](../../backend/migrations/0011_attachment_backup_holds.sql) | 可登记备份所引用的已验证附件，回收任务跳过仍登记的附件 |
| [0012 云单聊](../../backend/migrations/0012_cloud_direct_messages.sql) | 单聊按模式唯一，新增云消息加密正文，存量会话与消息沿用 E2EE 模式 |
| [0013 云群与频道](../../backend/migrations/0013_cloud_rooms.sql) | 云群、频道和邀请链接 |
| [0014 会话话题与入群审批](../../backend/migrations/0014_room_topics_and_requests.sql) | 群话题、消息回复及入群审批 |
| [0015 用户个人资料](../../backend/migrations/0015_user_profiles.sql) | 增加个人简介与头像字段，已有账号默认简介为空且无新头像 |
| [0016 通话](../../backend/migrations/0016_calls.sql) | 通话会话与成员 |
| [0017 实例与注册邀请](../../backend/migrations/0017_instance_admission.sql) | 实例 UUID、准入策略以及与验证请求绑定的限次邀请 |
| [0018 自托管实例](../../backend/migrations/0018_instance_runtime.sql) | 隔离联调与正式实例，为注册短信投递增加预算索引 |
| [0019 设备密钥包](../../backend/migrations/0019_key_package_directory.sql) | 设备签名、有效期和一次性领取记录 |
| [0020 MLS 会话](../../backend/migrations/0020_mls_relay.sql) | 会话协议、每一代的成员设备清单和按序持久化的提交及密文消息 |
| [0021 MLS 附件顺序](../../backend/migrations/0021_mls_attachment_order.sql) | 保存发送端认证的附件顺序，供接收端校验 |
| [0022 节点账号权限与通话设置](../../backend/migrations/0022_node_permissions.sql) | 按应用保存账号登录、创建群组、创建频道权限及节点通话开关。已有记录默认允许，通话同时需要本节点配置媒体服务 |
| [0023 节点频道管理](../../backend/migrations/0023_channel_management.sql) | 增加频道暂停发布标记，既有频道默认继续发布。后台代建的 MLS 频道可等所有者的设备上线后初始化 |
| [0024 节点群组管理](../../backend/migrations/0024_node_group_management.sql) | 允许后台为群主预建 MLS 群组，稍后由群主的已验证设备初始化 |
| [0025 测试账号归档](../../backend/migrations/0025_test_account_archive.sql) | 为经核实的测试账号记录归档时间，约束归档账号必须停用。安装迁移时已有账号均保留原状态 |
| [0026 会话撤销原因](../../backend/migrations/0026_session_revocation_reason.sql) | 记录因账号停用而失效的会话。仍在有效期内、且可由既有审计记录确认的历史会话也会标记，以便客户端提示停用原因 |
| [0027 群组和频道封禁](../../backend/migrations/0027_room_moderation.sql) | 群组与频道共用暂停发布和封禁状态。已有房间默认未封禁，既有频道暂停状态保留。 |
| [0028 媒体相册与转发](../../backend/migrations/0028_media_albums.sql) | 记录附件位置、群组和频道的下载与转发策略，以及目标消息到原始密文的引用。既有房间默认允许下载和全部三类转发。 |

使用原始 SQL 文件手动执行时，每个文件有独立事务。初始化在空数据库创建 `im` schema，业务账户由应用流程创建。已有部署执行文件前需核对已执行版本。

在专用空数据库验证迁移的 PowerShell 示例。环境变量 `BLACK_HOLE_IM_DB_URL` 由操作者指向该数据库。

```powershell
if (-not $env:BLACK_HOLE_IM_DB_URL) {
    throw '请设置专用空数据库的 BLACK_HOLE_IM_DB_URL'
}
Get-ChildItem backend/migrations -Filter '*.sql' | Sort-Object Name | ForEach-Object {
    & psql --no-psqlrc --dbname=$env:BLACK_HOLE_IM_DB_URL --set=ON_ERROR_STOP=1 --file=$_.FullName
    if ($LASTEXITCODE -ne 0) { throw "迁移失败 $($_.Name)" }
}
```

## 写入事务与锁顺序

| 操作 | 持锁一致性与数据库约束 |
| --- | --- |
| 设备初始化与撤销 | 首台设备初始化锁用户行，设置不可因撤销而清空的 `identity_initialized_at`。撤销锁目标设备和会话，更新授权范围以及未来消息收件人，在事务内安排网络连接失效事件 |
| 注册及密码重置 | 按用途校验并消费验证记录。注册以应用内手机号和用户名唯一键约束并发，密码重置锁用户并吊销旧会话，保留已授权设备 |
| 设备身份恢复 | 锁用户后锁验证记录、恢复码、设备及受影响会话。消费验证材料、吊销旧授权、递增身份代次、建立新设备和生成同步事件同事务提交。未成功恢复时不返回新会话 |
| 好友与拉黑 | 按用户 ID 顺序锁用户行及同一关系对；同一对用户最多一个待处理申请。写新申请前关闭该用户对已到期记录 |
| 群成员与密钥 | 锁群和绑定会话，校验当前角色、容量与代次。群主转让在同一事务先降级旧群主，再更新新群主。数据库约束至多一个群主，服务端保证创建及转让结束后恰有一个 |
| 消息 | 先固定发送及收件授权范围，再锁会话分配序号、校验协议分支、绑定附件。按用户 ID 升序锁同步流。消息、接收信封、流索引和 Outbox 同事务提交 |
| 附件确认 | 读取固定对象版本并核对大小与摘要后，以行锁把 `UPLOADING` 改为 `READY`。先提交的版本胜出。重复同版本返回已有结果，其他版本返回冲突 |
| 后台权限 | 按 OIDC 主体及 `app_id` 校验当前授权。撤销与审计同事务提交。每次读取或更新时校验访问权限，业务审计记录真实运营主体 |
| 移动推送 | 锁设备及当前会话，停用旧令牌代次并创建新代次。任务按事件、目标设备与令牌代次唯一。供应商返回失效时，只更新任务对应的代次 |
| 已读、送达与自删 | 锁相应用户状态，已读用 `GREATEST` 推进，附带可见性校验。数据库唯一键分别去重设备送达及用户自删 |
| 快照 | 在一致性事务中从数据库读授权视图和水位，并固定分页内容。每页重检授权，权限收缩时使快照失效 |
| Outbox | 网关唤醒任务通过 `FOR UPDATE SKIP LOCKED` 领取，事务内将任务完成与 PostgreSQL 通知一起提交。事务失败时原任务可重新领取，网关从持久流取事件 |

全局锁顺序采用用户、设备、群、会话、附件、同步流。同层按规范化 ID 排序，从较高层发现更多资源时重新计算锁集合。所有相关变更须使用同一顺序。资源间完整性由带 `app_id` 的外键保证，发送资格、群容量、加密版本与当前授权设备集合还要在业务事务验证。

会话成员范围为 `[from_seq, to_seq)`。离群在受保护的会话上以 `last_seq + 1` 关闭当前记录，重新加入创建新记录。历史和附件读取仍检查当前群资格、自删及撤回。同步事件仅持久化类型、引用和必要元数据，按当前访问权限投影数据，引用已回收实体时按对应保留策略返回占位或过滤。

## 演进及恢复

0004 保留先前草案的邮箱数据，原注册邮箱和验证码不会自动成为恢复邮箱或新注册凭证。已存在的账号应在受控迁移中完成手机号验证。旧 `READY` 附件需根据可信清单找到并校验实际版本，缺少可验证版本时禁止签发下载。两个 `NOT VALID` 约束会约束新写入，存量记录核验完成后再分别执行 `VALIDATE CONSTRAINT`。空库直接执行完整迁移链。

- 扩展时先增加兼容列和索引，分批回填，再切换写读路径。覆盖旧版服务的兼容窗口后才添加破坏兼容的约束或删除旧字段。
- 多个服务共用一次迁移结果。迁移失败停止发布，事务回滚；已提交后由兼容的应用版本回滚或以补偿迁移向前修复。
- 删除已过保留期的消息前解除附件元数据引用并回收对象，同时考虑幂等键和撤回记录的保留窗口。删除同步流记录时原子推进最早可恢复位置。
- 回收推送登记、会话或事件前，先清理已终结且超过保留期的投递任务。停用的令牌可先清空密文。旧代次失效记录保留至相关任务均结束。
- 对正式库执行迁移前，先在相同主版本的恢复副本上验证。备份同时覆盖数据库、对象清单和加密恢复所需的部署配置。
