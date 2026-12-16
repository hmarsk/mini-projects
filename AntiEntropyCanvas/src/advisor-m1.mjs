/**
 * Outer-Loop Module 1 (M1): Sidecar Strategy Advisor.
 * Zero direct coupling to executor or M4 — reads only StrategyBusG mature window
 * and submits rate-limited, evidence-backed proposals to G-1.
 */
export class SidecarAdvisorM1 {
  constructor({ bus, maxProposalsPerCycle = 3, staleRuleAgeDays = 30 } = {}) {
    this.bus = bus;
    this.maxProposalsPerCycle = maxProposalsPerCycle;
    this.staleRuleAgeDays = staleRuleAgeDays;
  }

  analyze({ windowRuns = 50, staleRuleAgeDays = this.staleRuleAgeDays } = {}) {
    const telemetry = this.bus.getMatureTelemetry({ windowRuns });
    const switches = this.bus.getSwitches();
    const rules = this.bus.listMemoryRules({ activeOnly: true });

    const candidates = [];

    // 1. High merge-conflict rate -> propose stepping down concurrency knob
    const maxConcurrent = Number(switches.max_concurrent_runs?.value ?? 3);
    if (telemetry.total_mature >= 3 && telemetry.conflict_rate >= 0.25 && maxConcurrent > 1) {
      const nextVal = Math.max(1, maxConcurrent - 1);
      candidates.push({
        fingerprint: `switch:max_concurrent_runs:${nextVal}`,
        kind: 'switch_tuning',
        title: `下调并发上限 (${maxConcurrent} -> ${nextVal}) 以抑制合入冲突`,
        rationale: `成熟窗内共 ${telemetry.total_mature} 次已验真运行，合入冲突率达 ${Math.round(
          telemetry.conflict_rate * 100
        )}%（${telemetry.conflict} 次）。反事实预估：降低并发写域重叠可显著减少冲突返工。`,
        switch_key: 'max_concurrent_runs',
        proposed_value: nextVal,
        evidence: {
          total_mature: telemetry.total_mature,
          conflict: telemetry.conflict,
          conflict_rate: telemetry.conflict_rate,
          current_value: maxConcurrent,
        },
      });
    }

    // 2. Worktree isolation turned off while experiencing failures/conflicts
    const enforceWt = Boolean(switches.enforce_worktree_isolation?.value ?? true);
    if (!enforceWt && telemetry.failed + telemetry.conflict >= 2) {
      candidates.push({
        fingerprint: 'switch:enforce_worktree_isolation:true',
        kind: 'switch_tuning',
        title: '开启全局 Git Worktree 强制隔离',
        rationale: `当前全局隔离关闭，成熟窗已出现 ${telemetry.failed + telemetry.conflict} 次失败/冲突。建议恢复 Worktree 隔离防止多 CLI 写污染。`,
        switch_key: 'enforce_worktree_isolation',
        proposed_value: true,
        evidence: {
          failed: telemetry.failed,
          conflict: telemetry.conflict,
          current_value: false,
        },
      });
    }

    // 3. High-contrast error vs. top-performer CLI routing attribution
    const cliStats = Object.entries(telemetry.by_cli).filter(([, s]) => s.total >= 2);
    if (cliStats.length >= 2) {
      cliStats.sort((a, b) => b[1].settled_rate - a[1].settled_rate);
      const [bestCli, bestStat] = cliStats[0];
      const [worstCli, worstStat] = cliStats[cliStats.length - 1];
      if (bestStat.settled_rate >= 0.8 && worstStat.settled_rate <= 0.4) {
        candidates.push({
          fingerprint: `routing:${worstCli}->${bestCli}`,
          kind: 'cli_routing',
          title: `高反差错题归因：优先将高风险节点路由至 ${bestCli.toUpperCase()}`,
          rationale: `成熟窗对比显示 ${bestCli.toUpperCase()} 一次验真通过率 ${Math.round(
            bestStat.settled_rate * 100
          )}%（${bestStat.settled}/${bestStat.total}），而 ${worstCli.toUpperCase()} 仅为 ${Math.round(
            worstStat.settled_rate * 100
          )}%（${worstStat.settled}/${worstStat.total}）。建议拆分或改派关键节点。`,
          evidence: { best: { cli: bestCli, ...bestStat }, worst: { cli: worstCli, ...worstStat } },
        });
      }
    }

    // 4. MDL Complexity Conservation: prune stale zero-hit rules
    const staleCutoffMs = Date.now() - staleRuleAgeDays * 24 * 3600 * 1000;
    for (const rule of rules) {
      if (rule.tier === 'pinned') continue; // Never auto-propose pruning pinned hard constraints unless explicit
      const createdMs = Date.parse(rule.created_at || '');
      if (rule.hit_count === 0 && Number.isFinite(createdMs) && createdMs <= staleCutoffMs) {
        candidates.push({
          fingerprint: `prune:rule:${rule.id}`,
          kind: 'rule_pruning',
          title: `MDL 瘦身：停用长期零命中的 Distilled 规则 (${rule.id})`,
          rationale: `规则“${rule.rule_text.slice(0, 60)}”已超过 ${staleRuleAgeDays} 天且上游零命中，建议置 0 瘦身以保持 G-4 认知密度。`,
          evidence: { rule_id: rule.id, hit_count: rule.hit_count, created_at: rule.created_at },
        });
      }
    }

    const submitted = [];
    const skipped = [];

    for (const item of candidates) {
      if (submitted.length >= this.maxProposalsPerCycle) break;
      const res = this.bus.createProposal(item);
      if (res.created) {
        submitted.push(res.proposal);
      } else {
        skipped.push({ fingerprint: item.fingerprint, reason: res.reason });
      }
    }

    return {
      telemetry,
      submitted_count: submitted.length,
      submitted,
      skipped,
    };
  }
}
