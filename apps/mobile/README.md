# Black Hole IM Flutter 移动端

目标平台为 Android 和 iOS。当前开发版支持手机号注册、密码登录、设备状态、联系人和会话历史。开发环境可使用服务端夹具验证设备申请与批准、单聊发送及失败重试。

## 运行

Windows 下从仓库根目录运行 `pwsh -File scripts/start-local-client.ps1 -Client Mobile`，启动器会读取根目录 `.env` 的移动端配置。

在本目录使用 Flutter 3.50 或更新版本：

~~~sh
flutter pub get
flutter analyze
flutter test
flutter run --dart-define=IM_DEV_FIXTURES=true
~~~

Android 模拟器默认使用 `http://10.0.2.2:8080`，iOS 模拟器默认使用 `http://127.0.0.1:8080`。请先启动仓库的本地测试服务。测试短信验证码由服务端配置。其他测试环境可用 `--dart-define=IM_API_BASE_URL=https://...` 指定服务源地址。

联调发送与设备夹具只在调试或性能分析构建启用，并要求服务端通过 `/healthz` 明确声明夹具可用。夹具消息内容以测试字节传输，请只使用虚构数据。正式端到端加密、持久设备密钥、离线事件同步和生产通知依赖后续实现。
