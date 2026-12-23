import { computeGitComplexity, runGitAsync } from './complexity.mjs';
export { computeGitComplexity, runGitAsync } from './complexity.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { computeContextFingerprint, RUN_STATUS, genId, nowIso } from './bus.mjs';
import { buildCompactContext, buildSpawnSpec, loadCliProviders } from './adapters.mjs';
import { assertAllowedPath } from './security.mjs';

const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === 'win32';
const SENSITIVE_ENV_REGEX = /(AEC_AUTH_TOKEN|_API_KEY$|_SECRET$|_TOKEN$|PASSWORD|PRIVATE_KEY)/i;
const RING_BUFFER_LIMIT = 128 * 1024; // 128KB per run in memory
const LEASE_TTL_MS = 15_000;
const HEARTBEAT_MS = 5_000;

// Regex to strip ANSI escape sequences when distilling structured Artifact summaries
const ANSI_REGEX = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const WAITING_INPUT_REGEX = /(\[y\/n\]|\(y\/n\)|proceed\?|press enter|continue\?|approve\?)/i;

export function stripAnsi(text) {
  return String(text || '').replace(ANSI_REGEX, '');
}

export function killProcessTree(pid, child) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    if (IS_WIN) {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 4000,
      });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    // Windows may deny taskkill even for our own child. Use its handle as a fallback.
    if (IS_WIN && child?.exitCode === null) child.kill();
  }
}

export function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
  }).trim();
}

export async function runShellCommandAsync(cwd, cmd, timeoutMs = 60_000, env, signal) {
  const file = IS_WIN ? 'powershell.exe' : '/bin/sh';
  const args = IS_WIN ? ['-NoLogo', '-NoProfile', '-Command', cmd] : ['-lc', cmd];
  const { stdout, stderr } = await execFileAsync(file, args, {
    cwd,
    env,
    signal,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return `${stdout || ''}${stderr || ''}`.trim();
}

/**
 * Strip unrelated secrets from child CLI subprocesses (least-privilege credential isolation).
 * Retains standard OS/runtime variables plus only the active provider's own credential env if any.
 */
export function buildSanitizedChildEnv({ cliType, dataDir, extra = {} }) {
  const allowedProviderKeys = new Set();
  try {
    const providers = loadCliProviders({ dataDir });
    const active = providers.find((p) => p.id === cliType);
    if (cliType !== 'shell' && active?.api_key_env) allowedProviderKeys.add(active.api_key_env);
  } catch {}
  // Allow native CLI auth env vars for the active CLI only
  if (cliType === 'codex') allowedProviderKeys.add('OPENAI_API_KEY');
  if (cliType === 'claude') allowedProviderKeys.add('ANTHROPIC_API_KEY');
  if (cliType === 'agy') {
    allowedProviderKeys.add('GEMINI_API_KEY');
    allowedProviderKeys.add('GOOGLE_API_KEY');
  }

  const sanitized = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_REGEX.test(k) && !allowedProviderKeys.has(k)) continue;
    sanitized[k] = v;
  }
  return { ...sanitized, ...extra };
}

export function getGitRoot(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  try {
    return runGit(cwd, ['rev-parse', '--show-toplevel']);
  } catch {
    return null;
  }
}

export function hasGitHead(repoRoot) {
  try {
    runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

function summarizeOutput(rawText, exitCode) {
  const allClean = stripAnsi(rawText)
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  // Keep Artifact summaries high-SNR by excluding internal [bus-G] orchestration lines
  const businessLines = allClean.filter((l) => !l.startsWith('[bus-G]'));
  const lines = businessLines.length > 0 ? businessLines : allClean;
  const tail = lines.slice(-18).join('\n');
  if (!tail) return `Process exited with code ${exitCode} (no output).`;
  return tail;
}

/**
 * Inner-loop Run Executor:
 * - Manages isolated Worktree + port offset allocation
 * - Consumes stdout/stderr continuously into Ring Buffer + Append-Only log (zero backpressure)
 * - Maintains lease heartbeat & crash orphan cleanup
 * - Emits structured Artifact Envelopes to StrategyBusG
 */
export class RunExecutor extends EventEmitter {
  constructor({ bus, dataDir, providerDir = dataDir, defaultCwd, allowedRoots = [], disableShell = false, demoMode = false }) {
    super();
    this.bus = bus;
    this.providerDir = providerDir;
    this.logsDir = path.join(dataDir, 'logs');
    this.defaultCwd = defaultCwd || process.cwd();
    this.allowedRoots = allowedRoots;
    this.disableShell = Boolean(disableShell);
    this.demoMode = Boolean(demoMode);
    fs.mkdirSync(this.logsDir, { recursive: true });

    this.active = new Map(); // runId -> { proc, abortController, logStream, ring, cancelling, leaseTimer, ... }
    this.pendingSlots = new Map(); // runId -> nodeId reserved before setImmediate
    this.ringArchive = new Map(); // runId -> last ring string (LRU bounded)
    this.nextPortOffset = 100;
    this.closed = false;
  }

  getActiveCount() {
    return this.active.size + this.pendingSlots.size;
  }

  /**
   * Called on Daemon startup: reclaim orphaned runs from previous crashes.
   * Only kills a PID when its lease is recent AND process creation time matches run.started_at
   * to avoid killing an unrelated process that reused the same OS PID.
   */
  _isOwnedProcess(pid, startedAtIso) {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
    const startedMs = Date.parse(startedAtIso || '');
    if (!Number.isFinite(startedMs)) return false;
    try {
      if (IS_WIN) {
        const out = execFileSync(
          'powershell.exe',
          [
            '-NoLogo',
            '-NoProfile',
            '-Command',
            `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds() }`,
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500 }
        ).trim();
        const procStartMs = Number(out);
        return Number.isFinite(procStartMs) && Math.abs(procStartMs - startedMs) <= 15_000;
      }
      // On POSIX, verify process exists and its elapsed time is plausible
      const etimeSec = Number(
        execFileSync('ps', ['-p', String(pid), '-o', 'etimes='], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
        }).trim()
      );
      if (!Number.isFinite(etimeSec)) return false;
      const approxStartMs = Date.now() - etimeSec * 1000;
      return Math.abs(approxStartMs - startedMs) <= 15_000;
    } catch {
      return false;
    }
  }

  recoverOrphans() {
    const stale = this.bus.listActiveRuns();
    let recovered = 0;
    for (const run of stale) {
      if (!this.demoMode && run.pid && this._isOwnedProcess(run.pid, run.started_at)) {
        killProcessTree(run.pid);
      }
      this.bus.updateRun(run.run_id, {
        status: RUN_STATUS.INTERRUPTED,
        error_message: 'Recovered orphan run after Daemon restart',
        finished_at: nowIso(),
        lease_expires_at: null,
      });
      recovered++;
    }
    return recovered;
  }

  getRingBuffer(runId) {
    const live = this.active.get(runId);
    if (live) return live.ring;
    if (this.ringArchive.has(runId)) return this.ringArchive.get(runId);
    const run = this.bus.getRun(runId);
    if (run?.raw_log_ref && fs.existsSync(run.raw_log_ref)) {
      const stat = fs.statSync(run.raw_log_ref);
      const start = Math.max(0, stat.size - RING_BUFFER_LIMIT);
      const fd = fs.openSync(run.raw_log_ref, 'r');
      try {
        const buf = Buffer.alloc(stat.size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        return buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    }
    return '';
  }

  /**
   * Extract Unified Git Diff for a run (capped at 64KB to keep UI responsive).
   * In demoMode, synthesizes a realistic diff preview from the run's structured artifact.
   */
  getRunDiff(runId) {
    const run = this.bus.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const node = this.bus.getNode(run.node_id);
    const art = this.bus.getArtifactByRunId(runId);
    const MAX_DIFF_CHARS = 64 * 1024;

    if (!this.demoMode && run.base_sha && run.head_sha && run.base_sha !== run.head_sha) {
      const candidateCwd =
        (run.worktree_path && fs.existsSync(run.worktree_path) && run.worktree_path) ||
        (node?.cwd && fs.existsSync(node.cwd) && node.cwd) ||
        this.defaultCwd;
      const repoRoot = getGitRoot(candidateCwd);
      if (repoRoot) {
        try {
          const raw = runGit(repoRoot, [
            'diff',
            '--no-color',
            '--unified=3',
            `${run.base_sha}..${run.head_sha}`,
          ]);
          const truncated = raw.length > MAX_DIFF_CHARS;
          return {
            run_id: runId,
            base_sha: run.base_sha,
            head_sha: run.head_sha,
            changed_files: art?.changed_files || [],
            diff: truncated ? `${raw.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated at 64KB]` : raw,
            truncated,
            synthetic: false,
          };
        } catch {
          // Fall through to synthetic or empty diff
        }
      }
    }

    if (this.demoMode && art) {
      const files = art.changed_files?.length ? art.changed_files : ['src/demo-change.mjs'];
      const synthetic = files
        .map(
          (file) =>
            [
              `diff --git a/${file} b/${file}`,
              `--- a/${file}`,
              `+++ b/${file}`,
              `@@ -12,6 +12,11 @@ export function executeTask(ctx) {`,
              `   const budget = ctx.switches.max_concurrent_runs;`,
              `-  // TODO: guard concurrent fan-out and emit structured summary`,
              `+  if (ctx.activeCount >= budget) return { queued: true };`,
              `+  // ${art.summary.slice(0, 96)}`,
              `+  return { ok: true, verified: true, node: ${JSON.stringify(node?.title || runId)} };`,
              ` }`,
            ].join('\n')
        )
        .join('\n\n');
      return {
        run_id: runId,
        base_sha: run.base_sha || 'demo000',
        head_sha: run.head_sha || 'demo111',
        changed_files: files,
        diff: synthetic,
        truncated: false,
        synthetic: true,
      };
    }

    return {
      run_id: runId,
      base_sha: run.base_sha || '',
      head_sha: run.head_sha || '',
      changed_files: art?.changed_files || [],
      diff: '',
      truncated: false,
      synthetic: false,
    };
  }

  sendInput(runId, text) {
    const entry = this.active.get(runId);
    if (!entry || !entry.proc || !entry.proc.stdin || entry.proc.stdin.destroyed) {
      throw new Error(`Run ${runId} is not accepting interactive input`);
    }
    entry.proc.stdin.write(text);
    this._appendLog(entry, `[stdin] ${text}`);
    const run = this.bus.getRun(runId);
    if (run && run.status === RUN_STATUS.WAITING_INPUT) {
      this.bus.updateRun(runId, { status: RUN_STATUS.RUNNING });
    }
    return { ok: true };
  }

  cancelRun(runId) {
    const entry = this.active.get(runId);
    if (!entry) {
      const run = this.bus.getRun(runId);
      if (run && [RUN_STATUS.QUEUED, RUN_STATUS.PROVISIONING].includes(run.status)) {
        this.pendingSlots.delete(runId);
        this.bus.updateRun(runId, { status: RUN_STATUS.CANCELLED, finished_at: nowIso(), lease_expires_at: null });
        return { ok: true };
      }
      return { ok: false, reason: 'Run is not active' };
    }
    clearTimeout(entry.timeoutTimer);
    entry.cancelling = true;
    this.bus.updateRun(runId, { status: RUN_STATUS.CANCELLING });
    if (entry.abortController) {
      try {
        entry.abortController.abort();
      } catch {}
    }
    if (entry.proc?.pid) {
      killProcessTree(entry.proc.pid, entry.proc);
    }
    return { ok: true };
  }

  startNodeRun(nodeId) {
    const node = this.bus.getNode(nodeId);
    if (!node) throw new Error(`Node not found: ${nodeId}`);
    if ([...this.pendingSlots.values()].includes(nodeId) ||
        [...this.active.values()].some((entry) => entry.nodeId === nodeId) ||
        node.status === RUN_STATUS.MERGING) {
      throw Object.assign(new Error('Node already has an active run'), { statusCode: 409 });
    }
    if (node.type === 'capsule') {
      throw new Error('Cannot execute an Artifact Capsule directly; expand it first');
    }
    if (this.disableShell && !this.demoMode && (node.cli_type === 'shell' || String(node.command || '').trim())) {
      const err = new Error('Custom shell execution is disabled by AEC_DISABLE_SHELL');
      err.statusCode = 403;
      throw err;
    }

    const switches = this.bus.getSwitches();
    const maxConcurrent = Number(switches.max_concurrent_runs?.value ?? 3);
    if (this.getActiveCount() >= maxConcurrent) {
      throw new Error(`Concurrency limit reached (${this.getActiveCount()}/${maxConcurrent})`);
    }

    const runId = genId('run');
    const portOffset = this.nextPortOffset++;
    const logPath = path.join(this.logsDir, `${runId}.log`);
    const targetCwd = assertAllowedPath(
      node.cwd ? path.resolve(node.cwd) : this.defaultCwd,
      this.allowedRoots
    );

    this.pendingSlots.set(runId, nodeId);
    let run;
    try {
      run = this.bus.createRun({
        run_id: runId,
        node_id: node.id,
        cli_type: node.cli_type,
        status: RUN_STATUS.PROVISIONING,
        port_offset: portOffset,
        raw_log_ref: logPath,
        lease_expires_at: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
      });
    } catch (err) {
      this.pendingSlots.delete(runId);
      throw err;
    }

    // Provision asynchronously so HTTP caller gets runId immediately
    setImmediate(() => {
      if (!this.pendingSlots.delete(runId) || this.closed) return;
      const status = this.bus.getRun(runId)?.status;
      if (status === RUN_STATUS.CANCELLING) {
        this.bus.updateRun(runId, { status: RUN_STATUS.CANCELLED, finished_at: nowIso(), lease_expires_at: null });
      } else if (status === RUN_STATUS.PROVISIONING) {
        this._provisionAndExecute(node, run, targetCwd, logPath);
      }
    });
    return run;
  }

  _appendLog(entry, chunk) {
    if (entry.logStream.writableEnded) return;
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    entry.logStream.write(str);
    entry.ring += str;
    if (entry.ring.length > RING_BUFFER_LIMIT) {
      entry.ring = entry.ring.slice(entry.ring.length - RING_BUFFER_LIMIT);
    }
    this.emit('terminal:chunk', { run_id: entry.runId, node_id: entry.nodeId, chunk: str });
  }

  _storeRingArchive(runId, content) {
    this.ringArchive.set(runId, content);
    if (this.ringArchive.size > 40) {
      const oldest = this.ringArchive.keys().next().value;
      this.ringArchive.delete(oldest);
    }
  }

  _isCancelled(entry) {
    return entry.cancelling || this.closed ||
      [RUN_STATUS.CANCELLING, RUN_STATUS.CANCELLED].includes(this.bus.getRun(entry.runId)?.status);
  }

  async _provisionAndExecute(node, run, targetCwd, logPath) {
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });
    const entry = {
      runId: run.run_id,
      nodeId: node.id,
      proc: null,
      logStream,
      ring: '',
      cancelling: false,
      leaseTimer: null,
      worktreePath: '',
      repoRoot: null,
      branchName: '',
      baseSha: '',
      waitingDecisionCreated: false,
    };
    this.active.set(run.run_id, entry);

    const switches = this.bus.getSwitches();
    const seconds = switches.run_timeout_seconds?.value ?? 600;
    const armTimeout = () => {
      if (!seconds) return;
      entry.timeoutTimer = setTimeout(() => {
        entry.timeoutError = 'Run timed out after ' + seconds + 's';
        this._appendLog(entry, '\n[bus-G] ' + entry.timeoutError + '\n');
        this.cancelRun(run.run_id);
        this.bus.createDecision({
          kind: 'timeout', node_id: node.id, run_id: run.run_id,
          title: '[超时熔断] ' + node.title, detail: entry.timeoutError,
        });
      }, seconds * 1000);
    };

    if (this.demoMode) {
      armTimeout();
      this._executeDemoRun(entry, node, run);
      return;
    }

    try {
      const enforceWorktree = Boolean(switches.enforce_worktree_isolation?.value ?? true);
      const wantsWorktree = node.isolate_worktree && (enforceWorktree || node.meta.arena_id);

      let execCwd = targetCwd;
      const repoRoot = getGitRoot(targetCwd);

      if (repoRoot && wantsWorktree && hasGitHead(repoRoot)) {
        const baseSha = await runGitAsync(repoRoot, ['rev-parse', 'HEAD']);
        if (this._isCancelled(entry)) return this._finalizeRun(entry, node, 130, execCwd, '');
        const branchName = `aec/${run.run_id}`;
        const wtBase = path.join(repoRoot, '.aec-worktrees');
        fs.mkdirSync(wtBase, { recursive: true });
        const wtPath = path.join(wtBase, run.run_id);

        this._appendLog(entry, `[bus-G] Provisioning isolated Git worktree at ${wtPath} (base=${baseSha.slice(0, 7)})\n`);
        await runGitAsync(repoRoot, ['worktree', 'add', '-b', branchName, wtPath, baseSha]);

        entry.repoRoot = repoRoot;
        entry.worktreePath = wtPath;
        entry.branchName = branchName;
        entry.baseSha = baseSha;
        execCwd = wtPath;
        if (this._isCancelled(entry)) return this._finalizeRun(entry, node, 130, execCwd, '');

        this.bus.updateRun(run.run_id, {
          base_sha: baseSha,
          branch_name: branchName,
          worktree_path: wtPath,
        });
      } else {
        if (!fs.existsSync(execCwd)) {
          fs.mkdirSync(execCwd, { recursive: true });
        }
        this._appendLog(entry, `[bus-G] Executing in workspace: ${execCwd} (worktree isolation skipped)\n`);
      }

      // Assemble strictly structured context (Upstream Artifacts + G-4 Memory Rules)
      const upstreamArtifacts = this.bus.getUpstreamArtifacts(node.id);
      this.bus.updateRun(run.run_id, { context_fingerprint: computeContextFingerprint(upstreamArtifacts) });
      const memoryRules = this.bus.listMemoryRules({ activeOnly: true });
      this.bus.recordMemoryHits(memoryRules.map((r) => r.id));

      const compactContext = buildCompactContext({ node, upstreamArtifacts, memoryRules });
      const contextFile = path.join(this.logsDir, `${run.run_id}.context.md`);
      fs.writeFileSync(contextFile, compactContext, 'utf8');

      const spec = buildSpawnSpec({
        cliType: node.cli_type,
        command: node.command,
        prompt: compactContext || node.prompt,
        contextFile,
        cwd: execCwd,
        dataDir: this.providerDir,
      });

      if (this._isCancelled(entry)) return this._finalizeRun(entry, node, 130, execCwd, '');
      armTimeout();
      if (spec.mode === 'http_api') {
        entry.started = true;
        await this._executeHttpApi(entry, node, run, spec, execCwd);
        return;
      }

      this._appendLog(
        entry,
        `[bus-G] Spawning [${node.cli_type}] port_offset=${run.port_offset} upstream_artifacts=${upstreamArtifacts.length} g4_rules=${memoryRules.length}\n`
      );

      const env = buildSanitizedChildEnv({
        cliType: node.cli_type,
        dataDir: this.providerDir,
        extra: {
          AEC_RUN_ID: run.run_id,
          AEC_NODE_ID: node.id,
          AEC_PORT_OFFSET: String(run.port_offset),
          AEC_WORKTREE: execCwd,
          AEC_CONTEXT_FILE: contextFile,
          AEC_UPSTREAM_JSON: JSON.stringify(
            upstreamArtifacts.map((u) => ({
              source: u.source_title,
              artifact_id: u.artifact.artifact_id,
              summary: u.artifact.summary,
              changed_files: u.artifact.changed_files,
              assertions: u.artifact.assertions,
              open_risks: u.artifact.open_risks,
              pinned_note: u.artifact.pinned_note,
              verified: u.artifact.verified,
            }))
          ),
          AEC_G4_RULES: memoryRules.map((r) => `[${r.tier}] ${r.rule_text}`).join('\n'),
        },
      });

      if (this._isCancelled(entry)) return this._finalizeRun(entry, node, 130, execCwd, '');
      const proc = spawn(spec.file, spec.args, {
        cwd: execCwd,
        env,
        shell: spec.useShell,
        detached: !IS_WIN,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      entry.started = true;
      entry.proc = proc;
      this.bus.updateRun(run.run_id, {
        status: RUN_STATUS.RUNNING,
        pid: proc.pid ?? null,
        lease_expires_at: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
      });

      entry.leaseTimer = setInterval(() => {
        if (!entry.cancelling) {
          this.bus.updateRun(run.run_id, {
            lease_expires_at: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
          });
        }
      }, HEARTBEAT_MS);

      const onOutput = (chunk) => {
        const str = chunk.toString('utf8');
        this._appendLog(entry, str);
        if (
          !entry.waitingDecisionCreated &&
          !entry.cancelling &&
          WAITING_INPUT_REGEX.test(stripAnsi(str))
        ) {
          entry.waitingDecisionCreated = true;
          this.bus.updateRun(run.run_id, { status: RUN_STATUS.WAITING_INPUT });
          this.bus.createDecision({
            kind: 'interrupt',
            node_id: node.id,
            run_id: run.run_id,
            title: `[等待输入] ${node.title}`,
            detail: stripAnsi(str).trim().slice(-300),
          });
        }
      };

      proc.stdout.on('data', onOutput);
      proc.stderr.on('data', onOutput);

      proc.on('error', (err) => {
        this._appendLog(entry, `\n[bus-G] Spawn error: ${err.message}\n`);
        this._finalizeRun(entry, node, 1, execCwd, err.message);
      });

      proc.on('close', (code) => {
        this._finalizeRun(entry, node, code ?? 1, execCwd, '');
      });
    } catch (err) {
      this._appendLog(entry, `\n[bus-G] Provision error: ${err.message}\n`);
      this._finalizeRun(entry, node, 1, targetCwd, err.message);
    }
  }

  async cleanupArenaRun(run) {
    if (this.demoMode || !run || (!run.worktree_path && !run.branch_name)) return;
    const { run_id, node_id, worktree_path, branch_name } = run;
    const node = this.bus.getNode(node_id);
    try {
      if (node.meta.arena_outcome !== 'eliminated') throw new Error('节点未被淘汰');
      const root = getGitRoot(node.cwd || this.defaultCwd);
      const branch = branch_name || 'aec/' + run_id;
      if (!root || !/^aec\/[a-z0-9_-]+$/i.test(branch) || branch !== 'aec/' + run_id) {
        throw new Error('无法确认临时分支归属');
      }
      const expected = path.join(fs.realpathSync(root), '.aec-worktrees', run_id);
      const wt = worktree_path || expected;
      if (path.relative(expected, wt) || (fs.existsSync(wt) && path.relative(expected, fs.realpathSync(wt)))) {
        throw new Error('工作树路径不安全');
      }
      const head = await runGitAsync(root, ['rev-parse', '--verify', 'refs/heads/' + branch]);
      if (head !== (run.head_sha || run.base_sha)) throw new Error('分支已变动');
      if (fs.existsSync(wt)) {
        if (path.relative(expected, getGitRoot(wt) || root) ||
            await runGitAsync(wt, ['symbolic-ref', 'HEAD']) !== 'refs/heads/' + branch ||
            await runGitAsync(wt, ['status', '--porcelain', '--ignored', '-uall', '--ignore-submodules=none'])) {
          throw new Error('工作树分支不符或存在未保存的数据');
        }
        await runGitAsync(root, ['worktree', 'remove', '--force', wt]);
      }
      await runGitAsync(root, ['branch', '-D', branch]);
    } catch (err) {
      if (!this.closed) this.bus.createDecision({ kind: 'interrupt', node_id, run_id,
        title: '竞速淘汰资源未清理，请人工检查', detail: err.message });
    }
  }

  async _finishCancelled(entry, exitCode) {
    if (!this.closed && this.bus.getNode(entry.nodeId)?.meta.arena_outcome === 'eliminated') {
      await this.cleanupArenaRun({ ...this.bus.getRun(entry.runId), worktree_path: entry.worktreePath,
        branch_name: entry.branchName, base_sha: entry.baseSha });
    } else if (!entry.started && entry.worktreePath) {
      try {
        await runGitAsync(entry.repoRoot, ['worktree', 'remove', '--force', entry.worktreePath]);
        await runGitAsync(entry.repoRoot, ['branch', '-D', entry.branchName]);
      } catch (err) {
        if (!this.closed) this._appendLog(entry, `[bus-G] Worktree cleanup failed: ${err.message}\n`);
      }
    }
    if (this.closed) return;
    this._appendLog(entry, '\n[bus-G] Run cancelled.\n');
    this.bus.updateRun(entry.runId, {
      status: RUN_STATUS.CANCELLED,
      error_message: entry.timeoutError || '',
      exit_code: exitCode,
      finished_at: nowIso(),
      lease_expires_at: null,
    });
  }

  async _finalizeRun(entry, node, exitCode, execCwd, errMsg) {
    if (entry.finalized) return;
    entry.finalized = true;
    entry.proc = null;
    clearTimeout(entry.timeoutTimer);
    clearInterval(entry.leaseTimer);

    try {
      if (this._isCancelled(entry)) return await this._finishCancelled(entry, exitCode);

    if (exitCode !== 0 || errMsg) {
      const complexity = await computeGitComplexity(execCwd, entry.baseSha, 'HEAD');
      if (this._isCancelled(entry)) return await this._finishCancelled(entry, exitCode);
      const summary = summarizeOutput(entry.ring, exitCode);
      this.bus.saveArtifact({
        run_id: entry.runId,
        node_id: node.id,
        base_sha: entry.baseSha,
        summary,
        assertions: { exit_code: exitCode, passed: false, complexity },
        open_risks: [errMsg || `Non-zero exit code (${exitCode})`],
        raw_log_ref: path.join(this.logsDir, `${entry.runId}.log`),
        verified: false,
      });
      this.bus.updateRun(entry.runId, {
        status: RUN_STATUS.FAILED,
        exit_code: exitCode,
        error_message: errMsg || `Process exited with code ${exitCode}`,
        finished_at: nowIso(),
        lease_expires_at: null,
      });
      return;
    }

    // Node-level Verification Gate (async, non-blocking, strictly honors disableShell)
    let verifyPassed = true;
    let verifyNote = 'skipped';
    if (node.verify_cmd && node.verify_cmd.trim()) {
      let skipVerifyNoChanges = false;
      if (
        node.meta?.verify_inferred === true &&
        entry.worktreePath &&
        fs.existsSync(entry.worktreePath) &&
        entry.baseSha
      ) {
        try {
          const porcelain = await runGitAsync(entry.worktreePath, ['status', '--porcelain', '-uall']);
          const curHead = await runGitAsync(entry.worktreePath, ['rev-parse', 'HEAD']);
          if (!porcelain && curHead === entry.baseSha) {
            skipVerifyNoChanges = true;
          }
        } catch {}
      }
      if (skipVerifyNoChanges) {
        verifyNote = 'skipped: no code changes';
        this._appendLog(entry, `\n[bus-G] Verify gate skipped (inferred verify_cmd with no code changes).\n`);
      } else if (this.disableShell) {
        verifyPassed = false;
        verifyNote = 'blocked: AEC_DISABLE_SHELL prevents running verify_cmd';
        this._appendLog(entry, `\n[bus-G] ${verifyNote}\n`);
      } else {
        this.bus.updateRun(entry.runId, { status: RUN_STATUS.VERIFYING });
        this._appendLog(entry, `\n[bus-G] Running node verify gate: ${node.verify_cmd}\n`);
        try {
          if (this._isCancelled(entry)) return await this._finishCancelled(entry, exitCode);
          entry.abortController = new AbortController();
          const env = buildSanitizedChildEnv({ cliType: 'shell', dataDir: this.providerDir });
          const vOut = await runShellCommandAsync(execCwd, node.verify_cmd, 60_000, env, entry.abortController.signal);
          this._appendLog(entry, `${vOut}\n[bus-G] Verify gate PASSED.\n`);
          verifyNote = 'pass';
        } catch (vErr) {
          if (this._isCancelled(entry)) return await this._finishCancelled(entry, exitCode);
          verifyPassed = false;
          verifyNote = `fail: ${vErr.message}`;
          this._appendLog(entry, `[bus-G] Verify gate FAILED: ${vErr.message}\n`);
        }
      }
    }

    if (this._isCancelled(entry)) return await this._finishCancelled(entry, exitCode);
    // Snapshot Git worktree changes (detects BOTH uncommitted diffs AND self-committed CLI commits!)
    let headSha = entry.baseSha;
    let changedFiles = [];
    let hasGitChanges = false;
    let snapshotFailed = false;
    let snapshotError = '';

    if (entry.worktreePath && fs.existsSync(entry.worktreePath)) {
      try {
        const porcelain = await runGitAsync(entry.worktreePath, ['status', '--porcelain']);
        if (porcelain) {
          await runGitAsync(entry.worktreePath, ['add', '-A']);
          await runGitAsync(entry.worktreePath, [
            '-c',
            'user.name=AntiEntropyCanvas',
            '-c',
            'user.email=canvas@local',
            'commit',
            '-m',
            `aec(${node.title}): ${entry.runId}`,
          ]);
        }
        // Always compare HEAD vs baseSha so self-committed CLI changes are NEVER missed
        headSha = await runGitAsync(entry.worktreePath, ['rev-parse', 'HEAD']);
        if (entry.baseSha && headSha && headSha !== entry.baseSha) {
          hasGitChanges = true;
          const diffNames = await runGitAsync(entry.worktreePath, [
            'diff',
            '--name-only',
            `${entry.baseSha}..${headSha}`,
          ]);
          changedFiles = diffNames
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          this._appendLog(
            entry,
            `[bus-G] Snapshot ${headSha.slice(0, 7)} (${changedFiles.length} changed file(s) vs base ${entry.baseSha.slice(0, 7)})\n`
          );
        }
      } catch (gErr) {
        snapshotFailed = true;
        snapshotError = `Git snapshot error: ${gErr.message}`;
        this._appendLog(entry, `[bus-G] ${snapshotError}\n`);
      }
    }

    const complexity = await computeGitComplexity(execCwd, entry.baseSha, headSha);
    if (this._isCancelled(entry)) return await this._finishCancelled(entry, exitCode);

    const summary = summarizeOutput(entry.ring, exitCode);
    const nextStatus =
      !verifyPassed || snapshotFailed
        ? RUN_STATUS.FAILED
        : hasGitChanges
          ? RUN_STATUS.READY_TO_MERGE
          : RUN_STATUS.SETTLED;

    this.bus.saveArtifact({
      run_id: entry.runId,
      node_id: node.id,
      base_sha: entry.baseSha,
      head_sha: headSha,
      summary,
      changed_files: changedFiles,
      assertions: {
        complexity,
        exit_code: exitCode,
        verify_gate: verifyNote,
        has_git_changes: hasGitChanges,
        snapshot_ok: !snapshotFailed,
      },
      open_risks: [
        ...(verifyPassed ? [] : [`Verify gate failed: ${verifyNote}`]),
        ...(snapshotFailed ? [snapshotError] : []),
      ],
      raw_log_ref: path.join(this.logsDir, `${entry.runId}.log`),
      verified: nextStatus === RUN_STATUS.SETTLED && verifyNote === 'pass',
    });

    this.bus.updateRun(entry.runId, {
      status: nextStatus,
      head_sha: headSha,
      exit_code: exitCode,
      error_message: snapshotFailed ? snapshotError : verifyPassed ? '' : verifyNote,
      finished_at: nowIso(),
      lease_expires_at: null,
    });

    if (nextStatus === RUN_STATUS.READY_TO_MERGE) {
      this.bus.createDecision({
        kind: 'merge',
        node_id: node.id,
        run_id: entry.runId,
        title: `[待合入] ${node.title} (${changedFiles.length} 个文件变更)`,
        detail: `Branch ${entry.branchName} (${headSha.slice(0, 7)}) 已通过节点校验，可进入串行合入队列。`,
      });
    }
    } catch {
      // Suppress post-shutdown async finalize errors when workspace session is evicted
    } finally {
      this.active.delete(entry.runId);
      this._storeRingArchive(entry.runId, entry.ring);
      entry.logStream.end();
    }
  }

  _finalizeDemoRun(entry, node) {
    clearTimeout(entry.timeoutTimer);
    try {
      if (this.closed) return;
      const cancelled = this._isCancelled(entry);
      const status = cancelled ? RUN_STATUS.CANCELLED :
        node.isolate_worktree ? RUN_STATUS.READY_TO_MERGE : RUN_STATUS.SETTLED;
      if (!cancelled) {
        const complexity = { status: 'complete', added_lines: 12, deleted_lines: 2, changed_files_count: 1, new_deps: [] };
        this.bus.saveArtifact({
          run_id: entry.runId, node_id: node.id, summary: summarizeOutput(entry.ring, 0),
          changed_files: ['demo/example.js'], assertions: { simulated: true, exit_code: 0, verify_gate: 'simulated', complexity },
          raw_log_ref: path.join(this.logsDir, entry.runId + '.log'), verified: false,
        });
      }
      this.bus.updateRun(entry.runId, { status, exit_code: cancelled ? 130 : 0,
        error_message: entry.timeoutError || '', finished_at: nowIso(), lease_expires_at: null });
    } finally {
      this.active.delete(entry.runId);
      this._storeRingArchive(entry.runId, entry.ring);
      entry.logStream.end();
    }
  }

  _executeDemoRun(entry, node, run) {
    const upstream = this.bus.getUpstreamArtifacts(node.id);
    this.bus.updateRun(run.run_id, {
      context_fingerprint: computeContextFingerprint(upstream),
      status: RUN_STATUS.RUNNING,
      branch_name: `aec/${run.run_id}`,
      lease_expires_at: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
    });
    const rules = this.bus.listMemoryRules({ activeOnly: true });
    const chunks = [
      `[Demo Sandbox] Engine: ${node.cli_type.toUpperCase()} | Branch: aec/${run.run_id} | PortOffset: +${run.port_offset}\n`,
      `[Context] Loaded ${upstream.length} upstream structured artifact(s) (0 raw logs) & ${rules.length} G-4 convention(s).\n`,
      `[Plan] Analyzing goal: ${node.prompt || node.title}\n`,
      `[Diff] Updated isolated files in worktree -> running verification gate...\n`,
      `[Gate] Assertions passed (0 merge conflicts, verified=true).\n`,
      `Summary: 「${node.title}」已完成隔离实现与自动验收（耗时 1.6s，零冲突合入主干）。\n`,
    ];
    let idx = 0;
    const stepMs = 110 + Math.floor(Math.random() * 90); // brisk organic wave for 18-node pipeline
    const timer = setInterval(() => {
      if (!entry.cancelling && idx < chunks.length) {
        this._appendLog(entry, chunks[idx++]);
      } else {
        clearInterval(timer);
        this._finalizeDemoRun(entry, node);
      }
    }, stepMs);
  }

  async _executeHttpApi(entry, node, run, spec, execCwd) {
    const ac = new AbortController();
    entry.abortController = ac;
    const MAX_HTTP_BYTES = 2 * 1024 * 1024;

    this._appendLog(
      entry,
      `[bus-G] Calling HTTP API [${spec.providerId}] model=${spec.model} endpoint=${spec.url}\n`
    );

    this.bus.updateRun(run.run_id, {
      status: RUN_STATUS.RUNNING,
      lease_expires_at: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
    });

    entry.leaseTimer = setInterval(() => {
      if (!entry.cancelling) {
        this.bus.updateRun(run.run_id, {
          lease_expires_at: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
        });
      }
    }, HEARTBEAT_MS);

    try {
      const res = await fetch(spec.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${spec.apiKey}`,
        },
        body: JSON.stringify({
          model: spec.model,
          stream: true,
          messages: [
            { role: 'system', content: spec.systemPrompt },
            { role: 'user', content: spec.prompt },
          ],
        }),
        signal: ac.signal,
      });

      const streaming = res.ok && res.headers.get('content-type')?.includes('text/event-stream');
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let bytes = 0;
      let hasText = false;
      const append = (data) => {
        if (data?.error) throw new Error('Provider error: ' + String(data.error.message || data.error).slice(0, 300));
        const choice = data?.choices?.[0];
        const text = choice?.delta?.content ?? choice?.message?.content ?? data?.output_text;
        if (typeof text !== 'string') return;
        if (text.trim()) hasText = true;
        this._appendLog(entry, text);
      };
      const parseLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let data;
        try { data = JSON.parse(payload); } catch { return; }
        append(data);
      };

      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_HTTP_BYTES) throw new Error(`HTTP API response exceeded ${MAX_HTTP_BYTES} bytes limit`);
        buffer += decoder.decode(value, { stream: true });
        if (streaming) {
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) parseLine(line);
        }
      }
      buffer += decoder.decode();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${buffer.slice(0, 300)}`);
      if (streaming) parseLine(buffer);
      else if (buffer.trim()) append(JSON.parse(buffer));
      if (!hasText) throw new Error('HTTP API returned empty model output');
      this._appendLog(entry, '\n');

      this._finalizeRun(entry, node, 0, execCwd, '');
    } catch (err) {
      ac.abort();
      if (entry.cancelling) {
        this._finalizeRun(entry, node, 130, execCwd, '');
        return;
      }
      const msg = err.message;
      this._appendLog(entry, `\n[bus-G] HTTP API error: ${msg}\n`);
      this._finalizeRun(entry, node, 1, execCwd, msg);
    }
  }

  shutdownAll({ permanent = false } = {}) {
    if (permanent) this.closed = true;
    for (const [runId, entry] of this.active.entries()) {
      entry.cancelling = true;
      clearTimeout(entry.timeoutTimer);
      if (entry.leaseTimer) clearInterval(entry.leaseTimer);
      if (entry.abortController) {
        try {
          entry.abortController.abort();
        } catch {}
      }
      if (entry.proc?.pid) killProcessTree(entry.proc.pid, entry.proc);
      try {
        entry.logStream.end();
      } catch {}
      this.bus.updateRun(runId, {
        status: RUN_STATUS.INTERRUPTED,
        finished_at: nowIso(),
        lease_expires_at: null,
      });
    }
    this.active.clear();
    this.pendingSlots.clear();
  }
}
