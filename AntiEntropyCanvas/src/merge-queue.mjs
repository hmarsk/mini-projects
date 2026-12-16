import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { RUN_STATUS, nowIso } from './bus.mjs';
import { getGitRoot, runGit } from './executor.mjs';

const IS_WIN = process.platform === 'win32';

function runVerifyCommand(cwd, cmd) {
  if (IS_WIN) {
    return execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', cmd], {
      cwd,
      encoding: 'utf8',
      timeout: 90_000,
    });
  }
  return execFileSync('/bin/sh', ['-lc', cmd], {
    cwd,
    encoding: 'utf8',
    timeout: 90_000,
  });
}

/**
 * Serialized Merge Queue with Post-Merge Combination Verification.
 * Prevents "parallel pass, main branch crash" pseudo-acceleration traps.
 */
export class SerialMergeQueue {
  constructor({ bus, defaultCwd, disableShell = false }) {
    this.bus = bus;
    this.defaultCwd = defaultCwd || process.cwd();
    this.disableShell = Boolean(disableShell);
    this.chain = Promise.resolve();
  }

  enqueue(runId, { verifyCmd = '' } = {}) {
    const task = this.chain.then(() => this._processMerge(runId, verifyCmd));
    this.chain = task.catch(() => {});
    return task;
  }

  async _processMerge(runId, overrideVerifyCmd) {
    const run = this.bus.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.status !== RUN_STATUS.READY_TO_MERGE) {
      throw new Error(`Run ${runId} is in status ${run.status}, expected ${RUN_STATUS.READY_TO_MERGE}`);
    }
    const node = this.bus.getNode(run.node_id);
    if (!node) throw new Error(`Node not found for run ${runId}`);

    const baseCwd = node.cwd ? path.resolve(node.cwd) : this.defaultCwd;
    const repoRoot = getGitRoot(baseCwd);
    if (!repoRoot) {
      throw new Error(`Target workspace is not a Git repository: ${baseCwd}`);
    }

    // 0. Guard: refuse to merge onto a dirty main working tree (protects uncommitted user work)
    const dirtyLines = runGit(repoRoot, ['status', '--porcelain'])
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.endsWith('.aec-worktrees') && !l.includes('.aec-worktrees/'));
    if (dirtyLines.length > 0) {
      const msg = `Main repository has uncommitted changes (${dirtyLines.length} entries); commit or stash before merging ${run.branch_name}.`;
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

    const preMergeSha = runGit(repoRoot, ['rev-parse', 'HEAD']);
    const switches = this.bus.getSwitches();
    const autoVerify = Boolean(switches.auto_verify_on_merge?.value ?? true);
    const verifyCmd = String(overrideVerifyCmd || node.verify_cmd || '').trim();

    try {
      // 1. Attempt no-ff merge into main working tree
      runGit(repoRoot, [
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
      // Abort dirty merge immediately to keep main branch clean
      try {
        runGit(repoRoot, ['merge', '--abort']);
      } catch {}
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
        detail: `${msg}\n主干已安全 abort 回滚，请人工介入或调整任务边界。`,
      });
      return { ok: false, status: RUN_STATUS.CONFLICT, error: msg };
    }

    // 2. Post-Merge Combination Verification on integrated main branch
    if (autoVerify && verifyCmd && !this.disableShell) {
      try {
        runVerifyCommand(repoRoot, verifyCmd);
      } catch (vErr) {
        // Combination verification failed -> hard rollback main to preMergeSha
        try {
          runGit(repoRoot, ['reset', '--hard', preMergeSha]);
        } catch {}
        const msg = `Post-merge combination verify failed (rolled back to ${preMergeSha.slice(0, 7)}): ${vErr.message}`;
        this.bus.updateRun(runId, {
          status: RUN_STATUS.FAILED,
          error_message: msg,
          finished_at: nowIso(),
        });
        this.bus.createDecision({
          kind: 'merge',
          node_id: node.id,
          run_id: runId,
          title: `[组合复验失败已回滚] ${node.title}`,
          detail: msg,
        });
        return { ok: false, status: RUN_STATUS.FAILED, error: msg };
      }
    }

    const mergedSha = runGit(repoRoot, ['rev-parse', 'HEAD']);

    // 3. Clean up isolated worktree & temporary branch
    if (run.worktree_path && fs.existsSync(run.worktree_path)) {
      try {
        runGit(repoRoot, ['worktree', 'remove', '--force', run.worktree_path]);
      } catch {}
    }
    if (run.branch_name) {
      try {
        runGit(repoRoot, ['branch', '-D', run.branch_name]);
      } catch {}
    }

    // 4. Mark THIS run's artifact as truly verified (never cross-contaminate newer runs)
    const art = this.bus.getArtifactByRunId(runId);
    if (art) {
      this.bus.saveArtifact({
        ...art,
        head_sha: mergedSha,
        assertions: { ...art.assertions, post_merge_verify: verifyCmd ? 'pass' : 'skipped' },
        verified: true,
      });
    }

    this.bus.updateRun(runId, {
      status: RUN_STATUS.SETTLED,
      head_sha: mergedSha,
      error_message: '',
      finished_at: nowIso(),
    });

    return { ok: true, status: RUN_STATUS.SETTLED, merged_sha: mergedSha };
  }
}
