# AntiEntropyCanvas

基于**开放业务反熵增通用架构范式**（正交双循环 + 星型单一总线 `G` + 复杂度守恒 + 真值洁癖 + 人在环路最高杠杆）设计的多 CLI 协作与无限画布编排系统（已完成 Phase 1 + Phase 2）。

> 完整架构设计与双模型交叉评审记录见：[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)

## 核心特性

- **星型单一总线 `G`（Single-Writer + SQLite WAL）**：所有节点、边、执行实例、Artifact 契约、`G-1` 策略提案、人工裁决（`G-2`）与分层记忆（`G-4`）统一落盘，无限画布仅作为空间投影视图。
- **结构化 Artifact 流转（禁止裸日志互传）**：节点间连线仅传递 `<= 1k tokens` 的标准化 `Artifact Envelope`，原始输出保存在独立的 Ring Buffer + Append-Only 日志文件，彻底消除上下文熵增与输出背压。
- **多 CLI 适配与多维隔离**：内置 `Claude Code`、`Codex CLI`、`Gemini CLI`、`Shell / Test Runner` 适配器；Git 仓库节点默认开启独立 **Git Worktree + 端口段（`AEC_PORT_OFFSET`）隔离**。
- **可靠状态机 + 串行合入队列**：支持租约心跳、Daemon 崩溃孤儿进程树回收、取消竞态保护；并行分支通过**串行 Merge Queue + 合入后组合复验**合入主干，冲突或复验失败自动安全回滚。
- **外循环自进化闭环（Phase 2：`M1` + `M4`）**：
  - **`M1` 旁路参谋引擎**：只读成熟窗真值（`Loss Mask = 0`），自动归因高冲突并发、隔离缺失、高反差 CLI 错题/优等生与 MDL 零命中冗余规则，按指纹限流提交 `G-1` 提案，由用户在 `M2` 一键采纳热更新开关或附理由驳回。
  - **`M4` 自认知定长蒸馏底座**：汇总成熟窗 `Out & R` 与 `M1/M2` 裁决轨迹，自动刷新定长 `Distilled` 经验层（永不覆盖 `Pinned` 硬约束），并同步导出 `.canvas-memory.md` 快照。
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
