# mini-projects

个人零散小项目与提效工具集合，每个子目录对应一个独立小项目。

## 项目列表

| 项目 | 平台 / 技术栈 | 简介 |
| :--- | :--- | :--- |
| [PulseBar](./PulseBar) | macOS 13+ (Swift / SwiftUI) | 顶部菜单栏常驻监控小工具：监控本机软件/进程/端口存活，以及网页关键字校验与内容变化提醒 |
| [GroupIcon](./GroupIcon) | macOS 13+ (Swift / SwiftUI) | 顶部菜单栏群聊头像生成插件：群名核心词智能提炼排版 + 可选 OpenAI/Gemini AI 底图叠加，支持拖拽/复制导出 |
| [TicketPulse](./TicketPulse) | Web / Cloudflare Workers | 毫秒级网络授时抢票卡点辅助器：支持桌面/手机画中画置顶悬浮窗与最后 5 秒音频节拍器 |
| [ESPBridge](./ESPBridge) | Node.js / Cloudflare Workers | 不改 ESP32 固件的内网穿透桥接器：通过同局域网电脑代理将 ESP32 网页安全映射到公网访问（含口令锁与局域网扫描） |
| [FeiYiFood](./FeiYiFood) | Web H5 / Cloudflare Workers | 中餐申遗 82 项国家级非遗美食打卡图鉴与国风竖版战绩海报分享工具（纯数据/逻辑层解耦，便于后续迁入小程序） |
| [AIEnvCheck](./AIEnvCheck) | Node.js CLI + Web Dashboard | Google AI / OpenAI Codex / Anthropic Claude 账号与网络环境体检仪（出口 IP 纯净度、6 端点连通实测、代理与 CLI 体检） |
| [AntiEntropyCanvas](./AntiEntropyCanvas) | Node.js (ESM + `node:sqlite`) + Web Canvas | 基于反熵增架构范式的多 CLI 协作与无限画布编排系统（星型总线 `G`、Worktree 隔离、串行合入复验、`M1` 旁路参谋与 `M4` 自动定长蒸馏，含 [完整架构设计](./AntiEntropyCanvas/docs/ARCHITECTURE.md)） |
