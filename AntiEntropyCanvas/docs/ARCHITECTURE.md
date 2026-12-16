# 基于反熵增范式的多 CLI 协作与无限画布架构设计

## 1. 为什么「多 CLI 协作 + 无限画布」极易陷入熵增？

将多个 AI CLI（Claude Code、Codex、Gemini CLI、Shell/Test Runner）放到一张无限画布上协同作业，如果不做底层反熵增约束，通常在 30 分钟内就会演变成失控系统：

| 熵增维度 | 传统做法的失效现象 | 反熵增解法核心 |
| :--- | :--- | :--- |
| **上下文熵增** | 节点间直接传递海量 ANSI 终端日志，Token 爆炸且信噪比极低 | **结构化契约流转**：连线只传 `Artifact Envelope`，原始 PTY 降级为按需挂载的冷观测层 |
| **空间/视觉熵增** | 节点无限堆砌、连线像意大利面、分不清谁在跑/谁阻塞/谁过时 | **空间熵减**：视口增量投影 + 语义缩放 + 可逆胶囊坍缩 + 僵尸 TTL 归档 |
| **并发冲突熵增** | 多 CLI 同改一仓互相覆盖，或各自测试通过但合入主干后崩溃 | **隔离 + 串行合入复验**：Git Worktree/端口隔离 + 串行 Merge Queue + 合入后组合复验 |
| **人工干预熵增** | 人类沦为“人肉剪贴板”和高频点 Allow 机器，规则无法复用 | **高杠杆 HITL + 定长记忆**：只推送边界裁决，所有 `Reject` 理由蒸馏入 `G-4` 规则集 |

---

## 2. 总体架构：正交双循环 + 星型单一总线 `G`

严格遵循**正交双循环（快慢分离）**与**星型单一总线（零耦合）**范式：
- **总线 `G` 是唯一真相源（SSOT）**：无限画布只是 `G` 状态的一个**空间投影视图**，禁止 CLI 之间网状直连，也禁止画布前端直接耦合进程调度。
- **内循环（高频确定性执行）**：专注低延迟画布交互、受控 PTY 执行、Worktree 隔离、结构化产物传递与验证门禁。
- **外循环（低频结构进化）**：4 个零耦合旁路模块围绕 `G` 异步运行，沉淀协同经验、优化路由与开关，不阻塞内循环稳定性。

```mermaid
flowchart TB
  subgraph Inner["内循环：高频确定性执行（快循环）"]
    direction LR
    IN["In: 用户意图 / 任务卡 / 上游 Artifact"] --> K1["Knob A: 任务路由与并发开关"]
    K1 --> K2["Knob B: 隔离沙箱 (Worktree + 端口/Env)"]
    K2 --> K3["Knob C: PTY 托管执行器 (Claude/Codex/Gemini/Shell)"]
    K3 --> K4["Knob D: 串行合入队列 & 组合验收门禁 (Test/Lint/Review)"]
    K4 --> OUT["Out: 结构化 Artifact Envelope + 耗时/Token"]
    K4 --> R["R: 滞后真值 (合入绿灯 / 人工采纳 / 无回归)"]
  end

  subgraph Bus["星型唯一中枢总线 G (Single-Writer Daemon + SQLite WAL)"]
    G0["G-0: 运行态真相表 (Nodes / Edges / Runs / Artifacts)"]
    G1["G-1: 策略提案队列 (限流)"]
    G2["G-2: 人工裁决与边界日志 (Yes/No + 理由)"]
    G3["G-3: 去噪验真与护栏指标"]
    G4["G-4: 分层定长记忆 (Pinned 硬约束 + 蒸馏经验)"]
  end

  subgraph Outer["外循环：低频结构进化（慢循环，零耦合）"]
    M1["M1 旁路参谋引擎: 错题/优等生归因与拓扑优化"]
    M2["M2 人在环路网关: 统一审批/冲突裁决/提案批注"]
    M3["M3 去噪验证器: 切片对比 + 硬护栏回滚"]
    M4["M4 自认知底座: 分层定长蒸馏反哺"]
  end

  UI["无限画布投影层 (视口裁剪 / 语义缩放 / LRU 终端池)"] <-->|"增量订阅 & 意图 RPC"| G0
  Inner <-->|"结构化事件 / 开关读取"| Bus
  G0 & G4 --> M1 --> G1
  G1 & G0 --> M2 --> G2
  G2 & G0 --> M3 --> G3
  G1 & G2 & G3 --> M4 --> G4
```

---

## 3. 核心子系统设计

### 3.1 总线 `G` 数据契约与存储分层（Single-Writer + 冷热分离）

为避免 SQLite WAL 的单写者锁竞争与高频日志拖垮数据库，总线 `G` 采用**单一 Daemon 写队列 + 冷热存储分离**：

- **热结构层（SQLite WAL，带 `schema_version` 契约治理）**：
  - `nodes`：节点类型（`cli` / `gate` / `capsule` / `note`）、空间坐标、所属分组、当前状态机状态。
  - `edges`：有向依赖边、传递的 `artifact_id` 引用、锚点端口（支持坍缩后保持跨子图连接可见）。
  - `runs`：`run_id`（幂等执行实例 ID）、`base_sha`（基线提交）、`worktree_path`、`lease_expires_at`（租约心跳）、`status`、`exit_code`。
  - `artifacts`：**标准化结构化契约（Artifact Envelope）**，严禁塞入原始终端流：
    ```json
    {
      "schema_version": "1.0",
      "artifact_id": "art_9f2a",
      "run_id": "run_042",
      "base_sha": "a1b2c3d",
      "head_sha": "e4f5g6h",
      "summary": "实现 JWT 刷新令牌轮换并补充单测（<= 1k tokens）",
      "changed_files": ["src/auth/token.ts", "test/auth.spec.ts"],
      "assertions": { "typecheck": "pass", "unit_test": "pass", "lint": "pass" },
      "open_risks": ["未覆盖并发刷新竞态"],
      "raw_log_ref": "logs/run_042.pty.log"
    }
    ```
  - `proposals`（`G-1`）：外循环 `M1` 提交的限流策略优化提案（带指纹防重复打扰与反事实证据）。
  - `decisions`（`G-2`）：人类对 Plan / Merge / 策略提案的 `Approve / Reject` 及其结构化理由。
  - `memory_rules`（`G-4`）：分层规则表（`tier: "pinned" | "distilled"`、`hit_count`、`last_hit_at`）。
- **冷字节流层（独立 Append-Only PTY Log + 内存 Ring Buffer）**：
  - 每个运行中的 CLI 进程由 Daemon 独立托管，后台持续消费 stdout/stderr 并写入环形缓冲与日志文件，彻底避免前端未打开终端时因输出背压（Backpressure）卡死 CLI 进程。

### 3.2 内循环可靠性：执行状态机、PTY 托管与串行合入

针对多 CLI 并发的真实工程风险，内循环建立三道硬防线：

1. **可靠执行状态机（Run Lifecycle）**
   ```mermaid
   stateDiagram-v2
     [*] --> Queued
     Queued --> Provisioning: 分配 Worktree + 端口段
     Provisioning --> Running: 启动 PTY + 获取 Lease
     Running --> WaitingInput: 检测到授权/交互提示
     WaitingInput --> Running: 人工/策略响应
     Running --> Cancelling: 用户取消/超时
     Running --> Verifying: 进程正常退出
     Verifying --> ReadyToMerge: 门禁通过 + 生成 Artifact
     Verifying --> Failed: 门禁失败 (Loss Mask = 0)
     ReadyToMerge --> Merging: 进入串行合入队列
     Merging --> Settled: Merge + 组合复验通过 (计入 R)
     Merging --> Conflict: 冲突 -> 路由至 M2 裁决
     Cancelling --> Cancelled: 回收整棵进程树
   ```
   - **租约与崩溃恢复**：每个 `run_id` 持有 Daemon 续约的 `lease_expires_at`；Daemon 异常重启后扫描未释放租约，校验进程启动时间归属后执行操作系统级**进程树回收**并标记为 `Interrupted`，防止误杀复用 PID。
   - **独立 PTY 托管**：支持前端断线重连时从 Ring Buffer 完整恢复终端现场；当用户手动接管输入时，对画布施加**单焦点输入独占锁**，防止误触向后台 CLI 灌入脏字符。

2. **多维隔离 + 串行合入与组合复验**
   - **不只隔离文件**：除了为每个并行节点创建独立 Git Worktree，还通过环境变量注入隔离**端口段（`AEC_PORT_OFFSET`）、临时目录与测试 DB Schema**。
   - **防“伪加速陷阱”**：并行分支上的单测通过只是局部指标（`ReadyToMerge`），真正合入主分支必须经过**串行合入队列（Merge Queue）**：先校验主干工作区干净防丢代码，再按序 `merge --no-ff` 并执行**组合复验（Post-Merge Verification）**，全部绿灯才进入 `Settled` 并按 `run_id` 精确计入真值 `R`。

### 3.3 无限画布的反熵增机制（空间与视觉复杂度守恒）

无限画布的定位不是“把 20 个黑框终端平铺在屏幕上”，而是**认知负荷恒定的任务拓扑投影**：

1. **增量视口投影（性能底座）**
   - 前端只订阅当前视口（Viewport）及缓冲区内的节点状态变更，屏外节点冻结布局与连线重算。
   - **LRU 终端实例池预算**：全局最多同时保活 `N`（默认 4）个活跃的终端实例；切换焦点时优先复用/挂起而非频繁销毁重建，避免焦点丢失与滚动位置重置，并通过请求序号防异步切页竞态。
2. **三层语义缩放（Semantic Zoom）**
   - **远景（Zoom < 38%）**：只渲染高对比度标题与红/黄/绿健康状态灯（聚焦阻塞与待审批节点）。
   - **中景（38% ~ 85%，默认工作态）**：渲染节点卡片（CLI 图标、状态徽章、结构化 `Artifact` 摘要、`changed_files` 计数与依赖连线）。
   - **近景（Zoom > 85% 或点击聚焦）**：从 LRU 终端池挂载实时流式输出与直接键盘接管。
3. **可逆胶囊坍缩（保护空间记忆）**
   - **不强行自动坍缩**：由用户显式多选一键坍缩，保护空间记忆。
   - 坍缩后变为单个不可变的**成果胶囊节点（Artifact Capsule）**，并在胶囊边缘**保留跨子图依赖锚点**，双击随时展开只读回溯。

### 3.4 复杂度守恒与真值洁癖（外循环进化防跑偏）

1. **分层定长记忆（`G-4` 认知守恒）**
   - **Pinned 层（硬约束，不可自动压缩）**：用户显式写下的安全边界、不可修改的公共契约、明确的 `Reject` 铁律。
   - **Distilled 层（软经验，定长 ≤ 1.5k tokens）**：`M4` 定期将高频成功拓扑、各 CLI 在本项目的实测画像与高频驳回模式蒸馏覆盖，只涨密度不堆历史，并同步导出 `.canvas-memory.md` 快照。
   - **规则瘦身（MDL 进一退 N）**：`M1` 扫描长期零命中的规则提议停用瘦身。
2. **真值洁癖与务实护栏（适配小样本开发场景）**
   - **未验真 `Loss Mask = 0`**：CLI 自称“已完成”绝不视为真值，未经门禁与合入确认的运行轨迹不得污染下游上下文，也不参与 `M1 / M4` 策略归因与蒸馏。
   - **确定性硬护栏 + 滑动窗口趋势**：小样本异质任务场景采用确定性硬护栏（单测通过率、合入冲突率、越权拦截）+ 滑动窗口趋势分析。

### 3.5 人在环路的最高杠杆（HITL 聚焦）

画布右侧常驻**唯一决策收件箱（`M2` Gate Inbox）**，将人类注意力严格收口到 3 类高杠杆事件，点击直接飞跃聚焦到对应节点：
1. **并发边界与策略提案审批（`G-1` Policy Gate）**：审批 `M1` 限流提交的开关/路由优化提案，一键生效或附理由驳回。
2. **风险与歧义裁决（Interrupt Gate）**：当某个 CLI 遇到权限申请或等待输入时暂停并上浮。
3. **合入与冲突裁决（Merge Gate）**：确认分支合入与冲突处理（每次 `Reject` 附带理由可一键 Pin 入 `G-4` 持续降低后续打扰）。

---

## 4. 双模型交叉评审共识与加固点

> 本架构与代码实现均经由 **Antigravity + Codex** 独立交叉评审，核心盲区均已吸收并回写至设计与代码：

- **架构阶段加固**：补齐执行可靠性（`run_id` / 租约 / 进程树回收 / 无背压 Ring Buffer）、升级并发验收（Worktree + 端口隔离 + 串行合入组合复验）、修正画布交互陷阱（LRU 终端池 + 可逆建议坍缩）、防外循环教条化（Pinned + Distilled 分层记忆、确定性硬护栏替代小样本 $-2\sigma$）。
- **代码实现阶段加固**：Windows 禁用 AI CLI `shell: true` 防命令注入、合入前主干脏工作区保护防丢未提交代码、崩溃恢复校验进程启动时间防误杀复用 PID、按 `run_id` 精确认证 Artifact、LRU 终端异步切页时序防竞态。

---

## 5. 渐进式落地路线与验收标准

| 阶段 | 核心交付范围 | 状态 |
| :--- | :--- | :--- |
| **Phase 1：可靠内循环 + 空间投影原型** | 本地 Node/ESM Daemon（进程托管 + 进程树回收 + Git Worktree + Single-Writer SQLite `G` + 串行合入复验）+ 无限画布（三层语义缩放 + LRU 4 终端池 + 可逆胶囊坍缩） | 已完成 |
| **Phase 2：外循环 `M1` 旁路参谋 + `M4` 自动定长蒸馏** | 接入 `G-1` 限流提案队列、`M1` 旁路复盘参谋（冲突降档 / 隔离缺失 / CLI 错题与优等生归因 / MDL 规则瘦身）、`M4` 自动定长蒸馏（只消费成熟真值窗，`Loss Mask = 0`）与前端进化面板 | 已完成 |
| **Phase 3：`M3` 去噪验证器与护栏自动回滚** | 接入开关版本审计（`switch_history`）、触发切片去噪验真（`G-3`）、硬护栏自动回滚与 `M4` 消费 `G-3` 全外循环闭环 | 已完成 |
