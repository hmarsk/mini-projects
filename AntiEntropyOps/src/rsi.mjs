// 【外循环 · 分级受控 RSI 四大零耦合模块】
// M1 旁路诊断参谋 | M2 分级人在环路网关 | M3 去噪验证器 | M4 定长自认知底座
// 100% 经由唯一星型总线 G (StateBusG) 异步读写，模块间零直接依赖
import crypto from 'node:crypto';
import { detectPhysicalLanIp } from './bus.mjs';
import { runCodexAdvisor } from './advisor.mjs';

const VERIFY_WINDOW_MS = Number(process.env.AEOPS_VERIFY_WINDOW_MS || 10 * 60 * 1000);
const AI_COOLDOWN_MS = Number(process.env.AEOPS_AI_COOLDOWN_MS || 30 * 60 * 1000);

function calcWindowStats(metrics = []) {
  if (!metrics.length) return { count: 0, failRate: 0, avgMs: 0 };
  const fails = metrics.filter((m) => !m.ok).length;
  const avgMs = Math.round(metrics.reduce((s, m) => s + (m.ms || 0), 0) / metrics.length);
  return { count: metrics.length, failRate: Number((fails / metrics.length).toFixed(3)), avgMs };
}

export class RsiEngine {
  constructor(bus, supervisor, { advisorFn = runCodexAdvisor } = {}) {
    this.bus = bus;
    this.supervisor = supervisor;
    this.advisorFn = advisorFn;
    this.lastAiAt = new Map(); // serviceId -> timestamp (30m cooldown anti-burn guard)
    this.timer = null;
    this.intervalMs = 15 * 60 * 1000;
    this.nextCycleAt = 0;
    this.verifyWindowMs = VERIFY_WINDOW_MS;
  }

  start(intervalMs = 60000) {
    if (this.timer) return;
    this.intervalMs = intervalMs;
    this.nextCycleAt = Date.now() + intervalMs;
    this.timer = setInterval(() => {
      this.nextCycleAt = Date.now() + this.intervalMs;
      this.runCycle().catch(() => {});
    }, intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // 执行一轮外循环：M1 提案 -> M2 分级网关 -> M3 去噪验真 -> M4 定长蒸馏
  async runCycle() {
    await this.runModule1Advisor();
    await this.runModule2AutoGateway();
    await this.runModule3Verifier();
    this.runModule4Distiller();
    return this.bus.getSnapshot();
  }

  // 阶段二：调用只读 AI 参谋（Codex）对指定服务做根因与修复方案分析，生成 L2 提案写入 G-1
  async diagnoseWithAi(serviceId, { reason = 'manual-ui', force = false } = {}) {
    const svc = this.bus.state.services[serviceId];
    const rt = this.bus.state.runtime[serviceId];
    if (!svc || !rt) throw new Error(`Unknown service: ${serviceId}`);

    const now = Date.now();
    const last = this.lastAiAt.get(serviceId) || 0;
    if (!force && now - last < AI_COOLDOWN_MS) {
      return null;
    }

    this.lastAiAt.set(serviceId, now);
    this.bus.appendLog(serviceId, `Stage-2 AI Advisor (Codex) diagnosing (${reason})...`);
    this.bus.save();

    const report = await this.advisorFn({
      svc,
      rt,
      cognition: this.bus.state.cognition,
      reason,
    });

    const patternKey = force ? `${serviceId}:ai_manual:${now}` : `${serviceId}:circuit_or_high_fail`;
    const proposal = this.bus.addProposal({
      id: `prop-${crypto.randomBytes(4).toString('hex')}`,
      serviceId,
      level: 'L2',
      patternKey,
      title: `[AI] ${report.title}`,
      diagnosis: report.rootCause,
      knobPatch: { restartBackoffMs: Math.min(15000, Number(svc.knobs?.restartBackoffMs || 3000) + 2000) },
      expected: report.verifySteps,
      aiReport: report,
      stage: 'proposed',
      createdAt: Date.now(),
    });
    this.bus.appendLog(serviceId, `Stage-2 AI Advisor produced L2 proposal ${proposal.id} (${report.elapsedSec}s)`);
    this.bus.save();
    return proposal;
  }

  // ===== 模块一：旁路诊断参谋（挖掘漂移/超时/熔断，生成限流提案写入 G-1） =====
  async runModule1Advisor() {
    const dismissedKeys = new Set((this.bus.state.cognition.dismissedPatterns || []).map((d) => d.patternKey));
    const currentLanIp = detectPhysicalLanIp();

    for (const [id, svc] of Object.entries(this.bus.state.services)) {
      if (svc.knobs?.enabled === false) continue;
      // 互斥锁：该服务已有待审或验证中的提案时，不重复发起提案
      if (this.bus.getActiveProposalFor(id)) continue;

      const rt = this.bus.state.runtime[id];
      if (!rt) continue;
      const stats = calcWindowStats(rt.metrics);

      // 场景 1 (L1 自动级)：DHCP 变更导致 cloudflared 绑定物理网卡漂移
      if (
        id === 'ptdeck-tunnel' &&
        svc.knobs?.autoBindPhysicalIp &&
        currentLanIp &&
        svc.knobs.edgeBindAddress !== currentLanIp
      ) {
        const patternKey = `${id}:ip_drift:${currentLanIp}`;
        if (!dismissedKeys.has(patternKey)) {
          this.bus.addProposal({
            id: `prop-${crypto.randomBytes(4).toString('hex')}`,
            serviceId: id,
            level: 'L1', // L1 开关参数级：可自动生效并验真/回滚
            patternKey,
            title: `检测到物理网卡 IP 漂移 (${svc.knobs.edgeBindAddress} → ${currentLanIp})`,
            diagnosis: '当前物理 WLAN IP 已变化，继续绑定旧 IP 将导致 Cloudflare 隧道无法绕过 v2rayN TUN。',
            knobPatch: { edgeBindAddress: currentLanIp },
            expected: '切换至新物理 IP 并重启隧道后，/ready 探活恢复 200 OK',
            stage: 'proposed',
            createdAt: Date.now(),
          });
          continue;
        }
      }

      // 场景 2 (L1 自动级)：健康探测频繁超时但进程存活 -> 适度放宽 healthTimeoutMs
      const recentTimeoutLogs = (rt.metrics || []).slice(-6).filter((m) => !m.ok && m.ms >= (svc.knobs?.healthTimeoutMs || 4000) - 200);
      if (recentTimeoutLogs.length >= 3 && (svc.knobs?.healthTimeoutMs || 4000) < 10000) {
        const nextTimeout = Math.min(10000, Number(svc.knobs.healthTimeoutMs || 4000) + 2000);
        const patternKey = `${id}:timeout_tune:${nextTimeout}`;
        if (!dismissedKeys.has(patternKey)) {
          this.bus.addProposal({
            id: `prop-${crypto.randomBytes(4).toString('hex')}`,
            serviceId: id,
            level: 'L1',
            patternKey,
            title: `${svc.name} 健康探活连续超时，放宽超时阈值至 ${nextTimeout}ms`,
            diagnosis: `最近 6 次探活出现 ${recentTimeoutLogs.length} 次临界超时，疑似瞬时负载抖动误杀。`,
            knobPatch: { healthTimeoutMs: nextTimeout },
            expected: `将 healthTimeoutMs 调整至 ${nextTimeout}ms，降低假阳性误重启率`,
            stage: 'proposed',
            createdAt: Date.now(),
          });
          continue;
        }
      }

      // 场景 3 (L2 人工审批级)：服务进入熔断态或持续高失败率 -> 优先拉起阶段二 AI 参谋只读归因（带 30m 冷却与优雅降级）
      if (rt.status === 'circuit_open' || (stats.count >= 6 && stats.failRate >= 0.5)) {
        const patternKey = `${id}:circuit_or_high_fail`;
        if (!dismissedKeys.has(patternKey)) {
          let aiProp = null;
          try {
            aiProp = await this.diagnoseWithAi(id, {
              reason: `auto-anomaly(status=${rt.status}, failRate=${Math.round(stats.failRate * 100)}%)`,
              force: false,
            });
          } catch (err) {
            this.bus.appendLog(id, `AI Advisor fallback to rule-based L2: ${err?.message || err}`);
          }
          if (!aiProp) {
            this.bus.addProposal({
              id: `prop-${crypto.randomBytes(4).toString('hex')}`,
              serviceId: id,
              level: 'L2',
              patternKey,
              title: `${svc.name} 异常高故障率/熔断，申请人工确认排查或重置恢复`,
              diagnosis: `状态=${rt.status}，近窗失败率=${Math.round(stats.failRate * 100)}%，最近报错：${rt.lastError || '未知'}`,
              knobPatch: { restartBackoffMs: Math.min(15000, Number(svc.knobs?.restartBackoffMs || 3000) + 2000) },
              expected: '经人工批准后重置熔断并拉大退避间隔；若为代码 Bug 请结合日志修复源码',
              stage: 'proposed',
              createdAt: Date.now(),
            });
          }
        }
      }
    }
  }

  // ===== 模块二：分级人在环路网关（L1 自动实施；L2 必须等待人工 Yes/No 裁决） =====
  async runModule2AutoGateway() {
    for (const p of this.bus.state.proposals) {
      if (p.stage === 'proposed' && p.level === 'L1') {
        await this.applyProposal(p.id, { decision: 'Yes', actor: 'auto-L1-gateway', reason: 'L1 开关参数级安全调优自动放行' });
      }
    }
  }

  async decideProposal(proposalId, { decision, reason = '' }) {
    const p = this.bus.state.proposals.find((x) => x.id === proposalId);
    if (!p) throw new Error(`Proposal not found: ${proposalId}`);
    if (p.stage !== 'proposed') throw new Error(`Proposal ${proposalId} is already in stage ${p.stage}`);

    if (decision === 'No') {
      p.stage = 'rejected';
      p.decision = { decision: 'No', actor: 'human', reason: reason || '人工驳回', at: Date.now() };
      // 写入 G-4 免打扰规则，避免重复提出相同无效提案
      this.bus.state.cognition.dismissedPatterns.push({
        patternKey: p.patternKey,
        serviceId: p.serviceId,
        reason: p.decision.reason,
        at: Date.now(),
      });
      this.bus.save();
      return p;
    }

    return this.applyProposal(proposalId, { decision: 'Yes', actor: 'human', reason: reason || '人工审批通过' });
  }

  async applyProposal(proposalId, { decision, actor, reason }) {
    const p = this.bus.state.proposals.find((x) => x.id === proposalId);
    if (!p) throw new Error(`Proposal not found: ${proposalId}`);
    const svc = this.bus.state.services[p.serviceId];
    const rt = this.bus.state.runtime[p.serviceId];
    if (!svc || !rt) throw new Error(`Unknown service: ${p.serviceId}`);

    // 保存变更前快照与基线指标，供 M3 去噪验证与自动回滚使用
    p.prevKnobs = { ...svc.knobs };
    p.baselineStats = calcWindowStats(rt.metrics);
    svc.knobs = { ...svc.knobs, ...(p.knobPatch || {}) };
    p.decision = { decision, actor, reason, at: Date.now() };
    p.appliedAt = Date.now();
    p.stage = 'verifying';
    // 重置该服务的熔断计数以便验证新开关
    rt.restarts = [];
    rt.consecutiveFails = 0;
    this.bus.appendLog(p.serviceId, `Applied ${p.level} proposal ${p.id}: ${JSON.stringify(p.knobPatch)}`);
    this.bus.save();

    await this.supervisor.restartService(p.serviceId, `proposal:${p.id}`);
    return p;
  }

  // ===== 模块三：去噪验证器（对比生效前后窗口，未恶化且健康即固化，恶化自动回滚） =====
  async runModule3Verifier() {
    const now = Date.now();
    for (const p of this.bus.state.proposals) {
      if (p.stage !== 'verifying') continue;
      if (now - (p.appliedAt || 0) < VERIFY_WINDOW_MS) continue;

      const svc = this.bus.state.services[p.serviceId];
      const rt = this.bus.state.runtime[p.serviceId];
      if (!svc || !rt) continue;

      const postMetrics = (rt.metrics || []).filter((m) => m.at >= p.appliedAt);
      const postStats = calcWindowStats(postMetrics);
      const baseFail = p.baselineStats?.failRate ?? 0;

      // 判定准则：服务未熔断且失败率未显著恶化（<= baseFail + 0.15 且 <= 0.34）即 🟢 固化；否则 🔴 自动回滚
      const worsened = rt.status === 'circuit_open' || rt.status === 'stopped' || (postStats.count > 0 && postStats.failRate > Math.max(0.34, baseFail + 0.15));

      if (worsened) {
        svc.knobs = { ...(p.prevKnobs || svc.knobs) };
        p.stage = 'rolled_back';
        p.verification = {
          verdict: 'rolled_back',
          baseline: p.baselineStats,
          post: postStats,
          note: '验证期指标恶化或触发熔断，已自动回滚至变更前开关快照',
          at: now,
        };
        this.bus.appendLog(p.serviceId, `M3 Verifier ROLLED BACK proposal ${p.id}`);
        this.bus.save();
        await this.supervisor.restartService(p.serviceId, `rollback:${p.id}`);
      } else {
        p.stage = 'solidified';
        p.verification = {
          verdict: 'solidified',
          baseline: p.baselineStats,
          post: postStats,
          note: '验证期运行稳定且未恶化，已永久固化新开关并沉淀至 G-4 认知库',
          at: now,
        };
        this.bus.state.cognition.provenPlaybooks.push({
          patternKey: p.patternKey,
          serviceId: p.serviceId,
          title: p.title,
          knobPatch: p.knobPatch,
          solidifiedAt: now,
        });
        this.bus.appendLog(p.serviceId, `M3 Verifier SOLIDIFIED proposal ${p.id}`);
        this.bus.save();
      }
    }
  }

  // ===== 模块四：自认知进化底座（定长蒸馏压缩，去重并保持高密度摘要） =====
  runModule4Distiller() {
    const cog = this.bus.state.cognition;
    // 按 patternKey 去重，严格定长守恒（不无限堆砌历史）
    const dedup = (arr) => {
      const map = new Map();
      for (const item of arr || []) map.set(item.patternKey, item);
      return [...map.values()].slice(-20);
    };
    cog.dismissedPatterns = dedup(cog.dismissedPatterns);
    cog.provenPlaybooks = dedup(cog.provenPlaybooks);

    const total = this.bus.state.proposals.length;
    const solid = this.bus.state.proposals.filter((p) => p.stage === 'solidified').length;
    const rolled = this.bus.state.proposals.filter((p) => p.stage === 'rolled_back').length;
    const rejected = this.bus.state.proposals.filter((p) => p.stage === 'rejected').length;
    const pending = this.bus.state.proposals.filter((p) => p.stage === 'proposed').length;

    cog.summary = `累计外循环提案 ${total} 条（🟢固化 ${solid} / 🔴回滚 ${rolled} / 🚫驳回 ${rejected} / ⏳待审 ${pending}）；沉淀有效先验 ${cog.provenPlaybooks.length} 条，免打扰边界 ${cog.dismissedPatterns.length} 条。`;
    cog.lastDistilledAt = Date.now();
    this.bus.save();
  }
}
