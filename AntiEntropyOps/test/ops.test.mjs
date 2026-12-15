import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeops-test-'));
process.env.AEOPS_DATA_DIR = tmpDir;
process.env.AEOPS_VERIFY_WINDOW_MS = '50';

const { StateBusG } = await import('../src/bus.mjs');
const { ServiceSupervisor } = await import('../src/supervisor.mjs');
const { RsiEngine } = await import('../src/rsi.mjs');
const { createOpsApp } = await import('../src/server.mjs');

function makeStubSupervisor(bus) {
  const restarts = [];
  return {
    restarts,
    async restartService(id, reason) {
      restarts.push({ id, reason });
      bus.state.runtime[id].status = 'running';
    },
    async stopService(id) { bus.state.runtime[id].status = 'stopped'; },
    startService(id) { bus.state.runtime[id].status = 'running'; },
    async runHealthChecks() {},
    getDetectedLanIp() { return '192.168.50.180'; },
  };
}

test('总线 G：原子落盘、.bak 备份与定长日志环防膨胀', () => {
  const p = path.join(tmpDir, 'bus1.json');
  const bus = new StateBusG(p);
  for (let i = 0; i < 120; i++) bus.appendLog('ptdeck', `log-line-${i}`);
  bus.save();
  bus.save(); // 第二次保存生成 .bak

  assert.equal(bus.state.runtime.ptdeck.logs.length, 80);
  assert.ok(fs.existsSync(p));
  assert.ok(fs.existsSync(`${p}.bak`));
});

test('分级 RSI L1：自动提案 -> 自动放行 -> 验证稳定固化(🟢)并沉淀至 G-4', async () => {
  const bus = new StateBusG(path.join(tmpDir, 'bus2.json'));
  const sup = makeStubSupervisor(bus);
  const rsi = new RsiEngine(bus, sup);

  // 制造 ptdeck 连续 4 次探活超时
  bus.state.runtime.ptdeck.status = 'running';
  for (let i = 0; i < 4; i++) {
    bus.recordHealth('ptdeck', { ok: false, ms: 4050, error: 'timeout' });
  }

  await rsi.runCycle();
  const prop = bus.state.proposals[0];
  assert.equal(prop.level, 'L1');
  assert.equal(prop.stage, 'verifying');
  assert.equal(bus.state.services.ptdeck.knobs.healthTimeoutMs, 6000);
  assert.equal(sup.restarts.length, 1);

  // 模拟验证期内健康恢复
  await new Promise((r) => setTimeout(r, 70));
  bus.recordHealth('ptdeck', { ok: true, ms: 45 });
  bus.recordHealth('ptdeck', { ok: true, ms: 38 });

  await rsi.runCycle();
  assert.equal(prop.stage, 'solidified');
  assert.equal(bus.state.cognition.provenPlaybooks.length, 1);
  assert.ok(bus.state.cognition.summary.includes('固化 1'));
});

test('分级 RSI L1 回滚：验证期恶化自动恢复 prevKnobs 快照(🔴)', async () => {
  const bus = new StateBusG(path.join(tmpDir, 'bus3.json'));
  const sup = makeStubSupervisor(bus);
  const rsi = new RsiEngine(bus, sup);

  bus.state.services.aienvcheck.knobs.healthTimeoutMs = 4000;
  for (let i = 0; i < 4; i++) bus.recordHealth('aienvcheck', { ok: false, ms: 4100, error: 'timeout' });

  await rsi.runCycle();
  const prop = bus.state.proposals[0];
  assert.equal(bus.state.services.aienvcheck.knobs.healthTimeoutMs, 6000);

  // 模拟验证期内仍触发熔断
  await new Promise((r) => setTimeout(r, 70));
  bus.state.runtime.aienvcheck.status = 'circuit_open';

  await rsi.runCycle();
  assert.equal(prop.stage, 'rolled_back');
  assert.equal(bus.state.services.aienvcheck.knobs.healthTimeoutMs, 4000);
});

test('分级 RSI L2 + 阶段二 AI 参谋：熔断自动触发只读 AI 归因并强制人工裁决，No 驳回写入 G-4 免打扰', async () => {
  const bus = new StateBusG(path.join(tmpDir, 'bus4.json'));
  const sup = makeStubSupervisor(bus);
  let aiCalls = 0;
  const mockAdvisor = async ({ svc }) => {
    aiCalls += 1;
    return {
      advisor: 'codex (mock)',
      elapsedSec: 0.1,
      title: `${svc.name} 中继断连根因`,
      rootCause: 'ESP32 目标设备离线导致桥接反复重连',
      patchPlan: '检查 192.168.50.176 供电或开启离线退避开关',
      verifySteps: '恢复供电后确认 10 分钟内无重启',
    };
  };
  const rsi = new RsiEngine(bus, sup, { advisorFn: mockAdvisor });

  bus.state.runtime.espbridge.status = 'circuit_open';
  await rsi.runCycle();

  const prop = bus.state.proposals[0];
  assert.equal(aiCalls, 1);
  assert.equal(prop.level, 'L2');
  assert.equal(prop.stage, 'proposed'); // 未经人工批准绝不自动执行
  assert.equal(prop.aiReport.advisor, 'codex (mock)');
  assert.equal(sup.restarts.length, 0);

  await rsi.decideProposal(prop.id, { decision: 'No', reason: 'ESP32 已断电维护中' });
  assert.equal(prop.stage, 'rejected');
  assert.equal(bus.state.cognition.dismissedPatterns.length, 1);

  // 再次执行诊断，因已记入免打扰常识且处于冷却期，不再重复调用 AI 或生成相同提案
  await rsi.runCycle();
  assert.equal(aiCalls, 1);
  assert.equal(bus.state.proposals.length, 1);
});

test('HTTP 控制面接口联调：/api/health、/api/state、手动 AI 诊断与审批接口', async () => {
  const bus = new StateBusG(path.join(tmpDir, 'bus5.json'));
  const sup = makeStubSupervisor(bus);
  const mockAdvisor = async ({ svc }) => ({
    advisor: 'codex (mock)',
    elapsedSec: 0.1,
    title: `${svc.name} 预防性巡检建议`,
    rootCause: '当前运行稳定',
    patchPlan: '建议定期检查磁盘空间',
    verifySteps: '确认单测通过',
  });
  const rsi = new RsiEngine(bus, sup, { advisorFn: mockAdvisor });
  const { server } = createOpsApp({ bus, supervisor: sup, rsi });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const html = await fetch(`${base}/`).then((r) => r.text());
    assert.ok(html.includes('AI 深度诊断'));

    const diagRes = await fetch(`${base}/api/services/ptdeck/diagnose`, { method: 'POST' }).then((r) => r.json());
    assert.equal(diagRes.ok, true);
    assert.equal(diagRes.proposal.level, 'L2');
    assert.equal(diagRes.proposal.aiReport.advisor, 'codex (mock)');

    const decRes = await fetch(`${base}/api/proposals/${diagRes.proposal.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'Yes', reason: '恢复服务' }),
    }).then((r) => r.json());
    assert.equal(decRes.ok, true);
    assert.equal(decRes.proposal.stage, 'verifying');
  } finally {
    server.close();
  }
});

test('MCP stdio 探活：真实握手校验 mcp-multi-llm 与 mcp-codex 工具列表', async () => {
  const bus = new StateBusG(path.join(tmpDir, 'bus6.json'));
  const sup = new ServiceSupervisor(bus);
  await sup.probeSingleMcp('mcp-multi-llm');
  await sup.probeSingleMcp('mcp-codex');

  const rtMulti = bus.state.runtime['mcp-multi-llm'];
  const rtCodex = bus.state.runtime['mcp-codex'];
  assert.equal(rtMulti.status, 'standby');
  assert.equal(rtMulti.lastHealthOk, true);
  assert.ok(rtMulti.tools.includes('council_review'));

  assert.equal(rtCodex.status, 'standby');
  assert.equal(rtCodex.lastHealthOk, true);
  assert.ok(rtCodex.tools.includes('codex_exec'));
});

test('生命周期追踪与重启竞态修复：restart 不被旧进程 exit 覆盖 pid', async () => {
  const bus = new StateBusG(path.join(tmpDir, 'bus7.json'));
  bus.state.services.sleeper = {
    id: 'sleeper',
    name: 'Test Sleeper',
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{}, 1000)'],
    cwd: process.cwd(),
    healthUrl: '',
    knobs: { enabled: true, healthIntervalMs: 60000, healthTimeoutMs: 4000, restartBackoffMs: 3000, maxRestartsPer10m: 5 },
  };
  bus._ensureRuntimeSlots();

  const sup = new ServiceSupervisor(bus);
  try {
    sup.startService('sleeper', 'boot');
    const firstPid = bus.state.runtime.sleeper.pid;
    assert.ok(firstPid > 0);

    await sup.restartService('sleeper', 'proposal:test');
    await new Promise((r) => setTimeout(r, 250));

    const rt = bus.state.runtime.sleeper;
    assert.equal(rt.status, 'running');
    assert.ok(rt.pid > 0 && rt.pid !== firstPid, 'restart 后必须保留新进程 PID 不被旧进程覆盖');
    assert.equal(rt.totalRestarts, 0, '人工/提案正常重启不应误触发异常自愈计数');
    assert.ok(rt.lifecycle.some((e) => e.type === 'start' && e.source === 'proposal:test'));
    assert.ok(rt.lifecycle.some((e) => e.type === 'stop' && e.source === 'restart:proposal:test'));
  } finally {
    await sup.stopService('sleeper', 'test-cleanup');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
