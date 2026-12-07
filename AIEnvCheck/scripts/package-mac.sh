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

# 3. Write standalone launcher executable (reuses existing instance if port 8790 is active)
cat << 'EOF' > "$APP_DIR/Contents/MacOS/AIEnvCheck"
#!/usr/bin/env bash
set -euo pipefail

PORT="${PORT:-8790}"
URL="http://127.0.0.1:${PORT}"
APP_CONTENTS="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="${APP_CONTENTS}/Resources/runtime/node"
SERVER_JS="${APP_CONTENTS}/Resources/app/src/server.mjs"

# If already running, just open browser tab
if curl -fsS --max-time 1 "${URL}/" >/dev/null 2>&1; then
  open "${URL}"
  exit 0
fi

# Start bundled Node dashboard in background and wait until ready
LOG_FILE="/tmp/aienvcheck.log"
nohup "${NODE_BIN}" "${SERVER_JS}" >"${LOG_FILE}" 2>&1 </dev/null &

for _ in $(seq 1 25); do
  if curl -fsS --max-time 1 "${URL}/" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

open "${URL}"
EOF

chmod +x "$APP_DIR/Contents/MacOS/AIEnvCheck"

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
