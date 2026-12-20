#!/usr/bin/env bash
# Assess the exact image and bundled binaries users receive, without launching them.
set -euo pipefail

dmg=${1:?Usage: verify-macos-dmg.sh <WorldBase.dmg> [signed|unsigned]}
mode=${2:-signed}
case "$mode" in
  signed) : "${APPLE_TEAM_ID:?Missing APPLE_TEAM_ID}" ;;
  unsigned) ;;
  *) echo "Unknown macOS packaging mode: $mode" >&2; exit 1 ;;
esac
hdiutil verify "$dmg"
if [[ $mode == signed ]]; then
  codesign --verify --strict --verbose=2 "$dmg"
  spctl --assess --type open --context context:primary-signature --verbose=2 "$dmg"
fi

mount_dir=$(mktemp -d "${TMPDIR:-/tmp}/worldbase-dmg.XXXXXX")
mounted=false
cleanup() {
  if [[ $mounted == true ]]; then
    hdiutil detach "$mount_dir"
  fi
  if [[ -d "$mount_dir" ]]; then rmdir "$mount_dir"; fi
}
trap cleanup EXIT
hdiutil attach -readonly -nobrowse -mountpoint "$mount_dir" "$dmg"
mounted=true
app="$mount_dir/WorldBase.app"
harness="$app/Contents/Resources/harness/worldbase-app-server"
test -x "$app/Contents/MacOS/WorldBase"
test -x "$harness"
file "$harness" | grep 'arm64'
if [[ $mode == unsigned ]]; then exit 0; fi

codesign --verify --deep --strict --verbose=2 "$app"
codesign --verify --strict --verbose=2 "$harness"
for target in "$app" "$harness"; do
  signature=$(codesign --display --verbose=2 "$target" 2>&1)
  if ! grep -q '^Authority=Developer ID Application:' <<< "$signature" ||
     ! grep -Fxq "TeamIdentifier=$APPLE_TEAM_ID" <<< "$signature"; then
    echo "::error::$target must be signed with a Developer ID Application certificate from APPLE_TEAM_ID"
    exit 1
  fi
done
spctl --assess --type execute --verbose=2 "$app"
