import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import childProcess, { execFileSync } from 'node:child_process';
import {
  computeContextFingerprint,
  StrategyBusG,
  RUN_STATUS,
  MAX_ARTIFACT_SUMMARY_CHARS,
  MAX_DISTILLED_MEMORY_CHARS,
} from '../src/bus.mjs';
import { RunExecutor } from '../src/executor.mjs';
import { SerialMergeQueue } from '../src/merge-queue.mjs';
import { isSafeWebhookUrl } from '../src/notifier.mjs';
import { createApp } from '../src/server.mjs';
import { buildCompactContext, buildSpawnSpec, loadCliProviders, validateProvidersFile } from '../src/adapters.mjs';
import { planGoalTopology } from '../src/planner.mjs';

const IS_WIN = process.platform === 'win32';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo() {
  const dir = makeTmpDir('aec-repo-');
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'TestUser'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# temp repo\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

async function waitForRunTerminalStatus(bus, runId, timeoutMs = 20_000) {
  const start = Date.now();
  const terminal = new Set([
    RUN_STATUS.READY_TO_MERGE,
    RUN_STATUS.SETTLED,
    RUN_STATUS.FAILED,
    RUN_STATUS.CANCELLED,
    RUN_STATUS.CONFLICT,
  ]);
  while (Date.now() - start < timeoutMs) {
    const run = bus.getRun(runId);
    if (run && terminal.has(run.status)) return run;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timeout waiting for run ${runId}, last=${bus.getRun(runId)?.status}`);
}

test('Bus G enforces artifact summary cap, tiered G-4 memory budget, and reversible capsules', () => {
  const dataDir = makeTmpDir('aec-bus-');
  const bus = new StrategyBusG(path.join(dataDir, 'bus.sqlite'));

  try {
    // 1. Artifact summary cap (<= 1k tokens)
    const huge = 'X'.repeat(MAX_ARTIFACT_SUMMARY_CHARS + 500);
    const n1 = bus.createNode({ title: 'Node 1' });
    const n2 = bus.createNode({ title: 'Node 2' });
    const art = bus.saveArtifact({
      run_id: 'run_test',
      node_id: n1.id,
      summary: huge,
      changed_files: ['a.ts', 'a.ts', 'b.ts'],
      verified: true,
    });
    assert.ok(art.summary.length <= MAX_ARTIFACT_SUMMARY_CHARS);
    assert.deepEqual(art.changed_files, ['a.ts', 'b.ts']);

    // 2. G-4 Tiered memory: pinned never evicted; distilled bounded
    const pinned = bus.addMemoryRule({ tier: 'pinned', rule_text: 'NEVER_EVICT_THIS_RULE' });
    for (let i = 0; i < 10; i++) {
      bus.addMemoryRule({
        tier: 'distilled',
        rule_text: `distilled_${i}_` + 'D'.repeat(800),
      });
    }
    const activeRules = bus.listMemoryRules({ activeOnly: true });
    assert.ok(activeRules.some((r) => r.id === pinned.id), 'Pinned rule must survive');
    const distilledChars = activeRules
      .filter((r) => r.tier === 'distilled')
      .reduce((s, r) => s + r.rule_text.length, 0);
    assert.ok(
      distilledChars <= MAX_DISTILLED_MEMORY_CHARS,
      `Distilled chars ${distilledChars} exceeded cap ${MAX_DISTILLED_MEMORY_CHARS}`
    );

    // 3. Reversible capsule collapse & expand
    const cap = bus.collapseToCapsule([n1.id, n2.id], 'Test Capsule');
    assert.equal(cap.type, 'capsule');
    assert.equal(bus.getNode(n1.id).collapsed_into, cap.id);
    assert.equal(bus.getNode(n2.id).collapsed_into, cap.id);

    bus.expandCapsule(cap.id);
    assert.equal(bus.getNode(cap.id), null);
    assert.equal(bus.getNode(n1.id).collapsed_into, null);
    assert.equal(bus.getNode(n2.id).collapsed_into, null);
  } finally {
    bus.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Batch 1: reject shell goal substitution and preserve busy workspaces under capacity pressure', async () => {
  const dataDir = makeTmpDir('aec-pool-');
  const app = createApp({ dataDir, defaultCwd: dataDir, multiTenant: true });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const pool = app.pool;
  try {
    app.autopilot.availableClis = {};
    const goal = IS_WIN ? '$(New-Item injected)' : '$(touch injected) `touch injected`';
    assert.throws(() => app.autopilot.launchGoal({ cwd: dataDir, goal }), /command/);
    app.autopilot.disableShell = true;
    assert.throws(() => app.autopilot.launchGoal({ cwd: dataDir, goal }), { statusCode: 403 });
    assert.equal(app.bus.listNodes().length, 0);
    assert.equal(app.executor.getActiveCount(), 0);
    assert.equal(fs.existsSync(path.join(dataDir, 'injected')), false);

    pool.maxSessions = 2;
    const first = pool.get('first');
    first.sseClients.add({ end() {} });
    const idle = pool.get('idle');
    idle.bus.createNode({ title: '持久化' });
    const next = pool.get('next');
    assert.equal(pool.sessions.get('first'), first);
    assert.equal(pool.sessions.has('idle'), false);
    const queued = next.mergeQueue.enqueue('missing');
    assert.throws(() => pool.get('third'), { statusCode: 503 });
    await assert.rejects(queued, /Run not found/);
    assert.equal(next.mergeQueue.isBusy(), false);
    const node = next.bus.createNode({ cli_type: 'shell', command: IS_WIN ? 'Start-Sleep 5' : 'sleep 5' });
    const run = next.executor.startNodeRun(node.id);
    assert.throws(() => pool.get('third'), { statusCode: 503 });
    const res = await fetch(`http://127.0.0.1:${app.server.address().port}/api/snapshot`, {
      headers: { 'x-workspace-id': 'third' },
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'Workspace pool capacity reached');
    next.executor.cancelRun(run.run_id);
    await waitForRunTerminalStatus(next.bus, run.run_id);
    assert.equal(pool.get('idle').bus.listNodes()[0].title, '持久化');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Batch 1: late run cannot overwrite node or edges, visible artifacts survive the 60-item window', () => {
  const dataDir = makeTmpDir('aec-window-');
  const bus = new StrategyBusG(path.join(dataDir, 'bus.sqlite'));
  try {
    const node = bus.createNode({ title: 'visible' });
    const other = bus.createNode({ title: 'other' });
    bus.createEdge(node.id, other.id);
    const old = bus.createRun({ node_id: node.id });
    const current = bus.createRun({ node_id: node.id, status: RUN_STATUS.RUNNING });
    const art = bus.saveArtifact({ node_id: node.id, run_id: current.run_id, summary: '保留', created_at: '2000-01-01' });
    bus.updateRun(old.run_id, { status: RUN_STATUS.FAILED });
    bus.saveArtifact({ node_id: node.id, run_id: old.run_id, summary: '旧产物' });
    assert.equal(bus.getNode(node.id).status, RUN_STATUS.RUNNING);
    assert.equal(bus.getNode(node.id).latest_artifact_id, art.artifact_id);
    assert.equal(bus.listEdges()[0].artifact_id, art.artifact_id);
    for (let i = 0; i < 61; i++) bus.saveArtifact({ node_id: other.id, run_id: 'other-' + i });
    assert.ok(!bus.listArtifacts(60).some((a) => a.artifact_id === art.artifact_id));
    assert.equal(bus.getSnapshot().artifacts.find((a) => a.artifact_id === art.artifact_id).summary, '保留');
  } finally {
    bus.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Batch 1: cancellation before launch, during provisioning and during verification retains slot ownership', async () => {
  const repo = initTempGitRepo();
  const dataDir = makeTmpDir('aec-cancel-');
  const bus = new StrategyBusG(path.join(dataDir, 'bus.sqlite'));
  const executor = new RunExecutor({ bus, dataDir, defaultCwd: repo });
  try {
    const node = bus.createNode({ title: 'cancel', cli_type: 'shell', isolate_worktree: true,
      command: 'echo launched > launched.txt' });
    const pending = executor.startNodeRun(node.id);
    assert.throws(() => executor.startNodeRun(node.id), { statusCode: 409 });
    executor.cancelRun(pending.run_id);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bus.getRun(pending.run_id).status, RUN_STATUS.CANCELLED);
    assert.equal(fs.existsSync(pending.raw_log_ref), false);
    executor.once('terminal:chunk', ({ run_id }) => executor.cancelRun(run_id));
    const provisioning = executor.startNodeRun(node.id);
    const cancelled = await waitForRunTerminalStatus(bus, provisioning.run_id);
    assert.equal(cancelled.status, RUN_STATUS.CANCELLED);
    assert.equal(cancelled.pid, null);
    assert.equal(fs.existsSync(path.join(repo, '.aec-worktrees', provisioning.run_id)), false);
    assert.equal(executor.getActiveCount(), 0);

    bus.updateNode(node.id, { isolate_worktree: false, verify_cmd: IS_WIN ? 'Start-Sleep 5' : 'sleep 5' });
    bus.setSwitch('max_concurrent_runs', 1);
    const other = bus.createNode({ title: 'other', cli_type: 'shell', command: 'echo ok' });
    const verifying = new Promise((resolve) => bus.on('bus:event', ({ type, payload }) => {
      if (type === 'run.updated' && payload.status === RUN_STATUS.VERIFYING) resolve();
    }));
    const run = executor.startNodeRun(node.id);
    await verifying;
    assert.equal(executor.getActiveCount(), 1);
    assert.throws(() => executor.startNodeRun(other.id), /Concurrency limit/);
    assert.throws(() => executor.startNodeRun(node.id), { statusCode: 409 });
    executor.cancelRun(run.run_id);
    assert.equal((await waitForRunTerminalStatus(bus, run.run_id)).status, RUN_STATUS.CANCELLED);
    assert.equal(bus.getArtifactByRunId(run.run_id), null);
    assert.equal(executor.getActiveCount(), 0);
  } finally {
    executor.shutdownAll();
    bus.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Batch 1: both verification gates strip secrets and only executed merge checks certify artifacts', async () => {
  const repo = initTempGitRepo();
  const dataDir = makeTmpDir('aec-gates-');
  const bus = new StrategyBusG(path.join(dataDir, 'bus.sqlite'));
  const executor = new RunExecutor({ bus, dataDir, defaultCwd: repo });
  const keys = ['AEC_AUTH_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'];
  const saved = keys.map((key) => process.env[key]);
  try {
    for (const key of keys) process.env[key] = 'test-only';
    const verify = IS_WIN
      ? `if (${keys.map((key) => '$env:' + key).join(' -or ')}) { exit 1 }`
      : `test -z "${keys.map((key) => '$' + key).join('')}"`;
    for (const outcome of ['passed', 'skipped', 'blocked']) {
      const queue = new SerialMergeQueue({ bus, defaultCwd: repo, disableShell: outcome === 'blocked' });
      bus.setSwitch('auto_verify_on_merge', outcome !== 'skipped');
      const node = bus.createNode({ title: outcome, cli_type: 'shell', isolate_worktree: true,
        command: `echo change > ${outcome}.txt`, verify_cmd: verify });
      const run = executor.startNodeRun(node.id);
      assert.equal((await waitForRunTerminalStatus(bus, run.run_id)).status, RUN_STATUS.READY_TO_MERGE);
      assert.equal(bus.getArtifactByRunId(run.run_id).assertions.verify_gate, 'pass');
      const merged = await queue.enqueue(run.run_id, { verifyCmd: outcome === 'passed' ? verify : 'exit 1' });
      assert.equal(merged.status, RUN_STATUS.SETTLED);
      const art = bus.getArtifactByRunId(run.run_id);
      assert.equal(art.assertions.post_merge_verify, outcome);
      assert.equal(art.verified, outcome === 'passed');
    }
    const stats = bus.getMatureTelemetry();
    assert.equal(stats.verified_settled, 1);
    assert.equal(stats.unverified_settled, 2);
  } finally {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
    executor.shutdownAll();
    bus.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Parallel Git Worktree runs + Serial Merge Queue + Post-Merge Verification & Rollback', async () => {
  const repoDir = initTempGitRepo();
  const dataDir = makeTmpDir('aec-exec-');
  const bus = new StrategyBusG(path.join(dataDir, 'bus.sqlite'));
  const executor = new RunExecutor({ bus, dataDir, defaultCwd: repoDir });
  const mergeQueue = new SerialMergeQueue({ bus, defaultCwd: repoDir });

  try {
    const cmdA = IS_WIN
      ? 'Set-Content -Path "alpha.txt" -Value "hello from A"; Write-Output "A done"'
      : 'echo "hello from A" > alpha.txt && echo "A done"';
    const cmdB = IS_WIN
      ? 'Set-Content -Path "beta.txt" -Value "hello from B"; Write-Output "B done"'
      : 'echo "hello from B" > beta.txt && echo "B done"';

    const nodeA = bus.createNode({
      title: 'Worker A',
      cli_type: 'shell',
      command: cmdA,
      cwd: repoDir,
      isolate_worktree: true,
    });
    const nodeB = bus.createNode({
      title: 'Worker B',
      cli_type: 'shell',
      command: cmdB,
      cwd: repoDir,
      isolate_worktree: true,
    });

    // Launch both concurrently in isolated worktrees
    const runA = executor.startNodeRun(nodeA.id);
    const runB = executor.startNodeRun(nodeB.id);

    const [doneA, doneB] = await Promise.all([
      waitForRunTerminalStatus(bus, runA.run_id),
      waitForRunTerminalStatus(bus, runB.run_id),
    ]);

    assert.equal(doneA.status, RUN_STATUS.READY_TO_MERGE);
    assert.equal(doneB.status, RUN_STATUS.READY_TO_MERGE);
    assert.notEqual(doneA.worktree_path, doneB.worktree_path);

    // Enqueue both merges simultaneously; SerialMergeQueue must serialize them cleanly
    const verifyBoth = IS_WIN ? 'if (-not (Test-Path "README.md")) { exit 1 }' : 'test -f README.md';
    const [mA, mB] = await Promise.all([
      mergeQueue.enqueue(doneA.run_id, { verifyCmd: verifyBoth }),
      mergeQueue.enqueue(doneB.run_id, { verifyCmd: verifyBoth }),
    ]);

    assert.equal(mA.ok, true);
    assert.equal(mB.ok, true);
    assert.ok(fs.existsSync(path.join(repoDir, 'alpha.txt')));
    assert.ok(fs.existsSync(path.join(repoDir, 'beta.txt')));
    assert.equal(bus.getRun(doneA.run_id).status, RUN_STATUS.SETTLED);
    assert.equal(bus.getArtifact(bus.getNode(nodeA.id).latest_artifact_id).verified, true);
    assert.equal(bus.getArtifactByRunId(runA.run_id).assertions.post_merge_verify, 'passed');

    // Dirty main working tree guard: must refuse merge & preserve user's uncommitted file
    fs.writeFileSync(path.join(repoDir, 'user-wip.txt'), 'do not lose me', 'utf8');
    const nodeD = bus.createNode({
      title: 'Worker D (dirty guard)',
      cli_type: 'shell',
      command: IS_WIN ? 'Set-Content -Path "delta.txt" -Value "d"' : 'echo "d" > delta.txt',
      cwd: repoDir,
      isolate_worktree: true,
    });
    const runD = executor.startNodeRun(nodeD.id);
    const doneD = await waitForRunTerminalStatus(bus, runD.run_id);
    const blocked = await mergeQueue.enqueue(doneD.run_id, {});
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, RUN_STATUS.READY_TO_MERGE);
    assert.equal(fs.readFileSync(path.join(repoDir, 'user-wip.txt'), 'utf8'), 'do not lose me');
    fs.unlinkSync(path.join(repoDir, 'user-wip.txt'));

    // AI CLI spawn specs must never enable shell:true (prevents command injection)
    for (const cliType of ['agy', 'codex', 'claude']) {
      const spec = buildSpawnSpec({ cliType, prompt: 'safe & echo INJECTED' });
      assert.equal(spec.useShell, false, `${cliType} must not spawn with shell:true`);
    }

    // Post-merge verification failure must roll back main branch cleanly
    const cmdC = IS_WIN
      ? 'Set-Content -Path "bad.txt" -Value "should rollback"'
      : 'echo "should rollback" > bad.txt';
    const nodeC = bus.createNode({
      title: 'Worker C (fails post-merge)',
      cli_type: 'shell',
      command: cmdC,
      cwd: repoDir,
      isolate_worktree: true,
    });
    const runC = executor.startNodeRun(nodeC.id);
    const doneC = await waitForRunTerminalStatus(bus, runC.run_id);
    assert.equal(doneC.status, RUN_STATUS.READY_TO_MERGE);

    const failMerge = await mergeQueue.enqueue(doneC.run_id, { verifyCmd: 'exit 1' });
    assert.equal(failMerge.ok, false);
    assert.equal(failMerge.status, RUN_STATUS.FAILED);
    assert.equal(bus.getArtifactByRunId(runC.run_id).assertions.post_merge_verify, 'failed');
    assert.equal(bus.getArtifactByRunId(runC.run_id).verified, false);
    assert.equal(fs.existsSync(path.join(repoDir, 'bad.txt')), false, 'Main branch must be rolled back');
  } finally {
    executor.shutdownAll();
    bus.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Upstream structured Artifact & G-4 Pinned Rule injection + Crash orphan recovery via HTTP API', async () => {
  const dataDir = makeTmpDir('aec-srv-');
  const workDir = makeTmpDir('aec-cwd-');

  // Seed an orphaned Running record before starting Daemon
  {
    const preBus = new StrategyBusG(path.join(dataDir, 'bus.sqlite'));
    const orphanNode = preBus.createNode({ title: 'Orphan Node', cwd: workDir, isolate_worktree: false });
    preBus.createRun({
      run_id: 'run_orphan_1',
      node_id: orphanNode.id,
      status: RUN_STATUS.RUNNING,
      pid: 999999,
    });
    preBus.close();
  }

  const app = createApp({ dataDir, defaultCwd: workDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Verify orphan was recovered on startup
    const orphanRun = app.bus.getRun('run_orphan_1');
    assert.equal(orphanRun.status, RUN_STATUS.INTERRUPTED);

    // 2. Reject a decision & pin rule to G-4
    const dec = app.bus.createDecision({ title: 'Review API change', detail: 'Check naming' });
    const resolveRes = await fetch(`${baseUrl}/api/decisions/${dec.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'rejected',
        reason: 'RULE_NO_RAW_LOGS_ALLOWED',
        pin_rule: true,
      }),
    });
    assert.equal(resolveRes.status, 200);

    // 3. Downstream node consumes upstream structured artifact + pinned G-4 rule
    const up = app.bus.createNode({
      title: 'Upstream',
      cli_type: 'shell',
      command: IS_WIN ? 'Write-Output "UPSTREAM_PAYLOAD_42"' : 'echo "UPSTREAM_PAYLOAD_42"',
      cwd: workDir,
      isolate_worktree: false,
    });
    const down = app.bus.createNode({
      title: 'Downstream',
      cli_type: 'shell',
      command: IS_WIN
        ? 'Write-Output $env:AEC_UPSTREAM_JSON; Write-Output $env:AEC_G4_RULES'
        : 'echo "$AEC_UPSTREAM_JSON"; echo "$AEC_G4_RULES"',
      cwd: workDir,
      isolate_worktree: false,
    });
    app.bus.createEdge(up.id, down.id, 'artifact');

    const r1 = app.executor.startNodeRun(up.id);
    await waitForRunTerminalStatus(app.bus, r1.run_id);

    const r2 = app.executor.startNodeRun(down.id);
    const done2 = await waitForRunTerminalStatus(app.bus, r2.run_id);
    assert.equal(done2.status, RUN_STATUS.SETTLED);

    const log2 = app.executor.getRingBuffer(r2.run_id);
    assert.match(log2, /UPSTREAM_PAYLOAD_42/);
    assert.match(log2, /RULE_NO_RAW_LOGS_ALLOWED/);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Phase 2: M1 sidecar advisor (rate-limited G-1 proposals) + M4 fixed-length distillation', async () => {
  const dataDir = makeTmpDir('aec-p2-');
  const workDir = makeTmpDir('aec-p2-cwd-');
  const app = createApp({ dataDir, defaultCwd: workDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const codexNode = app.bus.createNode({ title: 'Codex Node', cli_type: 'codex', cwd: workDir });
    const claudeNode = app.bus.createNode({ title: 'Claude Node', cli_type: 'claude', cwd: workDir });

    // Seed mature window runs: codex 3/3 settled, claude 2 conflict + 1 failed, plus 2 unverified Running (Loss Mask = 0)
    for (let i = 0; i < 3; i++) {
      app.bus.createRun({ node_id: codexNode.id, cli_type: 'codex', status: RUN_STATUS.SETTLED });
    }
    app.bus.createRun({ node_id: claudeNode.id, cli_type: 'claude', status: RUN_STATUS.CONFLICT });
    app.bus.createRun({ node_id: claudeNode.id, cli_type: 'claude', status: RUN_STATUS.CONFLICT });
    app.bus.createRun({ node_id: claudeNode.id, cli_type: 'claude', status: RUN_STATUS.FAILED });
    // Unverified runs must NOT count toward mature telemetry
    app.bus.createRun({ node_id: claudeNode.id, cli_type: 'claude', status: RUN_STATUS.RUNNING });
    app.bus.createRun({ node_id: claudeNode.id, cli_type: 'claude', status: RUN_STATUS.CANCELLED });

    const telRes = await fetch(`${baseUrl}/api/telemetry`);
    const tel = await telRes.json();
    assert.equal(tel.total_mature, 6, 'Running/Cancelled runs must have Loss Mask = 0');
    assert.equal(tel.conflict, 2);
    assert.equal(tel.by_cli.codex.settled_rate, 1);
    assert.equal(tel.by_cli.claude.settled_rate, 0);

    // 1. Trigger M1 advisor via HTTP -> should propose concurrency step-down + routing attribution
    const m1Res = await fetch(`${baseUrl}/api/outer/m1/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const m1 = await m1Res.json();
    assert.ok(m1.submitted_count >= 2);
    const switchProp = m1.submitted.find((p) => p.switch_key === 'max_concurrent_runs');
    assert.ok(switchProp, 'M1 should propose stepping down max_concurrent_runs');
    assert.equal(switchProp.proposed_value, 2);

    // Re-running M1 immediately must be rate-limited (0 new duplicate proposals)
    const m1Dup = await (
      await fetch(`${baseUrl}/api/outer/m1/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(m1Dup.submitted_count, 0);

    // 2. Approve switch proposal -> hot-updates Bus G switch immediately
    const approveRes = await fetch(`${baseUrl}/api/proposals/${switchProp.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    });
    assert.equal(approveRes.status, 200);
    assert.equal(app.bus.getSwitches().max_concurrent_runs.value, 2);

    // Reject routing proposal with reason & pin rule
    const routeProp = m1.submitted.find((p) => p.kind === 'cli_routing');
    assert.ok(routeProp);
    await fetch(`${baseUrl}/api/proposals/${routeProp.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'rejected',
        reason: 'KEEP_CLAUDE_FOR_UI_COPY',
        pin_rule: true,
      }),
    });

    // 3. Trigger M4 distiller -> populates Distilled tier, preserves Pinned, writes .canvas-memory.md
    const m4Res = await fetch(`${baseUrl}/api/outer/m4/distill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const m4 = await m4Res.json();
    assert.ok(m4.inserted.length >= 2);
    assert.ok(m4.used_chars <= MAX_DISTILLED_MEMORY_CHARS);
    assert.ok(fs.existsSync(m4.snapshot_path));

    const snapMd = fs.readFileSync(m4.snapshot_path, 'utf8');
    assert.match(snapMd, /KEEP_CLAUDE_FOR_UI_COPY/);
    assert.match(snapMd, /CODEX/);
    assert.match(snapMd, /CLAUDE/);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Phase 3: M3 denoised verifier solidifies good switches & auto-rolls back guardrail breaches', async () => {
  const dataDir = makeTmpDir('aec-p3-');
  const workDir = makeTmpDir('aec-p3-cwd-');
  const app = createApp({ dataDir, defaultCwd: workDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const node = app.bus.createNode({ title: 'Test Worker', cli_type: 'codex', cwd: workDir });

    // Seed healthy baseline: 4/4 settled (100% settled, 0% conflict)
    for (let i = 0; i < 4; i++) {
      app.bus.createRun({ node_id: node.id, cli_type: 'codex', status: RUN_STATUS.SETTLED });
    }

    // Wait 5ms so switch_history.created_at is strictly after baseline runs
    await new Promise((r) => setTimeout(r, 10));

    // Scenario A: Risky switch change (max_concurrent_runs 3 -> 8) causes conflict spike
    app.bus.setSwitch('max_concurrent_runs', 8, { source: 'manual' });
    assert.equal(app.bus.getSwitches().max_concurrent_runs.value, 8);

    // Only 1 post-switch run -> M3 must keep observing (no premature rollback)
    app.bus.createRun({ node_id: node.id, cli_type: 'codex', status: RUN_STATUS.CONFLICT });
    const v1 = await (
      await fetch(`${baseUrl}/api/outer/m3/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ min_samples: 3 }),
      })
    ).json();
    assert.equal(v1.observing, 1);
    assert.equal(v1.rolled_back, 0);
    assert.equal(app.bus.getSwitches().max_concurrent_runs.value, 8);

    // Add 2 more conflict/failed runs -> hits hard guardrail -> auto-rollback to 3!
    app.bus.createRun({ node_id: node.id, cli_type: 'codex', status: RUN_STATUS.CONFLICT });
    app.bus.createRun({ node_id: node.id, cli_type: 'codex', status: RUN_STATUS.FAILED });

    const v2 = await (
      await fetch(`${baseUrl}/api/outer/m3/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ min_samples: 3 }),
      })
    ).json();
    assert.equal(v2.rolled_back, 1);
    assert.equal(app.bus.getSwitches().max_concurrent_runs.value, 3, 'Switch must auto-rollback to 3');

    // Verify M2 received rollback alert decision
    const alerts = app.bus.listDecisions('pending');
    assert.ok(alerts.some((d) => d.title.includes('M3 硬护栏自动回滚')));

    // Scenario B: Good switch change -> 3 settled runs -> solidified (compound gain)
    await new Promise((r) => setTimeout(r, 10));
    app.bus.setSwitch('auto_verify_on_merge', false, { source: 'manual' });
    for (let i = 0; i < 3; i++) {
      app.bus.createRun({ node_id: node.id, cli_type: 'codex', status: RUN_STATUS.SETTLED });
    }
    const v3 = await (
      await fetch(`${baseUrl}/api/outer/m3/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ min_samples: 3 }),
      })
    ).json();
    assert.equal(v3.solidified, 1);
    assert.equal(app.bus.getSwitches().auto_verify_on_merge.value, false);

    // M4 consumes G-3 solidified + rolled_back lessons into Distilled memory
    const m4 = await (
      await fetch(`${baseUrl}/api/outer/m4/distill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    const md = fs.readFileSync(m4.snapshot_path, 'utf8');
    assert.match(md, /G-3 护栏回滚教训/);
    assert.match(md, /G-3 固化复利/);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Full RSI Loop: Real CLI runs -> M1 proposal -> M2 approve -> post-change runs -> M3 solidify -> M4 distill -> next CLI consumes G-4', async () => {
  const dataDir = makeTmpDir('aec-rsi-');
  const workDir = makeTmpDir('aec-rsi-cwd-');
  const app = createApp({ dataDir, defaultCwd: workDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Seed conflict-heavy mature history so M1 detects real entropy
    const worker = app.bus.createNode({
      title: 'RSI Worker',
      cli_type: 'shell',
      command: IS_WIN
        ? 'Write-Output "RSI_NEXT_GEN_RUN"; Write-Output $env:AEC_G4_RULES'
        : 'echo "RSI_NEXT_GEN_RUN"; echo "$AEC_G4_RULES"',
      cwd: workDir,
      isolate_worktree: false,
    });
    app.bus.createRun({ node_id: worker.id, cli_type: 'shell', status: RUN_STATUS.CONFLICT });
    app.bus.createRun({ node_id: worker.id, cli_type: 'shell', status: RUN_STATUS.CONFLICT });
    app.bus.createRun({ node_id: worker.id, cli_type: 'shell', status: RUN_STATUS.SETTLED });

    // 2. M1 Sidecar Advisor proposes stepping down concurrency (3 -> 2)
    const m1 = await (
      await fetch(`${baseUrl}/api/outer/m1/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    const prop = m1.submitted.find((p) => p.switch_key === 'max_concurrent_runs');
    assert.ok(prop, 'M1 must propose max_concurrent_runs reduction');

    // 3. M2 Human approves proposal -> switch hot-updated to 2 & switch_history observing
    await fetch(`${baseUrl}/api/proposals/${prop.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    });
    assert.equal(app.bus.getSwitches().max_concurrent_runs.value, 2);

    // 4. Execute 3 real inner-loop shell runs under the improved switch -> all Settled
    for (let i = 0; i < 3; i++) {
      const r = app.executor.startNodeRun(worker.id);
      const done = await waitForRunTerminalStatus(app.bus, r.run_id);
      assert.equal(done.status, RUN_STATUS.SETTLED);
    }

    // 5. M3 Denoised Verifier evaluates post-change cohort -> solidifies (compound gain)
    const m3 = await (
      await fetch(`${baseUrl}/api/outer/m3/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ min_samples: 3 }),
      })
    ).json();
    assert.equal(m3.solidified, 1);
    assert.equal(m3.rolled_back, 0);

    // 6. M4 Self-Cognition Distiller distills G-3 solidified gain into G-4
    const m4 = await (
      await fetch(`${baseUrl}/api/outer/m4/distill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    assert.ok(m4.inserted.some((r) => r.rule_text.includes('G-3 固化复利')));

    // 7. Next real CLI run automatically inherits the distilled G-4 cognition!
    const nextRun = app.executor.startNodeRun(worker.id);
    const nextDone = await waitForRunTerminalStatus(app.bus, nextRun.run_id);
    assert.equal(nextDone.status, RUN_STATUS.SETTLED);
    const nextLog = app.executor.getRingBuffer(nextRun.run_id);
    assert.match(nextLog, /G-3 固化复利/, 'Next-gen CLI run must inherit M4 distilled G-3 cognition');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('First-Principles Autopilot: One-line /api/launch auto-executes, auto-merges, auto-relays, and silently distills', async () => {
  const repoDir = initTempGitRepo();
  const dataDir = makeTmpDir('aec-auto-');
  const app = createApp({ dataDir, defaultCwd: repoDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await fetch(`${baseUrl}/api/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: 'Add hello feature and verify',
        cwd: repoDir,
        cli: 'shell',
        command: IS_WIN
          ? 'Set-Content -Path "hello.txt" -Value "autopilot works"; Write-Output "Feature implemented"'
          : 'echo "autopilot works" > hello.txt && echo "Feature implemented"',
      }),
    });
    assert.equal(res.status, 201);
    const launched = await res.json();
    assert.equal(launched.nodes.length, 2);

    const [workerNode, verifyNode] = launched.nodes;

    // Wait for BOTH nodes to become Settled with ZERO manual clicks (auto-merge + auto-relay)
    const start = Date.now();
    while (Date.now() - start < 20_000) {
      const n1 = app.bus.getNode(workerNode.id);
      const n2 = app.bus.getNode(verifyNode.id);
      if (n1?.status === RUN_STATUS.SETTLED && n2?.status === RUN_STATUS.SETTLED) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.equal(app.bus.getNode(workerNode.id).status, RUN_STATUS.SETTLED);
    assert.equal(app.bus.getNode(verifyNode.id).status, RUN_STATUS.SETTLED);
    const merged = app.bus.listDecisions().filter((d) => d.run_id === launched.initial_run.run_id && d.kind === 'merge');
    assert.ok(merged.length && merged.every((d) => d.status === 'superseded' && d.reason === 'Auto-merged by Autopilot'));
    const workerArt = app.bus.getArtifactByRunId(launched.initial_run.run_id);
    assert.equal(workerArt.assertions.post_merge_verify, 'skipped');
    assert.equal(workerArt.verified, false);
    assert.match(verifyNode.command, /Verification skipped/);
    assert.equal(app.bus.getArtifact(app.bus.getNode(verifyNode.id).latest_artifact_id).verified, false);
    assert.equal(app.bus.getMatureTelemetry().unverified_settled, 2);
    assert.ok(fs.existsSync(path.join(repoDir, 'hello.txt')), 'Worker change must be auto-merged to main');

    // Custom CLI provider loaded from data/cli-providers.json works without code changes
    fs.writeFileSync(
      path.join(dataDir, 'cli-providers.json'),
      JSON.stringify({
        providers: [
          {
            id: 'qwen-custom',
            label: 'Qwen Custom',
            binary: 'qwen',
            args: ['--non-interactive', '{{prompt}}', '--ctx', '{{context_file}}'],
            priority: 120,
          },
        ],
      }),
      'utf8'
    );
    const loaded = loadCliProviders({ dataDir });
    assert.equal(loaded[0].id, 'qwen-custom');
    const customSpec = buildSpawnSpec({
      cliType: 'qwen-custom',
      prompt: 'fix bug',
      contextFile: '/tmp/ctx.md',
      dataDir,
    });
    assert.equal(customSpec.useShell, false);
    assert.deepEqual(customSpec.args, ['--non-interactive', 'fix bug', '--ctx', '/tmp/ctx.md']);

    // Self-describing /api/schema & explicit invalid config reporting for AI Agents
    const schemaRes = await fetch(`${baseUrl}/api/schema`);
    assert.equal(schemaRes.status, 200);
    const schemaJson = await schemaRes.json();
    assert.ok(Array.isArray(schemaJson.endpoints) && schemaJson.endpoints.length >= 10);

    const badFile = path.join(dataDir, 'bad-providers.json');
    fs.writeFileSync(badFile, '{ invalid json', 'utf8');
    const badCheck = validateProvidersFile(badFile);
    assert.equal(badCheck.ok, false);
    assert.ok(badCheck.errors[0].includes('JSON parse error'));

    // Wait briefly for debounced background RSI to silently distill .canvas-memory.md
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(fs.existsSync(path.join(dataDir, '.canvas-memory.md')), 'Background M4 must silently export memory');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Cloud Mode: Streaming HTTP API provider + Auth Token + Allowed Roots + Disable Shell', async () => {
  const dataDir = makeTmpDir('aec-cloud-');
  const allowedDir = makeTmpDir('aec-allowed-');
  const outsideDir = makeTmpDir('aec-outside-');

  // 1. Start a local mock OpenAI-compatible streaming SSE server
  const mockLlm = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer mock-api-key-999') {
      res.writeHead(401);
      res.end('unauthorized');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('data: {"choices":[{"delta":{"content":"Cloud API "}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"Streaming OK!"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  const mockPort = mockLlm.address().port;

  process.env.MOCK_CLOUD_API_KEY = 'mock-api-key-999';
  fs.writeFileSync(
    path.join(dataDir, 'cli-providers.json'),
    JSON.stringify({
      providers: [
        {
          id: 'mock-api',
          label: 'Mock Cloud API',
          type: 'http_api',
          api_url: `http://127.0.0.1:${mockPort}/v1/chat/completions`,
          model: 'mock-gpt',
          api_key_env: 'MOCK_CLOUD_API_KEY',
          priority: 200,
        },
      ],
    }),
    'utf8'
  );

  const app = createApp({
    dataDir,
    defaultCwd: allowedDir,
    authToken: 'secret-cloud-token',
    allowedRoots: [allowedDir],
    disableShell: true,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Health endpoint stays public; /api/snapshot requires auth
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const unauthSnap = await fetch(`${baseUrl}/api/snapshot`);
    assert.equal(unauthSnap.status, 401);

    // Bearer auth works and never leaks API key
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer secret-cloud-token',
    };
    const snapRes = await fetch(`${baseUrl}/api/snapshot`, { headers: authHeaders });
    assert.equal(snapRes.status, 200);
    const snap = await snapRes.json();
    assert.equal(snap.available_clis['mock-api'].available, true);
    assert.equal(JSON.stringify(snap).includes('mock-api-key-999'), false, 'Must never leak API key');

    // Directory allowlist blocks outside paths (403)
    const outsideRes = await fetch(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Escape', cli_type: 'mock-api', cwd: outsideDir }),
    });
    assert.equal(outsideRes.status, 403);

    // Disable shell blocks shell execution (403)
    const shellNodeRes = await fetch(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Shell Blocked', cli_type: 'shell', cwd: allowedDir }),
    });
    const shellNode = await shellNodeRes.json();
    const runShellRes = await fetch(`${baseUrl}/api/nodes/${shellNode.id}/run`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(runShellRes.status, 403);

    // Launch goal via streaming HTTP API provider
    const launchRes = await fetch(`${baseUrl}/api/launch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ goal: 'Summarize cloud architecture', cwd: allowedDir, cli: 'mock-api' }),
    });
    assert.equal(launchRes.status, 201);
    const launched = await launchRes.json();
    assert.equal(launched.nodes.length, 1);

    const done = await waitForRunTerminalStatus(app.bus, launched.initial_run.run_id);
    assert.equal(done.status, RUN_STATUS.SETTLED);
    const log = app.executor.getRingBuffer(launched.initial_run.run_id);
    assert.match(log, /Cloud API Streaming OK!/);
  } finally {
    delete process.env.MOCK_CLOUD_API_KEY;
    await app.close();
    await new Promise((resolve) => mockLlm.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(allowedDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Demo Mode: seeds 18-node 7-stage pipeline, runs full multi-parallel wave, simulates RSI, and resets', async () => {
  const dataDir = makeTmpDir('aec-demo-');
  const workDir = makeTmpDir('aec-demo-cwd-');
  const app = createApp({ dataDir, defaultCwd: workDir, demoMode: true, disableShell: true });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cookie = (await fetch(baseUrl)).headers.get('set-cookie').split(';')[0];
    const visitor = app.pool.get(cookie.split('=')[1].split('.')[0]);
    const visit = (url, opts) => fetch(url, { ...opts, headers: { cookie } });
    const snap = await (await visit(`${baseUrl}/api/snapshot`)).json();
    assert.equal(snap.demo_mode, true);
    assert.equal(snap.nodes.length, 18);
    assert.equal(snap.edges.length, 23);

    // Launch live 18-node 7-stage multi-parallel + multi-serial wave and measure real peak concurrency
    let peakActive = 0;
    const launchRes = await visit(`${baseUrl}/api/demo/launch-pipeline`, { method: 'POST' });
    assert.equal(launchRes.status, 201);
    const start = Date.now();
    while (Date.now() - start < 25_000) {
      peakActive = Math.max(peakActive, visitor.executor.active.size);
      const curNodes = visitor.bus.listNodes();
      if (curNodes.length === 18 && curNodes.every((n) => n.status === RUN_STATUS.SETTLED)) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    const finalNodes = visitor.bus.listNodes();
    assert.equal(finalNodes.filter((n) => n.status === RUN_STATUS.SETTLED).length, 18);
    assert.ok(peakActive >= 3, `Expected true multi-parallel wave (peakActive=${peakActive} >= 3)`);

    // Verify slot-release rescheduling prevents fan-out starvation when max_concurrent_runs < fan-out width (2 < 4)
    await visit(`${baseUrl}/api/demo/reset`, { method: 'POST' });
    visitor.bus.setSwitch('max_concurrent_runs', 2, { source: 'manual', recordHistory: false });
    const launchTight = await visit(`${baseUrl}/api/demo/launch-pipeline`, { method: 'POST' });
    assert.equal(launchTight.status, 201);
    // Reset sets switch to 6 inside launch-pipeline; lower immediately to 2 before Stage 2 fan-out starts
    visitor.bus.setSwitch('max_concurrent_runs', 2, { source: 'manual', recordHistory: false });
    let tightPeak = 0;
    const tightStart = Date.now();
    while (Date.now() - tightStart < 30_000) {
      tightPeak = Math.max(tightPeak, visitor.executor.active.size);
      const curNodes = visitor.bus.listNodes();
      if (curNodes.length === 18 && curNodes.every((n) => n.status === RUN_STATUS.SETTLED)) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(visitor.bus.listNodes().filter((n) => n.status === RUN_STATUS.SETTLED).length, 18);
    assert.ok(tightPeak <= 2, `Must respect max_concurrent_runs=2 without starving fan-out (peak=${tightPeak})`);

    // Ensure simulate-rsi rolls back properly when switch bumped from 6 -> 10
    const sim = await (await visit(`${baseUrl}/api/demo/simulate-rsi`, { method: 'POST' })).json();
    assert.equal(sim.ok, true);

    const rst = await (await visit(`${baseUrl}/api/demo/reset`, { method: 'POST' })).json();
    assert.equal(rst.ok, true);
    const afterSnap = await (await visit(`${baseUrl}/api/snapshot`)).json();
    assert.equal(afterSnap.nodes.length, 18);
    assert.equal(afterSnap.verifications.length, 0);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('v0.8.0 Features: AI Auto-Planner DAG + Inline Git Diff + Cross-Review Auto-Rework + Checkpoint Retry/Fork', async () => {
  const repoDir = initTempGitRepo();
  const dataDir = makeTmpDir('aec-v08-');
  const app = createApp({ dataDir, defaultCwd: repoDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. AI Auto-Planner decomposes multi-domain goal into parallel DAG + Cross-Review Gate
    const planRes = await fetch(`${baseUrl}/api/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: '实现后端限流接口、前端画布弹窗并补充单元测试',
        cwd: repoDir,
        cross_review: true,
      }),
    });
    assert.equal(planRes.status, 200);
    const plan = await planRes.json();
    assert.equal(plan.mode, 'parallel_dag');
    assert.ok(plan.nodes.length >= 5, `Expected multi-domain parallel plan, got ${plan.nodes.length}`);
    assert.ok(plan.nodes.some((n) => n.meta?.role === 'review'), 'Plan should include Cross-Review Gate');

    // 2. Inline Git Diff extraction for a real worktree run
    const diffWorker = app.bus.createNode({
      title: 'Diff Worker',
      cli_type: 'shell',
      command: IS_WIN
        ? 'Set-Content -Path "diff-sample.txt" -Value "line one`nline two"; Write-Output "diff done"'
        : 'printf "line one\\nline two\\n" > diff-sample.txt && echo "diff done"',
      cwd: repoDir,
      isolate_worktree: true,
    });
    const diffRun = app.executor.startNodeRun(diffWorker.id);
    const diffDone = await waitForRunTerminalStatus(app.bus, diffRun.run_id);
    const diffRes = await fetch(`${baseUrl}/api/runs/${diffDone.run_id}/diff`);
    assert.equal(diffRes.status, 200);
    const diffData = await diffRes.json();
    assert.match(diffData.diff, /\+line one/);
    assert.equal(diffData.synthetic, false);

    // 3. Checkpoint Retry (inplace & fork) injects previous error context without re-running upstream
    const failNode = app.bus.createNode({
      title: 'Flaky Node',
      cli_type: 'shell',
      command: IS_WIN ? 'Write-Error "INITIAL_BOOM"; exit 1' : 'echo "INITIAL_BOOM" >&2; exit 1',
      cwd: repoDir,
      isolate_worktree: false,
    });
    const failRun = app.executor.startNodeRun(failNode.id);
    const failed = await waitForRunTerminalStatus(app.bus, failRun.run_id);
    assert.equal(failed.status, RUN_STATUS.FAILED);

    // Fix command and trigger checkpoint inplace retry -> verifies error feedback injected into context
    app.bus.updateNode(failNode.id, {
      command: IS_WIN ? 'Get-Content $env:AEC_CONTEXT_FILE' : 'cat "$AEC_CONTEXT_FILE"',
    });
    const retryRes = await fetch(`${baseUrl}/api/nodes/${failNode.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'inplace', feedback: 'USE_SAFE_GUARD' }),
    });
    assert.equal(retryRes.status, 202);
    const retryData = await retryRes.json();
    const retryDone = await waitForRunTerminalStatus(app.bus, retryData.run.run_id);
    assert.equal(retryDone.status, RUN_STATUS.SETTLED);
    const retryLog = app.executor.getRingBuffer(retryData.run.run_id);
    assert.match(retryLog, /USE_SAFE_GUARD/);

    // 4. Cross-Model Review Gate auto-rework bounce-back (P0 triggers worker re-run, 2nd pass clears)
    const flagFile = path.join(repoDir, 'reworked.flag');
    const wNode = app.bus.createNode({
      title: 'Reviewed Worker',
      cli_type: 'shell',
      command: IS_WIN
        ? `if ($env:AEC_CONTEXT_FILE -and (Select-String -Path $env:AEC_CONTEXT_FILE -Pattern "P0" -Quiet)) { Set-Content -Path "${flagFile}" -Value "fixed" }; Write-Output "worker ok"`
        : `if grep -q "P0" "$AEC_CONTEXT_FILE"; then echo fixed > "${flagFile}"; fi; echo "worker ok"`,
      cwd: repoDir,
      isolate_worktree: false,
      meta: { autopilot: true, role: 'worker' },
    });
    const rNode = app.bus.createNode({
      title: 'Cross Review Gate',
      cli_type: 'shell',
      command: IS_WIN
        ? `if (Test-Path "${flagFile}") { Write-Output "PASS: all issues fixed" } else { Write-Output "P0: missing input guard" }`
        : `if [ -f "${flagFile}" ]; then echo "PASS: all issues fixed"; else echo "P0: missing input guard"; fi`,
      cwd: repoDir,
      isolate_worktree: false,
      meta: {
        autopilot: true,
        role: 'review',
        target_worker_ids: [wNode.id],
        max_rework_rounds: 2,
        rework_round: 0,
      },
    });
    app.bus.createEdge(wNode.id, rNode.id, 'artifact');
    app.executor.startNodeRun(wNode.id);

    const revStart = Date.now();
    while (Date.now() - revStart < 20_000) {
      const curRev = app.bus.getNode(rNode.id);
      if (curRev?.status === RUN_STATUS.SETTLED && Number(curRev.meta?.rework_round || 0) >= 1) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.ok(fs.existsSync(flagFile), 'Worker must have received P0 review feedback and reworked');
    assert.equal(app.bus.getNode(rNode.id).status, RUN_STATUS.SETTLED);
    assert.equal(app.bus.getNode(rNode.id).meta.rework_round, 1);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('v1.0.0 Production Hardening: self-committed CLI diff, credential isolation, cycle detection, stale propagation & multi-visitor isolation', async () => {
  const repoDir = initTempGitRepo();
  const dataDir = makeTmpDir('aec-v10-');
  process.env.AEC_AUTH_TOKEN = 'super-secret-host-token';
  process.env.UNRELATED_SECRET_API_KEY = 'should-not-leak-to-shell';

  const app = createApp({
    dataDir,
    defaultCwd: repoDir,
    authToken: '',
    demoMode: false,
    multiTenant: true,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. CLI self-commit detection + credential isolation
    const selfCommitCmd = IS_WIN
      ? 'Set-Content -Path "self-commit.txt" -Value "committed by cli"; git add -A; git -c user.name=CLI -c user.email=cli@local commit -m "cli self commit"; Write-Output ("LEAK_CHECK:" + $env:AEC_AUTH_TOKEN + ":" + $env:UNRELATED_SECRET_API_KEY)'
      : 'echo "committed by cli" > self-commit.txt && git add -A && git -c user.name=CLI -c user.email=cli@local commit -m "cli self commit" && echo "LEAK_CHECK:$AEC_AUTH_TOKEN:$UNRELATED_SECRET_API_KEY"';

    const scNode = app.bus.createNode({
      title: 'Self-Commit Worker',
      cli_type: 'shell',
      command: selfCommitCmd,
      cwd: repoDir,
      isolate_worktree: true,
    });
    const scRun = app.executor.startNodeRun(scNode.id);
    const scDone = await waitForRunTerminalStatus(app.bus, scRun.run_id);
    assert.equal(scDone.status, RUN_STATUS.READY_TO_MERGE, 'Self-committed CLI work must NOT be missed');
    const scLog = app.executor.getRingBuffer(scRun.run_id);
    assert.equal(scLog.includes('super-secret-host-token'), false, 'AEC_AUTH_TOKEN must be stripped');
    assert.equal(scLog.includes('should-not-leak-to-shell'), false, 'Unrelated API keys must be stripped');

    // Staging worktree merge succeeds cleanly into main
    const merged = await app.mergeQueue.enqueue(scDone.run_id, {});
    assert.equal(merged.ok, true);
    assert.ok(fs.existsSync(path.join(repoDir, 'self-commit.txt')));

    // 2. DAG cycle detection blocks multi-node loops (A -> B -> C -> A)
    const a = app.bus.createNode({ title: 'Node A', cwd: repoDir, isolate_worktree: false });
    const b = app.bus.createNode({ title: 'Node B', cwd: repoDir, isolate_worktree: false });
    const c = app.bus.createNode({ title: 'Node C', cwd: repoDir, isolate_worktree: false });
    app.bus.createEdge(a.id, b.id);
    app.bus.createEdge(b.id, c.id);
    assert.throws(() => app.bus.createEdge(c.id, a.id), /Cycle detected/);

    // 3. Incremental Stale Propagation: when A settles again, already-settled B & C become Stale
    app.bus.updateNode(b.id, { status: RUN_STATUS.SETTLED });
    app.bus.updateNode(c.id, { status: RUN_STATUS.SETTLED });
    const marked = app.bus.markDownstreamStale(a.id);
    assert.deepEqual(marked.sort(), [b.id, c.id].sort());
    assert.equal(app.bus.getNode(b.id).status, RUN_STATUS.STALE);
    assert.equal(app.bus.getNode(c.id).status, RUN_STATUS.STALE);

    // 4. Multi-visitor workspace isolation (Alice vs Bob never overwrite each other)
    const aliceRes = await fetch(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': 'alice_ws' },
      body: JSON.stringify({ title: 'Alice Private Node', cwd: repoDir }),
    });
    assert.equal(aliceRes.status, 201);

    const bobSnap = await (
      await fetch(`${baseUrl}/api/snapshot`, { headers: { 'X-Workspace-Id': 'bob_ws' } })
    ).json();
    assert.equal(
      bobSnap.nodes.some((n) => n.title === 'Alice Private Node'),
      false,
      'Bob workspace must be isolated from Alice workspace'
    );
  } finally {
    delete process.env.AEC_AUTH_TOKEN;
    delete process.env.UNRELATED_SECRET_API_KEY;
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('v1.1.0: persistent boards, blueprints, ownership, report, timeout and webhooks', async (t) => {
  configurePrivateWebhook(t, '1');
  const dataDir = makeTmpDir('aec-v11-');
  const notifications = [];
  const mock = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/hook') notifications.push(JSON.parse(body));
    res.end(JSON.stringify({ choices: [{ message: { content: 'Diagnosis OK' } }] }));
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const host = 'http://127.0.0.1:' + mock.address().port;
  const previous = process.env.AEC_WEBHOOK_URL;
  delete process.env.AEC_WEBHOOK_URL;
  process.env.AEC_TEST_KEY = 'local-test';
  fs.writeFileSync(path.join(dataDir, 'cli-providers.json'), JSON.stringify({
    providers: ['alpha', 'beta'].map((id, i) => ({
      id, label: id, type: 'http_api', model: id, priority: 1000 - i,
      api_url: host + '/chat', api_key_env: 'AEC_TEST_KEY',
    })),
  }));
  let app, url;
  async function start(multiTenant = false) {
    app = createApp({ dataDir, defaultCwd: dataDir, multiTenant, demoMode: false, authToken: '' });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    url = 'http://127.0.0.1:' + app.server.address().port;
  }
  async function api(route, body, board, method = body ? 'POST' : 'GET') {
    const res = await fetch(url + '/api/' + route, {
      method, headers: board ? { 'X-Workspace-Id': board } : {}, body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.ok(res.ok, data.error);
    return data;
  }
  async function until(check) {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(check());
  }
  try {
    await start();
    await api('boards', { id: 'project', name: '项目' });
    assert.deepEqual((await api('boards')).boards.map((b) => b.id), ['default', 'project']);
    assert.equal((await fetch(url + '/api/snapshot?board=../x')).status, 400);
    const bus = app.pool.get('project').bus;
    bus.setSwitch('webhook_url', host + '/hook', { recordHistory: false });
    const templates = (await api('blueprints')).blueprints;
    assert.deepEqual(templates.map((bp) => bp.nodes.length), [4, 3, 3, 3]);
    const plan = await api('blueprints/bug_council/apply', { goal: '定位问题', cwd: dataDir }, 'project');
    assert.deepEqual(plan.initial_runs.map((r) => r.cli_type), ['alpha', 'beta']);
    await until(() => notifications.some((n) => n.title.includes('全部完成')));
    const snap = await api('snapshot?board=project');
    assert.equal(snap.telemetry.total_mature, 3);
    assert.ok(snap.telemetry.avg_duration_ms > 0);
    assert.ok(snap.telemetry.by_cli.alpha.avg_duration_ms > 0);
    assert.equal((await api('snapshot')).nodes.length, 0);

    const task = { type: 'cli', cli_type: 'shell', command: 'echo ok', meta: { owned_paths: ['src/**'] } };
    const a = await api('nodes', task);
    const b = await api('nodes', task);
    await api('nodes/' + b.id, { meta: { owned_paths: ['src/auth/*.mjs'] } }, null, 'PATCH');
    const conflicts = (await api('snapshot')).ownership_conflicts;
    assert.equal(conflicts.length, 1);
    assert.ok(conflicts[0].overlapping_paths.includes('src/auth/*.mjs'));
    const mid = await api('nodes', { ...task, meta: {} });
    await api('edges', { source_id: b.id, target_id: mid.id });
    await api('edges', { source_id: mid.id, target_id: a.id });
    assert.deepEqual((await api('snapshot')).ownership_conflicts, []);
    const saved = await api('blueprints', { name: '回放' });
    for (const n of [a, b]) app.bus.saveArtifact({
      node_id: n.id, run_id: n.id, summary: '复盘摘要', changed_files: ['src/index.js'],
    });
    const report = await api('export/report');
    assert.match(report.filename, /\.md$/);
    assert.match(report.markdown, /flowchart LR[\s\S]*-->[\s\S]*复盘摘要[\s\S]*G-3[\s\S]*G-4/);
    assert.equal(report.markdown.split('src/index.js').length, 2);
    await app.close();
    await start();
    assert.equal((await api('snapshot', undefined, 'project')).nodes.length, 3);
    const replay = await api('blueprints/' + saved.id + '/apply', { goal: '再次执行' });
    assert.equal(replay.edges.length, 2);
    assert.equal(replay.initial_run.node_id, replay.nodes[1].id);
    await until(() => app.bus.getNode(replay.nodes[0].id).status === 'Settled');

    assert.equal(app.bus.getSwitches().run_timeout_seconds.value, 600);
    process.env.AEC_WEBHOOK_URL = host + '/hook';
    await api('switches', { key: 'run_timeout_seconds', value: 0.3 }, null, 'PATCH');
    const slow = await api('nodes', { ...task, command: IS_WIN ? 'Start-Sleep 10' : 'sleep 10' });
    const run = await api('nodes/' + slow.id + '/run', {});
    const done = await waitForRunTerminalStatus(app.bus, run.run_id, 5000);
    assert.equal(done.status, RUN_STATUS.CANCELLED);
    assert.match(done.error_message, /timed out/);
    assert.ok(app.bus.listDecisions().some((d) => d.kind === 'timeout' && d.run_id === run.run_id));
    await until(() => notifications.some((n) => n.text.includes('超时') && n.detail));
    assert.equal(app.bus.getMatureTelemetry().total_mature, 3);

    await app.close();
    await start(true);
    assert.equal((await fetch(url + '/api/boards')).status, 403);
    const cookie = (await fetch(url)).headers.get('set-cookie').split(';')[0];
    const visitor = cookie.split('=')[1].split('.')[0];
    await fetch(url + '/api/nodes', { method: 'POST', headers: { cookie }, body: '{"title":"private"}' });
    const forged = await fetch(url + '/api/snapshot?board=project', {
      headers: { cookie: cookie + 'bad', 'X-Workspace-Id': visitor },
    });
    assert.ok(!(await forged.json()).nodes.some((n) => n.title === 'private'));
  } finally {
    if (previous === undefined) delete process.env.AEC_WEBHOOK_URL;
    else process.env.AEC_WEBHOOK_URL = previous;
    delete process.env.AEC_TEST_KEY;
    await app.close();
    mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Batch 2: exempt switches, overlapping attribution and Git-only samples', async (t) => {
  const { bus, verifier } = batch2App(t);
  for (const [key, value] of Object.entries({
    webhook_url: 'https://example.invalid', lru_terminal_budget: 7, run_timeout_seconds: 5, stale_node_hours: 12,
  })) bus.setSwitch(key, value);
  assert.equal(bus.listSwitchHistory('observing').length, 0);
  assert.throws(() => bus.setSwitch('max_concurrent_runs', 1001));
  const node = bus.createNode({ title: 'metric' });
  const sample = (status, base_sha = '') => bus.createRun({ node_id: node.id, status, base_sha });
  for (let i = 0; i < 3; i++) sample('Settled', 'abc');
  bus.setSwitch('enforce_worktree_isolation', false);
  bus.setSwitch('max_concurrent_runs', 5);
  for (let i = 0; i < 3; i++) sample('Failed', 'abc');
  for (let i = 0; i < 8; i++) sample('Settled');
  const { results } = verifier.verify();
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(result.attribution_confidence, 'low');
    assert.match(result.rationale, /low/);
  }
  const git = results.find((r) => r.switch_key === 'enforce_worktree_isolation');
  assert.equal(git.observed.total_mature, 3);
  assert.equal(git.observed.git_failure_rate, 1);
  assert.equal(git.verdict, 'rolled_back');
  assert.equal(bus.getSwitches().max_concurrent_runs.value, 5);
  bus.setSwitch('enforce_worktree_isolation', false);
  const run = sample('Settled');
  assert.match(verifier.verify().results[0].rationale, /回退/);
  for (const verified of [false, true]) {
    bus.saveArtifact({ node_id: node.id, run_id: run.run_id, created_at: run.started_at, verified });
  }
  assert.equal(bus.getMatureTelemetry().verified_settled, 1);
  assert.equal(bus.getArtifactByRunId(run.run_id).verified, true);
});

function batch2App(t, options = {}) {
  const dataDir = makeTmpDir('aec-b2-');
  const app = createApp({ dataDir, defaultCwd: dataDir, ...options });
  t.after(async () => {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return app;
}

test('Batch 2: distilled rules retain identity and hits, reactivation respects budget', (t) => {
  const { bus } = batch2App(t);
  const [rule, old] = bus.replaceDistilledRules(['Keep   Rule', 'old']).inserted;
  bus.recordMemoryHits([rule.id]);
  const before = bus.listMemoryRules().find((r) => r.id === rule.id);
  const result = bus.replaceDistilledRules([' keep rule ', 'KEEP RULE', 'x'.repeat(4800 - rule.rule_text.length)]);
  assert.equal(result.inserted.length, 1);
  assert.equal(result.used_chars, 4800);
  assert.deepEqual(bus.listMemoryRules().find((r) => r.id === rule.id), before);
  assert.throws(() => bus.toggleMemoryRule(old.id, true), { statusCode: 400, message: 'Distilled memory budget exceeded' });
  assert.equal(bus.getMatureTelemetry().g4_distilled_chars, 4800);
});

test('Batch 2: repeated resolutions and stale proposals return HTTP 409', async (t) => {
  const { bus, server } = batch2App(t);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const approve = async (route) => (await fetch('http://127.0.0.1:' + server.address().port + '/api/' + route + '/resolve',
    { method: 'POST', body: JSON.stringify({ status: 'approved' }) })).status;
  const decision = bus.createDecision({});
  const propose = (fingerprint) => bus.createProposal({ fingerprint, switch_key: 'max_concurrent_runs',
    proposed_value: 2, evidence: { current_value: 3 } }).proposal;
  const stale = propose('stale');
  for (const route of ['decisions/' + decision.id, 'proposals/' + propose('fresh').id]) {
    assert.equal(await approve(route), 200);
    assert.equal(await approve(route), 409);
  }
  bus.setSwitch('max_concurrent_runs', 4);
  assert.equal(await approve('proposals/' + stale.id), 409);
  assert.equal(bus.getSwitches().max_concurrent_runs.value, 4);
  assert.equal(bus.listProposals('pending')[0].id, stale.id);
});

test('Batch 2: shared repository queue, local busy state and failed staging recovery', async (t) => {
  const repo = initTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const app = batch2App(t);
  app.pool.createBoard({ id: 'second', name: '第二画布' });
  const second = app.pool.get('second');
  const ready = ({ bus }) => bus.createRun({ node_id: bus.createNode({ title: 'merge', cwd: repo }).id,
    status: RUN_STATUS.READY_TO_MERGE }).run_id;
  const a = ready(app);
  const b = ready(second);
  const blocked = path.join(repo, '.aec-worktrees', 'staging-' + a);
  fs.mkdirSync(blocked, { recursive: true });
  fs.writeFileSync(path.join(blocked, 'keep'), 'occupied', 'utf8');
  const first = app.mergeQueue.enqueue(a);
  assert.equal(second.mergeQueue.isBusy(), false);
  second.mergeQueue._processMerge = () => assert.equal(app.mergeQueue.isBusy(), false);
  const next = second.mergeQueue.enqueue(b);
  assert.equal(second.mergeQueue.isBusy(), true);
  await Promise.all([assert.rejects(first, /worktree|already exists/i), next]);
  assert.equal(second.mergeQueue.isBusy(), false);
  assert.equal(app.bus.getRun(a).status, RUN_STATUS.READY_TO_MERGE);
  assert.ok(app.bus.getRun(a).error_message);
  assert.ok(app.bus.listDecisions('pending').some((d) => d.run_id === a && d.kind === 'merge'));
  assert.ok(fs.existsSync(path.join(blocked, 'keep')));
});

test('Batch 2: independent workflow completion, report files and blueprint edges', async (t) => {
  configurePrivateWebhook(t, '1');
  const { bus, server, autopilot, executor } = batch2App(t);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/';
  const notifications = [];
  const hook = http.createServer((req, res) => {
    req.resume();
    notifications.push(req.url);
    res.end();
  });
  await new Promise((resolve) => hook.listen(0, '127.0.0.1', resolve));
  t.after(() => hook.close());
  bus.setSwitch('webhook_url', 'http://127.0.0.1:' + hook.address().port + '/done');
  executor.startNodeRun = (node_id) => bus.createRun({ node_id, status: 'Running' });
  const launch = (goal) => autopilot.launchGoal({ goal, cli: 'shell', command: 'echo ok' });
  const a = launch('alpha');
  const b = launch('beta');
  assert.ok(a.workflow_id && b.workflow_id && a.workflow_id !== b.workflow_id);
  bus.createEdge(a.nodes[0].id, b.nodes[1].id);
  bus.updateRun(b.initial_run.run_id, { status: 'Failed' });
  for (const plan of [a, b]) {
    for (const node of plan.nodes) {
      assert.equal(node.meta.workflow_id, plan.workflow_id);
      const run = bus.createRun({ node_id: node.id, status: 'Running' });
      bus.saveArtifact({ node_id: node.id, run_id: run.run_id, summary: plan.goal + '-summary',
        changed_files: [plan.goal + '.js'] });
      bus.updateRun(run.run_id, { status: 'Settled' });
      bus.updateRun(run.run_id, { status: 'Settled' });
    }
  }
  const bp = await (await fetch(url + 'blueprints', { method: 'POST',
    body: JSON.stringify({ name: 'single', workflow_id: a.workflow_id }) })).json();
  assert.deepEqual(bp.nodes.map((n) => n.key).sort(), a.nodes.map((n) => n.id).sort());
  assert.equal(bp.edges.length, a.edges.length);
  const report = await (await fetch(url + 'export/report?workflow_id=' + a.workflow_id)).json();
  assert.match(report.markdown, /alpha-summary[\s\S]*alpha\.js/);
  assert.doesNotMatch(report.markdown, /beta|## G-3|## G-4/);
  assert.equal(report.markdown.match(/-->/g).length, a.edges.length);
  for (let i = 0; i < 100 && notifications.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(notifications, ['/done', '/done']);
});

function configurePrivateWebhook(t, value) {
  const previous = process.env.AEC_ALLOW_PRIVATE_WEBHOOK;
  process.env.AEC_ALLOW_PRIVATE_WEBHOOK = value;
  t.after(() => {
    if (previous === undefined) delete process.env.AEC_ALLOW_PRIVATE_WEBHOOK;
    else process.env.AEC_ALLOW_PRIVATE_WEBHOOK = previous;
  });
}

async function listenApi(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port + '/api/';
}

test('Batch 3: webhook destination policy and switch validation', async (t) => {
  configurePrivateWebhook(t, '0');
  const { server, bus } = batch2App(t);
  const url = await listenApi(server);
  const patch = (value) => fetch(url + 'switches', {
    method: 'PATCH', body: JSON.stringify({ key: ' webhook_url ', value }),
  });
  const hosts = ['localhost.', '127.0.0.1', '127.1', '0.0.0.0', '169.254.169.254', 'metadata.google.internal',
    '10.0.0.1', '172.31.2.3', '192.168.0.1', '[::]', '[::1]', '[fd00::1]', '[febf::1]',
    '[::ffff:127.0.0.1]', '[::ffff:169.254.169.254]', '[::ffff:a00:1]'];
  for (const host of hosts) assert.equal(isSafeWebhookUrl('http://' + host), false, host);
  assert.ok(isSafeWebhookUrl('https://example.com/hook'));
  assert.equal((await patch('https://8.8.8.8/hook')).status, 200);
  for (const value of ['http://127.0.0.1', 'file:///etc', 'bad', null]) {
    const res = await patch(value);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /webhook_url/);
  }
  assert.equal(bus.getSwitches().webhook_url.value, 'https://8.8.8.8/hook');
  process.env.AEC_ALLOW_PRIVATE_WEBHOOK = '1';
  for (const host of hosts) assert.ok(isSafeWebhookUrl('http://' + host), host);
  assert.equal(isSafeWebhookUrl('file:///etc'), false);
  assert.equal((await patch('http://127.0.0.1')).status, 200);
  assert.equal((await patch('')).status, 200);
  assert.equal(bus.getSwitches().webhook_url.value, '');
});

test('Batch 3: schema matches local and demo routes', async (t) => {
  for (const demoMode of [false, true]) {
    const url = await listenApi(batch2App(t, { demoMode }).server);
    const { version, schema_version, endpoints } = await (await fetch(url + 'schema')).json();
    assert.equal(version, '1.4.1');
    assert.equal(schema_version, '1.4');
    const routes = endpoints.map((e) => e.method + ' ' + e.path.slice(5));
    assert.deepEqual(routes.sort(), [
      'GET requirements', 'POST requirements', 'PATCH requirements/:id', 'DELETE requirements/:id',
      'GET assumptions', 'POST assumptions', 'PATCH assumptions/:id', 'DELETE assumptions/:id',
      'GET edges/:id/context', 'PATCH edges/:id', 'POST arena', 'GET arena/:arenaId', 'POST arena/:arenaId/select',
      'GET health', 'POST auth/login', 'GET schema', 'GET snapshot', 'GET events', 'GET export/report',
      'GET blueprints', 'POST blueprints', 'POST blueprints/:id/apply', 'POST launch', 'POST plan',
      'POST nodes', 'PATCH nodes/:id', 'DELETE nodes/:id', 'POST nodes/:id/run', 'POST nodes/:id/retry',
      'POST nodes/rerun-stale', 'POST edges', 'DELETE edges/:id', 'POST capsules/collapse',
      'POST capsules/:id/expand', 'GET runs/:runId/log', 'GET runs/:runId/diff', 'POST runs/:runId/input',
      'POST runs/:runId/cancel', 'POST runs/:runId/merge', 'POST decisions/:id/resolve', 'POST proposals/:id/resolve',
      'POST memory', 'PATCH memory/:id', 'DELETE memory/:id', 'PATCH switches', 'GET telemetry', 'GET verifications',
      'POST outer/m1/analyze', 'POST outer/m3/verify', 'POST outer/m4/distill', 'POST outer/demo-pulse',
      ...demoMode ? ['POST demo/reset', 'POST demo/launch-closed-loop', 'POST demo/launch-pipeline', 'POST demo/simulate-rsi'] : ['GET boards', 'POST boards'],
    ].sort());
    for (const path of ['/api/plan', '/api/launch']) {
      const { body } = endpoints.find((e) => e.path === path);
      assert.ok(body.cross_review);
      assert.equal(Boolean(body.command), path === '/api/launch');
    }
  }
});

test('Batch 3: missing merge cwd and proposal JSON comparisons', async (t) => {
  const { bus, mergeQueue } = batch2App(t);
  mergeQueue.defaultCwd = path.join(mergeQueue.defaultCwd, 'missing');
  await assert.rejects(mergeQueue.enqueue('unknown'), /Run not found/);
  assert.equal(mergeQueue.isBusy(), false);
  const value = { list: [1, 2] };
  bus.setSwitch('custom', value);
  for (const fingerprint of ['same', 'stale']) {
    const { proposal } = bus.createProposal({ fingerprint, switch_key: 'custom',
      evidence: { current_value: value }, proposed_value: { list: [2] } });
    const approve = () => bus.resolveProposal(proposal.id, { status: 'approved' });
    if (fingerprint === 'same') approve();
    else assert.throws(approve, { statusCode: 409 });
  }
});

test('Batch 3: anonymous workspace headers cannot select named sessions', async (t) => {
  for (const authToken of ['', 'test-token']) {
    const { server, pool } = batch2App(t, { multiTenant: true, authToken });
    pool.get('alice').bus.createNode({ title: 'private' });
    const url = await listenApi(server);
    const headers = { 'X-Workspace-Id': 'alice' };
    if (authToken) {
      assert.equal((await fetch(url + 'snapshot', { headers })).status, 401);
      headers.authorization = 'Bearer ' + authToken;
    }
    const res = await fetch(url + 'snapshot', { headers });
    assert.equal((await res.json()).nodes.length, authToken ? 1 : 0);
    if (authToken) continue;
    const cookie = res.headers.get('set-cookie').split(';')[0];
    await fetch(url + 'nodes', { method: 'POST', headers: { cookie }, body: '{"title":"visitor"}' });
    const snapshot = async (h) => (await (await fetch(url + 'snapshot', { headers: h })).json()).nodes;
    assert.equal((await snapshot({ cookie, ...headers }))[0].title, 'visitor');
    assert.equal((await snapshot(headers)).length, 0);
  }
});

test('Batch 3: only pure lease renewals can skip SSE snapshot refresh', (t) => {
  const { bus } = batch2App(t);
  const node = bus.createNode({ title: '租约' });
  const run = bus.createRun({ node_id: node.id, status: 'Running' });
  const updates = [];
  bus.on('bus:event', ({ type, payload }) => {
    if (type === 'run.updated') updates.push(payload);
  });
  bus.updateRun(run.run_id, { lease_expires_at: new Date().toISOString() });
  bus.updateRun(run.run_id, { status: 'Cancelled', lease_expires_at: null });
  assert.equal(updates[0].lease_only, true);
  assert.equal(updates[1].lease_only, undefined);
  assert.equal(updates[1].status, 'Cancelled');
});

test('Batch 3: webhook pins checked DNS answers and rejects mixed private answers', async (t) => {
  configurePrivateWebhook(t, '0');
  const { bus } = batch2App(t);
  bus.setSwitch('webhook_url', 'http://hook.example.org/send');
  const publicIp = { address: '8.8.8.8', family: 4 };
  const answers = [publicIp, { address: '10.0.0.1', family: 4 }];
  t.mock.method(dns, 'lookup', async () => answers);
  const request = t.mock.method(http, 'request', () => ({ on() {}, end() {} }));
  const notify = async () => {
    bus.emit('bus:event', { type: 'decision.created', payload: { kind: 'timeout', title: '超时', detail: '测试' } });
    await new Promise((resolve) => setImmediate(resolve));
  };
  await notify();
  assert.equal(request.mock.callCount(), 0);
  answers.pop();
  await notify();
  assert.equal(request.mock.callCount(), 1);
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(url.hostname, 'hook.example.org');
  options.lookup(url.hostname, { all: true }, (err, result) => {
    assert.ifError(err);
    assert.deepEqual(result, [publicIp]);
  });
});

async function batch1Api(server) {
  const url = await listenApi(server);
  return async (route, method = 'GET', body, expected = method === 'POST' ? 201 : 200) => {
    const res = await fetch(url + route, { method, body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, expected, JSON.stringify(data));
    return data;
  };
}

test('1.3 Batch 1: requirement splitting, per-run evidence and workflow filtering', async (t) => {
  const { bus, server, executor } = batch2App(t);
  const api = await batch1Api(server);
  executor.startNodeRun = (node_id) => bus.createRun({ node_id, status: 'Provisioning' });
  const launch = await api('launch', 'POST', { goal: '甲，乙、丙；丁并且戊同时己以及庚', cli: 'shell', command: 'echo ok' });
  const { run_id, node_id } = launch.initial_run;
  const list = () => bus.listRequirements({ workflowId: launch.workflow_id });
  const extra = await api('requirements', 'POST', { text: '其他', workflow_id: 'other' });
  assert.deepEqual(list().map((r) => r.text), [...'甲乙丙丁戊己庚']);
  assert.ok(list().every((r) => r.node_id === null));
  assert.ok(list().every((r) => r.status === 'in_progress'));
  bus.updateRun(run_id, { status: 'Settled' });
  assert.equal(list()[0].status, 'in_progress');
  const next = bus.createRun({ node_id, status: 'Running' });
  bus.saveArtifact({ run_id: next.run_id, node_id, verified: true });
  bus.updateRun(next.run_id, { status: 'Settled' });
  bus.updateRun(run_id, { status: 'Failed' });
  assert.equal(list()[0].status, 'in_progress');
  const verify = launch.nodes.find((n) => n.meta.role === 'verify');
  const gate = bus.createRun({ node_id: verify.id, status: 'Running' });
  bus.updateRun(gate.run_id, { status: 'Settled' });
  assert.equal(list()[0].status, 'unverified');
  const retry = bus.createRun({ node_id: verify.id, status: 'Running' });
  bus.saveArtifact({ run_id: retry.run_id, node_id: verify.id, verified: true });
  bus.updateRun(retry.run_id, { status: 'Settled' });
  assert.ok(list().every((r) => r.status === 'verified' && r.evidence_run_id === retry.run_id));
  bus.updateRun(next.run_id, { status: 'Conflict' });
  assert.equal(list()[0].status, 'drifted');
  await api('requirements/' + extra.id, 'PATCH', { evidence_note: '记录' });
  assert.equal((await api('requirements?workflow_id=other')).requirements[0].evidence_note, '记录');
  await api('requirements/' + extra.id, 'DELETE');
  assert.equal(bus.getSnapshot().requirements.length, 7);
  assert.match((await api('export/report')).markdown, /需求守恒清单/);
});

test('1.3 Batch 1: complexity gate blocks fast-forward until explicit override', async (t) => {
  const repo = initTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const { bus, executor, server } = batch2App(t, { defaultCwd: repo });
  const api = await batch1Api(server);
  assert.throws(() => bus.setSwitch('max_diff_lines', -1));
  assert.throws(() => bus.setSwitch('forbid_new_deps', 1));
  bus.setSwitch('max_diff_lines', 1);
  bus.setSwitch('max_changed_files', 1);
  bus.setSwitch('forbid_new_deps', true);
  assert.equal(bus.listSwitchHistory().length, 0);
  const pkg = '{"dependencies":{"alpha":"1"},"devDependencies":{"beta":"2"}}';
  const command = IS_WIN ? `Set-Content package.json '${pkg}' -Encoding ascii; Set-Content a.txt ok -Encoding ascii`
    : `echo '${pkg}' > package.json; echo ok > a.txt`;
  const node = bus.createNode({ command, cli_type: 'shell', meta: { budget: { max_changed_files: 0 } } });
  const { run_id } = executor.startNodeRun(node.id);
  assert.equal((await waitForRunTerminalStatus(bus, run_id)).status, 'ReadyToMerge');
  assert.deepEqual(bus.getArtifactByRunId(run_id).assertions.complexity.new_deps, ['alpha', 'beta']);
  const route = 'runs/' + run_id + '/merge';
  await api(route, 'POST', {}, 409);
  const blocked = bus.getRun(run_id);
  assert.equal(blocked.status, 'ReadyToMerge');
  assert.match(blocked.error_message, /max_diff_lines.*forbid_new_deps/);
  assert.doesNotMatch(blocked.error_message, /max_changed_files/);
  assert.ok(bus.listDecisions('pending').some((d) => d.kind === 'budget'));
  assert.ok(!fs.existsSync(path.join(repo, 'package.json')));
  assert.equal((await api(route, 'POST', { ignore_budget: true }, 200)).status, 'Settled');
  assert.equal(bus.getArtifactByRunId(run_id).assertions.complexity.changed_files_count, 2);
  assert.ok(fs.existsSync(path.join(repo, 'package.json')));
});

test('1.3 Batch 1: edge pruning matches real AEC_UPSTREAM_JSON and AEC_CONTEXT_FILE', async (t) => {
  const { bus, executor, server } = batch2App(t);
  const api = await batch1Api(server);
  const src = bus.createNode({ title: 'source' });
  const run = bus.createRun({ node_id: src.id, status: 'Settled' });
  bus.saveArtifact({ node_id: src.id, run_id: run.run_id, summary: 'keep-HIDDEN', changed_files: ['HIDDEN'],
    assertions: { HIDDEN: true }, open_risks: ['HIDDEN'] });
  const command = IS_WIN
    ? 'Set-Content upstream.json $env:AEC_UPSTREAM_JSON -Encoding utf8; Copy-Item $env:AEC_CONTEXT_FILE context.md'
    : 'echo "$AEC_UPSTREAM_JSON" > upstream.json; cp "$AEC_CONTEXT_FILE" context.md';
  const dst = bus.createNode({ cli_type: 'shell', command });
  const route = 'edges/' + bus.createEdge(src.id, dst.id).id;
  await api(route, 'PATCH', { context_config: { excluded_fields: ['verified'] } }, 400);
  await api(route, 'PATCH', { context_config: { excluded_fields: ['changed_files', 'assertions', 'open_risks'],
    pinned_note: '保留备注', max_summary_chars: 4 } });
  const preview = await api(route + '/context');
  assert.equal(preview.filtered_artifact.summary, 'keep');
  assert.ok(preview.estimated_tokens > 0);
  const result = await waitForRunTerminalStatus(bus, executor.startNodeRun(dst.id).run_id);
  assert.equal(result.status, 'Settled', result.error_message);
  const read = (name) => fs.readFileSync(path.join(executor.defaultCwd, name), 'utf8').trim();
  const [up] = JSON.parse(read('upstream.json'));
  assert.equal(up.pinned_note, '保留备注');
  assert.equal(up.summary, 'keep');
  assert.doesNotMatch(JSON.stringify(up) + read('context.md'), /HIDDEN|changed_files|open_risks|assertions/);
  assert.match(read('context.md'), /保留备注/);
  assert.equal(result.context_fingerprint, computeContextFingerprint(bus.getUpstreamArtifacts(dst.id)));
  await api(route, 'PATCH', { context_config: { ...preview.context_config, pinned_note: '变更备注' } });
  assert.equal(bus.getNode(dst.id).status, 'Stale');
});

test('1.3 Batch 1: arena holds isolated runs, merges winner and archives loser', async (t) => {
  const repo = initTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const { bus, server } = batch2App(t, { defaultCwd: repo, allowedRoots: [repo] });
  const api = await batch1Api(server);
  const input = { goal: '竞速', clis: ['shell', 'shell'], verify_cmd: 'echo ok',
    command: IS_WIN ? 'Set-Content winner.txt $env:AEC_NODE_ID -Encoding ascii; Set-Content extra.txt ok -Encoding ascii'
      : 'echo "$AEC_NODE_ID" > winner.txt; echo ok > extra.txt' };
  const locked = await batch1Api(batch2App(t, { disableShell: true }).server);
  await locked('arena', 'POST', input, 403);
  await api('arena', 'POST', { ...input, cwd: path.dirname(repo) }, 403);
  bus.setSwitch('max_concurrent_runs', 1);
  await api('arena', 'POST', input, 409);
  assert.equal(bus.listNodes().length, 0);
  bus.setSwitch('max_concurrent_runs', 2);
  const { arena_id, initial_runs } = await api('arena', 'POST', input);
  const runs = await Promise.all(initial_runs.map((r) => waitForRunTerminalStatus(bus, r.run_id)));
  assert.notEqual(runs[0].worktree_path, runs[1].worktree_path);
  const route = 'arena/' + arena_id;
  const { scorecard } = await api(route);
  assert.equal(scorecard.length, 2);
  assert.ok(scorecard.every((s) => s.status === 'ReadyToMerge' && s.added_lines === 2));
  assert.ok(scorecard.every((s) => s.node_verified && !s.merge_verified && s.has_changes && !s.verified));
  assert.ok(!fs.existsSync(path.join(repo, 'winner.txt')));
  const winner_node_id = scorecard[1].node_id;
  bus.setSwitch('max_changed_files', 1);
  await api(route + '/select', 'POST', { winner_node_id: scorecard[0].node_id }, 409);
  assert.equal(bus.listNodes().length, 2);
  assert.ok(bus.listNodes().every((n) => n.meta.arena_hold_merge));
  const result = await api(route + '/select', 'POST', { winner_node_id, ignore_budget: true }, 200);
  assert.ok(!bus.listDecisions('pending').some((d) => d.kind === 'budget'));
  assert.equal(fs.readFileSync(path.join(repo, 'winner.txt'), 'utf8').trim(), winner_node_id);
  assert.ok(result.scorecard.some((s) => s.verified && s.merge_verified && s.arena_outcome === 'winner'));
  const loser = bus.getNode(scorecard[0].node_id);
  const eliminated = bus.getRun(loser.latest_run_id);
  assert.ok(!fs.existsSync(eliminated.worktree_path));
  assert.equal(execFileSync('git', ['branch', '--list', eliminated.branch_name], { cwd: repo, encoding: 'utf8' }), '');
  assert.equal(bus.getArtifactByRunId(eliminated.run_id).assertions.complexity.added_lines, 2);
  assert.ok(loser.archived && loser.meta.arena_outcome === 'eliminated');
  assert.equal((await api(route)).scorecard.length, 2);
});

test('1.3 Batch 1: refuted assumptions propagate through DAG and clean up independently', async (t) => {
  const { bus, server } = batch2App(t);
  const api = await batch1Api(server);
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((title) => bus.createNode({ title }).id);
  for (const [src, dst] of [[a, b], [a, c], [b, d], [c, d]]) bus.createEdge(src, dst);
  const input = { statement: '接口稳定', workflow_id: 'wf', source_node_id: a };
  const first = await api('assumptions', 'POST', input);
  const route = 'assumptions/' + first.id;
  await api(route, 'PATCH', { status: 'refuted' });
  const ids = (id) => bus.getNode(id).meta.tainted_by_assumptions || [];
  assert.deepEqual(ids(a), []);
  for (const id of [b, c, d]) assert.deepEqual(ids(id), [first.id]);
  assert.equal(bus.getNode(d).status, 'Idle');
  assert.equal(bus.listDecisions('pending').filter((v) => v.kind === 'interrupt').length, 1);
  const second = bus.createAssumption({ ...input, status: 'refuted', dependent_node_ids: [c] });
  assert.deepEqual(ids(d), [first.id, second.id]);
  await api(route, 'PATCH', { status: 'confirmed' });
  assert.deepEqual(ids(b), []);
  assert.deepEqual(ids(d), [second.id]);
  bus.updateNode(d, { archived: true });
  await api('assumptions/' + second.id, 'DELETE');
  assert.deepEqual(ids(d), []);
  assert.equal(bus.listDecisions('pending').filter((d) => d.kind === 'interrupt').length, 0);
  assert.equal(bus.getSnapshot().assumptions.length, 1);
  assert.deepEqual((await api('assumptions?workflow_id=other')).assumptions, []);
  assert.match((await api('export/report?workflow_id=wf')).markdown, /假设与证伪追踪.*接口稳定/s);
});

test('Batch 1 safety: demo startup, verification, merge, diff and cancellation spawn nothing', async (t) => {
  const sync = t.mock.method(childProcess, 'execFileSync', () => { throw new Error('Unexpected sync process'); });
  syncBuiltinESMExports();
  t.after(() => { sync.mock.restore(); syncBuiltinESMExports(); });
  const spawn = t.mock.method(childProcess.ChildProcess.prototype, 'spawn', () => { throw new Error('Unexpected process'); });
  const { bus, executor, mergeQueue } = batch2App(t, { demoMode: true, disableShell: false });
  const node = bus.createNode({ cli_type: 'shell', command: 'exit 1', verify_cmd: 'exit 1' });
  const { run_id } = executor.startNodeRun(node.id);
  assert.equal((await waitForRunTerminalStatus(bus, run_id)).status, 'ReadyToMerge');
  assert.equal(bus.getRun(run_id).context_fingerprint, computeContextFingerprint([]));
  assert.equal(bus.getArtifactByRunId(run_id).assertions.complexity.status, 'complete');
  assert.equal((await mergeQueue.enqueue(run_id)).status, 'Settled');
  assert.match(executor.getRunDiff(run_id).diff, /diff --git/);
  executor.once('terminal:chunk', ({ run_id }) => executor.cancelRun(run_id));
  const next = executor.startNodeRun(node.id);
  assert.equal((await waitForRunTerminalStatus(bus, next.run_id)).status, 'Cancelled');
  assert.equal(sync.mock.callCount() + spawn.mock.callCount(), 0);
});

test('Batch 1 safety: HTTP node edits respect field ownership and merge rejects mismatched artifacts', async (t) => {
  const { bus, server, mergeQueue } = batch2App(t);
  const api = await batch1Api(server);
  const meta = { track: 'a', role: 'worker', owned_paths: ['src/**'], budget: { max_diff_lines: 4 } };
  const node = await api('nodes', 'POST', { type: 'cli', meta });
  const route = 'nodes/' + node.id;
  bus.updateNode(node.id, { meta: { arena_hold_merge: true } });
  for (const body of [{ status: 'Settled' }, { latest_run_id: 'other' }, { latest_artifact_id: 'fake' },
    { archived: true }, { collapsed_into: 'x' }, { meta: { arena_hold_merge: false } },
    { meta: { tainted_by_assumptions: [] } }, { meta: { workflow_id: 'x' } }]) {
    await api('nodes', 'POST', body, 400);
    await api(route, 'PATCH', body, 400);
  }
  const edited = await api(route, 'PATCH', { x: 22, meta });
  assert.deepEqual(edited.meta, { ...meta, arena_hold_merge: true });
  assert.equal(edited.status, 'Idle');
  assert.equal(edited.latest_run_id, null);
  const other = bus.createNode({});
  const { run_id } = bus.createRun({ node_id: other.id, status: 'ReadyToMerge' });
  bus.saveArtifact({ run_id, node_id: node.id, summary: 'wrong owner' });
  await assert.rejects(mergeQueue.enqueue(run_id), /ownership mismatch/);
});

test('Batch 1 safety: nested dependencies, partial manifests and unavailable numstat gate the correct budgets', async (t) => {
  const repo = initTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const { bus, executor, mergeQueue } = batch2App(t, { defaultCwd: repo });
  const pkg = '{"optionalDependencies":{"foo":"1"},"peerDependencies":{"bar":"2"}}';
  const command = IS_WIN ? `mkdir sub; Set-Content sub/package.json '${pkg}' -Encoding ascii; Set-Content package.json bad -Encoding ascii`
    : `mkdir sub; echo '${pkg}' > sub/package.json; echo bad > package.json`;
  const node = bus.createNode({ cli_type: 'shell', command });
  const { run_id } = executor.startNodeRun(node.id);
  await waitForRunTerminalStatus(bus, run_id);
  const complexity = () => bus.getArtifactByRunId(run_id).assertions.complexity;
  assert.deepEqual(complexity().new_deps, ['sub/package.json:foo', 'sub/package.json:bar']);
  assert.equal(complexity().status, 'partial');
  bus.setSwitch('forbid_new_deps', true);
  assert.match((await mergeQueue.enqueue(run_id)).error, /partial.*package.json/);
  bus.setSwitch('forbid_new_deps', false);
  bus.setSwitch('max_changed_files', 10);
  const proto = childProcess.ChildProcess.prototype;
  const spawn = proto.spawn;
  const fault = t.mock.method(proto, 'spawn', function (options) {
    if (options.args.includes('--numstat')) throw new Error('numstat unavailable');
    return spawn.call(this, options);
  });
  assert.match((await mergeQueue.enqueue(run_id)).error, /failed.*numstat/);
  fault.mock.restore();
  assert.equal(complexity().status, 'failed');
  assert.equal(bus.getRun(run_id).status, 'ReadyToMerge');
  assert.ok(bus.listDecisions('pending').some((d) => d.kind === 'budget' && d.detail.includes('failed')));
  assert.ok(!fs.existsSync(path.join(repo, 'sub')));
  assert.equal((await mergeQueue.enqueue(run_id)).status, 'Settled');
});

test('Batch 1 safety: late edges propagate refutations, block autopilot and require explicit override', async (t) => {
  const repo = initTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const { bus, server, executor, mergeQueue } = batch2App(t, { defaultCwd: repo });
  const api = await batch1Api(server);
  const source = bus.createNode({});
  const node = bus.createNode({ cli_type: 'shell', command: 'echo ok > taint.txt', meta: { autopilot: true } });
  const card = bus.createAssumption({ source_node_id: source.id, statement: '待复核', status: 'refuted' });
  const edge = bus.createEdge(source.id, node.id);
  const ids = () => bus.getNode(node.id).meta.tainted_by_assumptions;
  assert.deepEqual(ids(), [card.id]);
  bus.deleteEdge(edge.id);
  assert.deepEqual(ids(), []);
  bus.createEdge(source.id, node.id);
  const unrelated = bus.createDecision({ node_id: source.id, kind: 'interrupt', detail: '其他问题' });
  const pending = () => bus.listDecisions('pending').filter((d) => d.kind === 'interrupt');
  assert.equal(pending().length, 2);
  const enqueue = t.mock.method(mergeQueue, 'enqueue');
  const { run_id } = executor.startNodeRun(node.id);
  assert.equal((await waitForRunTerminalStatus(bus, run_id)).status, 'ReadyToMerge');
  assert.equal(enqueue.mock.callCount(), 0);
  const route = 'runs/' + run_id + '/merge';
  await api(route, 'POST', {}, 409);
  await api(route, 'POST', { ignore_taint: 'true' }, 409);
  assert.equal(pending().length, 3);
  assert.ok(!fs.existsSync(path.join(repo, 'taint.txt')));
  assert.equal((await api(route, 'POST', { ignore_taint: true }, 200)).status, 'Settled');
  bus.updateAssumption(card.id, { status: 'confirmed' });
  assert.deepEqual(ids(), []);
  assert.deepEqual(pending().map((d) => d.id), [unrelated.id]);
  assert.equal(bus.listDecisions('superseded').filter((d) => d.kind === 'interrupt').length, 2);
});

test('Batch 1 safety: arena preserves unexpected loser files and alerts M2 without blocking winner', async (t) => {
  const repo = initTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const { bus, autopilot } = batch2App(t, { defaultCwd: repo });
  const { arena_id, initial_runs } = autopilot.launchArena({
    goal: '保护用户文件', clis: ['shell', 'shell'], command: 'echo ok > result.txt',
  });
  const [winner, loser] = await Promise.all(initial_runs.map((r) => waitForRunTerminalStatus(bus, r.run_id)));
  const extra = path.join(loser.worktree_path, 'user.txt');
  fs.writeFileSync(extra, '保留', 'utf8');
  const selected = await autopilot.selectArenaWinner({ arenaId: arena_id, winnerNodeId: winner.node_id });
  assert.equal(selected.ok, true);
  assert.equal(bus.getRun(winner.run_id).status, 'Settled');
  assert.equal(fs.readFileSync(extra, 'utf8'), '保留');
  assert.ok(bus.listDecisions('pending').some((d) => d.run_id === loser.run_id && d.kind === 'interrupt'));
});

test('1.3 Batch 2: invalidate node evidence, preserve history and detach deleted references', async (t) => {
  const { bus, server } = batch2App(t);
  const api = await batch1Api(server);
  const source = bus.createNode({});
  const { id: node_id } = bus.createNode({});
  bus.createEdge(source.id, node_id);
  const { id } = bus.createRequirement({ node_id, text: '原文' });
  const row = () => bus.listRequirements()[0];
  const settle = () => {
    const { run_id } = bus.createRun({ node_id, status: 'Running' });
    bus.saveArtifact({ node_id, run_id, verified: true });
    bus.updateRun(run_id, { status: 'Settled' });
    assert.equal(row().status, 'verified');
    return run_id;
  };
  const first = settle();
  bus.updateRun(bus.createRun({ node_id }).run_id, { status: 'Cancelled' });
  assert.equal(row().status, 'unverified');
  assert.equal(row().evidence_run_id, first);
  assert.match(row().evidence_note, /取消/);
  const second = settle();
  bus.markDownstreamStale(source.id);
  assert.equal(row().status, 'unverified');
  assert.equal(row().evidence_run_id, second);
  assert.match((await api('export/report')).markdown, /上游已过期/);
  settle();
  await api('requirements/' + id, 'PATCH', { evidence_note: 42 }, 400);
  bus.updateRequirement(id, { text: ' 原文 ', evidence_note: null });
  assert.equal(row().status, 'verified');
  bus.updateRequirement(id, { text: '新文案' });
  assert.equal(row().status, 'pending');
  assert.equal(row().evidence_run_id, null);
  assert.match(row().evidence_note, /文案已变更/);
  bus.createAssumption({ statement: '依赖', source_node_id: node_id, dependent_node_ids: [node_id, source.id] });
  bus.deleteNode(node_id);
  assert.equal(row().node_id, null);
  const [card] = bus.listAssumptions();
  assert.equal(card.source_node_id, null);
  assert.deepEqual(card.dependent_node_ids, [source.id]);
});

test('1.3 Batch 2: context changes invalidate ready and settled descendants and block stale merges', async (t) => {
  const { bus, mergeQueue } = batch2App(t);
  const a = bus.createNode({});
  const b = bus.createNode({});
  const c = bus.createNode({});
  const edge = bus.createEdge(a.id, b.id);
  bus.createEdge(b.id, c.id);
  const fingerprint = () => computeContextFingerprint(bus.getUpstreamArtifacts(b.id));
  const ready = bus.createRun({ node_id: b.id, status: 'ReadyToMerge', context_fingerprint: fingerprint() });
  bus.createRun({ node_id: c.id, status: 'Settled' });
  bus.updateEdgeContext(edge.id, { max_summary_chars: 200 });
  assert.equal(bus.getNode(b.id).status, 'ReadyToMerge');
  bus.updateEdgeContext(edge.id, { pinned_note: '新约束' });
  assert.equal(bus.getNode(b.id).meta.stale_reason, '连线上下文裁剪规则变更');
  assert.equal(bus.getRun(ready.run_id).status, 'Stale');
  assert.equal(bus.getNode(c.id).status, 'Stale');
  await assert.rejects(mergeQueue.enqueue(ready.run_id), /Stale/);
  const active = bus.createRun({ node_id: b.id, status: 'Running', context_fingerprint: fingerprint() });
  bus.updateEdgeContext(edge.id, { pinned_note: '再次修改' });
  bus.updateRun(active.run_id, { status: 'ReadyToMerge' });
  assert.equal((await mergeQueue.enqueue(active.run_id)).status, 'Stale');
  assert.match(bus.getRun(active.run_id).error_message, /上下文已变化/);
});

test('1.3 Batch 2: simulated zero-change candidate has no verified gates', async (t) => {
  const { bus, server } = batch2App(t);
  const api = await batch1Api(server);
  const { id: node_id } = bus.createNode({ meta: { arena_id: 'empty' } });
  const { run_id } = bus.createRun({ node_id, status: 'Settled' });
  bus.saveArtifact({ node_id, run_id, assertions: { verify_gate: 'simulated' } });
  const { scorecard: [score] } = await api('arena/empty');
  assert.deepEqual([score.node_verified, score.merge_verified, score.has_changes], [false, false, false]);
});

test('1.3 Batch 2: memory toggle, deletion and missing IDs', async (t) => {
  const { server, bus } = batch2App(t);
  const api = await batch1Api(server);
  const original = bus.listMemoryRules();
  const rule = await api('memory', 'POST', { rule_text: '保留证据' });
  const route = 'memory/' + rule.id;
  await api(route, 'PATCH', { active: false });
  assert.deepEqual(await api(route, 'DELETE'), { ok: true });
  assert.deepEqual(bus.listMemoryRules(), original);
  await api(route, 'PATCH', { active: true }, 404);
  await api(route, 'DELETE', undefined, 404);
});

test('1.3 Batch 2: workflow failure takes precedence and repeated sync emits no duplicate events', (t) => {
  const { bus } = batch2App(t);
  const workflow_id = 'aggregate';
  const meta = { workflow_id, role: 'worker' };
  const worker = bus.createNode({ meta });
  const review = bus.createNode({ meta: { workflow_id, role: 'review' } });
  bus.createNode({ meta, type: 'capsule' });
  bus.createNode({ meta, archived: true, status: 'Failed' });
  bus.createRequirement({ workflow_id, text: '工作流验收' });
  const status = () => bus.listRequirements()[0].status;
  const run = bus.createRun({ node_id: worker.id, status: 'Running' });
  bus.saveArtifact({ node_id: worker.id, run_id: run.run_id, verified: true });
  bus.updateRun(run.run_id, { status: 'Settled' });
  assert.equal(status(), 'in_progress');
  const gate = bus.createRun({ node_id: review.id, status: 'Settled' });
  assert.equal(status(), 'verified');
  let updates = 0;
  bus.on('bus:event', (e) => { if (e.type === 'requirement.updated') updates++; });
  bus.syncRequirementsForRun(gate);
  assert.equal(updates, 0);
  bus.updateNode(worker.id, { status: 'Stale' });
  assert.equal(status(), 'unverified');
  assert.match(bus.listRequirements()[0].evidence_note, /过期/);
  bus.updateRun(gate.run_id, { status: 'Failed' });
  assert.equal(status(), 'drifted');
  assert.equal(updates, 2);
});

test('1.3 Batch 2: recheck real context after staging before fast-forward', async (t) => {
  const repo = initTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const { bus, executor, mergeQueue } = batch2App(t, { defaultCwd: repo });
  const source = bus.createNode({});
  const node = bus.createNode({ cli_type: 'shell', command: 'echo ok > staged.txt' });
  const edge = bus.createEdge(source.id, node.id);
  const { run_id } = executor.startNodeRun(node.id);
  const run = await waitForRunTerminalStatus(bus, run_id);
  assert.equal(run.status, 'ReadyToMerge');
  assert.equal(bus.getRun(run_id).context_fingerprint, computeContextFingerprint([]));
  const check = mergeQueue._isMainTreeDirty.bind(mergeQueue);
  let checks = 0;
  mergeQueue._isMainTreeDirty = async (root) => {
    if (++checks === 2) bus.updateEdgeContext(edge.id, { pinned_note: '复验期间新增' });
    return check(root);
  };
  assert.equal((await mergeQueue.enqueue(run_id)).status, 'Stale');
  assert.equal(checks, 2);
  assert.equal(fs.existsSync(path.join(repo, 'staged.txt')), false);
});

test('1.3 Batch 2: fingerprint ignores display fields and normalizes assertion keys', () => {
  const hash = (artifact) => computeContextFingerprint([{ source_node_id: 'a', artifact }]);
  const original = hash({ assertions: { a: 1, b: 2 }, estimated_tokens: 10 });
  assert.match(original, /^[a-f0-9]{64}$/);
  assert.equal(original, hash({ assertions: { b: 2, a: 1 }, created_at: 'later' }));
  assert.notEqual(original, hash({ assertions: { a: 1, b: 2 }, verified: true }));
});

test('1.4 Batch 3: edge cost and warning use full execution context before display truncation', (t) => {
  const { bus } = batch2App(t);
  const node = bus.createNode({ prompt: '下游任务', meta: { rework_feedback: '重试' } });
  bus.addMemoryRule({ rule_text: '保留原文' });
  const edges = ['甲', '乙'].map((title) => {
    const { id: node_id } = bus.createNode({ title });
    const { run_id } = bus.createRun({ node_id });
    bus.saveArtifact({ node_id, run_id, summary: title.repeat(300), raw_log_ref: 'secret' });
    return bus.createEdge(node_id, node.id);
  });
  const id = edges[0].id;
  bus.updateEdgeContext(id, { max_summary_chars: 10, pinned_note: '核对' });
  const preview = bus.getEdgeContextPreview(id);
  const context = buildCompactContext({ node, upstreamArtifacts: bus.getUpstreamArtifacts(node.id), memoryRules: bus.listMemoryRules() });
  assert.equal(preview.compact_context_preview, context);
  assert.match(context, /保留原文.*核对.*乙.*下游任务.*重试/s);
  assert.doesNotMatch(context, /secret/);
  assert.equal(preview.target_total_tokens, Math.ceil(context.length / 3.2));
  assert.equal(preview.unfiltered_tokens, Math.ceil(preview.unfiltered_chars / 3.2));
  assert.ok(preview.unfiltered_tokens > preview.estimated_tokens);
  assert.ok(preview.source_share_pct > 0 && preview.source_share_pct < 50);
  assert.equal(preview.budget_warning, '');
  bus.updateNode(node.id, { prompt: '长'.repeat(10000) });
  const large = bus.getEdgeContextPreview(id);
  assert.equal(large.source_share_pct, preview.source_share_pct);
  assert.equal(large.compact_context_preview.length, 6000);
  assert.ok(large.target_total_tokens > 3000);
  assert.match(large.budget_warning, /3000/);
  bus.deleteEdge(edges[1].id);
  for (const rule of bus.listMemoryRules()) bus.toggleMemoryRule(rule.id, false);
  assert.equal(bus.getEdgeContextPreview(id).source_share_pct, 100);
});

test('1.4 Batch 3: demo closed loop and report never start external processes', async (t) => {
  const fail = () => { throw new Error('Unexpected process'); };
  const sync = t.mock.method(childProcess, 'execFileSync', fail);
  syncBuiltinESMExports();
  t.after(() => { sync.mock.restore(); syncBuiltinESMExports(); });
  const spawn = t.mock.method(childProcess.ChildProcess.prototype, 'spawn', fail);
  const app = batch2App(t, { demoMode: true });
  const url = await listenApi(app.server);
  const res = await fetch(url + 'demo/launch-closed-loop', { method: 'POST' });
  assert.equal(res.status, 201);
  const { workflow_id, arena_id, edge_id } = await res.json();
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const { bus } = app.pool.get(cookie.split('=')[1].split('.')[0]);
  assert.deepEqual(bus.listRequirements({ workflowId: workflow_id }).map((r) => r.status), ['verified', 'unverified', 'drifted']);
  const [a, b] = bus.listNodesByArena(arena_id);
  assert.equal(a.meta.arena_outcome, 'winner');
  assert.equal(b.meta.arena_outcome, 'eliminated');
  assert.ok(b.archived);
  for (const n of bus.listNodes({ includeArchived: true })) {
    assert.ok(bus.getArtifact(n.latest_artifact_id).assertions.complexity.changed_files_count);
  }
  const [card] = bus.listAssumptions();
  assert.equal(card.status, 'refuted');
  const p = bus.getEdgeContextPreview(edge_id);
  assert.ok(bus.getNode(p.edge.target_id).meta.tainted_by_assumptions.includes(card.id));
  assert.ok(p.filtered_artifact.pinned_note);
  assert.equal(p.filtered_artifact.changed_files, undefined);
  const { markdown } = await (await fetch(url + 'export/report?workflow_id=' + workflow_id, { headers: { cookie } })).json();
  assert.match(markdown, /平行宇宙竞速结果.*胜出.*淘汰.*csv-stringify.*预算与证伪决策/s);
  for (const kind of ['budget', 'arena', 'interrupt']) assert.ok(markdown.includes('[' + kind + ' ·'));
  assert.equal(sync.mock.callCount() + spawn.mock.callCount(), 0);
});

test('1.4 Batch 3: arena selects only its members and batches latest run evidence', async (t) => {
  const { bus } = batch2App(t);
  const { getArenaScorecard } = await import('../src/arena.mjs');
  const members = ['one', 'one', 'two'].map((arena_id, i) => {
    const { id: node_id } = bus.createNode({ meta: { arena_id }, archived: i === 1 });
    const { run_id } = bus.createRun({ node_id });
    for (const added_lines of [99, i + 1]) {
      bus.saveArtifact({ node_id, run_id, assertions: { complexity: { added_lines } }, created_at: '2026-01-01' });
    }
    return node_id;
  });
  assert.deepEqual(bus.listNodesByArena('one').map((n) => n.id), members.slice(0, 2));
  for (const name of ['listNodes', 'getRun', 'getArtifact', 'getArtifactByRunId']) {
    t.mock.method(bus, name, () => assert.fail(name));
  }
  const scores = getArenaScorecard(bus, 'one');
  assert.deepEqual(scores.map((s) => s.node_id), members.slice(0, 2));
  assert.deepEqual(scores.map((s) => s.added_lines), [1, 2]);
  assert.throws(() => getArenaScorecard(bus, 'absent'), { statusCode: 404 });
});

test('1.4 Batch 3: original module exports retain function identity', async () => {
  assert.equal((await import('../src/executor.mjs')).computeGitComplexity, (await import('../src/complexity.mjs')).computeGitComplexity);
  assert.equal((await import('../src/autopilot.mjs')).getArenaScorecard, (await import('../src/arena.mjs')).getArenaScorecard);
});

test('1.4.1: shutdown drains active SSE on default and named boards once', async (t) => {
  const app = batch2App(t);
  app.pool.createBoard({ id: 'second', name: '第二画布' });
  const url = await listenApi(app.server);
  const streams = await Promise.all(['events', 'events?board=second'].map((path) => fetch(url + path)));
  for (const res of streams) assert.match(res.headers.get('content-type'), /event-stream/);
  const start = Date.now();
  const closing = app.close();
  assert.equal(app.close(), closing);
  const timeout = setTimeout(() => app.server.closeAllConnections(), 2000);
  try {
    await closing;
    assert.ok(Date.now() - start < 2000);
    for (const res of streams) assert.match(await res.text(), /hello/);
  } finally { clearTimeout(timeout); }
});

test('1.4.1: arena requires explicit taint override and resolves only matching interrupts', async (t) => {
  const repo = initTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const { bus, server } = batch2App(t, { defaultCwd: repo });
  const api = await batch1Api(server);
  const { arena_id, initial_runs } = await api('arena', 'POST', {
    goal: '风险确认', clis: ['shell', 'shell'], command: 'echo ok > winner.txt',
  });
  const [winner] = await Promise.all(initial_runs.map((r) => waitForRunTerminalStatus(bus, r.run_id)));
  const { node_id, run_id } = winner;
  bus.createAssumption({ statement: '待复核', dependent_node_ids: [node_id], status: 'refuted' });
  const other = bus.createDecision({ node_id, run_id, kind: 'interrupt', detail: '其他问题' });
  const path = 'arena/' + arena_id + '/select';
  const select = (ignore_taint, code) => api(path, 'POST', { winner_node_id: node_id, ignore_taint }, code);
  assert.match((await select('true', 409)).error, /受证伪假设污染/);
  const blocked = bus.listDecisions('pending').find((d) => d.run_id === run_id && d.detail.includes('· 受证伪假设污染'));
  assert.ok(blocked);
  await select(true, 200);
  assert.equal(bus.getRun(run_id).status, 'Settled');
  assert.ok(bus.listDecisions('pending').some((d) => d.id === other.id));
  assert.equal(bus.listDecisions('superseded').find((d) => d.id === blocked.id)?.reason, '人工确认风险并合入');
});

test('1.4.1: HTTP model output enforces bytes, handles provider errors and flushes SSE tail', async (t) => {
  const { executor, bus } = batch2App(t);
  let response;
  const mock = http.createServer((req, res) => {
    req.resume();
    res.writeHead(response.status, { 'Content-Type': response.type });
    res.end(response.body);
  });
  const api_url = await listenApi(mock);
  t.after(() => mock.close());
  process.env.AEC_TEST_141 = 'local';
  t.after(() => { delete process.env.AEC_TEST_141; });
  fs.writeFileSync(path.join(executor.providerDir, 'cli-providers.json'), JSON.stringify({ providers: [
    { id: 'fixture', label: 'Fixture', type: 'http_api', model: 'fixture', api_url, api_key_env: 'AEC_TEST_141' },
  ] }), 'utf8');
  const run = async (body, type = 'application/json', status = 200) => {
    response = { body, type, status };
    const node = bus.createNode({ cli_type: 'fixture', prompt: 'test', isolate_worktree: false });
    return waitForRunTerminalStatus(bus, executor.startNodeRun(node.id).run_id);
  };
  const sse = 'text/event-stream';
  const tail = 'data: {"choices":[{"delta":{"content":"中文"}}]}';
  const large = JSON.stringify({ output_text: '汉'.repeat(700000) });
  for (const [args, error] of [
    [['{"output_text":"   "}'], /empty model output/],
    [['data: [DONE]', sse], /empty model output/],
    [[tail + '\ndata: {"error":{"message":"quota"}}', sse], /quota/],
    [[large], /2097152 bytes/], [[large, sse], /2097152 bytes/], [[large, 'text/plain', 500], /2097152 bytes/],
  ]) {
    const result = await run(...args);
    assert.equal(result.status, 'Failed');
    assert.equal(result.exit_code, 1);
    assert.match(result.error_message, error);
  }
  const success = await run(tail, sse);
  assert.equal(success.exit_code, 0);
  assert.match(bus.getArtifactByRunId(success.run_id).summary, /中文/);
});

test('1.4.1: JSON byte limit, security headers and write origins', async (t) => {
  const url = await listenApi(batch2App(t).server);
  for (const path of ['health', '../', '../app.js', '../styles.css']) {
    const res = await fetch(url + path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    await res.text();
  }
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    const res = await fetch(url + 'nodes', { method, headers: { Origin: 'https://foreign.example' } });
    assert.equal(res.status, 403);
  }
  const res = await fetch(url + 'nodes', { method: 'POST', headers: { Origin: new URL(url).origin },
    body: JSON.stringify({ prompt: '中'.repeat(700000) }) });
  assert.equal(res.status, 413);
});

test('1.4.1: login resets failures on success then throttles after ten failures', async (t) => {
  const url = await listenApi(batch2App(t, { authToken: 'valid' }).server);
  const login = async (token) => (await fetch(url + 'auth/login', { method: 'POST', body: JSON.stringify({ token }) })).status;
  assert.equal(await login('bad'), 401);
  assert.equal(await login('valid'), 200);
  for (let i = 0; i < 10; i++) assert.equal(await login('bad'), 401);
  assert.equal(await login('bad'), 429);
});

test('Verify gate skips host default npm test and unchanged analysis nodes', async (t) => {
  const repo = initTempGitRepo();
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }), 'utf8');
  const availableClis = { codex: { id: 'codex', available: true, priority: 90 } };

  const docPlan = planGoalTopology({ goal: '梳理需求文档并分析架构方案', cwd: repo, availableClis });
  assert.equal(docPlan.verify_cmd, '');
  assert.equal(docPlan.verify_skipped_reason, 'non_code_goal');

  for (const goal of ['整理接口文档', '仅分析登录接口，不要修复', '分析 bug 原因']) {
    const p = planGoalTopology({ goal, cwd: repo, availableClis });
    assert.equal(p.verify_cmd, '', goal);
    assert.equal(p.verify_skipped_reason, 'non_code_goal', goal);
  }

  const explicitDocPlan = planGoalTopology({ goal: '梳理需求文档', cwd: repo, availableClis, verifyCmd: 'echo semantic-ok' });
  assert.equal(explicitDocPlan.verify_cmd, 'echo semantic-ok');
  assert.equal(explicitDocPlan.nodes[0].meta.verify_inferred, undefined);

  const codePlan = planGoalTopology({ goal: '修复登录接口 bug', cwd: repo, availableClis });
  assert.equal(codePlan.verify_cmd, 'npm test');
  assert.equal(codePlan.nodes[0].meta.verify_inferred, true);

  for (const goal of ['新增 Dockerfile', '调整 planner.mjs 的路径判断', '实现只读模式', '分析并删除冗余代码']) {
    const p = planGoalTopology({ goal, cwd: repo, availableClis });
    assert.equal(p.verify_cmd, 'npm test', goal);
  }

  const hostRoot = path.resolve(process.cwd());
  const hostPlan = planGoalTopology({ goal: '修复登录接口 bug', cwd: hostRoot, availableClis });
  assert.equal(hostPlan.verify_cmd, '');
  assert.equal(hostPlan.verify_skipped_reason, 'host_repo_default');

  const { executor, bus } = batch2App(t);
  // Inferred verify_cmd on isolated read-only node with provable zero changes -> skipped
  const analysisNode = bus.createNode({
    title: 'Pure Analysis',
    cli_type: 'shell',
    cwd: repo,
    command: IS_WIN ? 'Write-Output "analysis done"' : 'echo "analysis done"',
    verify_cmd: 'exit 1',
    isolate_worktree: true,
    meta: { role: 'analysis', verify_inferred: true },
  });
  const doneRun = await waitForRunTerminalStatus(bus, executor.startNodeRun(analysisNode.id).run_id);
  assert.equal(doneRun.status, RUN_STATUS.SETTLED);
  const art = bus.getArtifactByRunId(doneRun.run_id);
  assert.equal(art.assertions.verify_gate, 'skipped: no code changes');
  assert.equal(art.verified, false);

  // Explicit verify_cmd on analysis node MUST still run even with zero code changes
  const explicitNode = bus.createNode({
    title: 'Explicit Semantic Check',
    cli_type: 'shell',
    cwd: repo,
    command: IS_WIN ? 'Write-Output "analysis done"' : 'echo "analysis done"',
    verify_cmd: 'exit 1',
    isolate_worktree: true,
    meta: { role: 'analysis' },
  });
  const explicitRun = await waitForRunTerminalStatus(bus, executor.startNodeRun(explicitNode.id).run_id);
  assert.equal(explicitRun.status, RUN_STATUS.FAILED);

  // Non-isolated analysis node cannot prove zero changes -> MUST NOT skip verify_cmd
  const nonIsoNode = bus.createNode({
    title: 'Non-Isolated Analysis',
    cli_type: 'shell',
    cwd: repo,
    command: IS_WIN ? 'Write-Output "analysis done"' : 'echo "analysis done"',
    verify_cmd: 'exit 1',
    isolate_worktree: false,
    meta: { role: 'analysis', verify_inferred: true },
  });
  const nonIsoRun = await waitForRunTerminalStatus(bus, executor.startNodeRun(nonIsoNode.id).run_id);
  assert.equal(nonIsoRun.status, RUN_STATUS.FAILED);

  // Self-committed analysis node has HEAD !== baseSha -> MUST run verify_cmd
  const selfCommitNode = bus.createNode({
    title: 'Self-Commit Analysis',
    cli_type: 'shell',
    cwd: repo,
    command: IS_WIN
      ? 'Set-Content -Path note.txt -Value "changed"; git add note.txt; git -c user.name=t -c user.email=t@t commit -m "c"'
      : 'echo changed > note.txt && git add note.txt && git -c user.name=t -c user.email=t@t commit -m c',
    verify_cmd: 'exit 1',
    isolate_worktree: true,
    meta: { role: 'analysis', verify_inferred: true },
  });
  const selfCommitRun = await waitForRunTerminalStatus(bus, executor.startNodeRun(selfCommitNode.id).run_id);
  assert.equal(selfCommitRun.status, RUN_STATUS.FAILED);

  const workerNode = bus.createNode({
    title: 'Regular Worker',
    cli_type: 'shell',
    cwd: repo,
    command: IS_WIN ? 'Write-Output "worker done"' : 'echo "worker done"',
    verify_cmd: 'exit 1',
    isolate_worktree: false,
    meta: { role: 'worker' },
  });
  const workerRun = await waitForRunTerminalStatus(bus, executor.startNodeRun(workerNode.id).run_id);
  assert.equal(workerRun.status, RUN_STATUS.FAILED);
  fs.rmSync(repo, { recursive: true, force: true });
});
