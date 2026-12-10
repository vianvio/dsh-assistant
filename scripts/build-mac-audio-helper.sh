#!/usr/bin/env bash
# 构建 dsh-assistant 内置的 Mac 本机耳朵原生采集器（macOS 13+，arm64 + x86_64 通用二进制 .app 壳）。
#
# 独立 .app 壳确保独立的 Bundle ID 与 NSMicrophoneUsageDescription / NSAudioCaptureUsageDescription，
# 绝不干扰 dsh-assistant-a1.app 的蓝牙 TCC 签名，且 LSUIElement=true 不占 Dock。
#
# 用法：
#   bash scripts/build-mac-audio-helper.sh
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/.." && pwd)"
SRC="$ROOT/native-mac-audio/Sources"
APP="$ROOT/runtime/bin/darwin/dsh-assistant-mac-audio.app"
BIN="$APP/Contents/MacOS/dsh-assistant-mac-audio"
VERSION="$(node -p "require('$ROOT/package.json').version" 2>/dev/null || echo 0.5.0)"

command -v swiftc >/dev/null 2>&1 || {
  echo "[build-mac-audio-helper] 需要 Xcode 命令行工具（swiftc）。安装：xcode-select --install" >&2
  exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

STAGE="$WORK/dsh-assistant-mac-audio.app"
STAGE_BIN="$STAGE/Contents/MacOS/dsh-assistant-mac-audio"
mkdir -p "$(dirname "$STAGE_BIN")"
cp "$ROOT/native-mac-audio/Info.plist" "$STAGE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VERSION" "$STAGE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$STAGE/Contents/Info.plist"

SOURCES=()
for file in "$SRC"/*.swift; do
  [[ "$(basename "$file")" == "main.swift" ]] && continue
  SOURCES+=("$file")
done
SOURCES+=("$SRC/main.swift")

FRAMEWORKS=(-framework Foundation -framework AppKit -framework AVFoundation -framework AudioToolbox -framework CoreAudio -framework IOKit)

echo "[build-mac-audio-helper] arm64 切片（macOS 13+）..."
swiftc -O -swift-version 5 -target arm64-apple-macosx13.0 "${SOURCES[@]}" "${FRAMEWORKS[@]}" -o "$WORK/mac-audio-arm64"
echo "[build-mac-audio-helper] x86_64 切片（macOS 13+）..."
swiftc -O -swift-version 5 -target x86_64-apple-macosx13.0 "${SOURCES[@]}" "${FRAMEWORKS[@]}" -o "$WORK/mac-audio-x86_64"

lipo -create "$WORK/mac-audio-arm64" "$WORK/mac-audio-x86_64" -output "$STAGE_BIN"
chmod 0755 "$STAGE_BIN"
lipo "$STAGE_BIN" -verify_arch arm64 x86_64
plutil -lint "$STAGE/Contents/Info.plist" >/dev/null
codesign --force --deep --sign - --timestamp=none "$STAGE"
codesign --verify --deep --strict "$STAGE"

mkdir -p "$(dirname "$APP")"
rm -rf "$APP"
mv "$STAGE" "$APP"

echo "[build-mac-audio-helper] 完成：$APP"
