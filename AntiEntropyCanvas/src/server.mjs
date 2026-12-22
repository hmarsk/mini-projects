import { listBlueprints, saveBlueprint } from './blueprints.mjs';
import { exportReport } from './report.mjs';
import { getArenaScorecard } from './autopilot.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { detectAvailableClis, loadCliProviders } from './adapters.mjs';
import { planGoalTopology } from './planner.mjs';
import { resetDemoWorkspace, seedClosedLoopShowcase, simulateDemoRsi } from './demo-scenarios.mjs';
import { createWorkspaceContext, WorkspacePool } from './workspace-pool.mjs';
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

const PLAN_BODY = { goal: 'string (required)', cwd: 'string?', cli: 'auto|<provider_id>?', verify_cmd: 'string?', cross_review: 'boolean?' };
const NODE_FIELDS = {
  title: 'string?', cli_type: 'string?', cwd: 'string?', prompt: 'string?', command: 'string?',
  verify_cmd: 'string?', isolate_worktree: 'boolean?',
  meta: { owned_paths: 'string[]?', budget: 'object?', role: 'string?', track: 'string?' },
  x: 'number?', y: 'number?', width: 'number?', height: 'number?',
};
const NODE_INPUT = { ...NODE_FIELDS, id: 'string?', type: 'string?' };

function pickNodeInput(body, fields = NODE_INPUT, prefix = '') {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected node input object');
  for (const key of Object.keys(body)) {
    if (!Object.hasOwn(fields, key)) throw new Error(`Node field is not editable: ${prefix}${key}`);
    if (key === 'meta') pickNodeInput(body.meta, fields.meta, 'meta.');
  }
  return body;
}
const RESOLUTION = { status: 'approved|rejected', reason: 'string?', pin_rule: 'boolean?' };
const REQUIREMENT_FIELDS = { workflow_id: 'string?', node_id: 'string?' };
const ASSUMPTION_FIELDS = { workflow_id: 'string?', source_node_id: 'string?', dependent_node_ids: 'string[]?',
  status: 'unverified|confirmed|refuted?', evidence_note: 'string?' };
const API_ENDPOINTS = [
  { method: 'GET', path: '/api/requirements', query: { workflow_id: 'string?' } },
  { method: 'POST', path: '/api/requirements', body: { ...REQUIREMENT_FIELDS, text: 'string' } },
  { method: 'PATCH', path: '/api/requirements/:id', body: { ...REQUIREMENT_FIELDS, text: 'string?',
    status: 'pending|in_progress|verified|unverified|drifted?', evidence_run_id: 'string?', evidence_note: 'string?' } },
  { method: 'DELETE', path: '/api/requirements/:id' },
  { method: 'GET', path: '/api/assumptions', query: { workflow_id: 'string?' } },
  { method: 'POST', path: '/api/assumptions', body: { ...ASSUMPTION_FIELDS, statement: 'string' } },
  { method: 'PATCH', path: '/api/assumptions/:id', body: { ...ASSUMPTION_FIELDS, statement: 'string?' } },
  { method: 'DELETE', path: '/api/assumptions/:id' },
  { method: 'GET', path: '/api/edges/:id/context' },
  { method: 'PATCH', path: '/api/edges/:id', body: { context_config: {
    excluded_fields: '(summary|changed_files|assertions|open_risks)[]?', pinned_note: 'string <=600?', max_summary_chars: 'positive integer?' } } },
  { method: 'POST', path: '/api/arena', body: { goal: 'string', cwd: 'Git workspace?', clis: 'string[] (min 2)', command: 'string (required for shell only)', verify_cmd: 'string?' } },
  { method: 'GET', path: '/api/arena/:arenaId' },
  { method: 'POST', path: '/api/arena/:arenaId/select', body: { winner_node_id: 'string', ignore_budget: 'boolean?', ignore_taint: 'boolean?' } },
  { method: 'GET', path: '/api/health' },
  { method: 'POST', path: '/api/auth/login', body: { token: 'string' } },
  { method: 'GET', path: '/api/schema' },
  { method: 'GET', path: '/api/boards', local_only: true, description: 'Select via X-Workspace-Id or ?board=' },
  { method: 'POST', path: '/api/boards', local_only: true, body: { id: 'string', name: 'string' } },
  { method: 'GET', path: '/api/blueprints' },
  { method: 'POST', path: '/api/blueprints', body: { name: 'string?', workflow_id: 'string?' } },
  { method: 'POST', path: '/api/blueprints/:id/apply', body: { goal: 'string', cwd: 'string?' } },
  { method: 'GET', path: '/api/export/report', query: { workflow_id: 'string?' } },
  { method: 'GET', path: '/api/snapshot', description: 'Full Bus G state projection' },
  { method: 'GET', path: '/api/events', description: 'SSE stream (hello, bus, terminal)' },
  { method: 'POST', path: '/api/plan', body: PLAN_BODY },
  { method: 'POST', path: '/api/launch', body: { ...PLAN_BODY, command: 'string?' } },
  { method: 'POST', path: '/api/nodes/rerun-stale' },
  { method: 'POST', path: '/api/nodes', body: NODE_INPUT },
  { method: 'PATCH', path: '/api/nodes/:id', body: NODE_FIELDS },
  { method: 'DELETE', path: '/api/nodes/:id' },
  { method: 'POST', path: '/api/nodes/:id/run' },
  { method: 'POST', path: '/api/nodes/:id/retry', body: { mode: 'inplace|fork?', feedback: 'string?' } },
  { method: 'POST', path: '/api/edges', body: { source_id: 'string', target_id: 'string', label: 'string?' } },
  { method: 'DELETE', path: '/api/edges/:id' },
  { method: 'POST', path: '/api/capsules/collapse', body: { node_ids: 'string[]', title: 'string?' } },
  { method: 'POST', path: '/api/capsules/:id/expand' },
  { method: 'GET', path: '/api/runs/:runId/log' },
  { method: 'GET', path: '/api/runs/:runId/diff' },
  { method: 'POST', path: '/api/runs/:runId/input', body: { text: 'string' } },
  { method: 'POST', path: '/api/runs/:runId/cancel' },
  { method: 'POST', path: '/api/runs/:runId/merge', body: { verify_cmd: 'string?', ignore_budget: 'boolean?', ignore_taint: 'boolean?' } },
  { method: 'POST', path: '/api/decisions/:id/resolve', body: RESOLUTION },
  { method: 'POST', path: '/api/proposals/:id/resolve', body: RESOLUTION },
  { method: 'POST', path: '/api/memory', body: { tier: 'pinned|distilled?', rule_text: 'string' } },
  { method: 'PATCH', path: '/api/memory/:id', body: { active: 'boolean' }, description: '启用或停用记忆规则，不存在时返回 404' },
  { method: 'DELETE', path: '/api/memory/:id', description: '删除记忆规则，不存在时返回 404' },
  { method: 'PATCH', path: '/api/switches', body: { key: 'string', value: 'any' } },
  { method: 'GET', path: '/api/telemetry' },
  { method: 'GET', path: '/api/verifications' },
  { method: 'POST', path: '/api/outer/m1/analyze', body: { window_runs: 'integer 1..500?', stale_rule_age_days: 'number 0..3650?' } },
  { method: 'POST', path: '/api/outer/m3/verify', body: { min_samples: 'integer 1..100?' } },
  { method: 'POST', path: '/api/outer/m4/distill', body: { window_runs: 'integer 1..500?' } },
  { method: 'POST', path: '/api/outer/demo-pulse' },
  { method: 'POST', path: '/api/demo/simulate-rsi', demo_only: true },
  { method: 'POST', path: '/api/demo/launch-closed-loop', demo_only: true },
  { method: 'POST', path: '/api/demo/launch-pipeline', demo_only: true },
  { method: 'POST', path: '/api/demo/reset', demo_only: true },
];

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
    const chunks = [];
    let bytes = 0;
    let oversized = false;
    req.on('data', (chunk) => {
      if (oversized) return;
      bytes += chunk.byteLength;
      if (bytes > 2 * 1024 * 1024) {
        oversized = true;
        chunks.length = 0;
        req.resume();
        return reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (oversized) return;
      const raw = Buffer.concat(chunks).toString('utf8');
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

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
};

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
  multiTenant = process.env.AEC_MULTI_TENANT === 'true' || process.env.AEC_MULTI_TENANT === '1',
} = {}) {
  const resolvedDataDir = dataDir || path.resolve(__dirname, '../data');
  const resolvedDefaultCwd = defaultCwd || process.cwd();
  const resolvedRoots = Array.isArray(allowedRoots) ? allowedRoots : parseAllowedRoots(allowedRoots);
  const resolvedAuthToken = String(authToken || '').trim();
  const enablePool = Boolean(multiTenant || demoMode);
  const availableClis = demoMode
    ? Object.fromEntries(loadCliProviders({ dataDir: resolvedDataDir }).map(({ id, label, priority, type }) =>
      [id, { id, label, priority, type, available: true }]))
    : detectAvailableClis({ dataDir: resolvedDataDir, disableShell });

  const defaultCtx = createWorkspaceContext({
    wsId: 'default',
    sharedChains: new Map(),
    local: !enablePool,
    dataDir: resolvedDataDir,
    defaultCwd: resolvedDefaultCwd,
    allowedRoots: resolvedRoots,
    disableShell,
    demoMode,
    availableClis,
  });

  const pool = new WorkspacePool({
    defaultCtx,
    local: !enablePool,
    sessionsDir: path.join(resolvedDataDir, enablePool ? 'sessions' : 'boards'),
    defaultCwd: resolvedDefaultCwd,
    allowedRoots: resolvedRoots,
    disableShell,
    demoMode,
    availableClis,
  });

  const expectedSession = resolvedAuthToken ? deriveSessionCookie(resolvedAuthToken) : '';
  const wsSigningKey = resolvedAuthToken || crypto.randomBytes(24).toString('hex');
  const signWsId = (id) =>
    `${id}.${crypto.createHmac('sha256', wsSigningKey).update(id).digest('hex').slice(0, 16)}`;
  const verifySignedWsCookie = (rawCookie) => {
    if (!rawCookie || typeof rawCookie !== 'string') return '';
    const dot = rawCookie.lastIndexOf('.');
    if (dot <= 0) return '';
    const id = rawCookie.slice(0, dot);
    const expected = signWsId(id);
    return timingSafeTokenEqual(rawCookie, expected) ? id : '';
  };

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

  const failures = new Map();
  function recentFailures(ip) {
    const recent = (failures.get(ip) || []).filter((time) => time > Date.now() - 60_000);
    if (recent.length) failures.set(ip, recent);
    else failures.delete(ip);
    return recent;
  }
  const sweep = setInterval(() => {
    for (const ip of failures.keys()) recentFailures(ip);
  }, 60_000).unref();

  const server = http.createServer(async (req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    try {
      const origin = req.headers.origin;
      if (origin !== undefined && pathname.startsWith('/api/') && ['POST', 'PATCH', 'DELETE'].includes(method)) {
        if (!URL.canParse(origin) || new URL(origin).host !== req.headers.host) {
          return sendJson(res, 403, { error: 'Invalid Origin' });
        }
      }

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
        const ip = req.socket.remoteAddress;
        const recent = recentFailures(ip);
        if (recent.length >= 10) return sendJson(res, 429, { error: 'Too many login attempts' });
        if (!timingSafeTokenEqual(String(body.token || ''), resolvedAuthToken)) {
          failures.set(ip, [...recent, Date.now()]);
          return sendJson(res, 401, { error: 'Invalid access token' });
        }
        failures.delete(ip);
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

      // Resolve isolated workspace context (signed aec_ws cookie prevents cross-visitor spoofing)
      const cookies = parseCookies(req.headers.cookie);
      let signedWsId = verifySignedWsCookie(cookies.aec_ws);
      if (enablePool && !signedWsId && (pathname === '/' || (!resolvedAuthToken && pathname.startsWith('/api/')))) {
        signedWsId = 'ws_' + crypto.randomBytes(10).toString('hex');
        res.setHeader('Set-Cookie', 'aec_ws=' + signWsId(signedWsId) + '; Path=/; HttpOnly; SameSite=Lax');
      }
      if (!pathname.startsWith('/api/')) {
        if (method === 'GET' && serveStatic(res, pathname)) return;
        return sendJson(res, 404, { error: 'Not Found' });
      }
      if (pathname === '/api/boards') {
        if (enablePool) return sendJson(res, 403, { error: 'Local boards only' });
        if (method === 'GET') return sendJson(res, 200, { boards: pool.listBoards() });
        if (method === 'POST') return sendJson(res, 201, pool.createBoard(await readJsonBody(req)));
      }
      const headerWsId = String(req.headers['x-workspace-id'] || '').trim();
      // API authorization has already passed. Only token-protected sessions can use names.
      const reqWsId = enablePool
        ? signedWsId || (resolvedAuthToken && !/^ws_/i.test(headerWsId) && headerWsId) || 'default'
        : headerWsId || url.searchParams.get('board') || 'default';
      const ctx = pool.get(reqWsId);
      const {
        bus,
        executor,
        mergeQueue,
        advisor,
        verifier,
        distiller,
        autopilot,
        recoveredOrphans,
        sseClients,
      } = ctx;

      if (method === 'GET' && pathname === '/api/export/report') {
        return sendJson(res, 200, exportReport(bus, { workflow_id: url.searchParams.get('workflow_id') }));
      }
      if (pathname === '/api/blueprints') {
        if (method === 'GET') return sendJson(res, 200, { blueprints: listBlueprints(bus) });
        if (method === 'POST') return sendJson(res, 201, saveBlueprint(bus, await readJsonBody(req)));
      }
      const apply = pathname.match(/^\/api\/blueprints\/([^/]+)\/apply$/);
      if (method === 'POST' && apply) {
        const blueprint = listBlueprints(bus).find((bp) => bp.id === apply[1]);
        if (!blueprint) return sendJson(res, 404, { error: 'Blueprint not found' });
        const { goal, cwd } = await readJsonBody(req);
        const safeCwd = assertAllowedPath(cwd || resolvedDefaultCwd, resolvedRoots);
        return sendJson(res, 201, autopilot.launchGoal({ blueprint, goal, cwd: safeCwd }));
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
          schema_version: '1.4',
          providers_config: 'cli-providers.json (override: data/cli-providers.json)',
          providers_schema: 'cli-providers.schema.json',
          available_clis: availableClis,
          endpoints: API_ENDPOINTS.filter((e) => !(enablePool && e.local_only) && (demoMode || !e.demo_only)),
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

      // Preview AI Auto-Planner DAG without executing
      if (method === 'POST' && pathname === '/api/plan') {
        const body = await readJsonBody(req);
        const safeCwd = assertAllowedPath(body.cwd || resolvedDefaultCwd, resolvedRoots);
        const plan = planGoalTopology({
          goal: body.goal,
          cwd: safeCwd,
          availableClis,
          preferredCli: body.cli || 'auto',
          verifyCmd: body.verify_cmd || '',
          crossReview: Boolean(body.cross_review),
          disableShell: demoMode ? false : disableShell,
        });
        return sendJson(res, 200, plan);
      }

      // First-Principles One-Line Goal Launcher
      const ledger = pathname.match(/^\/api\/(requirements|assumptions)(?:\/([^/]+))?$/);
      if (ledger) {
        const [, name, id] = ledger;
        const reqs = name === 'requirements';
        if (!id && method === 'GET') {
          const filter = { workflowId: url.searchParams.get('workflow_id') };
          return sendJson(res, 200, { [name]: reqs ? bus.listRequirements(filter) : bus.listAssumptions(filter) });
        }
        if (!id && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 201, reqs ? bus.createRequirement(body) : bus.createAssumption(body));
        }
        if (id && method === 'PATCH') {
          const body = await readJsonBody(req);
          const row = reqs ? bus.updateRequirement(id, body) : bus.updateAssumption(id, body);
          return row ? sendJson(res, 200, row) : sendJson(res, 404, { error: 'Record not found' });
        }
        if (id && method === 'DELETE') {
          const ok = reqs ? bus.deleteRequirement(id) : bus.deleteAssumption(id);
          return ok ? sendJson(res, 200, { ok }) : sendJson(res, 404, { error: 'Record not found' });
        }
      }
      if (method === 'POST' && pathname === '/api/arena') {
        const { goal, cwd, clis, command, verify_cmd } = await readJsonBody(req);
        return sendJson(res, 201, autopilot.launchArena({ goal, cwd, clis, command, verifyCmd: verify_cmd }));
      }
      const arena = pathname.match(/^\/api\/arena\/([^/]+)(\/select)?$/);
      if (arena && !arena[2] && method === 'GET') {
        return sendJson(res, 200, { arena_id: arena[1], scorecard: getArenaScorecard(bus, arena[1]) });
      }
      if (arena?.[2] && method === 'POST') {
        const body = await readJsonBody(req);
        const out = await autopilot.selectArenaWinner({ arenaId: arena[1], winnerNodeId: body.winner_node_id,
          ignoreBudget: body.ignore_budget === true, ignoreTaint: body.ignore_taint === true });
        return sendJson(res, out.ok ? 200 : 409, out);
      }

      if (method === 'POST' && pathname === '/api/launch') {
        const body = await readJsonBody(req);
        const safeCwd = assertAllowedPath(body.cwd || resolvedDefaultCwd, resolvedRoots);
        const launched = autopilot.launchGoal({
          goal: body.goal,
          cwd: safeCwd,
          cli: body.cli || 'auto',
          verifyCmd: body.verify_cmd || '',
          command: body.command || '',
          crossReview: Boolean(body.cross_review),
        });
        return sendJson(res, 201, launched);
      }

      // Nodes
      if (method === 'POST' && pathname === '/api/nodes/rerun-stale') {
        const out = autopilot.rerunStaleNodes();
        return sendJson(res, 202, out);
      }
      if (method === 'POST' && pathname === '/api/nodes') {
        const body = pickNodeInput(await readJsonBody(req));
        const safeCwd = assertAllowedPath(body.cwd || resolvedDefaultCwd, resolvedRoots);
        const node = bus.createNode({ ...body, cwd: safeCwd });
        return sendJson(res, 201, node);
      }

      const nodeMatch = pathname.match(/^\/api\/nodes\/([^/]+)$/);
      if (nodeMatch && method === 'PATCH') {
        const body = pickNodeInput(await readJsonBody(req), NODE_FIELDS);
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

      // Run or Checkpoint Retry/Fork a node
      const nodeRunMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/run$/);
      if (nodeRunMatch && method === 'POST') {
        const run = executor.startNodeRun(nodeRunMatch[1]);
        return sendJson(res, 202, run);
      }
      const nodeRetryMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/retry$/);
      if (nodeRetryMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const mode = body.mode === 'fork' ? 'fork' : 'inplace';
        const out = autopilot.retryNode(nodeRetryMatch[1], {
          mode,
          extraFeedback: body.feedback || '',
        });
        return sendJson(res, 202, out);
      }

      // Edges
      if (method === 'POST' && pathname === '/api/edges') {
        const body = await readJsonBody(req);
        const edge = bus.createEdge(body.source_id, body.target_id, body.label || 'artifact');
        return sendJson(res, 201, edge);
      }
      const edgeMatch = pathname.match(/^\/api\/edges\/([^/]+)$/);
      const preview = pathname.match(/^\/api\/edges\/([^/]+)\/context$/);
      if (preview && method === 'GET') {
        const out = bus.getEdgeContextPreview(preview[1]);
        return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: 'Edge not found' });
      }
      if (edgeMatch && method === 'PATCH') {
        const edge = bus.updateEdgeContext(edgeMatch[1], (await readJsonBody(req)).context_config);
        return edge ? sendJson(res, 200, edge) : sendJson(res, 404, { error: 'Edge not found' });
      }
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

      // Runs: log, diff, input, cancel, merge
      const runLogMatch = pathname.match(/^\/api\/runs\/([^/]+)\/log$/);
      if (runLogMatch && method === 'GET') {
        return sendJson(res, 200, {
          run_id: runLogMatch[1],
          content: executor.getRingBuffer(runLogMatch[1]),
        });
      }
      const runDiffMatch = pathname.match(/^\/api\/runs\/([^/]+)\/diff$/);
      if (runDiffMatch && method === 'GET') {
        return sendJson(res, 200, executor.getRunDiff(runDiffMatch[1]));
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
        const out = await mergeQueue.enqueue(runMergeMatch[1], { verifyCmd: body.verify_cmd || '',
          ignoreBudget: body.ignore_budget === true, ignoreTaint: body.ignore_taint === true });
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
        return list ? sendJson(res, 200, list) : sendJson(res, 404, { error: 'Memory rule not found' });
      }
      if (memMatch && method === 'DELETE') {
        return bus.deleteMemoryRule(memMatch[1]) ? sendJson(res, 200, { ok: true })
          : sendJson(res, 404, { error: 'Memory rule not found' });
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
        const out = simulateDemoRsi({ bus, advisor, verifier, distiller, cwd: resolvedDefaultCwd });
        return sendJson(res, 200, out);
      }

      if (demoMode && method === 'POST' && pathname === '/api/demo/launch-closed-loop') {
        executor.shutdownAll();
        return sendJson(res, 201, seedClosedLoopShowcase({ bus, cwd: resolvedDefaultCwd }));
      }

      if (demoMode && method === 'POST' && pathname === '/api/demo/launch-pipeline') {
        const created = resetDemoWorkspace({ bus, executor, cwd: resolvedDefaultCwd, liveRun: true });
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
        resetDemoWorkspace({ bus, executor, cwd: resolvedDefaultCwd, liveRun: false });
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

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
      sendJson(res, code, { error: err.message || 'Bad Request' });
    }
  });

  let closing;
  const close = () => closing ??= new Promise((resolve, reject) => {
    clearInterval(sweep);
    pool.closeSseClients();
    server.closeIdleConnections?.();
    const timer = setTimeout(() => server.closeAllConnections?.(), 5000);
    server.close(() => {
      clearTimeout(timer);
      try {
        pool.closeAll();
        resolve();
      } catch (err) { reject(err); }
    });
  });

  return {
    server,
    pool,
    bus: defaultCtx.bus,
    executor: defaultCtx.executor,
    mergeQueue: defaultCtx.mergeQueue,
    advisor: defaultCtx.advisor,
    verifier: defaultCtx.verifier,
    distiller: defaultCtx.distiller,
    autopilot: defaultCtx.autopilot,
    close,
  };
}

// Direct CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4310);
  const host = process.env.HOST || '127.0.0.1';
  const app = createApp({ defaultCwd: process.env.AEC_DEFAULT_CWD || process.cwd() });

  app.server.listen(port, host, () => {
    console.log(`[AntiEntropyCanvas] Bus G Daemon running at http://${host}:${port}`);
  });

  let shuttingDown = false;
  const onSignal = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[AntiEntropyCanvas] Shutting down cleanly...');
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}
