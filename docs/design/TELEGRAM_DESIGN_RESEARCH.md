# Telegram 各端设计研究

以指定仓库的组件边界和 Telegram 官方功能说明为证据。以下是代码与文档研究，行为随版本、主题和平台而异。各端实际界面、手势优先级、系统回退和视口断点未在 Telegram 客户端逐个运行验证。

## 各端结构

Telegram 将同次发送的图片和视频组合展示，并保留选择顺序。Black Hole IM 采用这一交互，一条消息最多包含九项，九项时按三列三行排列，格子下方显示整组共用的文字说明。预览、下载与分享入口遵循来源房间设置。[Telegram 相册与照片顺序](https://telegram.org/blog/albums-saved-messages)

| 平台 | 有证据的结构和入口 | 应用于 Black Hole IM |
| --- | --- | --- |
| Android | 会话列表、聊天页和输入组件分工明确。创群从会话列表的圆形编辑入口发起。群资料从聊天名称进入，编辑后访问管理员等设置。外观位于聊天设置 | 保留会话列表到单独聊天页的路径。把发起会话放在列表头可触达处，群操作留在身份页。保留平台系统返回与软键盘行为 |
| iOS | 会话列表、输入和资料分别有模块。新消息入口在聊天列表右上。群资料通过头像进入，外观有独立设置入口 | 与 Android 共享内容顺序和状态，使用 iOS 的安全区、返回动作与文本缩放。资料从顶栏的可命名身份区域进入 |
| Windows／跨平台 Desktop | 窗口控制器与栏位模块协作，第三列承载资料等内容。快捷键映射独立于视图，入口有平台修饰键差异。群管理从线程操作进入 | 以常驻目录与聊天为宽窗默认。在足够宽时展示资料列，较窄时覆盖或单页导航。延续现有快捷键和鼠标操作 |
| Web K | 左栏、聊天、右栏是独立职责，聊天内部再分气泡、输入、上下文菜单和聊天主题。资料与共享媒体也有各自模块 | 为 Electron 的栏位职责提供参考。运营后台依据自身的举报与配置流程组织界面 |
| macOS Swift | 指定旧仓库返回 404。后续官方仓库将会话列表、聊天、资料、设置与主题拆为独立包，输入区再细分发送、录制和附件暂存。官方 FAQ 记录了右键举报入口 | 作为桌面补充参考，按任务拆分工具栏并保持右键路径。实际栏目宽度、键位和外观切换未运行核对 |

- Android 结构取自 [会话列表](https://github.com/TelegramMessenger/Telegram-Android/blob/master/TMessagesProj/src/main/java/org/telegram/ui/DialogsActivity.java)、[聊天页](https://github.com/TelegramMessenger/Telegram-Android/blob/master/TMessagesProj/src/main/java/org/telegram/ui/ChatActivity.java)、[输入区](https://github.com/TelegramMessenger/Telegram-Android/blob/master/TMessagesProj/src/main/java/org/telegram/ui/Components/ChatActivityEnterView.java)。原始 [DrKLO 入口](https://github.com/DrKLO/Telegram) 重定向至 TelegramMessenger。
- iOS 核对了官方 [仓库](https://github.com/TelegramMessenger/Telegram-iOS)与 [GitHub 模块列表](https://api.github.com/repos/TelegramMessenger/Telegram-iOS/contents/submodules) 中的 `ChatListUI`、`AttachmentTextInputPanelNode`、`PeerInfoUI` 和 `SettingsUI`。创群、资料和管理路径来自 [官方 FAQ](https://telegram.org/faq)。
- Desktop 的证据来自 [窗口控制器](https://github.com/telegramdesktop/tdesktop/blob/dev/Telegram/SourceFiles/window/window_controller.cpp)、[栏位模块](https://github.com/telegramdesktop/tdesktop/blob/dev/Telegram/SourceFiles/window/window_columns.cpp)与 [快捷键映射](https://github.com/telegramdesktop/tdesktop/blob/dev/Telegram/SourceFiles/core/shortcuts.cpp)。Swift 采用 [官方 macOS 仓库](https://github.com/TelegramMessenger/telegram-macos)及 [包清单](https://api.github.com/repos/TelegramMessenger/telegram-macos/contents/packages)代替 404 的 [旧入口](https://github.com/overtake/TelegramSwift)，并以 [官方 FAQ](https://telegram.org/faq) 核对鼠标入口。
- Web K 核对了 [项目入口](https://github.com/morethanwords/tweb)、[组件列表](https://api.github.com/repos/morethanwords/tweb/contents/src/components)与 [聊天模块列表](https://api.github.com/repos/morethanwords/tweb/contents/src/components/chat)。具体 CSS 断点及触屏回退仍待运行核对。

## 组件与交互取舍

| 观察 | 可迁移规则 | 本项目约束 |
| --- | --- | --- |
| 文件夹、归档和切换位于会话列表附近 | 列表筛选保持可见，切换时保持范围与读到的位置。会话行集中呈现身份和可见活动 | 使用已实现的全部、未读、单聊、群聊、频道及置顶免打扰。归档、自定义文件夹属于新增能力 |
| 回复带来源，可引用原文的一部分 | 消息操作与输入区共享待发送上下文。选择引用后仍可取消，点击引用可回到已授权内容 | 本项目按已有消息引用字段工作，局部引用、编辑、转发等能力以实际入口和契约为准 |
| 移动聊天独立呈现，Desktop 允许目录和资料与时间线并排 | 输入区靠近最近消息，分页、时间和回执尽量稳定。宽度变化只重排容器 | 复用历史页、`seq`、同步事件及草稿作用域。保留现有滚动锚点机制 |
| 用户资料聚合身份及资料操作，群资料组织成员、邀请及角色。共享媒体归属会话 | 顶栏进入资料。常用联系动作靠近身份，危险操作按权限和对象组织 | 使用当前资料字段、群成员和频道权限。共享媒体聚合入口须另行确认 |
| Desktop 快捷键、鼠标上下文菜单和触屏菜单需要各自入口 | 保留现有方向键、搜索快捷键、Enter 发送和 Shift+Enter 换行。触屏保持长按入口与常用动作的可见路径 | 在 Android/iOS 验证长按、滚动、键盘和返回手势抢占。滑动回复只有现有业务支持且经过手势验收才加入 |
| 官方主题为日夜两套配色，设置位置随平台组织 | 统一背景、文字、输入和消息状态的语义。系统主题变化时继续保留阅读上下文 | 保留黑莓玫红和项目图标。局部主题、动态壁纸和聊天主题共享属于单独功能 |

主题、回复与资料的证据见 [会话文件夹](https://telegram.org/blog/folders)、[回复与引用](https://telegram.org/blog/reply-revolution)、[共享媒体、入群申请与全局外观](https://telegram.org/blog/shared-media-join-requests-and-more)、[日夜主题](https://telegram.org/blog/chat-themes-interactive-emoji-read-receipts)及 [群权限 FAQ](https://telegram.org/faq)。

规范采用独立推导的语义颜色、密度、圆角和动效。引用来源用于理解产品行为，项目使用自己的实现、文案和素材。跨端实际取值见 [设计系统](DESIGN_SYSTEM.md)，组件状态见 [组件规范](COMPONENT_SPEC.md)。
