#!/usr/bin/env bash
# Submit only the signed distribution image. Apple also scans the app inside it.
set -euo pipefail

dmg=${1:?Usage: notarize-macos-dmg.sh <signed.dmg>}
: "${APPLE_ID:?Missing APPLE_ID}"
: "${APPLE_APP_SPECIFIC_PASSWORD:?Missing APPLE_APP_SPECIFIC_PASSWORD}"
: "${APPLE_TEAM_ID:?Missing APPLE_TEAM_ID}"
test -s "$dmg" || { echo "::error::Missing or empty $dmg"; exit 1; }

codesign --verify --strict --verbose=2 "$dmg"
signature=$(codesign --display --verbose=2 "$dmg" 2>&1)
if ! grep -q '^Authority=Developer ID Application:' <<< "$signature" ||
   ! grep -Fxq "TeamIdentifier=$APPLE_TEAM_ID" <<< "$signature"; then
  echo "::error::DMG must be signed with a Developer ID Application certificate from APPLE_TEAM_ID"
  exit 1
fi

auth=(--apple-id "$APPLE_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" --team-id "$APPLE_TEAM_ID")
result=0
response=$(xcrun notarytool submit "$dmg" "${auth[@]}" --wait --output-format json) || result=$?
printf '%s\n' "$response"
if [[ $result != 0 ]] || ! jq -e '.status == "Accepted"' <<< "$response" >/dev/null; then
  echo "::error::Apple did not accept the macOS disk image"
  if id=$(jq -er '.id // empty' <<< "$response"); then
    xcrun notarytool log "$id" "${auth[@]}"
  fi
  exit 1
fi

# A newly accepted ticket can take a moment to propagate to Apple's servers.
for delay in 0 10 30; do
  sleep "$delay"
  if xcrun stapler staple "$dmg"; then
    xcrun stapler validate "$dmg"
    exit 0
  fi
done
echo "::error::Could not staple the notarization ticket to $dmg"
exit 1
