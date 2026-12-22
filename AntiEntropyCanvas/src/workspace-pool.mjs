import { attachNotifier } from './notifier.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { StrategyBusG } from './bus.mjs';
import { RunExecutor } from './executor.mjs';
import { SerialMergeQueue } from './merge-queue.mjs';
import { SidecarAdvisorM1 } from './advisor-m1.mjs';
import { DenoisedVerifierM3 } from './verifier-m3.mjs';
import { CognitionDistillerM4 } from './distiller-m4.mjs';
import { Autopilot } from './autopilot.mjs';
import { buildDemoPipeline } from './demo-scenarios.mjs';

const SAFE_WS_ID = /^[a-z0-9_-]{1,36}$/i;

export function createWorkspaceContext({
  wsId = 'default',
  local = false,
  dataDir,
  providerDir = dataDir,
  sharedChains,
  defaultCwd,
  allowedRoots,
  disableShell,
  demoMode,
  availableClis,
}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'bus.sqlite');
  const bus = new StrategyBusG(dbPath);
  const executor = new RunExecutor({
    bus,
    dataDir,
    providerDir,
    defaultCwd,
    allowedRoots,
    disableShell,
    demoMode,
  });
  const mergeQueue = new SerialMergeQueue({ bus, defaultCwd, disableShell, demoMode, providerDir, sharedChains });
  const advisor = new SidecarAdvisorM1({ bus });
  const verifier = new DenoisedVerifierM3({ bus });
  const distiller = new CognitionDistillerM4({ bus, dataDir });
  const recoveredOrphans = executor.recoverOrphans();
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

  attachNotifier(bus, local);

  if (bus.listMemoryRules({ activeOnly: false }).length === 0) {
    bus.addMemoryRule({
      tier: 'pinned',
      rule_text: '所有跨任务协作仅传递结构化变更摘要与验证结果，不传递冗长原始日志。',
    });
  }

  if (demoMode && bus.listNodes({ includeArchived: true }).length === 0) {
    bus.setSwitch('max_concurrent_runs', 6, { source: 'manual', recordHistory: false });
    buildDemoPipeline({ bus, cwd: defaultCwd, liveRun: false });
  }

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

  const closeSseClients = () => {
    for (const client of sseClients) {
      try {
        client.end();
      } catch {}
    }
    sseClients.clear();
  };

  const close = () => {
    autopilot.close();
    closeSseClients();
    executor.shutdownAll({ permanent: true });
    bus.close();
  };

  return {
    wsId,
    dataDir,
    bus,
    executor,
    mergeQueue,
    advisor,
    verifier,
    distiller,
    autopilot,
    recoveredOrphans,
    sseClients,
    closeSseClients,
    lastAccess: Date.now(),
    close,
  };
}

/**
 * Bounded LRU Multi-Tenant / Multi-Visitor Workspace Pool.
 * Isolates SQLite bus, executor, autopilot, and SSE streams per visitor session
 * while capping memory footprint and reclaiming idle sessions automatically.
 */
export class WorkspacePool {
  constructor({
    defaultCtx,
    sessionsDir,
    local = false,
    defaultCwd,
    allowedRoots,
    disableShell,
    demoMode,
    availableClis,
    maxSessions = 6,
    idleTtlMs = 15 * 60 * 1000,
  }) {
    this.defaultCtx = defaultCtx;
    this.local = local;
    this.sessionsDir = sessionsDir;
    this.defaultCwd = defaultCwd;
    this.allowedRoots = allowedRoots;
    this.disableShell = disableShell;
    this.demoMode = demoMode;
    this.availableClis = availableClis;
    this.maxSessions = maxSessions;
    this.idleTtlMs = idleTtlMs;
    this.sessions = new Map(); // wsId -> ctx

    this._sweepTimer = setInterval(() => this._evictIdle(), 60_000);
    if (this._sweepTimer.unref) this._sweepTimer.unref();
  }

  listBoards() {
    const boards = [{ id: 'default', name: '默认画布' }];
    if (!fs.existsSync(this.sessionsDir)) return boards;
    for (const entry of fs.readdirSync(this.sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SAFE_WS_ID.test(entry.name)) continue;
      const file = path.join(this.sessionsDir, entry.name, 'name.txt');
      if (fs.existsSync(file)) boards.push({ id: entry.name, name: fs.readFileSync(file, 'utf8') });
    }
    return boards;
  }

  createBoard({ id, name }) {
    if (typeof id !== 'string' || !SAFE_WS_ID.test(id) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id)
        || typeof name !== 'string' || !name.trim()) throw new Error('Invalid board id or name');
    if (this.listBoards().some((b) => b.id.toLowerCase() === id.toLowerCase())) {
      throw Object.assign(new Error('Board already exists'), { statusCode: 409 });
    }
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    const dir = path.join(this.sessionsDir, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'name.txt'), name.trim());
    return { id, name: name.trim() };
  }

  get(wsId) {
    const clean = String(wsId || '').trim();
    if (this.local && !SAFE_WS_ID.test(clean)) throw new Error('Invalid board id');
    if (!clean || clean === 'default' || !SAFE_WS_ID.test(clean)) {
      this.defaultCtx.lastAccess = Date.now();
      return this.defaultCtx;
    }

    if (this.sessions.has(clean)) {
      const ctx = this.sessions.get(clean);
      ctx.lastAccess = Date.now();
      // Refresh LRU position
      this.sessions.delete(clean);
      this.sessions.set(clean, ctx);
      return ctx;
    }

    if (this.local && !this.listBoards().some((b) => b.id === clean)) {
      throw Object.assign(new Error('Board not found'), { statusCode: 404 });
    }
    while (!this.local && this.sessions.size >= this.maxSessions) {
      const idle = [...this.sessions.values()].find((ctx) => this._isIdle(ctx));
      if (!idle) {
        throw Object.assign(new Error('Workspace pool capacity reached'), { statusCode: 503 });
      }
      this._destroySession(idle.wsId);
    }

    const dir = path.join(this.sessionsDir, clean);
    const ctx = createWorkspaceContext({
      wsId: clean,
      sharedChains: this.defaultCtx.mergeQueue.chainsByRepo,
      local: this.local,
      dataDir: dir,
      providerDir: this.local ? this.defaultCtx.dataDir : dir,
      defaultCwd: this.defaultCwd,
      allowedRoots: this.allowedRoots,
      disableShell: this.disableShell,
      demoMode: this.demoMode,
      availableClis: this.availableClis,
    });
    this.sessions.set(clean, ctx);
    return ctx;
  }

  _isIdle(ctx) {
    return ctx.sseClients.size === 0 && ctx.executor.getActiveCount() === 0 && !ctx.mergeQueue.isBusy();
  }

  _destroySession(wsId) {
    const ctx = this.sessions.get(wsId);
    if (!ctx) return;
    this.sessions.delete(wsId);
    try {
      ctx.close();
    } catch {}
    try {
      if (this.demoMode && !this.local) fs.rmSync(ctx.dataDir, { recursive: true, force: true });
    } catch {}
  }

  _evictIdle() {
    const now = Date.now();
    for (const [id, ctx] of this.sessions.entries()) {
      if (
        this._isIdle(ctx) &&
        now - ctx.lastAccess > this.idleTtlMs
      ) {
        this._destroySession(id);
      }
    }
  }

  closeSseClients() {
    this.defaultCtx.closeSseClients();
    for (const ctx of this.sessions.values()) ctx.closeSseClients();
  }

  closeAll() {
    clearInterval(this._sweepTimer);
    for (const id of [...this.sessions.keys()]) {
      this._destroySession(id);
    }
    this.defaultCtx.close();
  }
}
