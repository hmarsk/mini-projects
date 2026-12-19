export function exportReport(bus, { workflow_id } = {}) {
  const time = new Date().toISOString();
  const nodes = bus.listNodes({ includeArchived: true }).filter((n) => !workflow_id || n.meta.workflow_id === workflow_id);
  const ids = new Map(nodes.map((n, i) => [n.id, 'n' + i]));
  const artifacts = bus.listArtifacts(-1).filter((a) => !workflow_id || ids.has(a.node_id));
  const files = new Set(artifacts.flatMap((a) => a.changed_files));
  const lines = ['# 研发复盘报告', '', time, '', '## 工作流拓扑', '', '```mermaid', 'flowchart LR'];
  for (const n of nodes) {
    const title = n.title.replace(/["<>#`\r\n]/g, ' ');
    lines.push(`  ${ids.get(n.id)}["${title}"]`);
  }
  for (const e of bus.listEdges()) {
    if (ids.has(e.source_id) && ids.has(e.target_id)) {
      lines.push(`  ${ids.get(e.source_id)} --> ${ids.get(e.target_id)}`);
    }
  }
  lines.push('```', '', '## 节点与 Artifact 摘要');
  for (const n of nodes) {
    const run = n.latest_run_id && bus.getRun(n.latest_run_id);
    const ms = run && Date.parse(run.finished_at || time) - Date.parse(run.started_at);
    const artifact = n.latest_artifact_id && bus.getArtifact(n.latest_artifact_id);
    lines.push('', `### ${n.title}`, '', `${n.status} · 耗时 ${run ? ms + ' ms' : '—'}`, '',
      (artifact?.summary || run?.error_message || '暂无摘要').replace(/^/gm, '> '));
  }
  lines.push('', '## 变更文件', '', ...[...files].sort().map((file) => '- ' + file));
  lines.push('', '## 需求守恒清单', '');
  for (const r of bus.listRequirements({ workflowId: workflow_id })) {
    lines.push(`- [${r.status}] ${r.text} · ${r.evidence_run_id || '暂无运行证据'} ${r.evidence_note}`.trim());
  }
  lines.push('', '## 假设与证伪追踪', '');
  for (const a of bus.listAssumptions({ workflowId: workflow_id })) {
    lines.push(`- [${a.status}] ${a.statement} · ${a.id} ${a.evidence_note}`.trim());
  }
  if (!workflow_id) {
    lines.push('', '## G-3 验真记录', '');
    for (const v of bus.listVerifications(-1)) {
      lines.push(`- ${v.created_at} · ${v.switch_key} · ${v.verdict} · ${v.rationale}`);
    }
    lines.push('', '## G-4 团队规矩', '');
    for (const rule of bus.listMemoryRules()) lines.push(`- [${rule.tier}] ${rule.rule_text}`);
  }
  return { markdown: lines.join('\n') + '\n', filename: 'AEC-report-' + time.slice(0, 10) + '.md' };
}
