import { genId } from './bus.mjs';

/**
 * Self-contained 18-node, 7-stage enterprise demo pipeline & RSI self-healing scenarios.
 * Only active when AEC_DEMO_MODE=true; keeps server.mjs clean and focused on HTTP routing.
 */
export function buildDemoPipeline({ bus, cwd, liveRun = false }) {
  const status = liveRun ? 'Idle' : 'Settled';
  const specs = [
    // Stage 1: Root Architecture Split
    {
      key: 's1_plan',
      title: '1. 需求拆解与写域规划 · AGY',
      cli_type: 'agy',
      prompt: '拆分鉴权网关、存储迁移、前端画布与协议契约 4 条无冲突并发写域',
      x: 60,
      y: 440,
      summary: '已划定 4 条独立写域与接口契约，零共享文件冲突，进入 4 路并行设计。',
      files: ['docs/spec.md'],
    },
    // Stage 2: 4-way Parallel Design & Foundation
    {
      key: 's2_auth',
      title: '2A. 鉴权与限流架构 · AGY',
      cli_type: 'agy',
      prompt: '设计 HMAC 会话令牌与滑动窗口限流策略',
      x: 440,
      y: 40,
      summary: '完成安全边界与令牌桶容量模型设计，输出限流参数矩阵。',
      files: ['docs/security-design.md'],
    },
    {
      key: 's2_db',
      title: '2B. 存储 Schema 与索引 · Codex',
      cli_type: 'codex',
      prompt: '设计 SQLite WAL 审计表与单调游标索引',
      x: 440,
      y: 300,
      summary: '完成 switch_history 与审计事件表结构及迁移脚本。',
      files: ['src/schema.sql'],
    },
    {
      key: 's2_ui',
      title: '2C. macOS HIG 视觉规范 · Claude',
      cli_type: 'claude',
      prompt: '定义毛玻璃层次、语义缩放阈值与极光状态动效',
      x: 440,
      y: 560,
      summary: '完成 Dark Vibrancy 色板与 3 层语义缩放 Token 定义。',
      files: ['public/tokens.css'],
    },
    {
      key: 's2_api',
      title: '2D. OpenAPI 契约与 Schema · OpenCode',
      cli_type: 'opencode',
      prompt: '同步 REST/SSE 接口契约与 JSON Schema',
      x: 440,
      y: 820,
      summary: '更新 /api/schema 与 429/403 标准错误码规范。',
      files: ['cli-providers.schema.json'],
    },
    // Stage 3: 4-way Parallel Core Implementation
    {
      key: 's3_gateway',
      title: '3A. 限流与鉴权网关 · Codex',
      cli_type: 'codex',
      prompt: '在独立 Worktree 实现限流中间件与安全拦截器',
      x: 820,
      y: 40,
      summary: '实现滑动窗口限流与 timingSafeEqual 校验，Worktree 隔离 +101。',
      files: ['src/security.mjs', 'src/rate-limit.mjs'],
    },
    {
      key: 's3_store',
      title: '3B. 事务总线与审计落盘 · Codex',
      cli_type: 'codex',
      prompt: '实现 BEGIN IMMEDIATE CAS 事务与审计查询层',
      x: 820,
      y: 300,
      summary: '补齐事务级 CAS 防覆盖与单调 rowid 归因边界。',
      files: ['src/bus.mjs'],
    },
    {
      key: 's3_canvas',
      title: '3C. 无限画布与灵动岛 · Claude',
      cli_type: 'claude',
      prompt: '实现自适应视口、SVG 流光粒子与 RSI 灵动岛',
      x: 820,
      y: 560,
      summary: '完成 60fps 极光边框、前沿流光与自适应居中缩放。',
      files: ['public/app.js', 'public/styles.css'],
    },
    {
      key: 's3_sdk',
      title: '3D. 多 CLI 适配器与 SDK · Aider',
      cli_type: 'aider',
      prompt: '实现声明式 CLI 注册表与流式 HTTP API 适配',
      x: 820,
      y: 820,
      summary: '支持 AGY/Codex/Claude/OpenCode 与 OpenAI 兼容 SSE 流式节点。',
      files: ['src/adapters.mjs'],
    },
    // Stage 4: 4-way Parallel Verification & Cross-Model Review
    {
      key: 's4_bench',
      title: '4A. 500 QPS 并发压测 · Shell',
      cli_type: 'shell',
      prompt: '对限流网关执行高并发压测与超时熔断验证',
      x: 1200,
      y: 40,
      summary: '压测绿灯：P99 延迟 11ms，限流误伤率 0.0%，内存稳定。',
      files: ['test/bench.test.mjs'],
    },
    {
      key: 's4_dbtest',
      title: '4B. 事务回滚与竞态单测 · Shell',
      cli_type: 'shell',
      prompt: '验证并发写入、事务回滚与孤儿进程恢复',
      x: 1200,
      y: 300,
      summary: '16/16 并发竞态用例全绿，主干脏工作区保护生效。',
      files: ['test/bus.test.mjs'],
    },
    {
      key: 's4_review',
      title: '4C. 双模型安全与视觉审查 · AGY',
      cli_type: 'agy',
      prompt: '交叉审查鉴权中间件与前端 XSS/对比度细节',
      x: 1200,
      y: 560,
      summary: '交叉审查通过：零命令注入、零 XSS、符合 macOS HIG 规范。',
      files: [],
    },
    {
      key: 's4_compat',
      title: '4D. 契约与多引擎兼容性 · Shell',
      cli_type: 'shell',
      prompt: '校验 JSON Schema 与自定义 Provider 加载',
      x: 1200,
      y: 820,
      summary: 'check:providers 全通过，非法配置精准告警零静默。',
      files: ['test/providers.test.mjs'],
    },
    // Stage 5: 2-way Subsystem Fan-in Merge
    {
      key: 's5_merge_be',
      title: '5A. 后端核心串行合入 · Shell',
      cli_type: 'shell',
      prompt: '按序合入网关与总线分支并执行后端组合复验',
      x: 1580,
      y: 170,
      summary: '后端 2 路分支串行 Rebase 合入主干，组合单测全绿。',
      files: ['src/security.mjs', 'src/bus.mjs'],
    },
    {
      key: 's5_merge_fe',
      title: '5B. 前端与适配器串行合入 · Shell',
      cli_type: 'shell',
      prompt: '按序合入画布前端与多 CLI 适配分支并复验',
      x: 1580,
      y: 690,
      summary: '前端与适配器 2 路分支合入成功，零文件冲突。',
      files: ['public/app.js', 'src/adapters.mjs'],
    },
    // Stage 6: 2-way Full-Stack E2E & Red-Team Security Scan
    {
      key: 's6_e2e',
      title: '6A. 全链路 E2E 集成回归 · Shell',
      cli_type: 'shell',
      prompt: '在集成主干运行全链路 Autopilot + RSI 回归测试',
      x: 1960,
      y: 170,
      summary: '全链路集成测试全绿，RSI 自进化闭环验证通过。',
      files: ['test/canvas.test.mjs'],
    },
    {
      key: 's6_redteam',
      title: '6B. 云端红队与容器扫描 · Codex',
      cli_type: 'codex',
      prompt: '扫描 Dockerfile 非特权配置、Cookie 与路径白名单',
      x: 1960,
      y: 690,
      summary: '红队扫描 0 高危漏洞，非特权容器与白名单隔离生效。',
      files: ['Dockerfile'],
    },
    // Stage 7: Final Release & Memory Distillation
    {
      key: 's7_release',
      title: '7. 变更日志与正式发布 · AGY',
      cli_type: 'agy',
      prompt: '汇总 18 节点结构化产物生成 CHANGELOG 并触发后台蒸馏',
      x: 2340,
      y: 440,
      summary: '18 节点全链路绿灯交付，已写入 CHANGELOG 并沉淀最新团队经验。',
      files: ['CHANGELOG.md'],
    },
  ];

  const created = {};
  for (const s of specs) {
    const node = bus.createNode({
      title: s.title,
      cli_type: s.cli_type,
      prompt: s.prompt,
      cwd,
      isolate_worktree: s.cli_type !== 'shell',
      x: s.x,
      y: s.y,
      status,
      meta: { autopilot: true, demo_stage: s.key },
    });
    created[s.key] = node;
    if (!liveRun) {
      const run = bus.createRun({ node_id: node.id, cli_type: s.cli_type, status: 'Settled' });
      bus.saveArtifact({
        run_id: run.run_id,
        node_id: node.id,
        summary: s.summary,
        changed_files: s.files,
        verified: true,
      });
    }
  }

  const links = [
    ['s1_plan', 's2_auth'],
    ['s1_plan', 's2_db'],
    ['s1_plan', 's2_ui'],
    ['s1_plan', 's2_api'],
    ['s2_auth', 's3_gateway'],
    ['s2_db', 's3_store'],
    ['s2_ui', 's3_canvas'],
    ['s2_api', 's3_sdk'],
    ['s3_gateway', 's4_bench'],
    ['s3_store', 's4_dbtest'],
    ['s3_gateway', 's4_review'],
    ['s3_canvas', 's4_review'],
    ['s3_sdk', 's4_compat'],
    ['s4_bench', 's5_merge_be'],
    ['s4_dbtest', 's5_merge_be'],
    ['s4_review', 's5_merge_fe'],
    ['s4_compat', 's5_merge_fe'],
    ['s5_merge_be', 's6_e2e'],
    ['s5_merge_fe', 's6_e2e'],
    ['s5_merge_be', 's6_redteam'],
    ['s5_merge_fe', 's6_redteam'],
    ['s6_e2e', 's7_release'],
    ['s6_redteam', 's7_release'],
  ];
  for (const [src, dst] of links) {
    bus.createEdge(created[src].id, created[dst].id, 'artifact');
  }

  if (!liveRun) {
    bus.addMemoryRule({
      tier: 'distilled',
      rule_text: '[优等生画像] 18 节点 4 路并行 + 7 级长链路拓扑在近期成熟任务中一次通过率 100%，零合入冲突。',
    });
  }

  return created;
}

export function resetDemoWorkspace({ bus, executor, cwd, liveRun = false }) {
  executor.shutdownAll();
  clearDemoWorkspace(bus);
  return buildDemoPipeline({ bus, cwd, liveRun });
}

function clearDemoWorkspace(bus) {
  bus.db.exec(`
    DELETE FROM requirements;
    DELETE FROM assumptions;
    DELETE FROM edges;
    DELETE FROM artifacts;
    DELETE FROM runs;
    DELETE FROM nodes;
    DELETE FROM decisions;
    DELETE FROM proposals;
    DELETE FROM switch_history;
    DELETE FROM verifications;
    DELETE FROM memory_rules WHERE tier = 'distilled';
  `);
  bus.setSwitch('max_concurrent_runs', 6, { source: 'manual', recordHistory: false });
}

export function seedClosedLoopShowcase({ bus, cwd }) {
  clearDemoWorkspace(bus);
  const workflow_id = genId('wf');
  const arena_id = genId('arena');
  const budget = { max_diff_lines: 80, forbid_new_deps: true };
  const goal = '订单导出为 CSV，保留备注原文';
  const make = (title, x, cli_type, meta = {}) => bus.createNode({
    title, x, y: 160, cwd, cli_type, prompt: goal, meta: { workflow_id, ...meta },
    archived: meta.arena_outcome === 'eliminated',
  });
  const plan = make('需求拆分 · 导出订单', 80, 'codex');
  const a = make('方案 A · 原生转义', 490, 'codex', { arena_id, budget, arena_outcome: 'winner' });
  const b = make('方案 B · 引入解析库', 490, 'claude', { arena_id, budget, arena_outcome: 'eliminated', arena_hold_merge: true });
  const qa = make('回归 · 多行备注', 900, 'claude');
  bus.createEdge(plan.id, a.id);
  bus.createEdge(plan.id, b.id);
  const edge = bus.createEdge(a.id, qa.id);
  bus.updateEdgeContext(edge.id, { pinned_note: '重点复查换行和双引号。', excluded_fields: ['changed_files'], max_summary_chars: 18 });

  function record(node, status, summary, files, added_lines, deleted_lines, new_deps = []) {
    const run = bus.createRun({ node_id: node.id, cli_type: node.cli_type, status });
    bus.updateRun(run.run_id, { finished_at: run.started_at });
    const verified = status === 'Settled';
    bus.saveArtifact({ node_id: node.id, run_id: run.run_id, verified, summary, changed_files: files,
      assertions: { verify_gate: status === 'Failed' ? 'fail' : 'pass', post_merge_verify: verified ? 'passed' : 'skipped',
        complexity: { status: 'complete', added_lines, deleted_lines, changed_files_count: files.length, new_deps } } });
    return run.run_id;
  }
  record(plan, 'Settled', '拆分字段导出、大文件性能和备注保真三项需求。', ['spec.md'], 12, 0);
  const winner = record(a, 'Settled', '订单字段已导出，逗号与引号测试通过。尚未覆盖多行备注。', ['csv.js', 'csv.test.js'], 36, 8);
  const loser = record(b, 'ReadyToMerge', '功能通过，复杂度超限，未合入。', ['csv.js', 'package.json', 'csv.test.js'], 132, 14, ['csv-stringify']);
  const failed = record(qa, 'Failed', '发现多行备注被拆成两条订单。', ['fixtures.csv'], 3, 1);

  for (const [text, status, evidence_run_id, evidence_note] of [
    ['导出订单字段并转义双引号', 'verified', winner, '字段回读一致'],
    ['十万条订单导出耗时达标', 'unverified', null, '缺少压测样本'],
    ['完整保留多行备注', 'drifted', failed, '回读行数与订单数不符'],
  ]) {
    const req = bus.createRequirement({ workflow_id, text, node_id: status === 'verified' ? a.id : qa.id });
    bus.updateRequirement(req.id, { status, evidence_run_id, evidence_note });
  }
  const blocked = bus.createDecision({ kind: 'budget', node_id: b.id, run_id: loser,
    title: 'MDL 复杂度预算超限', detail: '146 行超过 80 行上限，新增依赖 csv-stringify' });
  bus.resolveDecision(blocked.id, { status: 'rejected', reason: '拦截方案 B 并归档' });
  const chosen = bus.createDecision({ kind: 'arena', node_id: a.id, run_id: winner, title: '方案 A 胜出', detail: arena_id });
  bus.resolveDecision(chosen.id, { status: 'approved', reason: '44 行改动，无新增依赖' });
  bus.createAssumption({ workflow_id, source_node_id: a.id, statement: '订单备注不含换行',
    status: 'refuted', evidence_note: '回归样本包含多行备注，需重新验证导出逻辑。' });
  return { ok: true, workflow_id, arena_id, edge_id: edge.id, winner_node_id: a.id };
}

export function simulateDemoRsi({ bus, advisor, verifier, distiller, cwd }) {
  const nodes = bus.listNodes();
  const targetNode =
    nodes[0] || bus.createNode({ title: '并发演示节点', cli_type: 'codex', cwd });

  const prevConcurrency = bus.getSwitches().max_concurrent_runs?.value ?? 6;
  const riskyConcurrency = Math.max(12, Number(prevConcurrency) + 4);
  bus.setSwitch('max_concurrent_runs', riskyConcurrency, { source: 'manual' });
  bus.createRun({ node_id: targetNode.id, cli_type: 'codex', status: 'Conflict' });
  bus.createRun({ node_id: targetNode.id, cli_type: 'codex', status: 'Conflict' });
  bus.createRun({ node_id: targetNode.id, cli_type: 'codex', status: 'Failed' });

  const m3 = verifier.verify({ minSamples: 3 });
  const m4 = distiller.distill();
  const m1 = advisor.analyze();

  const stages = [
    {
      delay: 0,
      stage: 'verify',
      tone: 'danger',
      title: '🔴 命中并发冲突硬护栏 · 已自动回滚止损',
      detail: `max_concurrent_runs: ${riskyConcurrency} → ${prevConcurrency}（自动回滚 ${m3.rolled_back} 项）`,
    },
    {
      delay: 1800,
      stage: 'distill',
      tone: 'aurora',
      title: '✨ 定长蒸馏完成 · 护栏教训写入长期记忆',
      detail: `已刷新 ${m4.inserted.length} 条经验（${m4.used_chars}/${m4.budget_chars} chars）`,
    },
    {
      delay: 3600,
      stage: 'advise',
      tone: 'warn',
      title: '💡 旁路参谋已生成优化建议 · 请查看右上角待处理',
      detail: m1.submitted[0]?.title || '已推送高杠杆策略建议与止损告警',
    },
  ];
  for (const s of stages) {
    setTimeout(() => bus._emitChange('rsi.pulse', s), s.delay);
  }
  return { ok: true, m3, m4, m1 };
}
