# ESPBridge

**不改 ESP32 一行固件**，通过同局域网电脑运行零依赖轻量代理，把 ESP32 的局域网网页安全映射到公网，手机 5G 或任何外网设备都能直接打开控制！

## 架构特点

- **零外部 npm 依赖**：纯 Node.js v20+ 原生 WebSocket / Fetch，无需安装 `cloudflared` 或购买公网服务器。
- **Cloudflare Workers 免费版可用**：云端中继基于 SQLite Durable Objects（`new_sqlite_classes`），永久固定 HTTPS 域名。
- **自带口令安全锁**：支持配置 `BRIDGE_TOKEN`，首次访问需输入口令（或通过带 `?_token=` 的专属链接自动写 Cookie 免密直达），防止外人扫描误触家里设备。
- **局域网一键寻址**：内置 `npm run scan`，忘了 ESP32 IP 也能 5 秒扫出来。

---

## 第一步：部署云端中继（Cloudflare Workers）

推荐在 https://dash.cloudflare.com 直接导入 GitHub 仓库 `hmarsk/mini-projects`：
1. **Project / Worker name**：`esp-bridge`
2. **Root directory（根目录）**：`ESPBridge`
3. **Build command**：留空；**Deploy command**：`npx wrangler deploy`
4. 部署后在 Worker 的 **Settings → Variables and Secrets** 添加一个 Secret：`BRIDGE_TOKEN`（设为你的访问口令，例如 `my-esp-2026`）。

---

## 第二步：在同 Wi-Fi 的电脑上启动桥接

1. 如果忘了 ESP32 的局域网 IP，先一键扫描：
   ```bash
   cd ESPBridge
   npm run scan
   ```
2. 启动桥接客户端（替换为你的 ESP32 IP、Cloudflare 域名和口令）：
   ```bash
   node agent/bridge.mjs --target http://192.168.1.50 --relay https://esp-bridge.<你的子域名>.workers.dev --token my-esp-2026
   ```
3. 终端会直接输出**外网访问地址**与**免输口令直达链接**，用手机 5G 打开即可实时查看和控制你的 ESP32 网页！

## 运行本地单元测试

```bash
cd ESPBridge
npm test
```
