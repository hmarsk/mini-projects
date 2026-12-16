import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from './bus.mjs';

/**
 * Outer-Loop Module 4 (M4): Fixed-Length Self-Cognition Distiller.
 * Consumes ONLY mature verified telemetry + M1/M2 decision trajectories (Loss Mask = 0 for unverified).
 * Refreshes Distilled tier inside G-4 without touching Pinned hard constraints,
 * and exports a compact human/CLI-readable .canvas-memory.md snapshot.
 */
export class CognitionDistillerM4 {
  constructor({ bus, dataDir }) {
    this.bus = bus;
    this.dataDir = dataDir;
    this.snapshotPath = path.join(dataDir, '.canvas-memory.md');
  }

  distill({ windowRuns = 50 } = {}) {
    const telemetry = this.bus.getMatureTelemetry({ windowRuns });
    const decisions = this.bus.listDecisions();
    const proposals = this.bus.listProposals();

    const distilledEntries = [];

    // 1. Empirical CLI strength & weakness profile from mature verified runs
    const cliStats = Object.entries(telemetry.by_cli)
      .filter(([, s]) => s.total >= 2)
      .sort((a, b) => b[1].settled_rate - a[1].settled_rate);

    for (const [cli, stat] of cliStats) {
      const pct = Math.round(stat.settled_rate * 100);
      if (stat.settled_rate >= 0.75) {
        distilledEntries.push(
          `[优等生画像] ${cli.toUpperCase()} 在近 ${stat.total} 次成熟任务中验真通过率 ${pct}%，适合承担核心实现或验收任务。`
        );
      } else if (stat.settled_rate <= 0.5) {
        distilledEntries.push(
          `[错题警示] ${cli.toUpperCase()} 在近 ${stat.total} 次成熟任务中通过率仅 ${pct}%（失败 ${stat.failed} / 冲突 ${stat.conflict}），执行前务必缩小改动范围并配强验证门禁。`
        );
      }
    }

    // 2. Conflict guardrail cognition
    if (telemetry.total_mature >= 3 && telemetry.conflict_rate >= 0.2) {
      distilledEntries.push(
        `[并发经验] 近期合入冲突率 ${Math.round(telemetry.conflict_rate * 100)}%，并行拆分任务时应严格划分互不重叠的文件所有权。`
      );
    }

    // 3. Distill recurring human rejection reasons from M2 & G-1 (deduplicated)
    const rejectReasons = new Map();
    for (const d of decisions) {
      if (d.status === 'rejected' && d.reason?.trim()) {
        const key = d.reason.trim().slice(0, 140);
        rejectReasons.set(key, (rejectReasons.get(key) || 0) + 1);
      }
    }
    for (const p of proposals) {
      if (p.status === 'rejected' && p.reason?.trim()) {
        const key = p.reason.trim().slice(0, 140);
        rejectReasons.set(key, (rejectReasons.get(key) || 0) + 1);
      }
    }

    const sortedRejects = [...rejectReasons.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);
    for (const [reason, count] of sortedRejects) {
      distilledEntries.push(
        `[驳回沉淀 x${count}] 人工历史驳回边界：${reason}`
      );
    }

    // 4. Adopted M1 policy tuning takeaways (deduplicated by switch_key & verified against active switch value)
    const currentSwitches = this.bus.getSwitches();
    const seenSwitchKeys = new Set();
    for (const p of proposals) {
      if (p.status !== 'approved' || !p.switch_key || seenSwitchKeys.has(p.switch_key)) continue;
      seenSwitchKeys.add(p.switch_key);
      const activeVal = currentSwitches[p.switch_key]?.value;
      if (JSON.stringify(activeVal) !== JSON.stringify(p.proposed_value)) continue;
      distilledEntries.push(
        `[已采纳策略] ${p.title}（${p.switch_key}=${JSON.stringify(p.proposed_value)}）。`
      );
      if (seenSwitchKeys.size >= 3) break;
    }

    // 5. Consume G-3 denoised verification verdicts (solidified gains & rollback lessons)
    const verifications = this.bus.listVerifications(20);
    const seenVerKeys = new Set();
    for (const v of verifications) {
      if (v.verdict === 'observing') continue;
      const dedupKey = `${v.switch_key}:${v.verdict}`;
      if (seenVerKeys.has(dedupKey)) continue;
      seenVerKeys.add(dedupKey);
      if (v.verdict === 'rolled_back') {
        distilledEntries.push(`[G-3 护栏回滚教训] ${v.rationale}`);
      } else if (v.verdict === 'solidified') {
        distilledEntries.push(`[G-3 固化复利] ${v.rationale}`);
      }
      if (seenVerKeys.size >= 4) break;
    }

    const result = this.bus.replaceDistilledRules(distilledEntries);
    const markdown = this._exportMemorySnapshot();

    return {
      ...result,
      snapshot_path: this.snapshotPath,
      snapshot_chars: markdown.length,
      telemetry_mature_samples: telemetry.total_mature,
    };
  }

  _exportMemorySnapshot() {
    const active = this.bus.listMemoryRules({ activeOnly: true });
    const pinned = active.filter((r) => r.tier === 'pinned');
    const distilled = active.filter((r) => r.tier === 'distilled');

    const lines = [
      '# AntiEntropyCanvas G-4 Memory Snapshot',
      `Updated: ${nowIso()}`,
      '',
      '## Pinned Hard Constraints (Never Auto-Compressed)',
      ...(pinned.length > 0 ? pinned.map((r, i) => `${i + 1}. ${r.rule_text}`) : ['(none)']),
      '',
      '## Distilled Cognition (Fixed-Length Budget)',
      ...(distilled.length > 0 ? distilled.map((r, i) => `${i + 1}. ${r.rule_text}`) : ['(none)']),
      '',
    ];

    const content = lines.join('\n');
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.snapshotPath}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, this.snapshotPath);
    return content;
  }
}
