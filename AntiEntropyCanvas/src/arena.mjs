export function getArenaScorecard(bus, arenaId) {
  const nodes = bus.listNodesByArena(arenaId);
  if (!arenaId || !nodes.length) throw Object.assign(new Error('Arena not found'), { statusCode: 404 });
  const { runs, artifacts } = bus.getArenaRunData(nodes.map((n) => n.latest_run_id).filter(Boolean));
  return nodes.map((n) => {
    const run = runs.get(n.latest_run_id);
    const art = artifacts.get(n.latest_run_id);
    const stats = art?.assertions?.complexity;
    const { added_lines = 0, deleted_lines = 0, changed_files_count = 0 } = stats || {};
    return {
      node_id: n.id, title: n.title, cli_type: n.cli_type, status: n.status,
      duration_ms: run ? Date.parse(run.finished_at || new Date().toISOString()) - Date.parse(run.started_at) : 0,
      verified: art?.verified === true,
      node_verified: art?.assertions?.verify_gate === 'pass',
      merge_verified: art?.assertions?.post_merge_verify === 'passed',
      has_changes: added_lines + deleted_lines + changed_files_count > 0,
      added_lines, deleted_lines, changed_files_count, new_deps: stats?.new_deps ?? [],
      arena_outcome: n.meta.arena_outcome || 'pending', latest_run_id: n.latest_run_id,
    };
  });
}
