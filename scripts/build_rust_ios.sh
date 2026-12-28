#!/bin/bash
# iOS 构建期编译 Rust harness 静态库（由 WorldBaseRust.podspec 的 script_phase 调用）。
# 输入：Xcode 环境变量 PLATFORM_NAME / ARCHS / CONFIGURATION / BUILT_PRODUCTS_DIR
# 输出：$BUILT_PRODUCTS_DIR/libworldbase_mobile_ffi.a

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MANIFEST="$SCRIPT_DIR/../harness-rs/Cargo.toml"
HARNESS_DIR="$SCRIPT_DIR/../harness-rs"

# Xcode 的 PATH 通常不包含 ~/.cargo/bin；直接解析当前 rustup 工具链。
RUSTUP_BIN="$(command -v rustup 2>/dev/null || true)"
if [ -z "$RUSTUP_BIN" ]; then
  for candidate in "${CARGO_HOME:-$HOME/.cargo}/bin/rustup" /opt/homebrew/bin/rustup /usr/local/bin/rustup; do
    if [ -x "$candidate" ]; then
      RUSTUP_BIN="$candidate"
      break
    fi
  done
fi

if [ -n "${CARGO:-}" ]; then
  CARGO_BIN="$CARGO"
elif [ -n "$RUSTUP_BIN" ] && CARGO_BIN="$("$RUSTUP_BIN" which cargo 2>/dev/null)"; then
  :
elif CARGO_BIN="$(command -v cargo 2>/dev/null)"; then
  :
else
  echo "error: cargo not found; install the iOS Rust target with rustup" >&2
  exit 1
fi

RUSTC_BIN="${RUSTC:-}"
if [ -z "$RUSTC_BIN" ] && [ -n "$RUSTUP_BIN" ]; then
  RUSTC_BIN="$("$RUSTUP_BIN" which rustc 2>/dev/null || true)"
fi

PROFILE="debug"
case "${CONFIGURATION:-Debug}" in
  Release* | Profile*) PROFILE="release" ;;
esac

TARGET=""
for ARCH in ${ARCHS:-arm64}; do
  case "$ARCH" in
    arm64)
      if [ "${PLATFORM_NAME:-}" = "iphoneos" ]; then
        TARGET="aarch64-apple-ios"
      else
        TARGET="aarch64-apple-ios-sim"
      fi
      ;;
    x86_64) TARGET="x86_64-apple-ios" ;;
  esac
  [ -n "$TARGET" ] && break
done

if [ -z "$TARGET" ]; then
  echo "warning: unsupported iOS arch, skip rust build" >&2
  exit 0
fi

echo "==> cargo build -p worldbase-mobile-ffi --target $TARGET ($PROFILE)"
BUILD_ARGS=(--manifest-path "$MANIFEST" -p worldbase-mobile-ffi --target "$TARGET" --no-default-features --message-format=json-render-diagnostics)
if [ "$PROFILE" = "release" ]; then
  BUILD_ARGS+=(--release)
fi
# mlua-sys uses static:-bundle for the vendored Lua archive. Cargo links
# it into cdylibs, but the staticlib consumed by Xcode needs it explicitly.
# Use this build's exact archive, never a glob into a stale target directory.
LUA_ARCHIVE="$(
  (
    cd "$HARNESS_DIR"
    if [ -n "$RUSTC_BIN" ]; then export RUSTC="$RUSTC_BIN"; fi
    "$CARGO_BIN" build "${BUILD_ARGS[@]}"
  ) | python3 -c '
import json, pathlib, sys
for line in sys.stdin:
    message = json.loads(line)
    if message.get("reason") != "build-script-executed" or "mlua-sys" not in message["package_id"]:
        continue
    for link in message["linked_libs"]:
        if not link.startswith("static:-bundle=lua"):
            continue
        name = "lib" + link.split("=", 1)[1] + ".a"
        choices = [pathlib.Path(p.split("=", 1)[-1]) / name for p in message["linked_paths"]]
        selected = next((p for p in choices if p.is_file()), None)
        if selected is None:
            sys.exit("missing vendored iOS archive " + name)
        print(selected)
'
)"

TARGET_DIR="${CARGO_TARGET_DIR:-target}"
case "$TARGET_DIR" in
  /*) ;;
  *) TARGET_DIR="$HARNESS_DIR/$TARGET_DIR" ;;
esac
SRC="$TARGET_DIR/$TARGET/$PROFILE/libworldbase_mobile_ffi.a"
OUT_DIR="${RUST_OUT_DIR:-${BUILT_PRODUCTS_DIR:-.}}"
mkdir -p "$OUT_DIR"
if [ -n "$LUA_ARCHIVE" ]; then
  xcrun libtool -static -no_warning_for_no_symbols -o "$OUT_DIR/libworldbase_mobile_ffi.a" "$SRC" "$LUA_ARCHIVE"
else
  cp "$SRC" "$OUT_DIR/libworldbase_mobile_ffi.a"
fi
echo "==> Rust 静态库已复制到 $OUT_DIR/libworldbase_mobile_ffi.a"
