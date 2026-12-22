import fs from 'node:fs';
import path from 'node:path';
import { computeContextFingerprint, RUN_STATUS, nowIso } from './bus.mjs';
import { buildSanitizedChildEnv, computeGitComplexity, getGitRoot, runGitAsync, runShellCommandAsync } from './executor.mjs';

/**
 * Serialized Per-Repository Merge Queue with Isolated Staging Worktree Verification.
 * - Executes merge + post-merge verify_cmd inside a disposable staging worktree so
 *   the user's main working tree is NEVER touched or hard-reset during verification.
 * - Uses async git/shell subprocesses so the Node event loop never stalls.
 * - Maintains independent serial queues per repository root.
 */
export class SerialMergeQueue {
  constructor({ bus, defaultCwd, disableShell = false, demoMode = false, providerDir, sharedChains = new Map() }) {
    this.bus = bus;
    this.demoMode = demoMode;
    this.defaultCwd = defaultCwd || process.cwd();
    this.disableShell = Boolean(disableShell);
    this.providerDir = providerDir;
    this.localPendingCount = 0;
    this.chainsByRepo = sharedChains; // repoRoot -> Promise chain
  }

  isBusy() {
    return this.localPendingCount > 0;
  }

  enqueue(runId, { verifyCmd = '', ignoreBudget = false, arenaId, ignoreTaint = false } = {}) {
    const run = this.bus.getRun(runId);
    const node = run ? this.bus.getNode(run.node_id) : null;
    const baseCwd = node?.cwd ? path.resolve(node.cwd) : this.defaultCwd;
    const repo = this.demoMode ? baseCwd : getGitRoot(baseCwd) || baseCwd;
    let root;
    try { root = fs.realpathSync(repo); }
    catch { root = path.resolve(repo); }
    const repoKey = process.platform === 'win32' ? root.toLowerCase() : root;
    this.localPendingCount++;

    const prev = this.chainsByRepo.get(repoKey) || Promise.resolve();
    const task = prev.then(async () => {
      const result = await this._processMerge(runId, verifyCmd, ignoreBudget, arenaId, ignoreTaint);
      if (ignoreTaint === true && result.status === RUN_STATUS.SETTLED) {
        this.bus.supersedePendingDecisions({ runId, kind: 'interrupt',
          detailIncludes: '· 受证伪假设污染', reason: '人工确认风险并合入' });
      }
      return result;
    });
    const release = () => {
      this.localPendingCount--;
      if (this.chainsByRepo.get(repoKey) === chain) this.chainsByRepo.delete(repoKey);
    };
    const chain = task.then(release, release);
    this.chainsByRepo.set(repoKey, chain);
    return task;
  }

  async _isMainTreeDirty(repoRoot) {
    const statusOut = await runGitAsync(repoRoot, ['status', '--porcelain']);
    const dirtyLines = statusOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.endsWith('.aec-worktrees') && !l.includes('.aec-worktrees/'));
    return dirtyLines;
  }

  async _processMerge(runId, overrideVerifyCmd, ignoreBudget, arenaId, ignoreTaint = false) {
    const run = this.bus.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.status !== RUN_STATUS.READY_TO_MERGE) {
      throw new Error(
        `Run ${runId} is in status ${run.status}, expected ${RUN_STATUS.READY_TO_MERGE}`
      );
    }
    const node = this.bus.getNode(run.node_id);
    if (!node) throw new Error(`Node not found for run ${runId}`);
    const art = this.bus.getArtifactByRunId(runId);
    if (run.node_id !== node.id || (art && (art.run_id !== runId || art.node_id !== node.id))) {
      throw new Error('Run, node and artifact ownership mismatch');
    }
    if ((node.meta.arena_hold_merge && (!arenaId || arenaId !== node.meta.arena_id)) || node.meta.arena_outcome === 'eliminated') {
      throw new Error('Choose the arena winner before merging');
    }
    if (node.status === RUN_STATUS.STALE) {
      throw new Error(`Node "${node.title}" is Stale due to upstream changes; rerun before merging.`);
    }

    const checkTaint = (current) => {
      const ids = current.meta.tainted_by_assumptions;
      if (ignoreTaint === true || !ids?.length) return;
      const error = '受证伪假设污染，需人工确认风险后放行';
      const pending = this.bus.listDecisions('pending');
      for (const id of ids) {
        const detail = id + ' · ' + error;
        if (!pending.some((d) => d.kind === 'interrupt' && d.run_id === runId && d.detail === detail)) {
          this.bus.createDecision({ kind: 'interrupt', node_id: node.id, run_id: runId, title: error, detail });
        }
      }
      this.bus.updateRun(runId, { status: RUN_STATUS.READY_TO_MERGE, error_message: error });
      return { ok: false, status: RUN_STATUS.READY_TO_MERGE, error };
    };
    const checkContext = () => {
      if (this.demoMode || !run.context_fingerprint ||
          run.context_fingerprint === computeContextFingerprint(this.bus.getUpstreamArtifacts(node.id))) return;
      const error = '上游上下文已变化，请重跑下游';
      this.bus.updateRun(runId, { status: RUN_STATUS.STALE, error_message: error });
      if (this.bus.getNode(node.id)?.latest_run_id === runId) this.bus.markDownstreamStale(node.id);
      return { ok: false, status: RUN_STATUS.STALE, error };
    };
    const blocked = checkContext() || checkTaint(node);
    if (blocked) return blocked;
    if (this.demoMode) {
      this.bus.updateRun(runId, { status: RUN_STATUS.SETTLED, error_message: '', finished_at: nowIso() });
      return { ok: true, status: RUN_STATUS.SETTLED };
    }

    const baseCwd = node.cwd ? path.resolve(node.cwd) : this.defaultCwd;
    const repoRoot = getGitRoot(baseCwd);
    if (!repoRoot) {
      throw new Error(`Target workspace is not a Git repository: ${baseCwd}`);
    }

    // 0. Guard: refuse to merge onto a dirty main working tree
    const dirtyBefore = await this._isMainTreeDirty(repoRoot);
    if (dirtyBefore.length > 0) {
      const msg = `Main repository has uncommitted changes (${dirtyBefore.length} entries); commit or stash before merging ${run.branch_name}.`;
      this.bus.createDecision({
        kind: 'merge',
        node_id: node.id,
        run_id: runId,
        title: `[主干存在未提交改动] ${node.title}`,
        detail: msg,
      });
      return { ok: false, status: RUN_STATUS.READY_TO_MERGE, error: msg };
    }

    this.bus.updateRun(runId, { status: RUN_STATUS.MERGING });

    let stagingPath;
    try {
      const preMergeSha = await runGitAsync(repoRoot, ['rev-parse', 'HEAD']);
      const switches = this.bus.getSwitches();
      const autoVerify = Boolean(switches.auto_verify_on_merge?.value ?? true);
      const verifyCmd = String(overrideVerifyCmd || node.verify_cmd || '').trim();

      // 1. Provision isolated staging worktree at preMergeSha (detached HEAD)
      const wtBase = path.join(repoRoot, '.aec-worktrees');
      fs.mkdirSync(wtBase, { recursive: true });
      const targetPath = path.join(wtBase, `staging-${runId}`);

      await runGitAsync(repoRoot, ['worktree', 'add', '--detach', targetPath, preMergeSha]);
      stagingPath = targetPath;

      // 2. Attempt no-ff merge inside staging worktree (never touches main working tree)
      try {
        await runGitAsync(stagingPath, [
          '-c',
          'user.name=AntiEntropyCanvas',
          '-c',
          'user.email=canvas@local',
          'merge',
          '--no-ff',
          run.branch_name,
          '-m',
          `Merge aec(${node.title}): ${runId}`,
        ]);
      } catch (mergeErr) {
        const msg = `Merge conflict on branch ${run.branch_name}: ${mergeErr.message}`;
        this.bus.updateRun(runId, {
          status: RUN_STATUS.CONFLICT,
          error_message: msg,
          finished_at: nowIso(),
        });
        this.bus.createDecision({
          kind: 'merge',
          node_id: node.id,
          run_id: runId,
          title: `[合入冲突] ${node.title}`,
          detail: `${msg}\n冲突发生在隔离 Staging Worktree，主干全程零污染，请人工介入或调整任务边界。`,
        });
        return { ok: false, status: RUN_STATUS.CONFLICT, error: msg };
      }

      // 3. Post-Merge Combination Verification inside staging worktree
      let postMergeVerify = autoVerify && verifyCmd && this.disableShell ? 'blocked' : 'skipped';
      let complexity;
      const recordVerification = (headSha) => {
        if (art) this.bus.saveArtifact({
          ...art,
          head_sha: headSha ?? art.head_sha,
          assertions: { ...art.assertions, complexity: complexity ?? art.assertions.complexity, post_merge_verify: postMergeVerify },
          verified: postMergeVerify === 'passed',
        });
      };
      if (autoVerify && verifyCmd && !this.disableShell) {
        try {
          const env = buildSanitizedChildEnv({ cliType: 'shell', dataDir: this.providerDir });
          await runShellCommandAsync(stagingPath, verifyCmd, 90_000, env);
          postMergeVerify = 'passed';
        } catch (vErr) {
          postMergeVerify = 'failed';
          recordVerification();
          const msg = `Post-merge combination verify failed in staging worktree (main untouched at ${preMergeSha.slice(0, 7)}): ${vErr.message}`;
          this.bus.updateRun(runId, {
            status: RUN_STATUS.FAILED,
            error_message: msg,
            finished_at: nowIso(),
          });
          this.bus.createDecision({
            kind: 'merge',
            node_id: node.id,
            run_id: runId,
            title: `[组合复验失败 · 主干零污染] ${node.title}`,
            detail: msg,
          });
          return { ok: false, status: RUN_STATUS.FAILED, error: msg };
        }
      }

      const stagedSha = await runGitAsync(stagingPath, ['rev-parse', 'HEAD']);
      complexity = await computeGitComplexity(repoRoot, preMergeSha, stagedSha);

      // 4. Re-check main working tree cleanliness & HEAD before atomic fast-forward
      const dirtyAfter = await this._isMainTreeDirty(repoRoot);
      const currentMainSha = await runGitAsync(repoRoot, ['rev-parse', 'HEAD']);
      if (dirtyAfter.length > 0 || currentMainSha !== preMergeSha) {
        const msg =
          dirtyAfter.length > 0
            ? `Main working tree became dirty during staging verification; aborted fast-forward to protect user edits.`
            : `Main branch moved during staging verification (${preMergeSha.slice(0, 7)} -> ${currentMainSha.slice(0, 7)}); retry merge.`;
        this.bus.updateRun(runId, {
          status: RUN_STATUS.READY_TO_MERGE,
          error_message: msg,
        });
        this.bus.createDecision({
          kind: 'merge',
          node_id: node.id,
          run_id: runId,
          title: `[主干在复验期间变动] ${node.title}`,
          detail: msg,
        });
        return { ok: false, status: RUN_STATUS.READY_TO_MERGE, error: msg };
      }

      const current = this.bus.getNode(node.id);
      const tainted = checkContext() || checkTaint(current);
      if (tainted) return tainted;
      const budget = current.meta.budget || {};
      const globals = this.bus.getSwitches();
      const limit = (key) => budget[key] ?? globals[key].value;
      const violations = [];
      const unknown = (complexity.status === 'failed' && (limit('max_diff_lines') > 0 || limit('max_changed_files') > 0)) ||
        (complexity.status !== 'complete' && limit('forbid_new_deps') === true);
      if (unknown) violations.push(complexity.status + ': ' + complexity.error);
      for (const [key, count] of [
        ['max_diff_lines', complexity.added_lines + complexity.deleted_lines],
        ['max_changed_files', complexity.changed_files_count],
      ]) {
        if (limit(key) && count > limit(key)) violations.push(`${key}: ${count} > ${limit(key)}`);
      }
      if (limit('forbid_new_deps') && complexity.new_deps.length) {
        violations.push('forbid_new_deps: ' + complexity.new_deps.join(', '));
      }
      if (violations.length && ignoreBudget !== true) {
        const reason = unknown ? '无法确认复杂度' : '复杂度超额';
        const msg = reason + ' · ' + violations.join('；');
        if (art) this.bus.saveArtifact({ ...art, assertions: { ...art.assertions, complexity } });
        this.bus.updateRun(runId, { status: RUN_STATUS.READY_TO_MERGE, error_message: msg });
        this.bus.supersedePendingDecisions({ runId, kind: 'budget', reason: '重新评估预算' });
        this.bus.createDecision({ kind: 'budget', node_id: node.id, run_id: runId,
          title: `[${reason}] ${node.title}`, detail: msg + '\n请精简重做或允许超额合入。' });
        return { ok: false, status: RUN_STATUS.READY_TO_MERGE, error: msg };
      }

      // Atomic fast-forward main to the staged merge commit
      await runGitAsync(repoRoot, ['merge', '--ff-only', stagedSha]);

      // 5. Clean up isolated worktree & temporary branch
      if (run.worktree_path && fs.existsSync(run.worktree_path)) {
        try {
          await runGitAsync(repoRoot, ['worktree', 'remove', '--force', run.worktree_path]);
        } catch {}
      }
      if (run.branch_name) {
        try {
          await runGitAsync(repoRoot, ['branch', '-D', run.branch_name]);
        } catch {}
      }

      recordVerification(stagedSha);
      this.bus.supersedePendingDecisions({ runId, kind: 'budget', reason: ignoreBudget === true ? '允许超额合入' : '预算通过' });

      this.bus.updateRun(runId, {
        status: RUN_STATUS.SETTLED,
        head_sha: stagedSha,
        error_message: '',
        finished_at: nowIso(),
      });

      return { ok: true, status: RUN_STATUS.SETTLED, merged_sha: stagedSha };
    } catch (err) {
      if (this.bus.getRun(runId)?.status === RUN_STATUS.MERGING) {
        const msg = `Merge failed for ${runId}: ${err.message}`;
        this.bus.updateRun(runId, { status: RUN_STATUS.READY_TO_MERGE, error_message: msg });
        this.bus.createDecision({
          kind: 'merge', node_id: node.id, run_id: runId, title: `[合入异常，可重试] ${node.title}`, detail: msg,
        });
      }
      throw err;
    } finally {
      if (stagingPath && fs.existsSync(stagingPath)) {
        try {
          await runGitAsync(repoRoot, ['worktree', 'remove', '--force', stagingPath]);
        } catch {
          try {
            fs.rmSync(stagingPath, { recursive: true, force: true });
          } catch {}
        }
      }
    }
  }
}
