# Black Hole IM UI/UX 重构实施计划

已从 [设计方向](../../DESIGN.md) 和 [设计系统](DESIGN_SYSTEM.md) 进入首批实施。重构前证据见 [现状报告](PROJECT_UI_AUDIT.md)。

## 图文相册与媒体权限

示例消息包含八张图片、一段视频和一段共用说明。两端按同一选择顺序展示，点击格子进入对应媒体。群组或频道所有者可以单独关闭保存到设备，以及转发至个人、群组、频道中的任意一项。[Windows 相册](../../output/playwright/media-albums/desktop-album.png) · [移动相册](../../output/playwright/media-albums/mobile-album.png) · [桌面端权限设置](../../output/playwright/media-albums/desktop-media-policy.png)

移动端按格子的实际尺寸和屏幕像素密度解码清晰缩略图。在同一会话内，九宫格优先播放可见的视频，同时最多播放两段。全屏查看时可以滑到相邻消息的图片或视频，每一页沿用来源消息的下载权限。Windows 查看器在图片放大、视频获得焦点和媒体加载失败时都可以继续翻页。[手机全屏预览](../../output/playwright/media-viewer/mobile.png) · [Windows 全屏预览](../../output/playwright/media-viewer/desktop.png)

在 Windows 开发机的 Dart VM 上，连续解密三份 2 MiB 图片载荷，使用 4 毫秒周期的定时器测量主 isolate 的最长回调间隔。预热后三轮分别从 687、738、830 毫秒降至 17、17、16 毫秒。该测量覆盖解密期间的事件响应。Android、iOS 的滚动和视频渲染帧耗时需要在真机上采集。

## README 截图来源

| 画面 | 采集版本及环境 |
| --- | --- |
| [Windows 会话列表与聊天](../../output/playwright/event-horizon/desktop-horizon-dark.png) | `6d21296` 的 Electron 原生客户端，连接本地联调节点，使用合成会话和深色事件视界 |
| [Flutter 聊天](../../output/playwright/event-horizon/mobile-horizon-light.png) | `6d21296` 的 Flutter 共享界面，使用合成会话和浅色事件视界。原始记录未注明移动设备型号或系统版本 |
| [浏览器举报审核](../../output/playwright/ui-admin-08/review-1440.png) | `57e7251` 的 Vue 运营后台，Playwright 宽屏演示，使用合成审核数据 |

README 展示提交时的真实界面，所示主题、聊天与审核入口仍在当前源码中。更多状态可查看 [Flutter 会话列表基线](../../output/playwright/ui-mobile-01/mobile-widget-inbox-light.png)、[Windows 群组管理](../../output/playwright/ui-desktop-06/group-owner-light.png)、[Windows 频道订阅](../../output/playwright/ui-desktop-06/channel-subscriber-narrow-dark.png)和[服务配置演示](../../output/playwright/ui-admin-08/services-1440.png)。

发布前补拍 Android 和 iOS 原生会话列表及聊天、移动和桌面的选服与切换、当前版本的群组和频道，以及使用合成数据的节点账号管理。按对应平台的构建文档在隔离实例采集日夜主题，记录提交号、设备及系统版本。选服示例使用两个测试实例，截图前移除访问密钥、邀请码、真实个人信息及服务配置凭据。[Flutter 构建](../../apps/mobile/README.md) · [Electron 构建](../../apps/desktop/README.md) · [后台构建](../../frontend/README.md)

## 事件视界皮肤与品牌开屏

| 查看内容 | 预览 |
| --- | --- |
| Windows 独立节点的合成会话 | [浅色聊天](../../output/playwright/event-horizon/desktop-horizon-light.png) · [深色聊天](../../output/playwright/event-horizon/desktop-horizon-dark.png) |
| Flutter 同一会话的日夜效果 | [浅色聊天](../../output/playwright/event-horizon/mobile-horizon-light.png) · [深色聊天](../../output/playwright/event-horizon/mobile-horizon-dark.png) |
| Windows 冷启动 | [播放桌面开屏](../../output/playwright/event-horizon/desktop-launch.webm) · [查看桌面关键帧](../../output/playwright/event-horizon/desktop-launch-dark.png) |
| Flutter 冷启动到登录页 | [播放移动开屏](../../output/playwright/event-horizon/mobile-launch.webm) · [查看移动关键帧](../../output/playwright/event-horizon/mobile-launch-dark.png) |

两段预览分别由 Electron 和 Flutter 的实际开屏界面按每秒 60 帧采样。前 2 秒展示动画，之后保留 0.2 秒以查看登录页的衔接。桌面在首窗可见后开始计时。移动端先将原生画面的静态徽记交给 Flutter，再收拢光环。桌面最后 360 毫秒、移动端最后 380 毫秒淡出，两端都可以立即跳过。

在相同的前 48 个模拟刷新周期内，优化前 Flutter 每帧都会为字标和底色各构建一个新组件，优化后两者均复用原实例。光环独立重绘，登录页在动画期间完成布局。Android 和 iOS 系统启动画面的初始亮度取自系统，进入客户端后使用已保存的界面偏好。

Windows 开发包用五个独立进程实测，三次进入登录页，两次进入选服页。从首次内容绘制到开屏关闭用时 2.012–2.068 秒。提前绘制登录页壁纸与磨砂面板后，淡出开始时的 83–104 毫秒间隔在复测中消失。本机约 144 Hz，采样从动画开始后 56–69 毫秒持续到结束，各次 `requestAnimationFrame` 回调间隔的第 95 百分位为 7.1–7.2 毫秒。初始绘制不在这组帧间隔统计内，部分启动的初始渲染用时 52–62 毫秒。

## 客户端日夜壁纸与悬浮控件

| 场景 | 样例与验证 |
| --- | --- |
| Windows 宽窗 | 1164 × 781 的 Electron 会话接入隔离节点与合成账号。已验证键盘发送、主题切换、追加消息时保持阅读位置，以及暂停发布和封禁反馈。[浅色聊天](../../output/playwright/client-orbit/desktop-light.png) · [深色聊天](../../output/playwright/client-orbit/desktop-dark.png) |
| Windows 窄窗 | 620 × 760 单栏布局，聊天保留返回入口与草稿。[窄窗聊天](../../output/playwright/client-orbit/desktop-narrow.png) |
| Android／iOS 共用 Flutter 界面 | 390 × 844 逻辑像素的合成账号截图。组件测试覆盖 320 宽度、1.3 倍字体、主题切换、草稿和模拟键盘避让。[浅色聊天](../../output/playwright/client-orbit/mobile-chat-light.png) · [深色聊天](../../output/playwright/client-orbit/mobile-chat-dark.png) · [会话列表](../../output/playwright/client-orbit/mobile-inbox-light.png) |

按壁纸原图逐像素与固定磨砂面板底色合成，辅助文字在桌面浅色、深色模式下的最低对比分别为 4.91:1、5.28:1，移动端为 5.32:1、6.00:1。Windows 开发包已启动，Android 调试包已通过签名校验，两端包内的日夜壁纸均已核对。移动截图来自 Flutter 组件渲染，原生输入法、系统返回手势及真机滚动帧耗时仍待实测。

## 移动端首批

- UI-01、UI-02 的 Flutter 范围已接入共享主题、会话搜索与筛选、会话行和列表加载失败后的重试。聊天顶栏、气泡、输入区和操作弹层采用主题色。系统主题变化可更新正在打开的界面，设置中的显式外观选项留在 UI-07。
- 会话摘要接口提供类型、未读、置顶和免打扰，当前未暴露摘要文本或时间。本批使用这些已有字段。更完整的会话摘要需要评估可见历史与同步后再另行安排。
- 390×844 Flutter 组件对照可看 [浅色会话](../../output/playwright/ui-mobile-01/mobile-widget-inbox-light.png)、[深色会话](../../output/playwright/ui-mobile-01/mobile-widget-inbox-dark.png)、[浅色聊天](../../output/playwright/ui-mobile-01/mobile-widget-chat-light.png)、[深色聊天](../../output/playwright/ui-mobile-01/mobile-widget-chat-dark.png) 和 [登录](../../output/playwright/ui-mobile-01/mobile-widget-login-light.png)。Android 和 iOS 原生截图、软键盘与返回手势、长历史帧时间仍待验。
- Flutter 静态分析及 35 项测试通过。新增用例覆盖 320 逻辑宽、1.3 倍系统字号和打开聊天时切换深色，验证草稿及历史加载状态保留。严格夹具冒烟通过，包含消息历史、同步与 WebSocket 重放。

## 移动端聊天与媒体 UI-03

- 时间线以本地日期分组，限制气泡宽度，分别展示作者、时间和已有回执。消息有可见操作入口并保留长按。群聊回复可预览原文、取消并返回输入焦点。首次历史读取失败可重试，待确认的发送状态显示在输入区并沿用原请求重试。
- 附件失败在原位置反馈，保留预览和下载入口。媒体查看器提供保存状态、读屏可识别的进度和五秒跳转，语音波形及加载和重试提示采用当前主题。
- 合成数据的 Flutter 组件截图包括 [浅色群聊](../../output/playwright/ui-mobile-03/group-chat-light.png)、[深色群聊](../../output/playwright/ui-mobile-03/group-chat-dark.png) 和 [深色回复与草稿](../../output/playwright/ui-mobile-03/group-chat-reply-dark.png)。原生媒体交互、两台客户端收发、1,000 条消息的性能对比仍待验。现有回复引用继续在授权检查后的消息弹层显示。
- Flutter 静态分析、37 项 Flutter 测试、Android 调试构建及严格夹具冒烟通过。新增回归覆盖从可见菜单回复并取消、保留草稿、同日期历史前插时保持阅读位置，以及附件预览失败后在原位置重试。

## 移动端联系人 UI-04

- 联系人支持追加分页，打开聊天后返回可继续查看已加载列表。修改搜索词会立即移除旧结果及其操作，新的搜索请求独立显示结果和就地重试。邀请提交期间禁用同一用户的添加按钮。
- 好友申请按收到和发出分页，追加失败时保留已加载记录。处理进行中禁用同一条申请的操作，成功后在原位置移除。移除好友和拉黑的确认文案分别说明影响。
- 静态分析、40 项 Flutter 测试、Android 调试构建和严格夹具冒烟通过。新增回归覆盖搜索响应乱序、好友申请追加分页与重复接受、联系人分页合并及从聊天返回后保留列表。组件截图见 [浅色联系人](../../output/playwright/ui-mobile-04/contacts-light.png)、[浅色好友申请](../../output/playwright/ui-mobile-04/requests-light.png) 和 [深色好友申请](../../output/playwright/ui-mobile-04/requests-dark.png)。本批的 Android/iOS 真机验收仍待完成。

## 移动端用户资料 UI-05

- 资料页优先显示头像、名称和可选择复制的用户名。编辑资料、发消息和音视频通话按原有权限和入口呈现，按钮在窄屏下换行。
- 编辑时预览显示名称，可更换或移除头像。保存失败把错误显示在保存操作附近并保留输入。保存成功后刷新头像缓存及设置页的个人资料。
- 静态分析、43 项 Flutter 测试、Android 调试构建和严格夹具冒烟通过。组件回归覆盖 320 逻辑像素宽、1.6 倍字号的深色资料页、保存失败时保留输入并重试，以及保存后返回设置刷新资料。截图见 [本人资料](../../output/playwright/ui-mobile-05/own-profile-light.png)、[编辑资料](../../output/playwright/ui-mobile-05/edit-profile-light.png) 和 [深色联系人资料](../../output/playwright/ui-mobile-05/contact-profile-dark.png)。真机文件选择和 iOS 返回手势仍待验。

## 移动端群与频道管理 UI-06

- 群与频道资料按身份、邀请与审批、管理设置和成员组织。群主、管理员、成员和频道订阅者各自看到可用入口。邀请联系人选择与收到的群邀请支持追加分页，追加时按 ID 去重。
- 失去成员资格时停用管理操作。聊天页按最新角色计算发言权限，晚到的旧资料响应不会恢复已失效的输入区。频道订阅者查看资料并返回后仍为只读。
- 静态分析、45 项 Flutter 测试、Android 调试构建和严格夹具冒烟通过。定向回归覆盖群主在 320 逻辑像素宽、1.6 倍字号下分页邀请，管理员操作限制和频道订阅者只读。截图见 [浅色群资料](../../output/playwright/ui-mobile-06/group-owner-light.png)、[深色群资料](../../output/playwright/ui-mobile-06/group-owner-dark.png) 和 [频道订阅者资料](../../output/playwright/ui-mobile-06/channel-subscriber-dark.png)。双客户端角色变更和 Android/iOS 真机验收仍待实测。

## 移动端设置与账号 UI-07

- 设置按外观、账号与安全、通话与存储分组。主题支持跟随系统、浅色和深色，选择保存在本设备。切换即时生效，临时写入失败会提示。延迟返回的旧偏好不会覆盖新选择。
- 登录设备显示本机、授权状态及最近活动。批准时展示可用的设备名称和指纹，撤销时说明影响。设备列表支持分页、重试和就地操作反馈。恢复表单提交期间防止重复操作，切换恢复目标时清除旧验证码及密码输入。
- 静态分析、47 项 Flutter 测试、Android 调试构建和严格夹具冒烟通过。回归覆盖三种主题选择、重启恢复、延迟读取的旧偏好、登录设备入口和密码恢复。截图见 [浅色设置](../../output/playwright/ui-mobile-07/settings-light.png)、[外观选择](../../output/playwright/ui-mobile-07/appearance-picker.png)、[深色设置](../../output/playwright/ui-mobile-07/settings-dark.png) 和 [登录设备](../../output/playwright/ui-mobile-07/devices-dark.png)。Android/iOS 真机上的偏好恢复、设备审批及恢复交互仍待验收。

## Electron 共享主题与会话首页 UI-01／UI-02

- 主窗口支持跟随系统、浅色和深色，显式偏好保存在本机并同步到独立通话窗。会话行区分类型、置顶、免打扰和未读，搜索无匹配时可就地清除筛选。窄窗从聊天返回时恢复会话焦点。
- 语法检查、17 项 Electron 测试及严格夹具冒烟通过。Playwright 在实际 Electron 窗口验证了五类筛选、搜索快捷键、置顶、免打扰、窄窗返回、重启恢复外观，以及通话窗跟随外观。在 52 条会话的夹具中，分页从 50 条追加至 52 条，记录无重复，焦点落到新增会话。通话窗截图使用无媒体连接的界面夹具。
- 截图见 [浅色会话](../../output/playwright/ui-desktop-01/inbox-light.png)、[深色会话](../../output/playwright/ui-desktop-01/inbox-dark.png)、[窄窗会话](../../output/playwright/ui-desktop-01/inbox-narrow-light.png)、[窄窗浅色设置](../../output/playwright/ui-desktop-01/settings-narrow-light.png)、[窄窗深色设置](../../output/playwright/ui-desktop-01/settings-narrow-dark.png) 和 [通话窗](../../output/playwright/ui-desktop-01/call-shell-dark.png)。

## Electron 聊天与媒体 UI-03

- 时间线按本地日期分组。追加更早消息时按可见消息定位。阅读旧消息时收到新消息会保留位置，可以通过「回到最新消息」跳转。从末尾调整窗口宽度或输入区高度时继续跟随最新消息。缓存或实时消息先到时仍会读取历史分页游标。
- 消息操作可从可见菜单或右键打开。群聊回复显示原文摘要，取消回复保留草稿并恢复输入焦点。待确认的发送继续使用原请求重试。频道订阅者可阅读、进入关联讨论并返回。
- 文件、语音和媒体使用当前主题的传输进度及播放控件，保留已有媒体宽高比。Playwright 在 Windows Electron 窗口用 75 条合成消息验证历史前插。实测锚点偏移约 0.41 CSS 像素。另验证窄窗多行草稿、Shift＋Enter 换行、组字事件防误发送、Enter 发送、同一请求重试只产生一条消息，以及群聊引用、频道评论、图片上传、预览、缩放和保存。两个独立 Electron 会话分别登录合成账号，通过实时收发及关闭接收端后重启补拉的检查。
- Electron 语法检查、17 项测试和严格夹具冒烟通过。截图为 [浅色时间线](../../output/playwright/ui-desktop-03/timeline-light.png)、[窄窗草稿](../../output/playwright/ui-desktop-03/composer-narrow-light.png)、[深色群聊回复](../../output/playwright/ui-desktop-03/group-reply-dark.png) 和 [深色图片查看器](../../output/playwright/ui-desktop-03/attachment-viewer-dark.png)。实际麦克风、摄像头和 1,000 条混合消息的帧时间对比仍待验。

## Electron 联系人 UI-04

- 联系人、收到和发出的好友申请、黑名单均支持追加分页和就地重试。好友申请可分方向切换。联系人支持完整用户名或用户 ID 搜索，修改搜索词会立即清除旧结果及其操作。窄窗从联系人打开聊天后返回，恢复列表位置和焦点。
- 邀请提交期间禁用对应操作。申请可接受、拒绝或取消，交叉申请沿用收到的记录并等待明确接受。移除、拉黑及解除拉黑分别说明影响。搜索的好友标识使用客户端已同步或已加载的联系人，黑名单在缺少已知名称时使用用户 ID。
- Windows Electron 原生窗口使用合成账号验证了 50 条联系人追加至 52 条、失败重试、搜索响应乱序、窄窗返回、两类申请分页、交叉申请处理、移除及拉黑流程。联系人移除事件先于旧分页响应到达时，被移除的记录仍保持移除状态。Electron 语法检查、18 项测试和严格夹具冒烟通过。截图见 [宽窗联系人](../../output/playwright/ui-desktop-04/contacts-light.png)、[窄窗联系人](../../output/playwright/ui-desktop-04/contacts-narrow-light.png)、[窄窗搜索](../../output/playwright/ui-desktop-04/search-light.png)、[深色好友申请](../../output/playwright/ui-desktop-04/requests-narrow-dark.png) 和 [深色黑名单](../../output/playwright/ui-desktop-04/blocks-narrow-dark.png)。

## Electron 用户资料 UI-05

- 资料面板集中显示头像、显示名称、可复制的用户名和简介。本人编辑时即时预览名称和头像。头像裁切、移除及保存失败均在编辑区反馈，失败后可以用原草稿重试。保存结果同步到设置页，较早返回的资料读取不会覆盖新结果。
- 好友资料按现有关系和通话能力展示可用入口。关闭资料恢复触发控件的键盘焦点。通过「发消息」进入聊天时保留该会话的未发送草稿并聚焦输入框，窄窗也能重新打开已收起的同一会话。
- Windows 原生窗口使用合成账号验证了头像裁切与移除、保存失败后的恢复、资料加载重试、迟到响应、用户名复制、聊天返回和陌生用户权限。长名称和简介在 160% 缩放下以 340 CSS 像素宽度检查，没有横向溢出。通话入口使用能力夹具。Electron 语法检查、18 项测试和严格夹具冒烟通过。
- 截图见 [本人资料](../../output/playwright/ui-desktop-05/own-profile-light.png)、[编辑与保存失败](../../output/playwright/ui-desktop-05/edit-retry-light.png)、[深色联系人资料 160%](../../output/playwright/ui-desktop-05/contact-profile-dark-zoom.png) 和 [深色陌生用户资料](../../output/playwright/ui-desktop-05/non-contact-profile-dark.png)。

## Electron 群与频道管理 UI-06

- 资料按身份、邀请与审批、管理设置、话题、成员和退出组织。云群聊和频道使用各自的可用操作。等待更新密钥的秘密群展示当前状态。成员和群邀请可翻页、就地重试，频道所有者可从后续会话页选择讨论群。加入审批列表沿用现有接口单批上限。
- 角色或权限发生变化时重新核对资料与输入区。迟到的旧响应不能恢复已失效的操作。退群或被移除后关闭会话，关联讨论仍可访问时会移除无权访问的频道入口，且成员恢复发言权限后可继续编辑草稿。
- Windows Electron 原生窗口使用合成账号验证创建群聊与频道、邀请收发、加入审批、成员分页重试、设置管理员、话题发送和返回、跨页绑定讨论群、订阅者评论、跨账号降级及退出。Electron 语法检查、18 项测试和严格夹具冒烟通过。
- 截图见 [浅色群主资料](../../output/playwright/ui-desktop-06/group-owner-light.png)、[浅色加入审批](../../output/playwright/ui-desktop-06/group-approval-light.png)、[深色频道管理员](../../output/playwright/ui-desktop-06/channel-admin-narrow-dark.png) 和 [深色频道订阅者](../../output/playwright/ui-desktop-06/channel-subscriber-narrow-dark.png)。

## Electron 设置与账号 UI-07

- 设置按外观、账号与安全、通话与存储分组。主题支持跟随系统、浅色和深色。切换即时生效，写入失败在外观区提示，已保存的设置可在重启和退出登录后恢复。
- 登录设备显示当前设备、授权状态、最近活动和可用指纹，支持分页及就地重试。待验证设备显示有时限的验证 ID，另一台已授权设备输入该 ID 后走现有批准接口。撤销前展示目标和影响。迟到的验证响应不能更新已退出的会话。
- 恢复邮箱绑定、生成或轮换恢复码、邮件密码重置各自显示处理状态。切换恢复目标清除验证码与密码草稿，旧请求不能覆盖当前目标。重置密码后可在原已授权设备重新登录。以恢复码重建设备身份仍待客户端和服务端实现。
- Windows 双 Electron 窗口在严格夹具中验证了设备批准、撤销、分页失败后的重试、外观持久化、缓存清理、恢复邮箱、恢复码和密码重置。通话记录使用能力夹具进入。Electron 语法检查、20 项测试和带恢复邮件的严格夹具冒烟通过。截图见 [浅色设置](../../output/playwright/ui-desktop-07/settings-light.png)、[窄窗深色设置](../../output/playwright/ui-desktop-07/settings-narrow-dark.png)、[登录设备](../../output/playwright/ui-desktop-07/devices-narrow-dark.png)、[账号恢复](../../output/playwright/ui-desktop-07/recovery-narrow-dark.png) 和 [密码重置](../../output/playwright/ui-desktop-07/password-reset-narrow-dark.png)。

## 批次与依赖

第一轮先用 Flutter 落地共享组件、会话及聊天。先做 Android 主路径，再在 iOS 验证安全区、返回和软键盘，修改仍在同一个 Flutter 工程。相同流程到 Electron 原生窗口后对比两端。随后按联系人、资料、群管理、设置依次推进。每批保留可运行入口并提交独立变更，避免把多个平台的大规模改动放进同一变更。

| ID 与工作 | 主要文件与模块 | 依赖和风险 | 进入下一批的条件 |
| --- | --- | --- | --- |
| UI-01 共享组件 | Flutter `lib/main.dart` 的主题、`_Status`、`_Rows`、`_ChatAvatar`。Electron `renderer/style.css`、`index.html`、`app.js` 共用控件 | 确认语义角色和字阶。硬编码颜色散在媒体、资料和通话。分页面接入，避免改动事件绑定 | 一套标准组件渲染出两种主题，检查对比、焦点、禁用、错误、加载、触屏目标和文字缩放 |
| UI-02 会话首页 | Flutter `_Inbox`、`_ChatFilter`。Electron `#workspace`、`#directory`、`renderConversations` | UI-01。实时刷新、分页及切换断点可能重建当前选择或列表滚动 | 验证五类筛选、名称搜索、置顶、免打扰、未读、无匹配、发起会话及宽窄窗恢复。冒烟 AC-019 |
| UI-03 聊天及媒体 | Flutter `_Conversation`、`attachment_message.dart`、`voice_message.dart`、`calls.dart`。Electron `#timeline`、`openThread`、`renderTimeline`、`voice.js`、`calls.js`、`call-window.js` | UI-02。改变列表尺寸或 DOM 生命周期会影响锚点、回执、输入法、上传和播放器资源 | 用双账号验证收发、离线补拉、ACK 合并、历史前插、媒体变高、编辑区与消息操作。覆盖只读频道、评论及引用。参照 AC-001–005、012、014–016、027 |
| UI-04 联系人 | Flutter `_Inbox`、`_BlockedUsers`、`navigation_pages.dart`。Electron `#search-form`、`paintDirectoryItem`、目录 section | UI-02，并复用 UI-03 的聊天跳转。异步查询可能覆盖已返回的列表。拉黑与移除影响不同 | 验证用户名／ID 搜索、申请收发取消、移除拉黑解除和打开聊天，返回后保持列表位置。参照 AC-011 |
| UI-05 用户资料 | Flutter `user_profile.dart` 与 `_openProfile`。Electron 资料对话框、`openProfile`、`showProfile` | UI-04。必填、旧资料、头像刷新和自己的资料状态可能不一致 | 本人编辑与他人资料、空头像、长简介、返回聊天、失败恢复分别验证。权限决定联系与通话入口 |
| UI-06 群与频道管理 | Flutter `group_management.dart` 与聊天跳转。Electron `openGroup`、`renderGroupMembers`、`openRoomFlow` 及对话框 | UI-03、UI-04。角色变化、频道发言权限、待审、待密钥及成员分页涉及授权及时更新 | 用群主、管理员、成员、订阅者分别验证创建、邀请、审批、话题、评论、角色变更、退出和权限丢失后的返回。参照 AC-006、017、018 |
| UI-07 设置与账号 | Flutter `_settings`、`_DeviceGate`、`navigation_pages.dart`、`recovery_dialog.dart`。Electron `#settings-home`、设备 section 和恢复对话框 | UI-01、UI-05。仅读写本设备外观偏好，确保登出和凭证生命周期由原流程处理 | 系统／浅／深三种设置可切换与恢复，聊天保护草稿。验证设备授权、撤销、密码与身份恢复、通话记录、缓存及退出。参照 AC-007、013、020–022 |

上表的 Flutter 路径相对 `apps/mobile/`，Electron renderer 路径相对 `apps/desktop/src/`。保留 `contracts/`、后端 HTTP/WS 约定、加密、设备证明、历史缓存与待发语义。涉及协议需求时把缺口记录为产品决策。样式以外的功能差异须有独立需求。

## 运营后台 UI-08

- 已确认改版现有 Vue 运营后台，作为最后的独立批次。涉及 `frontend/src/App.vue`、`ServiceConfiguration.vue` 和 `style.css`。覆盖举报队列、详情、权限与会话、服务配置和窄屏回退，复用现有路由入口与服务端契约。
- 在演示环境和具备实际授权的环境分别验收，覆盖证据审计、CSRF、逐应用权限及服务商凭证隔离。按 AC-016、AC-024 检查退出或切换应用后，上一应用的证据和表单状态是否正确清除。
- 本项目的 Web 交付以运营后台为范围，独立浏览器聊天不在计划内。

运营后台界面已实施。宽屏并排展示举报队列和详情，窄屏打开单独详情并在返回时恢复队列焦点。权限页展示运营会话与逐应用权限。服务配置按保存草稿、验证连接和启用版本组织，推送渠道可在 APNs 与 FCM 间切换。

截图见 [宽屏审核](../../output/playwright/ui-admin-08/review-1440.png)、[窄屏队列](../../output/playwright/ui-admin-08/review-390.png)、[窄屏详情](../../output/playwright/ui-admin-08/detail-390.png)、[权限与会话](../../output/playwright/ui-admin-08/permissions-1440.png)、[宽屏服务配置](../../output/playwright/ui-admin-08/services-1440.png)和[窄屏服务配置](../../output/playwright/ui-admin-08/services-390.png)。

Playwright 通过演示审核和配置流程，并用合成接口响应检查切换应用时取消证据读取和清空草稿、配置渠道切换后的凭证清理，以及提交和退出所带的 CSRF。覆盖 320–1440 CSS px 的八个宽度，并在 1100×560 验证桌面详情仍可操作。前端测试和生产构建，以及后端 OIDC 登录流和配置会话相关测试通过。实际 OIDC 身份提供方、证据审计落库和服务商连接仍待环境联调。

## 验收与回归记录

| 维度 | 实施后的验证 |
| --- | --- |
| 视觉与响应 | 重拍基线入口，记录提交、系统、窗口内容区、缩放、系统字体和主题。移动至少 320、390 逻辑宽与文本放大，Electron 测窄窗、760 和 1200 内容断点两侧，后台测 390 与 1440。检查长中文、超长用户名、多行消息、头像缺失、横竖媒体和高对比焦点 |
| 收发和权限 | 对隔离严格夹具运行 `npm --prefix tests/integration run smoke`，再用两个实际客户端账号互发、离线、重连、翻历史、撤回、自删、待发重试、附件进度。区分 API、原生客户端和已配置服务验证 |
| 滚动与媒体 | 使用相同系统、刷新率、构建模式和数据集，对比 1,000 条混合消息与连续加载三页。记录历史前插锚点偏移、可见重复／丢失、滚动 P95 帧时间、超过显示器帧预算的比例及内存。候选目标为锚点稳定在同一消息、偏移差 ≤ 2 逻辑像素，P95 帧时间相对同环境基线上升 ≤ 10%。用 Flutter profile 时间线和 Electron 性能轨迹留证，媒体加载分开测量 |
| 键盘、鼠标、触摸 | 依次验证 Tab、方向键、搜索快捷键、Esc、上下文菜单、Enter、Shift+Enter、中文输入法。真机验证返回手势、长按、软键盘、屏幕阅读、缩放和权限弹窗。后台验证从队列进入详情及焦点回归 |
| 自动化与证据 | Flutter 执行 `flutter analyze`、`flutter test`。Electron 先执行 `npm run check` 再 `npm test`，配合 Playwright 原生窗口截图。运营后台执行测试和构建，并补充同源登录路径。记录环境、证据位置和结果，跑过的页面按具体路径标记，缺环境或缺数据写明待验 |
