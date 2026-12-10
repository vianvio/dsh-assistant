#!/usr/bin/env bash
# 构建 dsh-assistant 内置的钉钉 A1 BLE 原生采集器（macOS 13+，arm64 + x86_64 通用二进制 .app 壳）。
#
# 独立 .app 壳确保稳定的 Bundle ID 与 NSBluetoothAlwaysUsageDescription，
# 用于承载 macOS 蓝牙 TCC 权限，且 LSUIElement=true 不占 Dock。
#
# 用法：
#   bash scripts/build-a1-helper.sh
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/.." && pwd)"
SRC="$ROOT/native-a1/Sources"
APP="$ROOT/runtime/bin/darwin/dsh-assistant-a1.app"
BIN="$APP/Contents/MacOS/dsh-assistant-a1"
VERSION="$(node -p "require('$ROOT/package.json').version" 2>/dev/null || echo 0.5.0)"

command -v swiftc >/dev/null 2>&1 || {
  echo "[build-a1-helper] 需要 Xcode 命令行工具（swiftc）。安装：xcode-select --install" >&2
  exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

STAGE="$WORK/dsh-assistant-a1.app"
STAGE_BIN="$STAGE/Contents/MacOS/dsh-assistant-a1"
mkdir -p "$(dirname "$STAGE_BIN")"
cp "$ROOT/native-a1/Info.plist" "$STAGE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VERSION" "$STAGE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$STAGE/Contents/Info.plist"

SOURCES=()
for file in "$SRC"/*.swift; do
  [[ "$(basename "$file")" == "main.swift" ]] && continue
  SOURCES+=("$file")
done
SOURCES+=("$SRC/main.swift")

FRAMEWORKS=(-framework Foundation -framework CoreBluetooth -framework AudioToolbox)

echo "[build-a1-helper] arm64 切片（macOS 13+）..."
swiftc -O -swift-version 5 -target arm64-apple-macosx13.0 "${SOURCES[@]}" "${FRAMEWORKS[@]}" -o "$WORK/a1-arm64"
echo "[build-a1-helper] x86_64 切片（macOS 13+）..."
swiftc -O -swift-version 5 -target x86_64-apple-macosx13.0 "${SOURCES[@]}" "${FRAMEWORKS[@]}" -o "$WORK/a1-x86_64"

lipo -create "$WORK/a1-arm64" "$WORK/a1-x86_64" -output "$STAGE_BIN"
chmod 0755 "$STAGE_BIN"
lipo "$STAGE_BIN" -verify_arch arm64 x86_64
plutil -lint "$STAGE/Contents/Info.plist" >/dev/null
codesign --force --deep --sign - --timestamp=none "$STAGE"
codesign --verify --deep --strict "$STAGE"

mkdir -p "$(dirname "$APP")"
if [[ -d "$APP" ]]; then
  mv "$APP" "$WORK/old-a1.app"
fi
mv "$STAGE" "$APP"

echo "[build-a1-helper] 完成：$APP"
