#!/usr/bin/env bash
# macOS local builds. Set IM_IOS_SIMULATOR_UDID to additionally launch on a simulator.
set -euo pipefail
cd "$(dirname "$0")"
[[ "$(uname -s)" == Darwin ]] || { echo 'iOS verification requires macOS and Xcode.' >&2; exit 2; }
case "${1:-}" in ''|--signed) ;; *) echo 'Usage: bash verify-ios.sh [--signed]' >&2; exit 2;; esac

check_app() {
  local app="$1"
  /usr/bin/plutil -lint "$app/Info.plist"
  [[ -x "$app/Runner" ]]
  if [[ -z "$(find "$app/Frameworks" -type f -iname '*openmls*' -print -quit)" ]]; then
    echo 'OpenMLS native library missing from the iOS app.' >&2
    return 1
  fi
}
xcodebuild -version
flutter pub get --enforce-lockfile
flutter build ios --debug --simulator --no-pub
sim_app=build/ios/iphonesimulator/Runner.app
check_app "$sim_app"
if [[ -n "${IM_IOS_SIMULATOR_UDID:-}" ]]; then
  xcrun simctl bootstatus "$IM_IOS_SIMULATOR_UDID" -b
  xcrun simctl install "$IM_IOS_SIMULATOR_UDID" "$sim_app"
  bundle="$(plutil -extract CFBundleIdentifier raw -o - "$sim_app/Info.plist")"
  xcrun simctl launch "$IM_IOS_SIMULATOR_UDID" "$bundle"
fi
flutter build ios --release --no-codesign --no-pub
check_app build/ios/iphoneos/Runner.app
if [[ "${1:-}" == --signed ]]; then
  : "${IM_IOS_EXPORT_OPTIONS:?Set an external App Store ExportOptions.plist path}"
  plutil -lint "$IM_IOS_EXPORT_OPTIONS"
  destination="$(plutil -extract destination raw -o - "$IM_IOS_EXPORT_OPTIONS" 2>/dev/null || true)"
  [[ -z "$destination" || "$destination" == export ]] || { echo 'Verification requires a local IPA export.' >&2; exit 2; }
  flutter build ipa --release --no-pub --export-options-plist="$IM_IOS_EXPORT_OPTIONS"
  archive=build/ios/archive/Runner.xcarchive/Products/Applications/Runner.app
  check_app "$archive"
  temp="$(mktemp -d)"
  trap 'rm -rf "$temp"' EXIT
  shopt -s nullglob
  ipas=(build/ios/ipa/*.ipa)
  [[ "${#ipas[@]}" -eq 1 ]] || { echo 'Expected a single exported IPA.' >&2; exit 1; }
  ditto -x -k "${ipas[0]}" "$temp"
  apps=("$temp"/Payload/*.app)
  [[ "${#apps[@]}" -eq 1 ]]
  check_app "${apps[0]}"
  codesign --verify --deep --strict "${apps[0]}"
  codesign -d --entitlements "$temp/entitlements.plist" "${apps[0]}"
  [[ "$(plutil -extract aps-environment raw -o - "$temp/entitlements.plist")" == production ]]
  debug="$(plutil -extract get-task-allow raw -o - "$temp/entitlements.plist" 2>/dev/null || true)"
  [[ "$debug" != true ]]
fi
