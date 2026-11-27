# Android 真机调试

在 Windows PowerShell 中通过 Wi‑Fi 将当前源码编译、安装到 Android 真机，并使用 ADB 端口转发连接电脑上的联调后端。

## 准备环境

- 手机运行 Android 11 或更新版本，已开启开发者选项，并与电脑连接同一个 Wi‑Fi。
- 电脑已安装 Flutter 3.50 或更新版本、Android SDK 和 SDK Platform-Tools。运行 `flutter doctor -v` 和 `adb version` 检查工具链。如果 PowerShell 找不到 `adb`，将 Android SDK 下的 `platform-tools` 加入 `PATH`，然后重新打开 PowerShell。
- 按[仓库启动说明](../../README.md#启动本机联调)配置 `.env` 和 PostgreSQL，并在单独的终端从仓库根目录运行 `npm --prefix backend run dev`。默认 API 地址是 `http://127.0.0.1:8080`。

## 通过 Wi‑Fi 配对

1. 在手机的「开发者选项 → 无线调试」中开启无线调试，选择「使用配对码配对设备」。保持配对弹窗打开。
2. 在 PowerShell 中用弹窗显示的 IP 和端口执行 `adb pair`，按提示输入六位配对码。以下 IP 和端口均为示例。

   ```powershell
   adb pair 192.168.1.42:37123
   adb devices -l
   ```

3. 如果列表里没有手机，回到手机的「无线调试」主页面，使用该页面显示的「IP 地址和端口」执行 `adb connect`。配对弹窗和主页面各有自己的端口。看到设备状态为 `device` 后即可继续。 [Android 无线调试说明](https://developer.android.com/tools/adb?hl=zh-CN)

   ```powershell
   adb connect 192.168.1.42:41387
   adb devices -l
   ```

## 编译、安装和运行

在仓库根目录打开 PowerShell。将 `$device` 替换成 `adb devices -l` 第一列显示的手机 ID。如果后端使用其他端口，修改 `$port`。`adb reverse` 会通过无线 ADB 将手机上的回环端口转发到电脑，后端可以继续监听电脑的回环地址。

```powershell
$device = '192.168.1.42:41387'
$port = 8080
Invoke-RestMethod "http://127.0.0.1:$port/healthz"
adb -s $device reverse "tcp:$port" "tcp:$port"
adb -s $device reverse --list

Set-Location apps/mobile
flutter pub get
flutter run -d $device "--dart-define=IM_API_BASE_URL=http://127.0.0.1:$port" --dart-define=IM_DEV_FIXTURES=true
```

`flutter run` 会编译、安装并打开 App。启动后可在终端按 `r` 热重载 Dart 界面代码，按 `R` 热重启。修改 Android 原生代码、插件依赖或 `--dart-define` 参数后，退出并重新执行 `flutter run`。联调时使用测试账号和合成数据。

如果手上已有新版 APK，可以通过同一条无线 ADB 连接覆盖安装。APK 中的 API 地址在构建时确定。

```powershell
adb -s $device install -r 'C:\path\to\app.apk'
```

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 配对失败或连接超时 | 确认手机与电脑在同一 Wi‑Fi，重新打开配对弹窗，并使用当前显示的地址和配对码。访客网络可能隔离设备，可换到允许设备互通的 Wi‑Fi。 |
| 已配对但设备消失或显示 `offline` | 确认无线调试仍开启，用主页面当前地址重新执行 `adb connect`。如果设备 ID 变了，更新 `$device`，然后重新设置 `adb reverse`。 |
| App 可以打开但无法登录或收消息 | 先在电脑上访问 `/healthz`，再用 `adb -s $device reverse --list` 核对转发端口。确认构建时设置了 `IM_API_BASE_URL`。`10.0.2.2` 是项目在 Android 模拟器上使用的默认主机地址。 |
| 覆盖安装报 `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | 检查 APK 与已安装版本的签名是否一致。用相同签名重新构建可继续覆盖安装。卸载旧版会清除本地应用数据。 |
