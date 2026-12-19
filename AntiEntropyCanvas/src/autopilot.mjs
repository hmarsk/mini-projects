import { blueprintPlan } from './blueprints.mjs';
import path from 'node:path';
import { genId, RUN_STATUS } from './bus.mjs';
import { planGoalTopology } from './planner.mjs';
import { assertAllowedPath } from './security.mjs';
import { getGitRoot, hasGitHead } from './executor.mjs';

export function getArenaScorecard(bus, arenaId) {
  const nodes = bus.listNodes({ includeArchived: true }).filter((n) => n.meta.arena_id === arenaId);
  if (!arenaId || !nodes.length) throw Object.assign(new Error('Arena not found'), { statusCode: 404 });
  return nodes.map((n) => {
    const run = n.latest_run_id && bus.getRun(n.latest_run_id);
    const art = run && bus.getArtifactByRunId(run.run_id);
    const stats = art?.assertions.complexity;
    return {
      node_id: n.id, title: n.title, cli_type: n.cli_type, status: n.status,
      duration_ms: run ? Date.parse(run.finished_at || new Date().toISOString()) - Date.parse(run.started_at) : 0,
      verified: art?.verified === true, added_lines: stats?.added_lines ?? 0, deleted_lines: stats?.deleted_lines ?? 0,
      changed_files_count: stats?.changed_files_count ?? 0, new_deps: stats?.new_deps ?? [],
      arena_outcome: n.meta.arena_outcome || 'pending', latest_run_id: n.latest_run_id,
    };
  });
}

const IS_WIN = process.platform === 'win32';
const REVIEW_BLOCK_LINE_REGEX = /(^|[\s\[【])(P0|P1|BLOCK|REJECT)([\s\]】]|[:：]|$)|需要修复|阻塞问题/i;
const REVIEW_NEGATION_REGEX = /(无|没有|未发现|不存在|零|0\s*个|no\s+|zero\s+).{0,8}(P0|P1|BLOCK|REJECT|阻塞问题|需要修复)/i;

function isReviewBlocking(summary) {
  const lines = String(summary || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (REVIEW_NEGATION_REGEX.test(line)) continue;
    if (/^\s*(PASS|LGTM|APPROVED)\b/i.test(line)) continue;
    if (REVIEW_BLOCK_LINE_REGEX.test(line)) return true;
  }
  return false;
}

function parseStructuredReview(summary) {
  const text = String(summary || '');
  // Look for optional structured JSON review block: {"verdict":"BLOCK","targets":[...],"files":[...]}
  const match = text.match(/\{[\s\S]*"verdict"\s*:\s*"(BLOCK|REJECT|PASS)"[\s\S]*\}/i);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      return {
        blocking: ['BLOCK', 'REJECT'].includes(String(parsed.verdict || '').toUpperCase()),
        targets: Array.isArray(parsed.targets) ? parsed.targets.map(String) : [],
        files: Array.isArray(parsed.files) ? parsed.files.map(String) : [],
      };
    } catch {}
  }
  return {
    blocking: isReviewBlocking(text),
    targets: [],
    files: [],
  };
}

function selectAffectedWorkers(bus, targetIds, summary, structured) {
  if (targetIds.length <= 1) return targetIds;

  // 1. Explicit target node IDs from structured JSON block
  if (structured.targets.length > 0) {
    const matched = targetIds.filter((id) => structured.targets.includes(id));
    if (matched.length > 0) return matched;
  }

  // 2. Match changed_files or worker title mentions in review feedback (targeted rework!)
  const textLower = String(summary || '').toLowerCase();
  const explicitFiles = structured.files.map((f) => f.toLowerCase());
  const matchedByOwnership = targetIds.filter((id) => {
    const w = bus.getNode(id);
    if (!w) return false;
    const art = w.latest_artifact_id ? bus.getArtifact(w.latest_artifact_id) : null;
    const wFiles = (art?.changed_files || []).map((f) => f.toLowerCase());
    if (explicitFiles.length > 0 && wFiles.some((f) => explicitFiles.some((ef) => f.includes(ef) || ef.includes(f)))) {
      return true;
    }
    if (wFiles.some((f) => f.length >= 4 && textLower.includes(f))) {
      return true;
    }
    if (w.meta?.track && textLower.includes(String(w.meta.track).toLowerCase())) {
      return true;
    }
    return false;
  });

  return matchedByOwnership.length > 0 ? matchedByOwnership : targetIds;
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
    this._selectingArenas = new Set();

    this._onBusEvent = (evt) => this._handleBusEvent(evt);
    this.bus.on('bus:event', this._onBusEvent);
  }

  launchArena({ goal, cwd, clis, command = '', verifyCmd = '' }) {
    if (typeof goal !== 'string' || !goal.trim() || !Array.isArray(clis) || clis.length < 2) {
      throw new Error('Arena requires a goal and at least two CLIs');
    }
    if (this.disableShell && (command || verifyCmd || clis.includes('shell'))) {
      throw Object.assign(new Error('Shell disabled'), { statusCode: 403 });
    }
    for (const cli of clis) {
      if (typeof cli !== 'string' || !this.availableClis[cli]?.available) throw new Error(`Unavailable CLI: ${cli}`);
      if (cli === 'shell' && !command.trim()) throw new Error('Shell requires command');
    }
    const target = assertAllowedPath(cwd || this.executor.defaultCwd, this.executor.allowedRoots);
    const free = this.bus.getSwitches().max_concurrent_runs.value - this.executor.getActiveCount();
    if (clis.length > free) throw Object.assign(new Error(`Concurrency limit: ${free} slots available`), { statusCode: 409 });
    if (!this.executor.demoMode) {
      const root = getGitRoot(target);
      if (!root || !hasGitHead(assertAllowedPath(root, this.executor.allowedRoots))) {
        throw new Error('Arena worktree isolation requires a Git repository with HEAD');
      }
    }
    const arena_id = genId('arena');
    const workflow_id = genId('wf');
    const y = Math.max(-120, ...this.bus.listNodes().map((n) => n.y)) + 240;
    const nodes = clis.map((cli, i) => this.bus.createNode({
      title: `竞速 ${i + 1} · ${cli}`, cli_type: cli, prompt: goal.trim(), cwd: target,
      command: cli === 'shell' ? command : '',
      verify_cmd: verifyCmd, isolate_worktree: true, x: 120 + i * 360, y,
      meta: { workflow_id, arena_id, arena_hold_merge: true, autopilot: true, role: 'worker' },
    }));
    const initial_runs = nodes.map((n) => this.executor.startNodeRun(n.id));
    return { arena_id, workflow_id, nodes, initial_runs };
  }

  async selectArenaWinner({ arenaId, winnerNodeId, ignoreBudget = false }) {
    const scores = getArenaScorecard(this.bus, arenaId);
    const winner = scores.find((s) => s.node_id === winnerNodeId);
    if (!winner) throw new Error('Winner does not belong to this arena');
    if (this._selectingArenas.has(arenaId) || scores.some((s) => s.arena_outcome === 'winner') ||
        ![RUN_STATUS.READY_TO_MERGE, RUN_STATUS.SETTLED].includes(winner.status)) {
      throw Object.assign(new Error('Arena already selected or winner not ready'), { statusCode: 409 });
    }
    this._selectingArenas.add(arenaId);
    try {
      if (winner.status === RUN_STATUS.READY_TO_MERGE) {
        const merged = await this.mergeQueue.enqueue(winner.latest_run_id, { ignoreBudget, arenaId });
        if (!merged.ok) return { ...merged, arena_id: arenaId, scorecard: getArenaScorecard(this.bus, arenaId) };
      }
      for (const s of scores) {
        const won = s === winner;
        if (!won && s.latest_run_id) this.executor.cancelRun(s.latest_run_id);
        this.bus.updateNode(s.node_id, { archived: !won, meta: {
          arena_hold_merge: !won, arena_outcome: won ? 'winner' : 'eliminated',
        } });
        this.bus.supersedePendingDecisions({ runId: s.latest_run_id, kind: 'merge', reason: '竞速已择优' });
        if (!won) this.bus.supersedePendingDecisions({ runId: s.latest_run_id, kind: 'budget', reason: '竞速已淘汰' });
      }
      const decision = this.bus.createDecision({ kind: 'arena', node_id: winnerNodeId,
        run_id: winner.latest_run_id, title: `竞速胜出 · ${winner.title}`, detail: arenaId });
      this.bus.resolveDecision(decision.id, { status: 'approved', reason: '人工择优' });
      return { ok: true, arena_id: arenaId, winner_node_id: winnerNodeId, scorecard: getArenaScorecard(this.bus, arenaId) };
    } finally {
      this._selectingArenas.delete(arenaId);
    }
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
   * One-line goal launcher powered by AI Auto-Planner (planGoalTopology).
   * Supports both lean 2-node chains and multi-parallel fan-out DAGs + optional Cross-Model Review Gate.
   */
  launchGoal({ goal, cwd, cli = 'auto', verifyCmd = '', command = '', crossReview = false, blueprint }) {
    const resolvedCwd = path.resolve(String(cwd || process.cwd()));
    const visible = this.bus.listNodes().filter((n) => !n.collapsed_into);
    const baseY = visible.length > 0 ? Math.max(...visible.map((n) => n.y)) + 240 : 120;

    const plan = blueprint ? blueprintPlan(blueprint, goal, this.availableClis, baseY) : planGoalTopology({
      goal,
      cwd: resolvedCwd,
      availableClis: this.availableClis,
      preferredCli: cli,
      verifyCmd,
      crossReview: Boolean(crossReview),
      disableShell: this.disableShell,
      baseY,
    });

    if (blueprint) {
      if (this.disableShell && plan.nodes.some((n) => n.cli_type === 'shell' || n.command?.trim())) {
        throw Object.assign(new Error('Shell disabled'), { statusCode: 403 });
      }
      if (this.executor.getActiveCount() >= this.bus.getSwitches().max_concurrent_runs.value) {
        throw new Error('Concurrency limit reached');
      }
    }
    for (const spec of plan.nodes) {
      if (spec.meta?.role === 'worker' && command) spec.command = command;
      if (spec.cli_type !== 'shell' || spec.command?.trim()) continue;
      if (spec.meta?.role !== 'verify') {
        throw new Error('未选择可用的 AI CLI，Shell 任务需要显式提供 command');
      }
      spec.command = IS_WIN ? 'Write-Output "Verification skipped: no command"' : 'echo "Verification skipped: no command"';
    }

    const workflow_id = genId('wf');
    const createdByKey = new Map();
    const createdNodes = [];
    for (const spec of plan.nodes) {
      const node = this.bus.createNode({
        type: 'cli',
        title: spec.title,
        cli_type: spec.cli_type,
        prompt: spec.prompt,
        command: spec.command || '',
        cwd: resolvedCwd,
        verify_cmd: spec.verify_cmd || '',
        isolate_worktree: spec.isolate_worktree !== false,
        x: spec.x,
        y: spec.y,
        meta: { ...spec.meta, workflow_id },
      });
      createdByKey.set(spec.key, node);
      createdNodes.push(node);
    }

    // Wire target_worker_ids on review gate nodes for automated rework bounce-back
    for (const spec of plan.nodes) {
      if (spec.meta?.role === 'review' && Array.isArray(spec.meta.target_worker_keys)) {
        const revNode = createdByKey.get(spec.key);
        const targetIds = spec.meta.target_worker_keys
          .map((k) => createdByKey.get(k)?.id)
          .filter(Boolean);
        this.bus.updateNode(revNode.id, {
          meta: { target_worker_ids: targetIds, rework_round: 0 },
        });
      }
    }

    const createdEdges = [];
    for (const [srcKey, dstKey, label] of plan.edges) {
      const src = createdByKey.get(srcKey);
      const dst = createdByKey.get(dstKey);
      if (src && dst) {
        createdEdges.push(this.bus.createEdge(src.id, dst.id, label));
      }
    }

    const targets = new Set(createdEdges.map((e) => e.target_id));
    const worker = createdNodes.find((n) => n.meta.role === 'worker') || createdNodes[0];
    const items = String(goal || plan.goal || worker.title).split(/[\r\n;；，、]|并且|同时|以及/)
      .map((s) => s.trim()).filter(Boolean).slice(0, 6);
    for (const text of items.length ? items : [worker.title]) {
      this.bus.createRequirement({ workflow_id, node_id: worker.id, text });
    }
    const roots = createdNodes.filter((n) => !targets.has(n.id));
    const initialRuns = [];
    const limit = this.bus.getSwitches().max_concurrent_runs.value;
    for (const root of roots) {
      if (initialRuns.length && this.executor.getActiveCount() >= limit) break;
      initialRuns.push(this.executor.startNodeRun(root.id));
    }

    return {
      workflow_id,
      mode: plan.mode,
      goal: plan.goal,
      primary_cli: plan.primary_cli,
      verify_cmd: plan.verify_cmd,
      nodes: createdNodes,
      edge: createdEdges[0] || null,
      edges: createdEdges,
      initial_run: initialRuns[0],
      initial_runs: initialRuns,
    };
  }

  /**
   * Checkpoint Retry / Fork from a failed or conflicted node without re-running settled upstream nodes.
   */
  retryNode(nodeId, { mode = 'inplace', extraFeedback = '' } = {}) {
    const node = this.bus.getNode(nodeId);
    if (!node) throw new Error(`Node not found: ${nodeId}`);

    const lastRun = node.latest_run_id ? this.bus.getRun(node.latest_run_id) : null;
    const lastArt = node.latest_artifact_id ? this.bus.getArtifact(node.latest_artifact_id) : null;

    const feedbackParts = [];
    if (lastRun?.error_message) feedbackParts.push(`Error: ${lastRun.error_message}`);
    if (lastArt?.open_risks?.length) feedbackParts.push(`Risks: ${lastArt.open_risks.join('; ')}`);
    if (lastArt?.summary && lastRun?.status !== RUN_STATUS.SETTLED) {
      feedbackParts.push(`Last output tail:\n${lastArt.summary.slice(0, 600)}`);
    }
    if (String(extraFeedback || '').trim()) {
      feedbackParts.push(`User guidance: ${String(extraFeedback).trim()}`);
    }
    const feedback =
      feedbackParts.join('\n') || 'Previous attempt failed; inspect context and fix cleanly.';

    if (mode === 'fork') {
      const forked = this.bus.createNode({
        type: 'cli',
        title: `${node.title} (重试分支)`,
        cli_type: node.cli_type,
        prompt: node.prompt,
        command: node.command,
        cwd: node.cwd,
        verify_cmd: node.verify_cmd,
        isolate_worktree: node.isolate_worktree,
        x: node.x,
        y: node.y + 210,
        meta: {
          ...node.meta,
          autopilot: true,
          forked_from: node.id,
          rework_feedback: feedback,
        },
      });
      // Inherit upstream edges & transfer downstream edges so downstream unblocks once fork settles
      const edges = this.bus.listEdges();
      for (const e of edges) {
        if (e.target_id === node.id) {
          try {
            this.bus.createEdge(e.source_id, forked.id, e.label);
          } catch {}
        }
        if (e.source_id === node.id) {
          this.bus.deleteEdge(e.id);
          try {
            this.bus.createEdge(forked.id, e.target_id, e.label);
          } catch {}
          // Update downstream cross-review gate target_worker_ids to point to forked node
          const dst = this.bus.getNode(e.target_id);
          if (dst?.meta?.role === 'review' && Array.isArray(dst.meta.target_worker_ids)) {
            const nextTargets = dst.meta.target_worker_ids.map((id) =>
              id === node.id ? forked.id : id
            );
            this.bus.updateNode(dst.id, { meta: { target_worker_ids: nextTargets } });
          }
        }
      }
      const run = this.executor.startNodeRun(forked.id);
      return { mode: 'fork', node: forked, run };
    }

    // In-place checkpoint resume: preserve all upstream settled artifacts and re-run only this node
    const updated = this.bus.updateNode(node.id, {
      meta: {
        rework_feedback: feedback,
        retry_count: Number(node.meta?.retry_count || 0) + 1,
      },
    });
    const run = this.executor.startNodeRun(updated.id);
    return { mode: 'inplace', node: updated, run };
  }

  /**
   * Re-run only Stale downstream branches affected by an upstream rerun.
   */
  rerunStaleNodes() {
    const staleNodes = this.bus.listNodes().filter((n) => n.status === RUN_STATUS.STALE);
    for (const n of staleNodes) {
      this.bus.updateNode(n.id, {
        status: 'Idle',
        meta: { autopilot: true, stale_reason: '' },
      });
    }
    this._drainReadyNodes();
    return { queued_count: staleNodes.length, node_ids: staleNodes.map((n) => n.id) };
  }

  _handleCrossReviewOutcome(reviewNode, run) {
    if (reviewNode?.meta?.role !== 'review' || run.status !== RUN_STATUS.SETTLED) return false;
    const art = this.bus.getArtifactByRunId(run.run_id);
    const summary = String(art?.summary || '');
    const structured = parseStructuredReview(summary);
    if (!structured.blocking) return false;

    const round = Number(reviewNode.meta?.rework_round || 0);
    const maxRounds = Number(reviewNode.meta?.max_rework_rounds ?? 2);
    const targetIds = Array.isArray(reviewNode.meta?.target_worker_ids)
      ? reviewNode.meta.target_worker_ids
      : [];

    if (round >= maxRounds || targetIds.length === 0) {
      this.bus.createDecision({
        kind: 'interrupt',
        node_id: reviewNode.id,
        run_id: run.run_id,
        title: `[交叉审查达到重修上限] ${reviewNode.title}`,
        detail: `已自动打回重修 ${round} 轮仍存在阻塞意见，请人工拍板：\n${summary.slice(0, 400)}`,
      });
      this.bus.updateNode(reviewNode.id, { status: RUN_STATUS.WAITING_INPUT });
      return true;
    }

    const affectedIds = selectAffectedWorkers(this.bus, targetIds, summary, structured);
    const nextRound = round + 1;
    // Reset review gate to Idle so it automatically re-runs once affected workers finish rework
    this.bus.updateNode(reviewNode.id, {
      status: 'Idle',
      meta: { rework_round: nextRound },
    });

    for (const workerId of affectedIds) {
      const worker = this.bus.getNode(workerId);
      if (!worker) continue;
      this.bus.updateNode(worker.id, {
        meta: {
          rework_feedback: `[双模型交叉审查第 ${nextRound} 轮定向打回]\n${summary.slice(0, 1200)}`,
          rework_round: nextRound,
        },
      });
      try {
        this.executor.startNodeRun(worker.id);
      } catch {
        this.bus.updateNode(worker.id, { status: 'Idle' });
      }
    }

    this.bus._emitChange('rsi.pulse', {
      stage: 'verify',
      tone: 'warn',
      title: `🔁 双模型审查定向打回 ${affectedIds.length}/${targetIds.length} 条支路（第 ${nextRound} 轮）`,
      detail: summary.split(/\r?\n/)[0]?.slice(0, 80) || '已附带审查意见重跑受影响节点',
    });
    return true;
  }

  _handleBusEvent(evt) {
    if (this._closed || evt.type !== 'run.updated') return;
    const run = evt.payload;
    if (!run) return;
    const node = this.bus.getNode(run.node_id);

    if (node?.latest_run_id !== run.run_id) return;
    // 1. Auto-merge ReadyToMerge autopilot runs via SerialMergeQueue
    if (
      run.status === RUN_STATUS.READY_TO_MERGE &&
      !run.error_message && !node.meta.arena_hold_merge && !node.archived &&
      node?.meta?.autopilot &&
      !this._mergingRuns.has(run.run_id)
    ) {
      this._mergingRuns.add(run.run_id);
      queueMicrotask(async () => {
        try {
          if (this._closed) return;
          const merged = await this.mergeQueue.enqueue(run.run_id);
          if (merged.status === RUN_STATUS.SETTLED) {
            this.bus.supersedePendingDecisions({
              runId: run.run_id, kind: 'merge', reason: 'Auto-merged by Autopilot',
            });
          }
        } catch (err) {
          console.error(`Autopilot merge failed for ${run.run_id}:`, err.message);
        } finally {
          this._mergingRuns.delete(run.run_id);
        }
      });
      return;
    }

    // 1.5 Cross-Model Review Gate: bounce back targeted worker(s) if P0/P1 blocking issues found
    if (run.status === RUN_STATUS.SETTLED && node?.meta?.role === 'review') {
      const bounced = this._handleCrossReviewOutcome(node, run);
      if (bounced) return;
    }

    // 1.8 Incremental Stale Propagation: if an upstream node re-settled, mark already-settled downstream nodes Stale
    if (run.status === RUN_STATUS.SETTLED) {
      this.bus.markDownstreamStale(run.node_id);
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
      // Finalization releases its slot after the synchronous bus event.
      setImmediate(() => {
        if (!this._closed) this._drainReadyNodes();
      });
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
      if (!upstreamIds.length && !target.meta.blueprint_id) continue;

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
