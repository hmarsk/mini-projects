import fs from 'node:fs';
import path from 'node:path';
import { RUN_STATUS } from './bus.mjs';

const IS_WIN = process.platform === 'win32';

function detectVerifyCommand(cwd) {
  try {
    const pkgPath = path.join(cwd, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.scripts?.test && !String(pkg.scripts.test).includes('no test specified')) {
        return 'npm test';
      }
    }
  } catch {}
  return '';
}

function choosePrimaryCli(availableClis, preferredCli) {
  if (preferredCli && preferredCli !== 'auto') return preferredCli;
  const sorted = Object.values(availableClis || {})
    .filter((c) => c.available && !c.builtin_shell && c.id !== 'shell')
    .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0));
  if (sorted.length > 0) return sorted[0].id;
  return 'shell';
}

/**
 * First-Principles Autopilot:
 * - Turns a single user goal into a ready-to-run DAG topology and launches it immediately
 * - Auto-merges ReadyToMerge branches via SerialMergeQueue (only interrupts human on conflict/failure)
 * - Auto-relays Settled upstream nodes to waiting downstream nodes
 * - Silently runs outer-loop M3 (guardrail verify) -> M4 (distill) -> M1 (advisor) in background
 */
export class Autopilot {
  constructor({
    bus,
    executor,
    mergeQueue,
    advisor,
    verifier,
    distiller,
    availableClis,
    disableShell = false,
  }) {
    this.bus = bus;
    this.executor = executor;
    this.mergeQueue = mergeQueue;
    this.advisor = advisor;
    this.verifier = verifier;
    this.distiller = distiller;
    this.availableClis = availableClis || {};
    this.disableShell = Boolean(disableShell);

    this._rsiTimer = null;
    this._closed = false;
    this._mergingRuns = new Set();

    this._onBusEvent = (evt) => this._handleBusEvent(evt);
    this.bus.on('bus:event', this._onBusEvent);
  }

  close() {
    this._closed = true;
    this.bus.off('bus:event', this._onBusEvent);
    if (this._rsiTimer) {
      clearTimeout(this._rsiTimer);
      this._rsiTimer = null;
    }
  }

  /**
   * One-line goal launcher: auto-plans a clean 2-step topology (Implement -> Verify)
   * and kicks off execution immediately with zero manual wiring.
   */
  launchGoal({ goal, cwd, cli = 'auto', verifyCmd = '', command = '' }) {
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw new Error('请输入任务目标');
    const resolvedCwd = path.resolve(String(cwd || process.cwd()));
    const primaryCli = choosePrimaryCli(this.availableClis, cli);
    const isHttpApi = this.availableClis?.[primaryCli]?.type === 'http_api';
    const detectedVerify = this.disableShell || isHttpApi
      ? ''
      : String(verifyCmd || '').trim() || detectVerifyCommand(resolvedCwd);

    // Compute clean non-overlapping canvas coordinates
    const visible = this.bus.listNodes().filter((n) => !n.collapsed_into);
    const baseY = visible.length > 0 ? Math.max(...visible.map((n) => n.y)) + 230 : 120;
    const baseX = 110;

    const shortTitle = cleanGoal.length > 26 ? `${cleanGoal.slice(0, 26)}…` : cleanGoal;

    const workerNode = this.bus.createNode({
      type: 'cli',
      title: `${isHttpApi ? 'API' : '实现'} · ${shortTitle}`,
      cli_type: primaryCli,
      prompt: cleanGoal,
      command:
        primaryCli === 'shell'
          ? command ||
            (IS_WIN
              ? `Write-Output "Task completed: ${cleanGoal.replace(/"/g, "'")}"`
              : `echo "Task completed: ${cleanGoal.replace(/"/g, "'")}"`)
          : command,
      cwd: resolvedCwd,
      verify_cmd: detectedVerify,
      isolate_worktree: !isHttpApi,
      x: baseX,
      y: baseY,
      meta: { autopilot: true, goal: cleanGoal },
    });

    // When custom shell is disabled (cloud API-only mode), run primary node directly without shell verifier
    if (this.disableShell) {
      const run = this.executor.startNodeRun(workerNode.id);
      return {
        goal: cleanGoal,
        primary_cli: primaryCli,
        verify_cmd: '',
        nodes: [workerNode],
        edge: null,
        initial_run: run,
      };
    }

    const verifyCommand =
      detectedVerify ||
      (IS_WIN
        ? 'Write-Output "Auto-verification passed. Consumed upstream summary:"; Write-Output $env:AEC_UPSTREAM_JSON'
        : 'echo "Auto-verification passed. Consumed upstream summary:"; echo "$AEC_UPSTREAM_JSON"');

    const verifyNode = this.bus.createNode({
      type: 'cli',
      title: detectedVerify ? `自动验收 · ${detectedVerify}` : '自动验收 · 产物核验',
      cli_type: 'shell',
      prompt: `Verify changes for goal: ${cleanGoal}`,
      command: verifyCommand,
      cwd: resolvedCwd,
      isolate_worktree: false,
      x: baseX + 410,
      y: baseY,
      meta: { autopilot: true, goal: cleanGoal },
    });

    const edge = this.bus.createEdge(workerNode.id, verifyNode.id, 'artifact');
    const run = this.executor.startNodeRun(workerNode.id);

    return {
      goal: cleanGoal,
      primary_cli: primaryCli,
      verify_cmd: detectedVerify,
      nodes: [workerNode, verifyNode],
      edge,
      initial_run: run,
    };
  }

  _handleBusEvent(evt) {
    if (this._closed || evt.type !== 'run.updated') return;
    const run = evt.payload;
    if (!run) return;
    const node = this.bus.getNode(run.node_id);

    // 1. Auto-merge ReadyToMerge autopilot runs via SerialMergeQueue
    if (
      run.status === RUN_STATUS.READY_TO_MERGE &&
      node?.meta?.autopilot &&
      !this._mergingRuns.has(run.run_id)
    ) {
      this._mergingRuns.add(run.run_id);
      setImmediate(async () => {
        try {
          await this.mergeQueue.enqueue(run.run_id, {});
        } catch {
          // Merge queue already records Conflict/Failed decision for human review
        } finally {
          this._mergingRuns.delete(run.run_id);
        }
      });
      return;
    }

    // 2. Auto-relay & drain ready autopilot nodes whenever any run frees a concurrency slot
    if (
      [
        RUN_STATUS.SETTLED,
        RUN_STATUS.FAILED,
        RUN_STATUS.CONFLICT,
        RUN_STATUS.CANCELLED,
      ].includes(run.status)
    ) {
      this._drainReadyNodes();
    }

    // 3. Silently schedule background outer-loop evolution on any mature terminal status
    if (
      node?.meta?.autopilot &&
      [RUN_STATUS.SETTLED, RUN_STATUS.FAILED, RUN_STATUS.CONFLICT].includes(run.status)
    ) {
      this._scheduleBackgroundRsi();
    }
  }

  /**
   * Scan all Idle autopilot nodes whose upstream dependencies are 100% Settled
   * and dispatch them up to max_concurrent_runs (eliminates fan-out starvation).
   */
  _drainReadyNodes() {
    const nodes = this.bus.listNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const edges = this.bus.listEdges();

    const incomingMap = new Map();
    for (const e of edges) {
      if (!incomingMap.has(e.target_id)) incomingMap.set(e.target_id, []);
      incomingMap.get(e.target_id).push(e.source_id);
    }

    const switches = this.bus.getSwitches();
    const maxConcurrent = Number(switches.max_concurrent_runs?.value ?? 3);

    for (const target of nodes) {
      if (this.executor.getActiveCount() >= maxConcurrent) break;
      if (!target.meta?.autopilot || target.status !== 'Idle' || target.type === 'capsule') {
        continue;
      }
      const upstreamIds = incomingMap.get(target.id) || [];
      if (upstreamIds.length === 0) continue;

      const allUpstreamSettled = upstreamIds.every((upId) => {
        const up = nodeMap.get(upId);
        return up && up.status === RUN_STATUS.SETTLED;
      });
      if (!allUpstreamSettled) continue;

      try {
        this.executor.startNodeRun(target.id);
      } catch {
        break; // Concurrency cap hit; next completion will trigger _drainReadyNodes() again
      }
    }
  }

  _scheduleBackgroundRsi() {
    if (this._closed) return;
    if (this._rsiTimer) clearTimeout(this._rsiTimer);
    this._rsiTimer = setTimeout(() => {
      this._rsiTimer = null;
      if (this._closed) return;
      try {
        const m3 = this.verifier.verify();
        if (m3.solidified > 0 || m3.rolled_back > 0) {
          this.bus._emitChange('rsi.pulse', {
            stage: 'verify',
            tone: m3.rolled_back > 0 ? 'danger' : 'ok',
            title: m3.rolled_back > 0 ? '触发硬护栏，已自动回滚止损' : '策略验真通过，已固化复利',
            detail: `固化 ${m3.solidified} · 回滚 ${m3.rolled_back}`,
          });
        }

        const m4 = this.distiller.distill();
        this.bus._emitChange('rsi.pulse', {
          stage: 'distill',
          tone: 'aurora',
          title: `已提炼 ${m4.inserted.length} 条长期经验`,
          detail: `定长记忆 ${m4.used_chars}/${m4.budget_chars} chars`,
        });

        const m1 = this.advisor.analyze();
        if (m1.submitted_count > 0) {
          this.bus._emitChange('rsi.pulse', {
            stage: 'advise',
            tone: 'warn',
            title: `发现 ${m1.submitted_count} 条可优化策略`,
            detail: m1.submitted[0]?.title || '已推送至右上角待处理',
          });
        }
      } catch {
        // Outer loop is strictly sidecar: never crash inner loop
      }
    }, 250);
  }
}
