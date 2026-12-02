# Android 真机运行与打包

以下命令使用 PowerShell，从仓库根目录开始。手机通过 USB 或无线 ADB 连接，`$device` 填 `adb devices -l` 第一列的设备 ID。

## 开发运行

先在另一个终端从仓库根目录运行 `npm --prefix backend run dev`。

```powershell
adb devices -l
$device = '替换为目标设备 ID'
adb -s $device reverse tcp:8080 tcp:8080

Set-Location apps/mobile
flutter pub get
flutter run --debug -d $device --dart-define=IM_API_BASE_URL=http://127.0.0.1:8080 --dart-define=IM_DEV_FIXTURES=true
```

## 打包、安装并启动

打包只需进入含 `pubspec.yaml` 的移动端目录，可以在连接手机之前完成。下面的第一行也适用于刚打开的仓库根目录终端。安装时再用 `adb devices -l` 确认目标设备，并按上节设置 `$device` 和端口转发。

```powershell
if (Test-Path .\apps\mobile\pubspec.yaml) { Set-Location .\apps\mobile }

# Debug
flutter build apk --debug --dart-define=IM_API_BASE_URL=http://127.0.0.1:8080 --dart-define=IM_DEV_FIXTURES=true
if ($LASTEXITCODE -eq 0) { adb -s $device install -r build/app/outputs/flutter-apk/app-debug.apk }

# Profile
flutter build apk --profile --dart-define=IM_API_BASE_URL=http://127.0.0.1:8080 --dart-define=IM_DEV_FIXTURES=true
if ($LASTEXITCODE -eq 0) { adb -s $device install -r build/app/outputs/flutter-apk/app-profile.apk }

# Release（将地址换成可用的 HTTPS 后端）
flutter build apk --release --dart-define=IM_API_BASE_URL=https://im.example.com
if ($LASTEXITCODE -eq 0) { adb -s $device install -r build/app/outputs/flutter-apk/app-release.apk }

# 安装成功后启动
adb -s $device shell am start -n com.blackholeim.black_hole_im/.MainActivity
```
