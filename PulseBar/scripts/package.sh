#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

echo "==> Building PulseBar Release binary (arm64 + x86_64)..."
swift build -c release --arch arm64 --arch x86_64

BIN_PATH="$(swift build -c release --arch arm64 --arch x86_64 --show-bin-path)"
APP_DIR="build/PulseBar.app"

rm -rf build
mkdir -p "$APP_DIR/Contents/MacOS"
cp "$BIN_PATH/PulseBar" "$APP_DIR/Contents/MacOS/PulseBar"
chmod +x "$APP_DIR/Contents/MacOS/PulseBar"
cp Info.plist "$APP_DIR/Contents/Info.plist"
printf "APPL????" > "$APP_DIR/Contents/PkgInfo"

codesign --force --deep --sign - "$APP_DIR"
codesign --verify --verbose "$APP_DIR"

ditto -c -k --sequesterRsrc --keepParent "$APP_DIR" build/PulseBar.app.zip
echo "==> Done: $(pwd)/build/PulseBar.app (and PulseBar.app.zip)"
ls -lh build/PulseBar.app.zip
