#!/bin/bash
# WorldBaseRust.podspec builds the correct native archive in the Xcode build.
# Prefer an already booted iPhone. IOS_SIMULATOR_UDID selects a specific one.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$PATH:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin"

echo "==> [1/2] 准备模拟器"
SIM_UDID="${IOS_SIMULATOR_UDID:-}"
if [ -z "$SIM_UDID" ]; then
  SIM_UDID="$(xcrun simctl list devices available --json | python3 -c '
import json, sys
phones = [
    device for devices in json.load(sys.stdin)["devices"].values()
    for device in devices
    if "iPhone" in device.get("deviceTypeIdentifier", device["name"])
]
phones.sort(key=lambda device: device["state"] != "Booted")
print(phones[0]["udid"] if phones else "")
')"
fi
if [ -z "$SIM_UDID" ]; then
  echo "未找到 iOS 模拟器。请先下载运行时: xcodebuild -downloadPlatform iOS" >&2
  exit 1
fi
xcrun simctl bootstatus "$SIM_UDID" -b > /dev/null
open -a Simulator
echo "    模拟器: $SIM_UDID"

echo "==> [2/2] 构建 Rust Harness 并启动 iOS"
cd "$ROOT/apps/mobile"
exec flutter run -d "$SIM_UDID"
