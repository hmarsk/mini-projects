# AntiEntropyCanvas

基于**开放业务反熵增通用架构范式**（正交双循环 + 星型单一总线 `G` + 复杂度守恒 + 真值洁癖 + 人在环路最高杠杆）设计的多 CLI 协作与无限画布编排系统（已完成 Phase 1~3 + 第一性原理极简 `Autopilot` + Kinetic RSI 可视化）。

> 🚀 **[在线演示站 (Live Demo)](https://anti-entropy-canvas.onrender.com/)** · 📖 **[快速使用指南](./docs/USAGE.md)** · 📐 **[完整架构设计](./docs/ARCHITECTURE.md)** · 🤖 **[AGENTS.md](./AGENTS.md)** · 📝 **[更新日志 (v1.2.0)](./CHANGELOG.md)**

![AntiEntropyCanvas 极简 macOS 主界面](./docs/images/canvas-minimal.png)

## 核心特性

- **星型单一总线 `G`（Single-Writer + SQLite WAL）**：所有节点、边、执行实例、Artifact 契约、`G-1` 策略提案、人工裁决（`G-2`）、去噪验真（`G-3`）与分层记忆（`G-4`）统一落盘，无限画布仅作为空间投影视图。
- **结构化 Artifact 流转（禁止裸日志互传）**：节点间连线仅传递 `<= 1k tokens` 的标准化 `Artifact Envelope`，原始输出保存在独立的 Ring Buffer + Append-Only 日志文件，彻底消除上下文熵增与输出背压。
- **声明式多 CLI 插件注册表（`cli-providers.json`）**：默认内置 `AGY CLI`、`Codex CLI`、`Claude Code`、`OpenCode`、`Aider`、`Shell / Test Runner`，支持在 `data/cli-providers.json` 中零代码接入任意其他 CLI；Git 仓库节点默认开启独立 **Git Worktree + 端口段（`AEC_PORT_OFFSET`）隔离**。
- **可靠状态机 + 串行合入队列**：支持租约心跳、Daemon 崩溃孤儿进程树回收、取消竞态保护；并行分支通过**串行 Merge Queue + 合入后组合复验**合入主干，冲突或复验失败自动安全回滚。
- **全外循环自进化闭环（`M1 -> M2 -> M3 -> M4 -> G-4`）**：
  - **`M1` 旁路参谋引擎**：只读成熟窗真值（`Loss Mask = 0`），自动归因高冲突并发、隔离缺失、高反差 CLI 错题/优等生与 MDL 零命中冗余规则，按指纹限流提交 `G-1` 提案。
  - **`M2` 人在环路网关**：集中审批 `G-1` 提案与运行态边界裁决，驳回理由一键 Pin 入 `G-4`。
  - **`M3` 去噪验证器与护栏自动回滚**：对已生效开关变更执行触发切片去噪验真——样本不足静默观测防误判，未触碰护栏坚决固化留存复利（🟢），一旦命中冲突率/通过率硬护栏自动回滚开关至上一稳定版本（🔴）并在 `M2` 告警，内循环零中断。
  - **`M4` 自认知定长蒸馏底座**：汇总成熟窗、`M1/M2` 裁决与 `G-3` 固化/回滚结论，原子刷新定长 `Distilled` 经验层（永不覆盖 `Pinned` 硬约束），并原子导出 `.canvas-memory.md` 快照。
- **反熵增无限画布**：三层语义缩放（远景健康灯 / 中景 Artifact / 近景终端）、LRU 4 终端实例池、以及可逆成果胶囊坍缩（保留跨子图锚点）。

## 快速启动

要求：Node.js `>= 22.5`（推荐 `v24+`，内置 `node:sqlite`，零第三方依赖）。

```bash
cd AntiEntropyCanvas
npm start
# 打开浏览器访问 http://127.0.0.1:4310
```

## 运行端到端验证测试

```bash
npm test
```

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源（Copyright 2026 hmarsk），欢迎自由使用、修改、二次开发与分享交流。

