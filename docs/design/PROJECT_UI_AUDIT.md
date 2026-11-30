# Black Hole IM 客户端现状审查

审查基线为 `a693158`。本报告把运行截图、自动化结果与源码推断分别记录。具体页面和入口见 [页面清单](PAGE_INVENTORY.md)。

## 应用与状态

| 项目 | 实现 | 页面与状态边界 |
| --- | --- | --- |
| Flutter Android／iOS | Flutter 3.50 工程，Dart 与 Material UI。主题入口在 `apps/mobile/lib/main.dart` | `BlackHoleApp` 按会话及设备状态切换设置提示、认证、设备门和主界面。`_Inbox` 保存主导航、搜索及筛选，`Navigator` 推入会话／资料等页面。`StatefulWidget`、`setState`、控制器和 `FutureBuilder` 驱动界面，通话采用 `ChangeNotifier`。API、实时事件、缓存与待发在 `lib/api/` |
| Electron Windows | Electron 45，原生窗口加载 HTML/CSS/JS。主进程和 preload 依赖 IPC | `app.js` 内部状态及 `hidden`、`data-section`、原生对话框管理视图。主进程管理 API、同步、缓存和系统能力，独立通话窗使用自己的 HTML、CSS、JS 与 preload。消息历史使用偏移和视口锚点进行窗口化渲染 |
| Vue 3 浏览器运营后台 | Vite、Vue 组合式 API、单一应用入口 | `App.vue` 使用 `ref`、`computed`、组件及 URL 查询参数区分队列、会话权限和服务配置，未使用 Vue Router 或独立状态库。演示对象来自 `demo.js`，实际审核及配置分别使用同源接口与各自身份 |

工程范围见 [工程文档](../engineering/development.md)。用户侧 Android、iOS 和 Electron 已有客户端。Flutter 工程只有 Android／iOS 平台壳，桌面渲染依赖 Electron 的 preload。仓库没有可以作为浏览器 IM 改版起点的登录、会话或聊天路由。

## 重构优先问题

| 优先级 | 证据 | 影响及方向 |
| --- | --- | --- |
| P1 会话快速扫描 | 合成样例的两个会话列表均显示名称、云聊天类型和未读，截图中缺少最近消息与时间。现有源码按最新可见活动排序并管理置顶等状态 | 把已可取得的摘要、时间和状态优先纳入行结构。先核对可见性和摘要来源。遇到缺失数据有降级布局 |
| P1 聊天阅读密度 | Electron 三条样例中时间及操作各占气泡外的一行，输入区叠加工具和按键提示。Flutter 历史样例可见重复的作者行 | 复用现有消息组、气泡和锚点，压缩元数据占用。发布前分别检查长文、回执、媒体、软键盘和中文输入法 |
| P1 主题一致性 | Flutter 明确使用 `ColorScheme.light` 与硬编码颜色。Electron 根文档采用 `color-scheme: light`，深色主要是媒体查看层。两端玫红与背景相近但取值有差异 | 建立统一语义，覆盖应用主题切换、表单、菜单、资料、媒体和通话。全局深色暂无可截图的状态 |
| P2 导航和窄窗 | Electron 现有 900／740 CSS px 断点，按窄窗切换目录与线程，截图验证可返回。宽窗叠加品牌栏、连接、夹具警示和聊天层级 | 保留安全及连接提示，减少重复页标题和常驻控件的占位。焦点和滚动在宽窄切换中的一致性需继续验证 |
| P2 资料和设置 | 两端设置样例均已有个人资料和设备入口，恢复动作在 Flutter 样例中各占一行，Electron 合为账号恢复入口。源码中的群管理有较多按角色显示的动作 | 设置按任务分组，资料保留身份上下文，群管理把常用成员／邀请与风险较大的动作分层。使用角色样例验证 |
| P2 后台窄屏 | 390 CSS px 演示中点击队列项后进入独立详情，焦点移到详情标题，返回后焦点回到所选队列项 | 保留这条路径。服务配置的长表单、授权失败及打开证据后的焦点回归仍需在窄屏验证 |

会话展示、错误、上传、实时同步均有业务约束。后续改动遵照 [消息业务规则](../business-rules/flows.md)、[接口运行范围](../api/runtime.md) 及 [验收用例](../acceptance/mvp.md)。

## 运行截图基线

2026-11-30 在 Windows 工作区采集，使用项目合成数据。截图是所列状态的视觉基线。

| 运行方式 | 视口 | 截图和运行证据 |
| --- | --- | --- |
| Electron 原生窗口，Playwright Electron API | 宽 1164×781，窄 664×701 内容区 | 宽窗 [登录](../../output/playwright/ui-baseline/electron-login.png)、[会话目录](../../output/playwright/ui-baseline/electron-inbox.png)、[聊天](../../output/playwright/ui-baseline/electron-chat.png)。窄窗 [聊天](../../output/playwright/ui-baseline/electron-chat-narrow.png)、[返回目录](../../output/playwright/ui-baseline/electron-inbox-narrow.png)、[设置](../../output/playwright/ui-baseline/electron-settings-narrow.png)。隔离资料目录和独立应用空间，通过本机 development 夹具用两名合成账号预置好友关系和三条云聊天消息。应用内执行登录、打开历史、缩窗、返回及设置导航 |
| Flutter 主机 widget 渲染 | 390×844，DPR 1 | [登录](../../output/playwright/ui-baseline/mobile-widget-login.png)、[会话](../../output/playwright/ui-baseline/mobile-widget-inbox.png)、[聊天](../../output/playwright/ui-baseline/mobile-widget-chat.png)、[联系人](../../output/playwright/ui-baseline/mobile-widget-contacts.png)、[设置](../../output/playwright/ui-baseline/mobile-widget-settings.png)。以现有 widget 测试夹具运行实际组件，带 Windows 中文字体和 Material 图标，经登录与返回路径生成。属于共享 Flutter 组件基线 |
| Vite 运营后台，Playwright Edge | 1440×900、390×844 CSS px | [审核宽屏](../../output/playwright/ui-baseline/admin-review-1440.png)、[审核窄屏](../../output/playwright/ui-baseline/admin-review-390.png)、[窄屏详情](../../output/playwright/ui-baseline/admin-detail-390.png)、[服务配置演示](../../output/playwright/ui-baseline/admin-services-1440.png)、[接口不可达](../../output/playwright/ui-baseline/admin-live-1440.png)。演示数据来自本地开发模式。接口不可达页处于尚未连接审核服务的状态。演示控制台记录了 favicon 404 |

重拍时采用现有启动入口。后台用 `npm --prefix frontend run dev` 的演示模式。Electron 用隔离的本地夹具及独立用户资料目录，预置两名账号和短聊天。Flutter 从 `apps/mobile/test/auth_screen_test.dart` 中同类夹具进入，保留同一目标尺寸和字体环境。发布验收时为 Android 和 iOS 分别加入原生设备基线，并记录系统、安全区、文字比例和键盘。

## 验证范围

- Electron 执行语法检查并通过全部 17 项现有 Node 测试。运营后台通过 2 项现有 Node 测试。Flutter 通过 19 项认证、资料及媒体相关 widget 测试，包括 50 条历史页前插后的视口保持。
- 截图和包测试覆盖基线状态。Android 真机及 iOS 原生截图、实际触摸和中文输入法、真实后台身份、音视频及系统权限、严格夹具跨端收发、完整深色主题及长历史帧时间仍待验。发布时逐项留证，详见 [验收计划](UI_REFACTOR_PLAN.md)。
