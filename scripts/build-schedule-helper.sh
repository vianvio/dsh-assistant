#!/usr/bin/env bash
# 构建 dsh-assistant 内置的 Mac 本机日历与提醒事项原生同步 Helper（macOS 13+，arm64 + x86_64 通用二进制 .app 壳）。
#
# 独立 .app 壳确保独立的 Bundle ID（io.github.dsh-assistant.schedule）与
# NSCalendarsFullAccessUsageDescription / NSRemindersFullAccessUsageDescription，
# 经 LaunchServices（/usr/bin/open -n -W -g -a）拉起后享有独立 macOS TCC 身份，
# 不依赖宿主 App 的 Info.plist，不触发 JXA/osascript 崩溃，且 LSUIElement=true 不占 Dock。
#
# 用法：
#   bash scripts/build-schedule-helper.sh
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/.." && pwd)"
SRC="$ROOT/native-schedule/Sources"
APP="$ROOT/runtime/bin/darwin/dsh-assistant-schedule.app"
BIN="$APP/Contents/MacOS/dsh-assistant-schedule"
VERSION="$(node -p "require('$ROOT/package.json').version" 2>/dev/null || echo 0.5.2)"

command -v swiftc >/dev/null 2>&1 || {
  echo "[build-schedule-helper] 需要 Xcode 命令行工具（swiftc）。安装：xcode-select --install" >&2
  exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

STAGE="$WORK/dsh-assistant-schedule.app"
STAGE_BIN="$STAGE/Contents/MacOS/dsh-assistant-schedule"
mkdir -p "$(dirname "$STAGE_BIN")"
cp "$ROOT/native-schedule/Info.plist" "$STAGE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VERSION" "$STAGE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$STAGE/Contents/Info.plist"

SOURCES=()
for file in "$SRC"/*.swift; do
  [[ "$(basename "$file")" == "main.swift" ]] && continue
  SOURCES+=("$file")
done
SOURCES+=("$SRC/main.swift")

FRAMEWORKS=(-framework Foundation -framework AppKit -framework EventKit)

echo "[build-schedule-helper] arm64 切片（macOS 13+）..."
swiftc -O -swift-version 5 -target arm64-apple-macosx13.0 "${SOURCES[@]}" "${FRAMEWORKS[@]}" -o "$WORK/schedule-arm64"
echo "[build-schedule-helper] x86_64 切片（macOS 13+）..."
swiftc -O -swift-version 5 -target x86_64-apple-macosx13.0 "${SOURCES[@]}" "${FRAMEWORKS[@]}" -o "$WORK/schedule-x86_64"

lipo -create "$WORK/schedule-arm64" "$WORK/schedule-x86_64" -output "$STAGE_BIN"
chmod 0755 "$STAGE_BIN"
lipo "$STAGE_BIN" -verify_arch arm64 x86_64
plutil -lint "$STAGE/Contents/Info.plist" >/dev/null
codesign --force --deep --sign - --timestamp=none "$STAGE"
codesign --verify --deep --strict "$STAGE"

mkdir -p "$(dirname "$APP")"
if [[ -d "$APP" ]]; then
  mv "$APP" "$WORK/old-schedule.app"
fi
mv "$STAGE" "$APP"

# 预热一次 --probe（零 TCC 触发），避免首次执行 Gatekeeper 冷扫描导致超时
"$BIN" --probe >/dev/null 2>&1 || true

echo "[build-schedule-helper] 完成：$APP"
