import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import {
  StrategyBusG,
  RUN_STATUS,
  MAX_ARTIFACT_SUMMARY_CHARS,
  MAX_DISTILLED_MEMORY_CHARS,
} from '../src/bus.mjs';
import { RunExecutor } from '../src/executor.mjs';
import { SerialMergeQueue } from '../src/merge-queue.mjs';
import { createApp } from '../src/server.mjs';
import { buildSpawnSpec, loadCliProviders, validateProvidersFile } from '../src/adapters.mjs';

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
    app.bus.setSwitch('lru_terminal_budget', 6, { source: 'manual' });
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
    assert.equal(app.bus.getSwitches().lru_terminal_budget.value, 6);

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
    const snap = await (await fetch(`${baseUrl}/api/snapshot`)).json();
    assert.equal(snap.demo_mode, true);
    assert.equal(snap.nodes.length, 18);
    assert.equal(snap.edges.length, 23);

    // Launch live 18-node 7-stage multi-parallel + multi-serial wave and measure real peak concurrency
    let peakActive = 0;
    const launchRes = await fetch(`${baseUrl}/api/demo/launch-pipeline`, { method: 'POST' });
    assert.equal(launchRes.status, 201);
    const start = Date.now();
    while (Date.now() - start < 25_000) {
      peakActive = Math.max(peakActive, app.executor.active.size);
      const curNodes = app.bus.listNodes();
      if (curNodes.length === 18 && curNodes.every((n) => n.status === RUN_STATUS.SETTLED)) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    const finalNodes = app.bus.listNodes();
    assert.equal(finalNodes.filter((n) => n.status === RUN_STATUS.SETTLED).length, 18);
    assert.ok(peakActive >= 3, `Expected true multi-parallel wave (peakActive=${peakActive} >= 3)`);

    // Verify slot-release rescheduling prevents fan-out starvation when max_concurrent_runs < fan-out width (2 < 4)
    await fetch(`${baseUrl}/api/demo/reset`, { method: 'POST' });
    app.bus.setSwitch('max_concurrent_runs', 2, { source: 'manual', recordHistory: false });
    const launchTight = await fetch(`${baseUrl}/api/demo/launch-pipeline`, { method: 'POST' });
    assert.equal(launchTight.status, 201);
    // Reset sets switch to 6 inside launch-pipeline; lower immediately to 2 before Stage 2 fan-out starts
    app.bus.setSwitch('max_concurrent_runs', 2, { source: 'manual', recordHistory: false });
    let tightPeak = 0;
    const tightStart = Date.now();
    while (Date.now() - tightStart < 30_000) {
      tightPeak = Math.max(tightPeak, app.executor.active.size);
      const curNodes = app.bus.listNodes();
      if (curNodes.length === 18 && curNodes.every((n) => n.status === RUN_STATUS.SETTLED)) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(app.bus.listNodes().filter((n) => n.status === RUN_STATUS.SETTLED).length, 18);
    assert.ok(tightPeak <= 2, `Must respect max_concurrent_runs=2 without starving fan-out (peak=${tightPeak})`);

    // Ensure simulate-rsi rolls back properly when switch bumped from 6 -> 10
    const sim = await (await fetch(`${baseUrl}/api/demo/simulate-rsi`, { method: 'POST' })).json();
    assert.equal(sim.ok, true);

    const rst = await (await fetch(`${baseUrl}/api/demo/reset`, { method: 'POST' })).json();
    assert.equal(rst.ok, true);
    const afterSnap = await (await fetch(`${baseUrl}/api/snapshot`)).json();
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

test('v1.1.0: persistent boards, blueprints, ownership, report, timeout and webhooks', async () => {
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
