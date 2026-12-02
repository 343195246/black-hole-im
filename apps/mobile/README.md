# Black Hole IM Flutter 移动端

Android 和 iOS 客户端可连接独立部署的服务端。在「服务器」输入 HTTPS 地址，核对名称和域名后连接。在登录、设备验证或会话列表页点击服务器名称即可切换。私有实例会在发现阶段要求输入服务器访问密钥。客户端核对挑战中的实例 UUID 后才在该 HTTPS 来源发送密钥，并按来源及实例保存到系统安全存储。轮换后重新查找同一地址即可更新密钥。每台服务器分别保存登录、设备密钥、同步游标和待发消息。服务地址对应的实例 UUID 改变时，客户端会停止连接。

## 运行

连接实例、批准新设备、发起单聊及管理群组和频道的步骤见[聊天客户端操作手册](../../docs/client-guide.md)。

[Android 真机调试](android-device-debugging.md)介绍 Windows 下通过 Wi‑Fi 编译、安装和调试最新客户端的步骤。

Windows 下从仓库根目录运行 `pwsh -File scripts/start-local-client.ps1 -Client Mobile`，启动器会读取根目录 `.env` 的移动端配置。

在本目录使用 Flutter 3.50 或更新版本：

~~~sh
flutter pub get
flutter analyze
flutter test
flutter run --dart-define=IM_DEV_FIXTURES=true
~~~

Android 模拟器默认使用 `http://10.0.2.2:8080`，iOS 模拟器默认使用 `http://127.0.0.1:8080`。请先启动仓库的本地测试服务。测试短信验证码由服务端配置。其他测试环境可用 `--dart-define=IM_API_BASE_URL=https://...` 指定服务源地址。

公开注册可直接获取验证码。邀请码注册需提供该服务器签发的邀请码。私有实例的连接密钥与注册邀请码分别校验。正式部署使用 Ed25519 签名验证设备，私钥保存在设备安全存储中。新设备可显示验证编号和 SHA-256 指纹，由已授权设备的持有人通过独立渠道核对并批准。

支持 MLS_1 的服务器上，新建单聊、群组和频道默认使用 OpenMLS 端到端加密。成员先打开客户端发布设备密钥包，再按会话提示核对设备指纹。成员或设备变化后可能需要再次确认并同步密钥。联系人菜单也支持明确选择云聊天，由服务器处理消息正文。

本地联调设备与消息夹具要求调试或性能分析构建，并要求服务端通过 `/healthz` 明确声明夹具可用。夹具消息内容以测试字节传输，请使用虚构数据。

登录后通过二进制 WebSocket 接收变动提示，再用 REST 游标补拉。客户端在设备端保存最近一页同步事件、游标与待确认的发送请求。应用在前台时，各服务器独立接收更新，切换菜单显示其他服务器的新消息提示。应用回到前台会补拉离线更新。在「设置 → 此服务器的系统通知」可单独授权当前实例使用系统推送。Android 使用 FCM，iOS 使用 APNs。同一安装的 APNs 或 FCM 令牌可能在已授权服务器间相同。客户端在前台恢复和令牌轮换时重新核对授权并登记，关闭开关会取消登记。系统通知使用通用提醒，打开应用后通过正常同步读取消息。重启后可继续补拉或重试原请求，游标失效时重新获取快照。收到的补拉事件落盘后通过 WebSocket 上报送达。联系人页可取消发出的待处理好友申请。

「群聊」支持建群、邀请好友和成员管理。接受邀请后，加密群成员需要完成设备指纹核对和群密钥同步，再开始收发消息。频道按成员角色限制发布。可从联系人、群详情或消息菜单提交举报，文字证据需要主动填写并同意提交。在「登录设备」可用举报编号查询状态。

配置服务端 `IM_DEV_RECOVERY_MAIL_CODE` 后，可在「登录设备」测试恢复邮箱绑定及恢复码签发，也可从登录页测试密码重置。恢复码关闭后不会保留在界面上。部署环境的短信、邮件投递取决于服务端配置。

联调单聊的附件菜单提供「图片」「视频」和「文件」，每条消息可选一份附件，上限 100 MB。滚动到附近时会尝试加载 512 KB 以内的图片封面。8 MB 以内的视频至少一半进入视口时，会在小窗静音自动播放。可见部分不足一半、打开全屏查看器或退到后台时，小窗播放暂停。同一会话只自动播放一个小窗。大视频可点击气泡手动打开。

点击气泡进入全屏查看器。图片可双指缩放，原始比例时可单指下滑退出。视频有播放、暂停和拖动进度的控件。普通文件卡片先显示格式图标、文件名和大小，点击下载才会请求文件内容。媒体与文件按类型显示传输进度，并支持通过系统对话框保存。

8 MB 以内的 PNG、JPEG、GIF、WebP 可直接打开。MP4、M4V、WebM 和 MOV 下载并解密后可尝试播放，支持情况取决于系统解码器。安装新增插件后请重新构建移动端。

发送视频时，Android 和 iOS 会尝试提取首帧缩图随消息发送，供桌面端在加载视频期间显示。

## Android 发布与系统通知

发布构建从环境变量 `IM_ANDROID_SIGNING_PROPERTIES` 读取外部 Java properties 文件。其中 `storeFile` 指向 keystore，可使用绝对路径或相对于 properties 文件的路径，`storePassword`、`keyAlias`、`keyPassword` 对应发布密钥。Windows 路径可使用正斜杠。把两份文件存放在仓库外，构建环境通过受限文件或 CI 密钥注入。运行 `flutter build appbundle --release`。签名材料不完整或选择 Android Debug 证书时，release 构建会失败。

Android 需要系统通知时，为构建设置 `IM_ANDROID_GOOGLE_SERVICES`，指向登记本应用包名的 Firebase Android 客户端配置 `google-services.json`。编译脚本读取应用 ID、公开 API key、项目号和项目 ID。此处使用客户端配置，服务器的 FCM 服务账号凭据由部署方单独管理。每台接收该客户端 FCM 令牌的服务器都需要获准使用对应 Firebase 项目。Android 设备需要 Google Play 服务。通知权限和令牌只会由已选择此功能的实例主动请求。[FCM Android 接入](https://firebase.google.com/docs/cloud-messaging/android/client)

## iOS 构建与验收

在安装 Xcode、Flutter 和 iOS Simulator 运行时的 macOS 上，从本目录运行 `bash verify-ios.sh`。脚本锁定依赖版本，分别构建 Simulator 调试版和未签名的 iPhone 发布版，检查可执行文件和内置 OpenMLS。可设置 `IM_IOS_SIMULATOR_UDID` 自动安装并启动到指定模拟器。

正式签名时，在已忽略的 `ios/Flutter/Signing.local.xcconfig` 设置 `DEVELOPMENT_TEAM` 和 `IM_IOS_BUNDLE_IDENTIFIER`。Apple 开发者账户下对应的 App ID 和描述文件需要启用 Push Notifications。设置外部 `IM_IOS_EXPORT_OPTIONS` 指向 App Store 导出配置，运行 `bash verify-ios.sh --signed` 生成 IPA 并验证签名和生产 APNs entitlement。服务器 APNs 凭据需与构建的 bundle ID 及 APNs 环境匹配。调试构建使用 development，发布构建使用 production。[APNs 设备注册](https://developer.apple.com/documentation/usernotifications/registering-your-app-with-apns)

本地 Flutter 测试通过模拟的系统令牌覆盖登记、轮换、关闭通知和多服务器隔离。供应商实际投递、锁屏提醒和点击唤醒需要对应的应用身份及设备单独验收。

在 Windows 上构建后端并按桌面端说明生成 `apps/desktop/out/mls/bundle` 原生 worker，准备好本机已迁移的独立测试 PostgreSQL 后，将 `IM_DATABASE_URL` 指向该库。从本目录运行 `flutter test --no-pub --concurrency=1 test/hosted_chat_live.dart`，测试使用 OpenSSL（也支持 Git for Windows 自带版本）动态生成仅用于本机测试的 TLS 证书，并在 production 配置的临时私有实例截取实际生成的短信验证码。两个 Flutter 客户端验证 MLS 单聊、群组和频道收发；第三个账户通过 DesktopApi 和 Windows 原生 worker 与 Flutter 双向收发，并检查两端已读回执。

会话首次显示最新 50 条，向上接近历史边缘时再按游标查下一页，也可点击「加载更早消息」。旧页追加到列表较早的一侧，屏幕上的消息保留原位置。Flutter 只构建视口附近的消息行，滚出缓存区域的播放器和临时视频文件会释放。当前联调格式需要完整下载并解密后才能播放。
