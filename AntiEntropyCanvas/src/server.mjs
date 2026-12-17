import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { StrategyBusG } from './bus.mjs';
import { detectAvailableClis } from './adapters.mjs';
import { RunExecutor } from './executor.mjs';
import { SerialMergeQueue } from './merge-queue.mjs';
import { SidecarAdvisorM1 } from './advisor-m1.mjs';
import { DenoisedVerifierM3 } from './verifier-m3.mjs';
import { CognitionDistillerM4 } from './distiller-m4.mjs';
import { Autopilot } from './autopilot.mjs';
import {
  timingSafeTokenEqual,
  deriveSessionCookie,
  parseCookies,
  parseAllowedRoots,
  assertAllowedPath,
} from './security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveStatic(res, reqPath) {
  const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const full = path.resolve(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    return false;
  }
  const ext = path.extname(full);
  const content = fs.readFileSync(full);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  res.end(content);
  return true;
}

export function createApp({
  dataDir,
  defaultCwd,
  authToken = process.env.AEC_AUTH_TOKEN || '',
  allowedRoots = parseAllowedRoots(process.env.AEC_ALLOWED_ROOTS || ''),
  disableShell = process.env.AEC_DISABLE_SHELL === 'true' || process.env.AEC_DISABLE_SHELL === '1',
  demoMode = process.env.AEC_DEMO_MODE === 'true' || process.env.AEC_DEMO_MODE === '1',
} = {}) {
  const resolvedDataDir = dataDir || path.resolve(__dirname, '../data');
  const resolvedDefaultCwd = defaultCwd || process.cwd();
  const dbPath = path.join(resolvedDataDir, 'bus.sqlite');
  const resolvedRoots = Array.isArray(allowedRoots) ? allowedRoots : parseAllowedRoots(allowedRoots);
  const resolvedAuthToken = String(authToken || '').trim();

  const bus = new StrategyBusG(dbPath);
  const executor = new RunExecutor({
    bus,
    dataDir: resolvedDataDir,
    defaultCwd: resolvedDefaultCwd,
    allowedRoots: resolvedRoots,
    disableShell,
    demoMode,
  });
  const mergeQueue = new SerialMergeQueue({ bus, defaultCwd: resolvedDefaultCwd, disableShell });
  const advisor = new SidecarAdvisorM1({ bus });
  const verifier = new DenoisedVerifierM3({ bus });
  const distiller = new CognitionDistillerM4({ bus, dataDir: resolvedDataDir });
  const recoveredOrphans = executor.recoverOrphans();
  const availableClis = detectAvailableClis({ dataDir: resolvedDataDir, disableShell });
  const autopilot = new Autopilot({
    bus,
    executor,
    mergeQueue,
    advisor,
    verifier,
    distiller,
    availableClis,
    disableShell: demoMode ? false : disableShell,
  });

  // Keep fresh canvas clean; only seed baseline convention (or rich sample topology in AEC_DEMO_MODE)
  if (bus.listMemoryRules({ activeOnly: false }).length === 0) {
    bus.addMemoryRule({
      tier: 'pinned',
      rule_text: '所有跨任务协作仅传递结构化变更摘要与验证结果，不传递冗长原始日志。',
    });
  }

  const buildDemoPipeline = ({ liveRun = false } = {}) => {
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
        summary: '完成 60fps 极光边框、流光光珠与自适应居中缩放。',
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
        summary: '全链路 9/9 集成测试全绿，RSI 自进化闭环验证通过。',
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
        cwd: resolvedDefaultCwd,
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

    // 7-stage multi-parallel + multi-serial + multi-fan-in DAG (21 directed edges)
    const links = [
      // Stage 1 -> Stage 2 (1 -> 4 fan-out)
      ['s1_plan', 's2_auth'],
      ['s1_plan', 's2_db'],
      ['s1_plan', 's2_ui'],
      ['s1_plan', 's2_api'],
      // Stage 2 -> Stage 3 (4 parallel serial relays)
      ['s2_auth', 's3_gateway'],
      ['s2_db', 's3_store'],
      ['s2_ui', 's3_canvas'],
      ['s2_api', 's3_sdk'],
      // Stage 3 -> Stage 4 (4 parallel verifications + cross-branch security review)
      ['s3_gateway', 's4_bench'],
      ['s3_store', 's4_dbtest'],
      ['s3_gateway', 's4_review'],
      ['s3_canvas', 's4_review'],
      ['s3_sdk', 's4_compat'],
      // Stage 4 -> Stage 5 (2 subsystem fan-ins)
      ['s4_bench', 's5_merge_be'],
      ['s4_dbtest', 's5_merge_be'],
      ['s4_review', 's5_merge_fe'],
      ['s4_compat', 's5_merge_fe'],
      // Stage 5 -> Stage 6 (full-stack E2E + red-team fan-in)
      ['s5_merge_be', 's6_e2e'],
      ['s5_merge_fe', 's6_e2e'],
      ['s5_merge_be', 's6_redteam'],
      ['s5_merge_fe', 's6_redteam'],
      // Stage 6 -> Stage 7 (final release fan-in)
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
  };

  const resetDemoWorkspace = ({ liveRun = false } = {}) => {
    executor.shutdownAll();
    bus.db.exec(`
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
    return buildDemoPipeline({ liveRun });
  };

  if (demoMode && bus.listNodes({ includeArchived: true }).length === 0) {
    bus.setSwitch('max_concurrent_runs', 6, { source: 'manual', recordHistory: false });
    buildDemoPipeline({ liveRun: false });
  }

  // SSE clients
  const sseClients = new Set();

  const broadcastSse = (eventName, data) => {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  bus.on('bus:event', (evt) => broadcastSse('bus', evt));
  executor.on('terminal:chunk', (chunk) => broadcastSse('terminal', chunk));

  const expectedSession = resolvedAuthToken ? deriveSessionCookie(resolvedAuthToken) : '';

  const isAuthorized = (req) => {
    if (!resolvedAuthToken) return true;
    const authHeader = String(req.headers.authorization || '');
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (timingSafeTokenEqual(token, resolvedAuthToken)) return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.aec_sess && timingSafeTokenEqual(cookies.aec_sess, expectedSession)) {
      return true;
    }
    return false;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    try {
      // Unauthenticated health probe (for Docker / K8s / Cloud load balancers)
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          version: PKG_VERSION,
          auth_required: Boolean(resolvedAuthToken),
          shell_disabled: Boolean(disableShell),
        });
      }

      // Cloud auth login endpoint (sets HttpOnly SameSite=Strict cookie)
      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        if (!resolvedAuthToken) return sendJson(res, 200, { ok: true, auth_required: false });
        if (!timingSafeTokenEqual(String(body.token || ''), resolvedAuthToken)) {
          return sendJson(res, 401, { error: 'Invalid access token' });
        }
        const isHttps =
          Boolean(req.socket?.encrypted) ||
          String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
        const secureAttr = isHttps ? '; Secure' : '';
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': `aec_sess=${expectedSession}; Path=/; HttpOnly; SameSite=Strict${secureAttr}`,
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      // Protect all /api/* routes when AEC_AUTH_TOKEN is enabled
      if (pathname.startsWith('/api/') && !isAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized: provide Bearer token or sign in' });
      }

      // SSE stream
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ recovered_orphans: recoveredOrphans })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'GET' && pathname === '/api/snapshot') {
        return sendJson(res, 200, {
          version: PKG_VERSION,
          demo_mode: Boolean(demoMode),
          ...bus.getSnapshot(),
          available_clis: availableClis,
          default_cwd: resolvedDefaultCwd,
          recovered_orphans: recoveredOrphans,
        });
      }

      // Machine-readable self-describing API schema for external AI Agents
      if (method === 'GET' && pathname === '/api/schema') {
        return sendJson(res, 200, {
          name: 'AntiEntropyCanvas',
          version: PKG_VERSION,
          schema_version: '1.0',
          providers_config: 'cli-providers.json (override: data/cli-providers.json)',
          providers_schema: 'cli-providers.schema.json',
          available_clis: availableClis,
          endpoints: [
            { method: 'POST', path: '/api/launch', body: { goal: 'string (required)', cwd: 'string?', cli: 'auto|<provider_id>?', verify_cmd: 'string?' }, description: 'One-line Autopilot goal launcher' },
            { method: 'GET', path: '/api/snapshot', description: 'Full Bus G state projection (nodes, edges, runs, artifacts, decisions, proposals, verifications, memory_rules, switches, telemetry)' },
            { method: 'GET', path: '/api/events', description: 'SSE real-time stream (bus events, rsi.pulse, terminal chunks)' },
            { method: 'POST', path: '/api/nodes', body: { title: 'string', cli_type: 'string', cwd: 'string?', prompt: 'string?', command: 'string?', verify_cmd: 'string?', isolate_worktree: 'boolean?' } },
            { method: 'POST', path: '/api/nodes/:id/run', description: 'Start an isolated CLI run for a node' },
            { method: 'POST', path: '/api/edges', body: { source_id: 'string', target_id: 'string' }, description: 'Connect structured Artifact Envelope flow between nodes' },
            { method: 'POST', path: '/api/runs/:runId/merge', description: 'Enqueue ReadyToMerge branch into SerialMergeQueue' },
            { method: 'POST', path: '/api/decisions/:id/resolve', body: { status: 'approved|rejected', reason: 'string?', pin_rule: 'boolean?' } },
            { method: 'POST', path: '/api/proposals/:id/resolve', body: { status: 'approved|rejected', reason: 'string?', pin_rule: 'boolean?' } },
            { method: 'POST', path: '/api/memory', body: { tier: 'pinned|distilled', rule_text: 'string' } },
            { method: 'GET', path: '/api/telemetry', description: 'Mature-window ground truth metrics (Loss Mask = 0)' },
            { method: 'POST', path: '/api/outer/m1/analyze', description: 'Run M1 sidecar strategy advisor' },
            { method: 'POST', path: '/api/outer/m3/verify', body: { min_samples: 'integer 1..100?' }, description: 'Run M3 denoised verifier & guardrail rollback' },
            { method: 'POST', path: '/api/outer/m4/distill', description: 'Run M4 fixed-length cognition distiller' },
          ],
          runtime_env_contract: [
            'AEC_RUN_ID',
            'AEC_NODE_ID',
            'AEC_PORT_OFFSET',
            'AEC_WORKTREE',
            'AEC_CONTEXT_FILE',
            'AEC_UPSTREAM_JSON',
            'AEC_G4_RULES',
          ],
        });
      }

      // First-Principles One-Line Goal Launcher
      if (method === 'POST' && pathname === '/api/launch') {
        const body = await readJsonBody(req);
        const safeCwd = assertAllowedPath(body.cwd || resolvedDefaultCwd, resolvedRoots);
        const launched = autopilot.launchGoal({
          goal: body.goal,
          cwd: safeCwd,
          cli: body.cli || 'auto',
          verifyCmd: body.verify_cmd || '',
          command: body.command || '',
        });
        return sendJson(res, 201, launched);
      }

      // Nodes
      if (method === 'POST' && pathname === '/api/nodes') {
        const body = await readJsonBody(req);
        const safeCwd = assertAllowedPath(body.cwd || resolvedDefaultCwd, resolvedRoots);
        const node = bus.createNode({ ...body, cwd: safeCwd });
        return sendJson(res, 201, node);
      }

      const nodeMatch = pathname.match(/^\/api\/nodes\/([^/]+)$/);
      if (nodeMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        if (body.cwd !== undefined) {
          body.cwd = assertAllowedPath(body.cwd, resolvedRoots);
        }
        const updated = bus.updateNode(nodeMatch[1], body);
        return updated ? sendJson(res, 200, updated) : sendJson(res, 404, { error: 'Node not found' });
      }
      if (nodeMatch && method === 'DELETE') {
        const ok = bus.deleteNode(nodeMatch[1]);
        return ok ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'Node not found' });
      }

      // Run a node
      const nodeRunMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/run$/);
      if (nodeRunMatch && method === 'POST') {
        const run = executor.startNodeRun(nodeRunMatch[1]);
        return sendJson(res, 202, run);
      }

      // Edges
      if (method === 'POST' && pathname === '/api/edges') {
        const body = await readJsonBody(req);
        const edge = bus.createEdge(body.source_id, body.target_id, body.label || 'artifact');
        return sendJson(res, 201, edge);
      }
      const edgeMatch = pathname.match(/^\/api\/edges\/([^/]+)$/);
      if (edgeMatch && method === 'DELETE') {
        const ok = bus.deleteEdge(edgeMatch[1]);
        return ok ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'Edge not found' });
      }

      // Reversible Capsules
      if (method === 'POST' && pathname === '/api/capsules/collapse') {
        const body = await readJsonBody(req);
        const capsule = bus.collapseToCapsule(body.node_ids || [], body.title || 'Settled Capsule');
        return sendJson(res, 201, capsule);
      }
      const expandMatch = pathname.match(/^\/api\/capsules\/([^/]+)\/expand$/);
      if (expandMatch && method === 'POST') {
        const out = bus.expandCapsule(expandMatch[1]);
        return sendJson(res, 200, out);
      }

      // Runs: log, input, cancel, merge
      const runLogMatch = pathname.match(/^\/api\/runs\/([^/]+)\/log$/);
      if (runLogMatch && method === 'GET') {
        return sendJson(res, 200, {
          run_id: runLogMatch[1],
          content: executor.getRingBuffer(runLogMatch[1]),
        });
      }
      const runInputMatch = pathname.match(/^\/api\/runs\/([^/]+)\/input$/);
      if (runInputMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const out = executor.sendInput(runInputMatch[1], String(body.text ?? ''));
        return sendJson(res, 200, out);
      }
      const runCancelMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
      if (runCancelMatch && method === 'POST') {
        const out = executor.cancelRun(runCancelMatch[1]);
        return sendJson(res, 200, out);
      }
      const runMergeMatch = pathname.match(/^\/api\/runs\/([^/]+)\/merge$/);
      if (runMergeMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const out = await mergeQueue.enqueue(runMergeMatch[1], { verifyCmd: body.verify_cmd || '' });
        return sendJson(res, out.ok ? 200 : 409, out);
      }

      // Decisions (M2 HITL Gate)
      const decResolveMatch = pathname.match(/^\/api\/decisions\/([^/]+)\/resolve$/);
      if (decResolveMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const out = bus.resolveDecision(decResolveMatch[1], {
          status: body.status,
          reason: body.reason || '',
          pinRule: Boolean(body.pin_rule),
        });
        return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: 'Decision not found' });
      }

      // Memory Rules (G-4)
      if (method === 'POST' && pathname === '/api/memory') {
        const body = await readJsonBody(req);
        const rule = bus.addMemoryRule({
          tier: body.tier || 'pinned',
          rule_text: body.rule_text,
        });
        return sendJson(res, 201, rule);
      }
      const memMatch = pathname.match(/^\/api\/memory\/([^/]+)$/);
      if (memMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        const list = bus.toggleMemoryRule(memMatch[1], Boolean(body.active));
        return sendJson(res, 200, list);
      }

      // Outer-loop Switches
      if (method === 'PATCH' && pathname === '/api/switches') {
        const body = await readJsonBody(req);
        const updated = bus.setSwitch(body.key, body.value);
        return sendJson(res, 200, updated);
      }

      // Phase 2: Mature Telemetry, M1 Sidecar Advisor, G-1 Proposals, M4 Distiller
      if (method === 'GET' && pathname === '/api/telemetry') {
        return sendJson(res, 200, bus.getMatureTelemetry());
      }
      if (method === 'POST' && pathname === '/api/outer/m1/analyze') {
        const body = await readJsonBody(req);
        let windowRuns;
        if (body.window_runs !== undefined) {
          const n = Number(body.window_runs);
          if (!Number.isInteger(n) || n < 1 || n > 500) {
            return sendJson(res, 400, { error: 'window_runs must be an integer between 1 and 500' });
          }
          windowRuns = n;
        }
        let staleRuleAgeDays;
        if (body.stale_rule_age_days !== undefined) {
          const d = Number(body.stale_rule_age_days);
          if (!Number.isFinite(d) || d < 0 || d > 3650) {
            return sendJson(res, 400, { error: 'stale_rule_age_days must be between 0 and 3650' });
          }
          staleRuleAgeDays = d;
        }
        const out = advisor.analyze({ windowRuns, staleRuleAgeDays });
        return sendJson(res, 200, out);
      }
      if (method === 'POST' && pathname === '/api/outer/m4/distill') {
        const body = await readJsonBody(req);
        let windowRuns;
        if (body.window_runs !== undefined) {
          const n = Number(body.window_runs);
          if (!Number.isInteger(n) || n < 1 || n > 500) {
            return sendJson(res, 400, { error: 'window_runs must be an integer between 1 and 500' });
          }
          windowRuns = n;
        }
        const out = distiller.distill({ windowRuns });
        return sendJson(res, 200, out);
      }
      if (method === 'GET' && pathname === '/api/verifications') {
        return sendJson(res, 200, {
          switch_history: bus.listSwitchHistory(null, 30),
          verifications: bus.listVerifications(30),
        });
      }
      if (method === 'POST' && pathname === '/api/outer/m3/verify') {
        const body = await readJsonBody(req);
        let minSamples;
        if (body.min_samples !== undefined) {
          const n = Number(body.min_samples);
          if (!Number.isInteger(n) || n < 1 || n > 100) {
            return sendJson(res, 400, { error: 'min_samples must be an integer between 1 and 100' });
          }
          minSamples = n;
        }
        const out = verifier.verify({ minSamples });
        return sendJson(res, 200, out);
      }

      // Demo-mode interactive scenarios (only active when AEC_DEMO_MODE=true)
      if (demoMode && method === 'POST' && pathname === '/api/demo/simulate-rsi') {
        const nodes = bus.listNodes();
        const targetNode = nodes[0] || bus.createNode({ title: '并发演示节点', cli_type: 'codex', cwd: resolvedDefaultCwd });

        // 1. Simulate a risky concurrency bump (current -> 12) that causes 2 merge conflicts + 1 failure
        const prevConcurrency = bus.getSwitches().max_concurrent_runs?.value ?? 6;
        const riskyConcurrency = Math.max(12, Number(prevConcurrency) + 4);
        bus.setSwitch('max_concurrent_runs', riskyConcurrency, { source: 'manual' });
        bus.createRun({ node_id: targetNode.id, cli_type: 'codex', status: 'Conflict' });
        bus.createRun({ node_id: targetNode.id, cli_type: 'codex', status: 'Conflict' });
        bus.createRun({ node_id: targetNode.id, cli_type: 'codex', status: 'Failed' });

        // 2. M3 detects guardrail breach and auto-rolls back to prevConcurrency
        const m3 = verifier.verify({ minSamples: 3 });
        // 3. M4 distills the rollback lesson into G-4 memory
        const m4 = distiller.distill();
        // 4. M1 proposes stepping down concurrency further if conflict rate remains high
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
        return sendJson(res, 200, { ok: true, m3, m4, m1 });
      }

      if (demoMode && method === 'POST' && pathname === '/api/demo/launch-pipeline') {
        const created = resetDemoWorkspace({ liveRun: true });
        const rootRun = executor.startNodeRun(created.s1_plan.id);
        bus._emitChange('demo.pipeline', { root_node_id: created.s1_plan.id, total_nodes: 18 });
        return sendJson(res, 201, {
          ok: true,
          total_nodes: 18,
          root_node: created.s1_plan,
          initial_run: rootRun,
        });
      }

      if (demoMode && method === 'POST' && pathname === '/api/demo/reset') {
        resetDemoWorkspace({ liveRun: false });
        bus._emitChange('demo.reset', { ok: true });
        return sendJson(res, 200, { ok: true });
      }

      // Live visual demo pulse (non-destructive: broadcasts kinetic RSI stages over SSE)
      if (method === 'POST' && pathname === '/api/outer/demo-pulse') {
        const steps = [
          {
            delay: 0,
            stage: 'verify',
            tone: 'ok',
            title: '去噪验真通过 · 策略已固化复利',
            detail: '冲突率 0% · 一次通过率稳定提升',
          },
          {
            delay: 1500,
            stage: 'distill',
            tone: 'aurora',
            title: '定长蒸馏完成 · 注入新一代节点记忆',
            detail: '提炼高胜率引擎画像与边界约定',
          },
          {
            delay: 3000,
            stage: 'advise',
            tone: 'warn',
            title: '旁路巡检完毕 · 复杂度守恒健康',
            detail: '当前并发与隔离策略处于帕累托最优区间',
          },
        ];
        for (const s of steps) {
          setTimeout(() => {
            bus._emitChange('rsi.pulse', {
              stage: s.stage,
              tone: s.tone,
              title: s.title,
              detail: s.detail,
              demo: true,
            });
          }, s.delay);
        }
        return sendJson(res, 202, { ok: true, stages: steps.length });
      }
      const propResolveMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/resolve$/);
      if (propResolveMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const out = bus.resolveProposal(propResolveMatch[1], {
          status: body.status,
          reason: body.reason || '',
          pinRule: Boolean(body.pin_rule),
        });
        return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: 'Proposal not found' });
      }

      // Static frontend
      if (method === 'GET' && serveStatic(res, pathname)) {
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
      sendJson(res, code, { error: err.message || 'Bad Request' });
    }
  });

  const close = () =>
    new Promise((resolve) => {
      autopilot.close();
      for (const client of sseClients) {
        try {
          client.end();
        } catch {}
      }
      sseClients.clear();
      executor.shutdownAll();
      server.close(() => {
        bus.close();
        resolve();
      });
    });

  return { server, bus, executor, mergeQueue, advisor, verifier, distiller, autopilot, close };
}

// Direct CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4310);
  const host = process.env.HOST || '127.0.0.1';
  const app = createApp({ defaultCwd: process.env.AEC_DEFAULT_CWD || process.cwd() });

  app.server.listen(port, host, () => {
    console.log(`[AntiEntropyCanvas] Bus G Daemon running at http://${host}:${port}`);
  });

  const onSignal = async () => {
    console.log('\n[AntiEntropyCanvas] Shutting down cleanly...');
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}
