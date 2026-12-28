#!/usr/bin/env bash
# Inspect the installed executable. A dSYM or static library can still contain
# all three Rust functions even if archive-time stripping broke Dart lookup.
set -euo pipefail

archive=${1:-apps/mobile/build/ios/archive/Runner.xcarchive}
app="$archive/Products/Applications/Runner.app"
binary="$app/Runner"
if [[ ! -f "$binary" || ! -f "$app/Info.plist" ]]; then
  echo "Usage: bash scripts/verify-ios-archive.sh [Runner.xcarchive]" >&2
  exit 1
fi
platform=$(plutil -extract CFBundleSupportedPlatforms.0 raw "$app/Info.plist")
if [[ "$platform" != iPhoneOS ]]; then
  echo "Expected an iPhoneOS archive, found $platform" >&2
  exit 1
fi

exports=$(xcrun dyld_info -arch arm64 -exports "$binary" | awk '{print $NF}')
for entry in worldbase_start worldbase_stop worldbase_get_auth_token; do
  if ! grep -Fxq "_$entry" <<< "$exports"; then
    echo "Missing iOS dynamic export: $entry" >&2
    exit 1
  fi
done
version=$(plutil -extract CFBundleShortVersionString raw "$app/Info.plist")
build=$(plutil -extract CFBundleVersion raw "$app/Info.plist")
echo "WorldBase iOS $version+$build: all three arm64 Dart FFI exports verified."
