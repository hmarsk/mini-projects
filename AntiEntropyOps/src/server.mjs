// AntiEntropyOps 控制面 HTTP API 与静态看板服务（默认仅绑定本机 127.0.0.1:8799）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { StateBusG } from './bus.mjs';
import { ServiceSupervisor } from './supervisor.mjs';
import { RsiEngine } from './rsi.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const RSI_INTERVAL_MS = Number(process.env.AEOPS_RSI_INTERVAL_MS || 15 * 60 * 1000);
const PORT = Number(process.env.AEOPS_PORT || 8799);
const HOST = process.env.AEOPS_HOST || '127.0.0.1';
const MAX_BODY_BYTES = 512 * 1024;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_BODY_BYTES) {
    req.resume();
    const e = new Error('Payload too large');
    e.statusCode = 413;
    throw e;
  }
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > MAX_BODY_BYTES) {
      const e = new Error('Payload too large');
      e.statusCode = 413;
      throw e;
    }
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch {
    const e = new Error('Invalid JSON');
    e.statusCode = 400;
    throw e;
  }
}

export function createOpsApp({ bus, supervisor, rsi } = {}) {
  const stateBus = bus || new StateBusG();
  const sup = supervisor || new ServiceSupervisor(stateBus);
  const engine = rsi || new RsiEngine(stateBus, sup);

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      const p = u.pathname;

      if (p === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, uptime: Math.round(process.uptime()), pid: process.pid });
      }

      if (p === '/api/state' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          serverTime: Date.now(),
          uptimeSec: Math.round(process.uptime()),
          detectedLanIp: sup.getDetectedLanIp(),
          schedule: {
            rsiIntervalMs: engine.intervalMs,
            nextRsiAt: engine.nextCycleAt,
            verifyWindowMs: engine.verifyWindowMs,
          },
          state: stateBus.getSnapshot(),
        });
      }

      // G-4 免打扰规则移除（允许人工恢复观察）
      if (p === '/api/cognition/undismiss' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const key = String(body.patternKey || '').trim();
        stateBus.state.cognition.dismissedPatterns = (stateBus.state.cognition.dismissedPatterns || []).filter((d) => d.patternKey !== key);
        stateBus.save();
        return sendJson(res, 200, { ok: true, state: stateBus.getSnapshot() });
      }

      // 手动控制单服务：restart / stop / start
      const svcMatch = p.match(/^\/api\/services\/([a-z0-9-]+)\/(start|stop|restart)$/i);
      if (svcMatch && req.method === 'POST') {
        const [, id, action] = svcMatch;
        const svc = stateBus.state.services[id];
        if (!svc) return sendJson(res, 404, { ok: false, error: 'Unknown service' });
        if (action === 'start') {
          svc.knobs.enabled = true;
          sup.startService(id);
        } else if (action === 'stop') {
          svc.knobs.enabled = false;
          await sup.stopService(id);
        } else if (action === 'restart') {
          svc.knobs.enabled = true;
          await sup.restartService(id, 'manual-ui');
        }
        return sendJson(res, 200, { ok: true, state: stateBus.getSnapshot() });
      }

      // 阶段二：手动触发单个服务的只读 Codex AI 深度诊断
      const diagMatch = p.match(/^\/api\/services\/([a-z0-9-]+)\/diagnose$/i);
      if (diagMatch && req.method === 'POST') {
        const id = diagMatch[1];
        if (!stateBus.state.services[id]) return sendJson(res, 404, { ok: false, error: 'Unknown service' });
        const proposal = await engine.diagnoseWithAi(id, { reason: 'manual-ui', force: true });
        return sendJson(res, 200, { ok: true, proposal, state: stateBus.getSnapshot() });
      }

      // 手动触发一轮健康探活 + RSI 外循环
      if (p === '/api/rsi/run' && req.method === 'POST') {
        await sup.runHealthChecks();
        const snapshot = await engine.runCycle();
        return sendJson(res, 200, { ok: true, state: snapshot });
      }

      // 模块二：人工 Yes / No 裁决提案
      const propMatch = p.match(/^\/api\/proposals\/([a-z0-9-]+)\/decide$/i);
      if (propMatch && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.decision !== 'Yes' && body.decision !== 'No') {
          return sendJson(res, 400, { ok: false, error: 'decision must be Yes or No' });
        }
        const updated = await engine.decideProposal(propMatch[1], {
          decision: body.decision,
          reason: String(body.reason || ''),
        });
        return sendJson(res, 200, { ok: true, proposal: updated, state: stateBus.getSnapshot() });
      }

      // 静态页面
      if (p === '/' || p === '/index.html') {
        const htmlPath = path.join(PUBLIC_DIR, 'index.html');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return pipeline(fs.createReadStream(htmlPath), res, () => {});
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Internal Error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return { server, bus: stateBus, supervisor: sup, rsi: engine };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server, supervisor, rsi } = createOpsApp();

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[AntiEntropyOps] 端口 ${PORT} 已被占用，已有实例在运行，当前进程安全退出。`);
      process.exit(0);
    }
    console.error('[AntiEntropyOps] Server error:', err);
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    console.log(`\n🛡️ AntiEntropyOps 反熵增守护中枢已启动`);
    console.log(`   控制面板: http://${HOST}:${PORT}`);
    supervisor.startAll();
    rsi.start(RSI_INTERVAL_MS);
  });

  const shutdown = async () => {
    rsi.stop();
    await supervisor.stopAll();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
