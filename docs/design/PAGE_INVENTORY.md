# 页面与业务入口清单

对应基线提交 `a693158`。相邻对话框、抽屉和状态页按共享业务入口归并。除带截图的状态外，清单来自源码扫描。页面存在与发布可用性分别判断，正式服务和平台行为需按 [运行说明](../api/runtime.md) 核对。

## Flutter Android 与 iOS

宿主由 [main.dart](../../apps/mobile/lib/main.dart) 的 `MaterialApp.home` 按配置和会话状态切换。底部导航由 `_Inbox` 管理，二级页由 `Navigator`、页面栈和对话框／底部弹层打开。

| 入口或页面 | 已实现的主要路径 | 文件与组件 |
| --- | --- | --- |
| 启动、账号登录及注册 | 未配置 API、恢复会话、本地联调提示，手机号与区号、验证码、确认密码、错误和倒计时 | `main.dart` · `BlackHoleApp`、`_AuthScreen` |
| 设备验证／登录设备 | 等待验证、查看状态、联调激活，设备列表、批准和撤销，失效返回登录 | `main.dart` · `_DeviceGate`、`_ApprovalDialog`，[navigation_pages.dart](../../apps/mobile/lib/navigation_pages.dart) · `_DevicesPage` |
| 账号恢复 | 忘记密码、旧设备不可用时恢复，设置中绑定邮箱和生成恢复码 | [recovery_dialog.dart](../../apps/mobile/lib/recovery_dialog.dart) |
| 会话首页 | 全部、未读、单聊、群聊、频道，名称搜索、置顶、免打扰、分页和刷新，发消息、创建群或频道、查找／加入、群邀请 | `main.dart` · `_Inbox`、`_ChatFilter`、`_ChatAvatar` |
| 单聊、群聊、频道时间线 | 云聊天、秘密聊天联调、只读订阅者，历史、已读和置顶消息，文本、回复、群提及、话题、帖子评论及频道回退，撤回、为自己删除、举报 | `main.dart` · `_Conversation` |
| 附件、媒体与语音 | 文件选择、图片／视频缩略图、内联视频、全屏查看、下载或保存，语音录制、预览、取消、播放与进度 | [attachment_message.dart](../../apps/mobile/lib/attachment_message.dart)、[voice_message.dart](../../apps/mobile/lib/voice_message.dart) |
| 联系人、好友申请及黑名单 | 按用户名或 ID 查询、申请、接收、拒绝、取消、移除好友、拉黑、解除、打开资料或聊天 | `main.dart` · `_Inbox`、`_BlockedUsers`，`navigation_pages.dart` · `_FriendRequestsPage` |
| 本人／他人资料 | 查看昵称、用户名、简介、头像，本人编辑，他人按关系显示发消息与通话 | [user_profile.dart](../../apps/mobile/lib/user_profile.dart) · `UserProfilePage` |
| 群／频道创建、预览及邀请 | 创建、用公开名称或邀请链接发现、预览、加入、订阅或等待审批，群邀请列表及联系人邀请选择 | `main.dart`，[group_management.dart](../../apps/mobile/lib/group_management.dart) · `_CreateGroupPage`、`_GroupContactPicker`、`_GroupInvites` |
| 群与频道资料及管理 | 信息、头像、成员分页、移除、任免、转让和退出，邀请链接、审批、历史可见性、发言与慢速模式、话题、频道讨论群 | `group_management.dart` · `_GroupDetails` |
| 设置 | 个人资料、设备、黑名单、账号恢复、清缓存、通话记录和退出，入口受运行能力约束 | `main.dart` · `_InboxState._settings` |
| 举报与回执 | 用户或消息举报、主动选择证据及预览、查询回执 | [report_dialog.dart](../../apps/mobile/lib/report_dialog.dart) |
| 通话相关 | 来电、入会预览、群通话条、全屏媒体、收起恢复与通话历史 | [calls.dart](../../apps/mobile/lib/calls.dart) |

## Electron Windows

主窗口从 [main.cjs](../../apps/desktop/src/main.cjs) 加载 [index.html](../../apps/desktop/src/renderer/index.html)，通过 `hidden`、`data-section`、原生 HTML 对话框和 [app.js](../../apps/desktop/src/renderer/app.js) 中的渲染函数切换界面。通话有独立窗口。

| 入口或页面 | 已实现的主要路径 | 组件定位 |
| --- | --- | --- |
| 登录、注册、恢复、设备门 | 手机号、验证码、设备验证与联调启用，恢复邮箱、密码及账号恢复，撤销后退出 | `#auth`、`#verify-panel`、恢复对话框 |
| 会话目录 | 名称搜索和五类筛选、置顶、免打扰、加载更多、创建或加入会话、窄窗返回 | `#workspace`、`#directory` 对应样式和 `renderConversations` |
| 单聊、群聊、频道、话题、讨论 | 可见历史、云聊天、秘密聊天联调、只读频道，回复、提及、置顶、撤回、为自己删除和举报，离线缓存及待发 | `#timeline`、输入区和消息操作菜单，`openThread`、`renderTimeline` |
| 文件、图片、视频及语音 | 选取、取消、上传下载、缩略图、内联播放、独立媒体查看、录制与预览 | `#attachment-preview`、`app.js`、`voice.js` |
| 联系人、搜索、申请及黑名单 | 按用户名／ID 搜索，申请处理、移除、拉黑及解除，打开资料、云聊天及秘密聊天联调 | `#search-form`、`#friend-requests`、目录 section |
| 本人／他人资料 | 头像、用户名、简介，本人编辑，他人联系入口依关系与能力控制 | `openProfile`、`showProfile`、资料对话框 |
| 群及频道发现、创建、群邀请和资料 | 公开名称和链接、申请、成员与角色、任免转让及退出，话题、发言与历史权限、慢速模式、讨论群绑定 | `openGroup`、`renderGroupMembers`、`openRoomFlow` |
| 设置及设备 | 个人资料、设备批准和撤销、黑名单、恢复、通话记录、缓存清理及退出 | `#settings-home`、目录 section |
| 举报和证据 | 按已有权限打开目标、主动选择证据、提交及回执 | `openReport`、`updateReportConsent`、`showReportStatus` |
| 通话 | 主窗口入口、通话预览、来电、群通话、记录与系统通知。独立通话窗口支持多设备参与流程 | [calls.js](../../apps/desktop/src/renderer/calls.js)、[call.html](../../apps/desktop/src/renderer/call.html)、`call-window.js` |

## 浏览器运营后台

Vue 3 + Vite，入口为 [main.js](../../frontend/src/main.js) 和 [App.vue](../../frontend/src/App.vue)。页面默认读取节点 API。`?section=users`、`?section=channels` 和 `?section=services` 分别定位用户管理、频道管理和服务配置。导航由组件状态驱动，无 Vue Router 或通用 IM 聊天入口。

| 页面或状态 | 实现与入口 | 文件 |
| --- | --- | --- |
| 举报审核入口及运营身份 | OIDC 登录／退出、无法连接、无权限等状态。开发版可用 `?mode=demo` 预览示例 | `App.vue`、[api.js](../../frontend/src/api.js)、[demo.js](../../frontend/src/demo.js) |
| 审核队列及举报详情 | 应用空间、状态筛选、搜索已加载举报、详情、按权查看证据、提交处理或驳回、查看记录 | `App.vue`、[style.css](../../frontend/src/style.css) |
| 权限与会话 | 查看运营身份、会话及各应用审核权限 | `App.vue` |
| 服务配置 | 独立管理员登录，短信、恢复邮件、附件存储、APNs／FCM 的草稿、测试、启用及版本状态 | [ServiceConfiguration.vue](../../frontend/src/ServiceConfiguration.vue) |
| 开发接口文档 | 导航中的 `/docs` 链接，由后端提供 Swagger UI | `App.vue`、[本机联调指南](../engineering/development.md#启动本机联调) |

Flutter 的平台工程只有 Android 与 iOS，Electron 渲染层依赖 preload/IPC。独立 Web IM 在当前仓库无页面、路由或状态基线。
