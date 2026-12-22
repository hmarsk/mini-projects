# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [语义化版本](https://semver.org/lang/zh-CN/) 规范。

## [1.4.1] - 2026-12-22

### Fixed
- **修复 SSE 长连接导致优雅退出死锁**（`src/server.mjs`、`src/workspace-pool.mjs`）：`WorkspacePool.closeSseClients()` 在 `server.close()` 前主动断开所有活跃 SSE 连接，`app.close()` 支持防重入、空闲连接清理与 5s 强关兜底，CLI 信号处理防重复触发。
- **打通假设污染人工放行闭环（`ignore_taint`）**（`src/autopilot.mjs`、`src/merge-queue.mjs`、`src/server.mjs`、`public/app.js`）：`POST /api/arena/:arenaId/select` 支持透传 `ignore_taint`；待处理收件箱针对受污染决策新增「确认风险并合入」按钮，竞速选择分别对预算超额与假设污染二次确认，合入成功后自动关闭对应污染决策。
- **修复 HTTP API 响应上限、尾缓冲与空输出误判成功**（`src/executor.mjs`）：流式与非流式/错误响应统一按实际字节数限制 2MB，SSE 结束后刷新解析末尾残留行，拦截供应商 `error` 事件与空模型输出。
- **检查器编辑草稿防 SSE 覆盖**（`public/app.js`、`public/index.html`）：按节点与字段维护 dirty 草稿态，后台刷新不覆盖正在编辑的输入并在远端字段变更时显示轻量提示。

### Security
- **请求体按字节硬限 `413` + 基础安全头 + 登录限流 + 同源校验**（`src/server.mjs`）：`readJsonBody()` 按 Buffer 字节数超 2MB 立即停止累积并返回 `413`；全响应统一附加 `X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy` 与 `Content-Security-Policy`；`POST /api/auth/login` 增加每 IP 60s/10 次失败滑动窗口限流（`429`）；带 `Origin` 的写请求强制同源校验（`403`）。

### Docs
- 同步更新 [AGENTS.md](./AGENTS.md) 与 [docs/USAGE.md](./docs/USAGE.md)，补齐 Blueprints、写域雷达、多画布、需求守恒、MDL 预算、连线裁剪、平行宇宙竞速与假设证伪指引。

## [1.4.0] - 2026-12-22

### Added
- **完整反熵增闭环演示剧本**（`src/demo-scenarios.mjs`、`POST /api/demo/launch-closed-loop`）：零外部子进程一键串联展示需求拆分、双方案平行宇宙竞速、MDL 预算超限拦截、假设证伪污染扩散与连线上下文裁剪样本；演示栏新增对应按钮，复盘报告补齐「平行宇宙竞速结果」与「预算与证伪决策」章节。
- **真实连线上下文组装预览与 Token 占比**（`src/bus.mjs`、`src/adapters.mjs`、`public/app.js`）：复用 `buildCompactContext()` 展示本边裁剪前后 Token、下游总上下文 Token 与占比、超限提醒与折叠完整输入预览，并在抽屉内新增「删除此连线」按钮。
- **统一上下文指纹与下游 `Stale` 传播**（`src/bus.mjs`、`src/executor.mjs`、`src/merge-queue.mjs`）：`runs` 表平滑迁移新增 `context_fingerprint`（SHA-256）；修改连线裁剪规则导致实际输入变化时自动将下游 `Settled`/`ReadyToMerge` 标为 `Stale`，合入前二次核验。
- **诚实竞速计分卡与安全资源回收**（`src/arena.mjs`、`src/autopilot.mjs`、`src/executor.mjs`）：拆出 `node_verified` / `merge_verified` / `has_changes` 口径，零变更方案胜出增加二次确认；淘汰方案安全校验后回收 Worktree 与临时分支，发现意外用户文件时保留现场并创建 `M2` 提示决策。
- **轻度纯模块拆分与 `memory` API 补全**（`src/complexity.mjs`、`src/arena.mjs`、`src/server.mjs`）：拆出复杂度计算与竞速计分卡模块并保留原路径兼容重导出；补齐 `DELETE /api/memory/:id` 及 `PATCH/DELETE` 的 `404` 校验；计分卡改为 SQL 定向批量查询与前端签名去重刷新；API Schema 升至 `1.4`。

### Security
- **演示模式彻底隔离真实命令执行**（`src/executor.mjs`、`src/merge-queue.mjs`、`src/workspace-pool.mjs`）：新增独立 `_finalizeDemoRun()` 与模拟合入路径，即使 `demoMode=true && disableShell=false` 也保证外部 Shell/Git 子进程调用严格为 `0`。
- **HTTP 节点编辑严格白名单**（`src/server.mjs`）：`POST /api/nodes` 与 `PATCH /api/nodes/:id` 拒绝篡改 `status`、`latest_run_id`、`latest_artifact_id` 及 `meta` 内受保护编排键（返回 `400`）；合入前二次校验 Run、Node 与 Artifact 归属关系。
- **MDL 复杂度预算 Fail-Closed 与 Monorepo 依赖检测**（`src/complexity.mjs`、`src/merge-queue.mjs`）：检查全部子包 `package.json` 的四类依赖（`dependencies` / `devDependencies` / `optionalDependencies` / `peerDependencies`）；返回 `complete / partial / failed` 状态并在无法确认时阻断自动合入转交 `M2`。
- **假设证伪真正阻断自动合入**（`src/bus.mjs`、`src/autopilot.mjs`、`src/merge-queue.mjs`）：受污染节点暂停自动合入（需显式 `ignore_taint: true` 人工放行）；建删边/删节点自动重算污染范围，恢复证实或删除假设后自动关闭对应待办决策。

### Fixed
- **需求守恒完整性与证据有效性一致**（`src/autopilot.mjs`、`src/bus.mjs`）：移除自动拆解 6 条截断（前端超过 6 条可滚动）；区分节点级与工作流级聚合语义，取消、`Stale` 或文案变更自动撤销旧 `verified` 并留痕；删除节点时级联清理需求与假设悬空引用。

## [1.3.0] - 2026-12-19

### Added
- **需求守恒清单（Requirement Conservation Map）**（`src/bus.mjs`、`src/autopilot.mjs`、`src/report.mjs`、`public/app.js`）：`launchGoal()` 自动将目标拆解为 1~6 条验收条目并与运行证据实时同步（`pending / in_progress / verified / unverified / drifted`）；支持按工作流过滤、手动增删改与进度条展示（「更多 ▾ → 守恒」），并纳入 Markdown 复盘报告。
- **MDL 复杂度预算门禁（Complexity Budget Gate）**（`src/executor.mjs`、`src/merge-queue.mjs`、`src/bus.mjs`、`public/app.js`）：新增 `max_diff_lines`、`max_changed_files`、`forbid_new_deps` 全局豁免开关（默认不限）及节点级 `meta.budget` 覆盖；自动计算增删行数、变更文件数与 `package.json` 新增依赖，节点卡片展示复杂度芯片，超额时合入前拦截并创建 `M2` `budget` 决策支持「允许超额合入」（`ignore_budget: true`）。
- **上下文连线透视与裁剪器（Edge Context Inspector & Pruner）**（`src/bus.mjs`、`src/adapters.mjs`、`src/executor.mjs`、`public/app.js`）：`edges` 表平滑迁移新增 `context_config_json`；点击画布任意连线即可预览过滤后的 `Artifact Envelope` 与估算 Token 数，支持排除字段、截断摘要长度与添加 `pinned_note`（≤600 字），真实作用于 `AEC_UPSTREAM_JSON` 与 `AEC_CONTEXT_FILE`。
- **平行宇宙竞速（Best-of-N Arena）**（`src/autopilot.mjs`、`src/server.mjs`、`public/app.js`）：支持选择 2 个以上可用引擎在隔离 Git Worktree 中并行竞速（`POST /api/arena`），并排展示耗时、真验状态、增删行数、文件数与新增依赖计分卡，一键「择优合入」（`POST /api/arena/:arenaId/select`）并自动取消/归档落败方案；严守 `AEC_ALLOWED_ROOTS`、`AEC_DISABLE_SHELL` 与复杂度预算。
- **假设卡片与证伪扩散（Assumption Ledger & Taint Propagation）**（`src/bus.mjs`、`src/report.mjs`、`public/app.js`）：支持登记假设并关联下游节点；标记为 `refuted` 时沿出边 BFS 扩散 `meta.tainted_by_assumptions` 独立污染标记（不破坏节点原状态）并创建 `M2` 决策，画布卡片弹出「假设已证伪」徽章一键定位；恢复证实或删除时自动清理。
- **统一 `/api/schema`（`1.3`）**：新增 13 条路由定义，覆盖需求守恒、假设追踪、连线上下文裁剪与平行宇宙竞速。

### Fixed
- **JSON 请求体多字节 UTF-8 分片解码**（`src/server.mjs`）：`readJsonBody()` 启用 `req.setEncoding('utf8')`，防止中文请求体在跨 TCP 分片时被错误解码。

## [1.2.0] - 2026-12-19

### Added
- **开关注册表与 M3 精准策略归因**（`src/bus.mjs`、`src/verifier-m3.mjs`）：定义 `SWITCH_REGISTRY`，豁免 UI/通知/超时开关进入 M3 观察窗防止误回滚；Git 隔离策略仅采样 Git 上下文成熟运行；多开关并发观察时显式标注 `attribution_confidence: 'low'`。
- **M4 差量蒸馏与记忆预算硬约束**（`src/bus.mjs`）：按规范化文本指纹差量更新 `distilled` 规则，保留已有规则的 `id`、`created_at`、`hit_count` 与 `last_hit_at`；重新激活旧规则强制校验 `4800` 字符预算（超限返回 `400`）。
- **独立 `workflow_id` 工作流边界**（`src/autopilot.mjs`、`src/notifier.mjs`、`src/blueprints.mjs`、`src/report.mjs`）：每次 `launchGoal()` 分配唯一 `workflow_id`；完成通知、模板保存与复盘报告支持按工作流精准隔离，互不干扰。
- **Daemon 级共享仓库合入队列**（`src/merge-queue.mjs`、`src/workspace-pool.mjs`）：跨画布按规范化 `repoRoot` 共享串行合入锁，`isBusy()` 保持按当前画布独立计数；覆盖全合入阶段异常恢复（防卡死 `Merging`）。
- **Webhook SSRF 防护与 DNS 固定**（`src/notifier.mjs`）：默认拦截环回、私网、链路本地/云元数据及 IPv4-mapped IPv6 地址（`AEC_ALLOW_PRIVATE_WEBHOOK=1` 可显式放行）；保存 `webhook_url` 时即校验 `400`，发送域名请求时校验并固定 DNS 结果防重绑定，同时拦截混合公私网 DNS 响应。
- **统一 `/api/schema`（v1.2）契约清单**（`src/server.mjs`）：基于单一 `API_ENDPOINTS` 数组输出完整 42 条路由定义（含 `cross_review`、`command`、规划/重试/取消/Diff/胶囊/Demo 等），按运行模式自动过滤 `local_only` / `demo_only`。

### Fixed
- **Ground Truth 复验真值洁癖**（`src/merge-queue.mjs`、`src/autopilot.mjs`、`src/bus.mjs`）：真实记录 `post_merge_verify` 状态（`passed` / `failed` / `skipped` / `blocked`），仅实际复验通过才置 `verified: true`，新增 `verified_settled` / `unverified_settled` 统计；移除无验证命令时伪造 `"Auto-verification passed"` 的输出。
- **消除 Shell 降级路径命令注入**（`src/autopilot.mjs`、`src/planner.mjs`）：禁止将自然语言 `goal` 拼入 `powershell.exe -Command` 或 `/bin/sh -lc`，无可用 AI CLI 且未显式提供命令时明确报错。
- **WorkspacePool 容量淘汰保护活跃会话**（`src/workspace-pool.mjs`）：满池淘汰复用空闲判定，无空闲槽位返回 `503`，仅临时演示会话允许删除磁盘目录。
- **Run 取消竞态、并发冲突与旧运行覆盖**（`src/executor.mjs`、`src/bus.mjs`）：贯穿启动前/Worktree 准备/验收全周期复查取消状态，收尾结束后再释放槽位，同节点重复启动返回 `409`，节点投影更新增加 `latest_run_id` 守卫。
- **M2 人工网关状态机闭环**（`src/bus.mjs`、`src/autopilot.mjs`）：重复审批决策/提案或提案开关漂移统一返回 `409`；对象开关采用 JSON 序列化比对；Autopilot 自动合入成功后关联待办自动标为 `superseded`。
- **`verify_cmd` 凭据隔离、快照 Artifact 对称性与匿名多租户隔离**（`src/executor.mjs`、`src/bus.mjs`、`src/server.mjs`）：验收命令统一传入脱敏环境变量；`getSnapshot().artifacts` 补齐所有可见节点的 `latest_artifact_id`；云端匿名请求禁止通过 `X-Workspace-Id` 串门命名会话。
- **前端 SSE 刷新降噪与局部工作流操作**（`public/app.js`）：纯 `lease_expires_at` 续租事件不再触发全量快照刷新，高频更新合并为 100ms 窗口并串行防重叠；选中单节点时支持一键导出/保存所属工作流报告与模板。

## [1.1.0] - 2026-12-18

### Added
- **工作流模板库（Workflow Blueprints）**（`src/blueprints.mjs` + `GET/POST /api/blueprints` + `POST /api/blueprints/:id/apply`）：内置 4 套高频多模型模板（全栈功能开发、疑难 Bug 双模型会诊、PR 安全红队审计、发版回归），支持输入目标一键套用并自动分配可用 AI CLI，支持将当前画布保存为自定义模板。
- **事前文件写域冲突雷达（Pre-Flight File Ownership Radar）**（`src/planner.mjs`、`src/bus.mjs`）：支持为节点声明 `meta.owned_paths`（支持 glob 通配符），实时检测并行未结算节点间的写域重叠并在节点卡片上显示橙色「写域碰撞」徽章与重叠路径详情。
- **一键导出研发复盘报告（Markdown）**（`src/report.mjs` + `GET /api/export/report`）：导出包含 Mermaid `flowchart LR` 拓扑图、节点实测耗时、Artifact 摘要、去重变更文件列表、`G-3` 验真记录与 `G-4` 团队规矩的完整复盘报告，前端一键下载。
- **节点实测耗时遥测与超时熔断开关**（`src/bus.mjs`、`src/executor.mjs`）：遥测新增总体与分 CLI `avg_duration_ms`，卡片与脉搏面板实时显示耗时；新增可配置 `run_timeout_seconds` 开关（默认 `600s`，`0` 禁用），超时自动终止进程树并提交 `timeout` 决策。
- **浏览器桌面通知与非阻塞 Webhook 推送**（`src/notifier.mjs`）：支持企业微信、飞书/Lark、Slack 及通用 JSON Webhook，在关键中断/超时/冲突决策或 Autopilot 全部完成时非阻塞推送（云端多租户模式默认屏蔽本地 `webhook_url` 防 SSRF）；前端支持一键开启浏览器桌面通知。
- **本机持久化多项目画布标签页（Multi-Board）**（`src/workspace-pool.mjs` + `GET/POST /api/boards`）：本机模式下顶栏下方展示多画布标签条，支持新建与无缝切换独立持久化 SQLite 画布（`X-Workspace-Id` / `?board=`），云端多租户模式自动隐藏并保持签名 Cookie 隔离。

## [1.0.0] - 2026-12-18

### Added
- **临时 Staging Worktree 零污染合入复验**（`src/merge-queue.mjs`）：合入与组合复验全部在独立 Staging Worktree 内异步执行，绿灯并二次核验主干洁净后再原子 `--ff-only` 更新主干，按仓库路径维护独立串行队列。
- **DAG 成环检测与增量失效传播（`Stale`）**（`src/bus.mjs`、`src/autopilot.mjs`）：建边前 BFS 拦截多节点环；上游重跑产出新产物时自动将受影响已完成下游标为 `已过期 (Stale)`，支持 `POST /api/nodes/rerun-stale` 一键只重算过期分支。
- **双模型交叉审查按支路定向打回**：支持结构化 JSON 审查块与变更文件归属匹配，多路并行汇流时仅打回有问题的支路。
- **画布血缘链路聚焦 + Kahn 一键拓扑排版 + 增量 DOM 差量更新**（`public/app.js`）：点选节点自动高亮完整上下游血缘链路并弱化无关节点；「更多 ▾」新增一键拓扑排版；`nodeDomMap` 差量更新避免全量重建 DOM。
- **云端多访客 LRU Session 隔离池**（`src/workspace-pool.mjs`）：演示与多租户模式下按 Cookie / `X-Workspace-Id` 隔离独立 SQLite、执行器与 SSE 流，支持 LRU 上限与空闲自动回收。

### Fixed
- **修复 CLI 自提交产物漏检**（`src/executor.mjs`）：始终比对 `HEAD` 与 `baseSha` 并用 `git diff --name-only` 提取变更文件；
- **子进程最小凭据隔离**：默认剥离 `AEC_AUTH_TOKEN` 及非当前 Provider 的敏感密钥环境变量；
- **消除同步阻塞**：`executor.mjs` 与 `merge-queue.mjs` 的 Git / 复验命令全面异步化。

## [0.8.0] - 2026-12-17

### Added
- **智能需求拆图引擎（AI Auto-Planner）**（`src/planner.mjs` + `POST /api/plan`）：自动识别单域/多域目标（后端/前端/测试契约），动态拆解为极简 2 节点链或多路并行扇出 DAG，支持自动轮询分配不同可用 CLI。
- **节点内嵌红绿 Git Diff 审查抽屉**（`GET /api/runs/:runId/diff`）：直接在右侧节点详情中语法高亮渲染 Unified Diff（64KB 安全截断；演示模式自动合成拟真 Diff），不切 IDE 即可拍板合入或驳回。
- **原生「双模型交叉审查 + 自动打回重修」门禁**（顶部「双审」开关 + `Autopilot`）：审查节点发现 `P0/P1/BLOCK` 阻塞意见时自动附带上下文打回原节点重修并二次复查，超最大轮次（默认 2 轮）自动转交 `M2` 人工裁决。
- **失败节点 Checkpoint 断点续跑 & 分叉重试**（`POST /api/nodes/:id/retry`）：支持原地续跑或克隆重试分支，自动注入上次报错摘要并 100% 复用上游已验真产物。
- **画布 `⌘K` / `Ctrl+K` 快捷检索浮层 + 极简 macOS 小地图（Minimap）**：秒搜节点标题/引擎/变更文件名/状态并一键飞跃定位；右下角小地图实时微缩全图与视口框，支持点击与拖拽跳转。

## [0.7.0] - 2026-12-17

### Added
- **18 节点 7 阶段企业级多并行/多串行演示拓扑**（拆离至独立模块 `src/demo-scenarios.mjs`）：支持 4 路并行扇出、跨支路交叉审查、双子系统汇流、全链路 E2E/红队扫描、一键模拟 RSI 护栏回滚与一键重置。
- **Autopilot 并发槽位释放重调度**（`src/autopilot.mjs`）：`_drainReadyNodes()` 在任意任务释放并发槽位时自动扫描并补位调度所有就绪节点，彻底消除扇出大于并发上限时的下游饿死。
- **灵动岛实时并发与波次进度**：多路并行推进时顶部灵动岛实时显示 `⚡ N/M 路并发推进中 · X/Y`，全部完成后自动回归安静态。
- **GitHub Actions CI**：新增 `.github/workflows/anti-entropy-canvas-ci.yml`，每次提交自动在 Node 24 执行 `check:providers` 与全量集成测试。

### Changed
- **无限画布性能与视觉聚焦升级**（`public/app.js`）：SSE 刷新改为 `60ms` 合并防抖，建立 `Map` 索引将查找复杂度从 `O(V×E)` 降为 `O(1)`；流光粒子收敛至**活跃前沿连线（Active Frontier）**，已完成边保持安静苹果绿实线；新增自适应包围盒居中缩放 `fitToContent()`。

## [0.6.0] - 2026-12-16

### Added
- **云端 `http_api` 流式执行器**：`cli-providers.json` 支持 `"type": "http_api"`（内置 `openai-api`，兼容 OpenAI / DeepSeek / OpenRouter / Gemini 兼容端点），基于 Node 原生 `fetch` 支持 SSE 流式输出、非流式回退与 `AbortController` 取消，可与本地 CLI 节点混编在同一画布。
- **云端三道安全边界**（`src/security.mjs`）：
  - `AEC_AUTH_TOKEN`：保护全部 `/api/*`（`Bearer` + `HttpOnly; SameSite=Strict` Cookie + SHA-256 `timingSafeEqual`）并附带前端 macOS 毛玻璃口令锁；
  - `AEC_ALLOWED_ROOTS`：工作区目录白名单（`realpathSync` 防符号链接逃逸）；
  - `AEC_DISABLE_SHELL`：云端纯 API 模式禁止自定义 Shell 执行。
- **Docker 一键云端部署**：新增 `Dockerfile`、`docker-compose.yml`、`.dockerignore` 与免鉴权探活端点 `GET /api/health`。

## [0.5.0] - 2026-12-16

### Added
- **声明式多 CLI 注册表**：新增 `cli-providers.json` 与标准 JSON Schema `cli-providers.schema.json`，支持通过 `data/cli-providers.json` 零代码扩展任意 CLI（内置 `AGY CLI`、`Codex CLI`、`Claude Code`、`OpenCode`、`Aider`、`Shell`），前后端全动态渲染。
- **AI-Native 基础设施**：新增 `AGENTS.md` 入口手册、`npm run check:providers` 显式配置校验与告警、以及 `GET /api/schema` 自描述接口。
- **图文使用指南**：新增 `docs/USAGE.md` 及两张高清实拍截图（`docs/images/canvas-minimal.png`、`docs/images/rsi-kinetic.png`）。
- **版本体系**：服务端与前端顶栏动态透出 `package.json` 版本号。

### Changed
- 将默认 Google 侧执行器从 `Gemini CLI` 升级为本机原生 `AGY CLI` (`agy -p`)，保留 `gemini` 别名向下兼容。

## [0.4.0] - 2026-12-16

### Added
- **第一性原理 `Autopilot` 全自动编排**（`src/autopilot.mjs` + `POST /api/launch`）：一句话目标自动拆解拓扑、自动 Worktree 隔离执行、自动串行合入、DAG 自动接力、后台静默执行 `M3 -> M4 -> M1` 外循环。
- **macOS HIG 极简视觉与 Kinetic RSI 动效**：
  - 顶部 Spotlight 一句话任务栏 + 全屏毛玻璃画布 + 按需滑出抽屉，界面彻底隐藏内部架构代号；
  - 新增顶部 **RSI 灵动岛（Dynamic Island）**、Apple Intelligence 旋转极光节点边框、SVG 流光粒子连线、以及可展开的**熵减脉搏浮层**（SVG 面积趋势曲线 + 进化心跳流 + 一键演示脉冲）。

## [0.3.0] - 2026-12-16

### Added
- **Phase 3：`M3` 去噪验证器与护栏自动回滚**（`src/verifier-m3.mjs`）：新增开关版本审计表 `switch_history` 与 `G-3` 验真表 `verifications`，样本不足静默观测、命中硬护栏自动回滚至上一稳定版本并在 `M2` 告警、未触碰护栏坚决固化留存复利。
- **`M4` 消费 `G-3` 闭环**：完整闭合 `G0 -> M1 -> G1 -> M2 -> G2 -> M3 -> G3 -> M4 -> G4 -> M1` 全外循环。

### Fixed（Codex 双模型交叉审查加固）
- 在 `BEGIN IMMEDIATE` 事务内执行 CAS 复查，防止旧观测覆盖新开关值；
- 使用单调递增 SQLite `rowid` 划分开关生效边界，消除同毫秒归因错位；
- 护栏比较改为整数千分位，消除 IEEE-754 浮点误差绕过护栏。

## [0.2.0] - 2026-12-16

### Added
- **Phase 2：`M1` 旁路参谋引擎与 `M4` 自动定长蒸馏**（`src/advisor-m1.mjs`、`src/distiller-m4.mjs`）：新增 `G-1` 指纹限流提案队列、成熟窗真值遥测（严格 `Loss Mask = 0`）、分层定长记忆原子刷新与 `.canvas-memory.md` 快照导出。
- 完整架构设计文档落盘至 `docs/ARCHITECTURE.md`。

### Fixed（Codex 双模型交叉审查加固）
- `resolveProposal` 与 `replaceDistilledRules` 纳入 SQLite 事务保证原子性；
- 严格校验开关值与窗口参数范围；`M4` 蒸馏已采纳策略按 `switch_key` 去重并核对当前生效值。

## [0.1.0] - 2026-12-16

### Added
- **Phase 1：可靠内循环 + 无限画布原型**：
  - 星型唯一真相源总线 `G`（Single-Writer + 内置 `node:sqlite` WAL）；
  - 标准化 `Artifact Envelope`（硬限 `<= 1k tokens`，严禁传递裸终端日志）；
  - 可靠状态机、租约心跳、崩溃孤儿进程树回收、Git Worktree + `AEC_PORT_OFFSET` 隔离、无背压 Ring Buffer 终端流；
  - 串行合入队列（`SerialMergeQueue`）+ 合入后组合复验与失败回滚；
  - 原生无限画布（三层语义缩放、LRU 4 终端池、可逆胶囊坍缩）。

### Fixed（Codex 双模型交叉审查加固）
- Windows 下 AI CLI 禁用 `shell: true` 防命令注入；
- 串行合入前校验主仓库工作区干净，保护用户未提交修改；
- 启动恢复校验进程创建时间防误杀复用 PID；
- 合入按 `run_id` 精确认证 Artifact；LRU 终端池增加请求序号防异步切页竞态。
