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
      {
        key: 'plan',
        title: '1. 需求拆解与写域划分 · AGY',
        cli_type: 'agy',
        prompt: '拆分限流网关、前端状态机与 OpenAPI 契约 3 条互不重叠的并发写域',
        x: 60,
        y: 250,
        summary: '已划定 3 条独立写域：后端中间件 / 前端画布 / 协议 Schema，无共享文件冲突。',
        files: ['docs/spec.md'],
      },
      {
        key: 'be',
        title: '2A. 后端限流中间件 · Codex',
        cli_type: 'codex',
        prompt: '在独立 Worktree 实现滑动窗口限流与熔断策略',
        x: 440,
        y: 40,
        summary: '完成令牌桶 + 滑动窗口限流核心逻辑，端口隔离 +101，零侵入主干。',
        files: ['src/rate-limit.mjs'],
      },
      {
        key: 'fe',
        title: '2B. 前端状态与动效 · Claude',
        cli_type: 'claude',
        prompt: '实现 macOS 极光状态反馈与错误边界提示',
        x: 440,
        y: 250,
        summary: '完成限流提示 Toast 与降级骨架屏组件，帧率稳定 60fps。',
        files: ['public/app.js', 'public/styles.css'],
      },
      {
        key: 'contract',
        title: '2C. OpenAPI 契约同步 · OpenCode',
        cli_type: 'opencode',
        prompt: '更新接口 Schema 与限流错误码文档',
        x: 440,
        y: 460,
        summary: '同步 429 限流响应头规范与 JSON Schema 校验规则。',
        files: ['cli-providers.schema.json', 'docs/API.md'],
      },
      {
        key: 'bench',
        title: '3A. 并发压测与单测 · Shell',
        cli_type: 'shell',
        prompt: '执行 500 QPS 边界压测与单元测试',
        x: 820,
        y: 40,
        summary: '压测通过：P99 延迟 11ms，14/14 单测全绿，无内存泄漏。',
        files: ['test/rate-limit.test.mjs'],
      },
      {
        key: 'review',
        title: '3B. 交叉安全与视觉审查 · AGY',
        cli_type: 'agy',
        prompt: '对前端改动与鉴权边界执行双模型交叉审查',
        x: 820,
        y: 250,
        summary: '交叉审查通过：无 XSS 风险，符合 macOS HIG 对比度与排版规范。',
        files: [],
      },
      {
        key: 'merge',
        title: '4. 多路汇流 · 串行合入复验',
        cli_type: 'shell',
        prompt: '等待 3 条支路全部达标后串行 Rebase 合入并执行组合复验',
        x: 1200,
        y: 250,
        summary: '3 路分支按序串行合入主干，组合复验全绿，已计入成熟真值窗。',
        files: ['src/rate-limit.mjs', 'public/app.js', 'test/rate-limit.test.mjs'],
      },
      {
        key: 'release',
        title: '5. 更新日志与版本发布 · Codex',
        cli_type: 'codex',
        prompt: '自动汇总 8 节点结构化 Artifact 生成 CHANGELOG 并归档',
        x: 1580,
        y: 250,
        summary: '已汇总全部支路结构化摘要写入 CHANGELOG，触发后台 RSI 经验蒸馏。',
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

    // Fan-out (1 -> 3) -> Serial relay (2A->3A, 2B->3B) -> Fan-in (3A,3B,2C -> 4) -> Serial finish (4 -> 5)
    const links = [
      ['plan', 'be'],
      ['plan', 'fe'],
      ['plan', 'contract'],
      ['be', 'bench'],
      ['fe', 'review'],
      ['bench', 'merge'],
      ['review', 'merge'],
      ['contract', 'merge'],
      ['merge', 'release'],
    ];
    for (const [src, dst] of links) {
      bus.createEdge(created[src].id, created[dst].id, 'artifact');
    }

    if (!liveRun) {
      bus.addMemoryRule({
        tier: 'distilled',
        rule_text: '[优等生画像] 3 路并行 + 串行汇流拓扑在近期成熟任务中一次通过率 100%，零合入冲突。',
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
    bus.setSwitch('max_concurrent_runs', 4, { source: 'manual', recordHistory: false });
    return buildDemoPipeline({ liveRun });
  };

  if (demoMode && bus.listNodes({ includeArchived: true }).length === 0) {
    bus.setSwitch('max_concurrent_runs', 4, { source: 'manual', recordHistory: false });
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

        // 1. Simulate a risky concurrency bump (3 -> 6) that causes 2 merge conflicts + 1 failure
        bus.setSwitch('max_concurrent_runs', 6, { source: 'manual' });
        bus.createRun({ node_id: targetNode.id, cli_type: 'codex', status: 'Conflict' });
        bus.createRun({ node_id: targetNode.id, cli_type: 'codex', status: 'Conflict' });
        bus.createRun({ node_id: targetNode.id, cli_type: 'codex', status: 'Failed' });

        // 2. M3 detects guardrail breach and auto-rolls back to 3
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
            detail: `max_concurrent_runs: 6 → 3（自动回滚 ${m3.rolled_back} 项）`,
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
        const rootRun = executor.startNodeRun(created.plan.id);
        bus._emitChange('demo.pipeline', { root_node_id: created.plan.id, total_nodes: 8 });
        return sendJson(res, 201, {
          ok: true,
          total_nodes: 8,
          root_node: created.plan,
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
