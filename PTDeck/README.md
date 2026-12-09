# PTDeck · 零认证个人找片看板

专为高校 PT（如 `tjupt.org` 北洋园、`byr.pt` 北邮人等 NexusPHP 架构站点）打造的轻量找片看板，**零第三方依赖、无需大站认证**，电脑或绿联 NAS 都能跑，手机/桌面自适应浏览，看中一键推送到 NAS qBittorrent。

## 核心特性
- **双数据源支持（任填一个即可）**：
  - **RSS 订阅模式**（最省心、永不掉登录）：支持添加多条 RSS（如“全站最新”+“仅 Free 免费”），自动合并去重并打上 `Free` 标识。
  - **站点 Cookie 模式**（信息最全）：自动解析做种数、下载数、真实优惠标签（`Free` / `2xFree` / `50%`），并解锁**站内实时搜索**。
- **卡片墙 / 紧凑列表双视图**：自动识别 `4K`、`1080p`、`杜比视界`、`HDR`、`REMUX`、`中字`、`国/粤语`、`合集/全季` 徽章与评分。
- **一键推送到 NAS qBittorrent**：后端代下载 `.torrent` 直接上传给 qB，并实时显示 NAS qB 上下行速率与下载进度。
- **本地隐私保护**：所有 Cookie / Passkey / qB 密码均保存在本地 `data/config.json`（已被 `.gitignore` 忽略），前端接口自动脱敏。

## 快速启动（Windows / macOS / Linux）

```bash
node src/server.mjs
```
打开浏览器访问 `http://127.0.0.1:8795`（同局域网手机访问 `http://<本机IP>:8795`）。

## 绿联 NAS Docker 部署

将本目录上传至 NAS（例如 `/volume1/docker/ptdeck`），执行：

```bash
docker compose up -d --build
```
访问 `http://<NAS_IP>:8795` 即可使用。
