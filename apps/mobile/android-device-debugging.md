# Android 真机运行与打包

以下命令使用 PowerShell，从仓库根目录开始。手机通过 USB 或无线 ADB 连接，`$device` 填 `adb devices -l` 第一列的设备 ID。

## 开发运行

先在另一个终端从仓库根目录运行 `npm --prefix backend run dev`。

```powershell
adb devices -l
$device = (Read-Host '粘贴上方状态为 device 的目标设备 ID（第一列）').Trim()
if (-not $device) { throw '请先选择已连接的设备。' }
adb -s $device reverse tcp:8080 tcp:8080

Set-Location apps/mobile
flutter pub get
flutter run --debug -d $device --dart-define=IM_API_BASE_URL=http://127.0.0.1:8080 --dart-define=IM_DEV_FIXTURES=true
```

## 打包 APK

打包只需进入含 `pubspec.yaml` 的移动端目录，可以在连接手机之前完成。先执行目录检查，再从 Debug、Profile 和 Release 三条命令中选择一条。

```powershell
if (Test-Path .\apps\mobile\pubspec.yaml) { Set-Location .\apps\mobile }

# Debug
flutter build apk --debug --dart-define=IM_API_BASE_URL=http://127.0.0.1:8080 --dart-define=IM_DEV_FIXTURES=true

# Profile
flutter build apk --profile --dart-define=IM_API_BASE_URL=http://127.0.0.1:8080 --dart-define=IM_DEV_FIXTURES=true

# Release（将地址换成可用的 HTTPS 后端）
flutter build apk --release --dart-define=IM_API_BASE_URL=https://im.example.com
```

## 安装已有 APK

从仓库根目录或 `apps/mobile` 打开 PowerShell，执行下面这组命令。每个新终端都需要重新选择设备。安装 Profile 或 Release 包时，把文件名换成 `app-profile.apk` 或 `app-release.apk`。

```powershell
if (Test-Path .\apps\mobile\pubspec.yaml) { Set-Location .\apps\mobile }
adb devices -l
$device = (Read-Host '粘贴上方状态为 device 的目标设备 ID（第一列）').Trim()
if (-not $device) { throw '请先选择已连接的设备。' }
adb -s "$device" install -r .\build\app\outputs\flutter-apk\app-debug.apk
```

看到 `Success` 后，可在同一终端启动应用。使用地址 `http://127.0.0.1:8080` 连接电脑上的联调后端时，先运行 `adb -s "$device" reverse tcp:8080 tcp:8080`。

```powershell
adb -s $device shell am start -n com.blackholeim.black_hole_im/.MainActivity
```
