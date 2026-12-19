import { genId } from './bus.mjs';
import { pickRankedAiClis } from './planner.mjs';

function template(id, name, steps, edges) {
  return {
    id, name, builtin: true, edges,
    nodes: steps.map(([title, prompt, column, row, secondary], key) => ({
      key, title, prompt, x: 120 + column * 390, y: row * 240, secondary,
    })),
  };
}

const builtins = [
  template('fullstack_feature', '全栈功能开发', [
    ['接口设计', '梳理需求，明确接口契约、异常及验收条件。', 0, 0.5],
    ['后端实现', '按契约实现服务端接口，补充参数校验与单元测试。', 1, 0],
    ['前端实现', '按契约实现界面、交互及错误处理，补充组件测试。', 1, 1, true],
    ['联调验收', '核对前后端契约并运行端到端测试，报告结果及遗留风险。', 2, 0.5],
  ], [[0, 1], [0, 2], [1, 3], [2, 3]]),
  template('bug_council', '疑难 Bug 双模型会诊', [
    ['复现定位', '只读分析最小复现条件与故障调用链，列出证据。', 0, 0],
    ['独立诊断', '独立检查边界条件、并发及历史变更，只读提出可验证的根因假设。', 0, 1, true],
    ['修复与回归', '对照两份诊断验证根因，补充回归用例并实施最小修复。', 1, 0.5],
  ], [[0, 2], [1, 2]]),
  template('security_audit', 'PR 安全红队审计', [
    ['变更范围', '只读梳理 PR 变更、数据流与信任边界。', 0, 0],
    ['安全复核', '只读核对鉴权、输入校验与敏感数据保护，标明代码位置。', 1, 0, true],
    ['风险分级', '复核证据并去重，按影响列出修复建议与验收条件。', 2, 0],
  ], [[0, 1], [1, 2]]),
  template('release_regression', '发版回归', [
    ['回归范围', '根据版本差异梳理受影响功能及回归矩阵。', 0, 0],
    ['回归执行', '执行相关自动化测试及构建，记录失败项和未覆盖场景。', 1, 0],
    ['发布评估', '复核结果，给出发布建议、阻塞项与回滚检查清单，不执行发布。', 2, 0, true],
  ], [[0, 1], [1, 2]]),
];

export function listBlueprints(bus) {
  return builtins.concat(bus.db.prepare('SELECT definition FROM blueprints').all()
    .map((row) => JSON.parse(row.definition)));
}

export function saveBlueprint(bus, { name, workflow_id }) {
  const tasks = bus.listNodes().filter((n) => n.type !== 'capsule' && (!workflow_id || n.meta.workflow_id === workflow_id));
  const keys = new Set(tasks.map((n) => n.id));
  const nodes = tasks.map((n) => {
    const { role, owned_paths, target_worker_ids } = n.meta;
    return {
      key: n.id, title: n.title, prompt: n.prompt, command: n.command, cli_type: n.cli_type,
      verify_cmd: n.verify_cmd, isolate_worktree: n.isolate_worktree, x: n.x, y: n.y,
      meta: { role, owned_paths, target_worker_keys: workflow_id && Array.isArray(target_worker_ids)
        ? target_worker_ids.filter((id) => keys.has(id)) : target_worker_ids },
    };
  });
  if (!nodes.length) throw new Error('画布没有可保存的任务');
  const edges = bus.listEdges().filter((e) => keys.has(e.source_id) && keys.has(e.target_id))
    .map((e) => [e.source_id, e.target_id, e.label]);
  const bp = { id: genId('bp'), name: String(name || '').trim() || '自定义模板', builtin: false, nodes, edges };
  bus.db.prepare('INSERT INTO blueprints VALUES (?, ?)').run(bp.id, JSON.stringify(bp));
  return bp;
}

export function blueprintPlan(bp, goal, availableClis, baseY) {
  goal = String(goal || '').trim();
  if (!goal) throw new Error('请输入任务目标');
  const [primary, secondary = primary] = pickRankedAiClis(availableClis);
  const top = Math.min(...bp.nodes.map((n) => n.y));
  const nodes = bp.nodes.map((n) => {
    const cli = bp.builtin ? (n.secondary ? secondary : primary) : n.cli_type;
    let command = n.command;
    if (cli === 'shell' && !command?.trim()) {
      // Never interpret goal text as shell input.
      command = !bp.builtin && n.prompt.trim() ? n.prompt : 'echo "No AI CLI available"; exit 1';
    }
    return {
      ...n, cli_type: cli, command, y: baseY + n.y - top,
      prompt: goal + '\n' + n.prompt,
      meta: { ...n.meta, autopilot: true, blueprint_id: bp.id },
    };
  });
  return { mode: bp.id, goal, nodes, edges: bp.edges, primary_cli: nodes[0].cli_type };
}
