#!/bin/sh
# Invoked inside the existing sandbox. Never update a host Flutter checkout
# or take the lock used by an interactive IDE's SDK upgrade.
set -eu
dart="$WORLDBASE_DART"
base="$TMPDIR/dart-tools"
case "$0" in
    */flutter)
        source_sdk="$FLUTTER_ROOT"
        view=$(mktemp -d "$TMPDIR/flutter-sdk.XXXXXXXX")
        mkdir -p "$view/bin/cache"
        for item in packages dev examples version bin/internal; do
            if [ -e "$source_sdk/$item" ]; then ln -s "$source_sdk/$item" "$view/$item"; fi
        done
        for file in "$source_sdk"/bin/cache/*; do
            case "$file" in
                */lockfile) ;;
                *.json|*.stamp|*.realm) cp "$file" "$view/bin/cache/" ;;
                *) ln -s "$file" "$view/bin/cache/" ;;
            esac
        done
        ln -s "$base/flutter" "$view/bin/flutter"
        ln -s "$dart" "$view/bin/dart"
        FLUTTER_ROOT="$view" "$dart" --packages="$view/packages/flutter_tools/.dart_tool/package_config.json" \
            "$view/bin/cache/flutter_tools.snapshot" --no-version-check --suppress-analytics "$@"
        ;;
    *)
        if [ "$#" = 0 ] || [ "$1" != pub ]; then exec "$dart" "$@"; fi
        view=""
        "$dart" "$@"
        ;;
esac
# Pub persists absolute URIs, including for read-only packages. Only touch
# metadata generated against this invocation's private view.
if [ -f .dart_tool/package_config.json ]; then
    "$dart" --disable-dart-dev "$base/paths.dart" "$view"
fi
