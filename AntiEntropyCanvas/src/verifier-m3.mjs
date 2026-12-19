import { RUN_STATUS, SWITCH_REGISTRY } from './bus.mjs';

/**
 * Outer-Loop Module 3 (M3): Denoised Verifier & Anti-Fragile Guardrail Rollback.
 * Zero direct coupling to M1/M4 or inner-loop executor — consumes StrategyBusG
 * switch_history + mature runs after switch activation (Loss Mask = 0 for unverified),
 * solidifies compound gains (🟢), or auto-rolls back on hard guardrail breach (🔴).
 */
export class DenoisedVerifierM3 {
  constructor({ bus, defaultMinSamples = 3 } = {}) {
    this.bus = bus;
    this.defaultMinSamples = defaultMinSamples;
  }

  verify({ minSamples = this.defaultMinSamples } = {}) {
    const safeMin = Math.max(1, Math.min(100, Math.trunc(Number(minSamples) || this.defaultMinSamples)));
    const observing = this.bus.listSwitchHistory('observing', -1)
      .filter((h) => SWITCH_REGISTRY[h.switch_key]?.m3_verify !== false);
    const overlap = new Set(observing.map((h) => h.switch_key)).size > 1;

    const results = [];
    let solidifiedCount = 0;
    let rolledBackCount = 0;
    let stillObservingCount = 0;

    for (const hist of observing) {
      // Use monotonic SQLite run rowid boundary to eliminate same-millisecond attribution bleed
      let postRuns = this.bus.listMatureRunsAfterRowid(hist.after_run_rowid, 200);
      const metric = SWITCH_REGISTRY[hist.switch_key]?.metric;
      const attribution = overlap ? { attribution_confidence: 'low' } : {};
      let note = overlap ? '多开关观察窗重叠，attribution_confidence: low。' : '';
      if (metric === 'git_failure_rate') {
        const gitRuns = postRuns.filter((r) => r.worktree_path || r.base_sha);
        if (gitRuns.length) postRuns = gitRuns;
        else note += '无 Git 上下文，回退到全部成熟样本。';
        if (hist.baseline?.git_fallback) note += 'Git 基线回退到全部成熟样本。';
      }
      const total = postRuns.length;

      let settled = 0;
      let failed = 0;
      let conflict = 0;
      for (const r of postRuns) {
        if (r.status === RUN_STATUS.SETTLED) settled++;
        else if (r.status === RUN_STATUS.CONFLICT) conflict++;
        else failed++;
      }

      const observed = {
        ...attribution,
        metric,
        total_mature: total,
        ...(metric === 'git_failure_rate' && { git_failure_rate: total ? Number(((failed + conflict) / total).toFixed(3)) : 0 }),
        settled,
        failed,
        conflict,
        settled_rate: total > 0 ? Number((settled / total).toFixed(3)) : 0,
        conflict_rate: total > 0 ? Number((conflict / total).toFixed(3)) : 0,
      };

      if (total < safeMin) {
        stillObservingCount++;
        results.push({
          ...attribution,
          switch_history_id: hist.id,
          switch_key: hist.switch_key,
          verdict: 'observing',
          observed,
          needed_samples: safeMin,
          rationale: note + `观测样本不足 (${total}/${safeMin})，继续静默观察，避免噪声误判。`,
        });
        continue;
      }

      const base = hist.baseline || {};
      const hasBase = Number(base.total_mature || 0) >= 2;
      const baseSettled = hasBase ? Number(base.settled_rate || 0) : 0.7;
      const baseConflict = hasBase ? Number(base.conflict_rate || 0) : 0.1;

      // Compare in integer per-mille (0..1000) to avoid IEEE-754 float drift (e.g. 0.7 - 0.45 = 0.24999999999999994)
      const obsSettledPm = Math.round(observed.settled_rate * 1000);
      const obsConflictPm = Math.round(observed.conflict_rate * 1000);
      const baseSettledPm = Math.round(baseSettled * 1000);
      const baseConflictPm = Math.round(baseConflict * 1000);

      const conflictBreach = (!metric || metric === 'conflict_rate') && obsConflictPm >= 400 && obsConflictPm - baseConflictPm >= 150;
      const settledBreach =
        metric !== 'conflict_rate' && obsSettledPm < 600 &&
        (hasBase ? baseSettledPm - obsSettledPm >= 250 : obsSettledPm <= 340);

      if (conflictBreach || settledBreach) {
        const reasons = [];
        if (conflictBreach) {
          reasons.push(
            `冲突率由基线 ${Math.round(baseConflict * 100)}% 恶化至 ${Math.round(
              observed.conflict_rate * 100
            )}%`
          );
        }
        if (settledBreach && metric === 'git_failure_rate') {
          reasons.push(`Git 失败率由基线 ${100 - Math.round(baseSettled * 100)}% 升至 ${Math.round(observed.git_failure_rate * 100)}%`);
        } else if (settledBreach) {
          reasons.push(
            `验真通过率由基线 ${Math.round(baseSettled * 100)}% 跌至 ${Math.round(
              observed.settled_rate * 100
            )}%`
          );
        }
        const rationale = note + `🔴 命中硬护栏（${reasons.join('；')}，样本=${total}），自动回滚 ${
          hist.switch_key
        }: ${JSON.stringify(hist.new_value)} -> ${JSON.stringify(hist.previous_value)}。`;

        const applied = this.bus.applyVerificationVerdict({
          switchHistoryId: hist.id,
          verdict: 'rolled_back',
          rationale,
          baseline: base,
          observed,
          shouldRollback: true,
        });
        if (!applied.skipped) rolledBackCount++;
        results.push({
          ...attribution,
          switch_history_id: hist.id,
          switch_key: hist.switch_key,
          verdict: 'rolled_back',
          rollback_executed: applied.rollback_executed,
          observed,
          baseline: base,
          rationale,
        });
      } else {
        const rationale = note + `🟢 去噪验真通过（样本=${total}，Settled 率 ${Math.round(
          observed.settled_rate * 100
        )}%，冲突率 ${Math.round(observed.conflict_rate * 100)}%），未触发护栏，坚决固化 ${
          hist.switch_key
        }=${JSON.stringify(hist.new_value)} 留存复利。`;

        const applied = this.bus.applyVerificationVerdict({
          switchHistoryId: hist.id,
          verdict: 'solidified',
          rationale,
          baseline: base,
          observed,
          shouldRollback: false,
        });
        if (!applied.skipped) solidifiedCount++;
        results.push({
          ...attribution,
          switch_history_id: hist.id,
          switch_key: hist.switch_key,
          verdict: 'solidified',
          rollback_executed: false,
          observed,
          baseline: base,
          rationale,
        });
      }
    }

    return {
      checked: observing.length,
      solidified: solidifiedCount,
      rolled_back: rolledBackCount,
      observing: stillObservingCount,
      results,
    };
  }
}
