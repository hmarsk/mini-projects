# AGENTS.md — AntiEntropyCanvas AI 开发与协作指南

本文件面向接入本项目的 AI Agent（AGY、Codex、Claude Code、Cursor、OpenCode 等）。在阅读源码或修改任何文件前，请先阅读此指南。

## 1. 快速命令（零第三方依赖）

要求 Node.js `>= 22.5`（内置 `node:sqlite`，**无需 `npm install`**）：

```bash
npm start                 # 启动本地 Daemon 与无限画布 (http://127.0.0.1:4310)
npm test                  # 运行全部集成测试（零外网依赖）
npm run check:providers   # 校验 cli-providers.json 与 data/cli-providers.json 格式与探测状态
```

## 2. 项目模块地图

```text
AntiEntropyCanvas/
├── cli-providers.json          # 声明式 CLI 注册表（支持 data/cli-providers.json 本地覆盖）
├── cli-providers.schema.json   # CLI 注册表标准 JSON Schema
├── src/
│   ├── bus.mjs                 # 星型唯一真相源总线 G (SQLite WAL):
│   │                           #   Nodes/Edges/Capsules -> Runs -> Artifacts -> G-2 Decisions
│   │                           #   -> G-4 Memory -> G-1 Proposals -> Telemetry -> G-3 Verifications
│   ├── adapters.mjs            # CLI 注册表加载/校验、本机探测、结构化上下文组装、防注入 Spawn
│   ├── executor.mjs            # 内循环执行状态机、租约/孤儿回收、Worktree 隔离、Ring Buffer 日志
│   ├── merge-queue.mjs         # 串行合入队列、主干脏工作区保护、合入后组合复验与失败回滚
│   ├── advisor-m1.mjs          # 外循环 M1: 旁路参谋引擎（只读成熟窗，按指纹限流提 G-1 提案）
│   ├── verifier-m3.mjs         # 外循环 M3: 去噪验证器（千分位硬护栏 + CAS 事务自动回滚）
│   ├── distiller-m4.mjs        # 外循环 M4: 分层定长记忆蒸馏 + .canvas-memory.md 原子导出
│   ├── autopilot.mjs           # 第一性原理全自动编排（/api/launch、自动合入、DAG 接力、静默 RSI）
│   ├── workspace-pool.mjs      # 本地多画布、会话与 SSE 生命周期
│   ├── blueprints.mjs          # 工作流模板保存与套用
│   ├── arena.mjs               # 竞速评分与证据汇总
│   ├── complexity.mjs          # Git 复杂度与依赖变更统计
│   ├── planner.mjs             # 工作流规划
│   ├── security.mjs            # 认证与路径限制
│   ├── notifier.mjs            # Webhook 通知
│   ├── report.mjs              # 运行报告
│   ├── demo-scenarios.mjs      # 演示场景
│   └── server.mjs              # 本地 HTTP/SSE Daemon（含 GET /api/schema 自描述接口）
├── public/                     # 零构建原生 macOS HIG 无限画布（index.html / styles.css / app.js）
└── test/canvas.test.mjs        # 全链路端到端集成测试
```

## 3. 不可违背的架构铁律（改代码前必读）

1. **星型总线 `G` 零耦合**：`M1 / M3 / M4` 彼此禁止直接 import 或互相调用，100% 通过 `StrategyBusG` 读写状态。
2. **禁止节点间传递裸终端日志**：跨节点上下文只能走 `Artifact Envelope`（摘要硬上限 `<= 3200` 字符），原始输出保存在独立日志与内存 Ring Buffer。
3. **严禁 AI CLI 使用 `shell: true`**：所有外部 AI CLI 必须通过 `buildDirectCliSpec` 以参数数组直传启动（Windows `.ps1` 走 `powershell -File`），防止上游产物引发命令注入。
4. **合入前必须保护用户未提交代码**：`SerialMergeQueue` 必须检查主仓库工作区干净后才允许 merge，组合复验失败时回滚至 `preMergeSha`，并严格按 `run_id`（而非 `latest_artifact_id`）认证 Artifact。
5. **真值洁癖（`Loss Mask = 0`）**：`M1 / M3 / M4` 仅消费成熟终态样本（`Settled / Failed / Conflict`），绝不统计 `Running / Cancelled / ReadyToMerge` 等未验真状态；`M3` 阈值比较使用整数千分位防浮点误差，且在 `BEGIN IMMEDIATE` 事务内执行 CAS 复查。
6. **分层记忆守恒**：`G-4` 的 `Pinned` 硬约束永不自动压缩或淘汰；`Distilled` 层严格遵守 `MAX_DISTILLED_MEMORY_CHARS` 定长预算并在事务内原子替换。

## 4. 常见 AI 协作任务

- **帮用户接入新的 CLI 引擎**：
  1. 先运行 `<cli> --help` 确认其非交互单次执行参数；
  2. 参照 `cli-providers.schema.json` 写入 `data/cli-providers.json`（推荐，不污染 Git）；
  3. 运行 `npm run check:providers` 验证格式与本机可执行探测通过。
- **通过 HTTP 操控编排台**：
  - 访问 `GET http://127.0.0.1:4310/api/schema` 获取全部自描述 API 契约与参数说明；
  - 本机画布见 `/api/boards`，用 `X-Workspace-Id` 或 `?board=` 选择。模板、需求、假设分别见 `/api/blueprints`、`/api/requirements`、`/api/assumptions`。
  - 连线上下文见 `GET /api/edges/:id/context`。竞速择优走 `POST /api/arena/:arenaId/select`，普通合入走 `POST /api/runs/:runId/merge`。预算与污染须分别确认后才可传 `ignore_budget` 和 `ignore_taint`。
  - 一句话触发自动编排：`POST /api/launch`（`{ "goal": "...", "cwd": "...", "cli": "auto" }`）。
- **修改代码后的验收标准**：
  - 必须运行 `npm test` 且全部测试绿色通过。
