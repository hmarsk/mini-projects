#!/usr/bin/env bash
cd "$(dirname "$0")" || exit 1
echo "正在启动 AIEnvCheck 体检仪 (http://127.0.0.1:8790)..."
(sleep 1 && open "http://127.0.0.1:8790") &
node src/server.mjs
