#!/usr/bin/env bash
set -euo pipefail

ARCH="${1:-arm64}" # arm64 (Apple Silicon) or x64 (Intel)
NODE_VERSION="${NODE_VERSION:-v22.14.0}"

cd "$(dirname "$0")/.."

echo "==> Packaging standalone AIEnvCheck.app for macOS ($ARCH) with bundled Node $NODE_VERSION..."

WORK_DIR="build/$ARCH"
APP_DIR="$WORK_DIR/AIEnvCheck.app"
RES_DIR="$APP_DIR/Contents/Resources"

rm -rf "$WORK_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$RES_DIR/runtime" "$RES_DIR/app"

# 1. Copy application files
cp -R src public package.json "$RES_DIR/app/"
cp Info.plist "$APP_DIR/Contents/Info.plist"
printf "APPL????" > "$APP_DIR/Contents/PkgInfo"

# 2. Download official portable Node binary for target macOS architecture
TARBALL="node-${NODE_VERSION}-darwin-${ARCH}.tar.gz"
DOWNLOAD_URL="https://nodejs.org/dist/${NODE_VERSION}/${TARBALL}"
mkdir -p build/cache
if [ ! -f "build/cache/${TARBALL}" ]; then
  curl -fsSL "$DOWNLOAD_URL" -o "build/cache/${TARBALL}"
fi

tar -xzf "build/cache/${TARBALL}" -C "$WORK_DIR" "node-${NODE_VERSION}-darwin-${ARCH}/bin/node"
mv "$WORK_DIR/node-${NODE_VERSION}-darwin-${ARCH}/bin/node" "$RES_DIR/runtime/node"
chmod +x "$RES_DIR/runtime/node"
rm -rf "$WORK_DIR/node-${NODE_VERSION}-darwin-${ARCH}"

# 3. Compile native Mach-O launcher binary (avoids Rosetta 2 prompt on Apple Silicon)
CLANG_ARCH="arm64"
if [ "$ARCH" = "x64" ]; then
  CLANG_ARCH="x86_64"
fi
clang -O2 -arch "$CLANG_ARCH" launcher/main.c -o "$APP_DIR/Contents/MacOS/AIEnvCheck"
chmod +x "$APP_DIR/Contents/MacOS/AIEnvCheck"
file "$APP_DIR/Contents/MacOS/AIEnvCheck"

# 4. Sign on macOS (if available) & archive preserving executable permissions
ZIP_OUT="build/AIEnvCheck-macOS-${ARCH}.app.zip"
rm -f "$ZIP_OUT"
if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$APP_DIR"
  codesign --verify --verbose "$APP_DIR"
  ditto -c -k --sequesterRsrc --keepParent "$APP_DIR" "$ZIP_OUT"
else
  (cd "$WORK_DIR" && zip -qry "../../${ZIP_OUT}" "AIEnvCheck.app")
fi
ls -lh "$ZIP_OUT"
