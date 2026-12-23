import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STRICT_READ_ONLY_REGEX = /(纯分析|仅分析|只做分析|不改代码|不要修改|不要修复|\banalyze only\b|\bno code changes\b)/i;
const CODE_INTENT_REGEX = /(实现|开发|新增|添加|修改|调整|修复|删除|移除|清理|重写|改动|重构|改造|补全|迁移|集成|编写代码|写代码|单测|单元测试|回归测试|压测|\b(?:fix|implement|refactor|build|patch|add|edit|update|create|delete|remove|migrate|unit test|integration test|e2e)\b)/i;
const ANALYSIS_DOC_REGEX = /(只读|分析|调研|评估|评审|审查|梳理|整理|总结|复盘|规划|方案|策略|设计稿|架构图|文档|指南|说明|\b(?:read[- ]?only|readme|doc|docs|audit|review|analyze|analysis|report|strategy|plan|spec)\b)/i;

function normalizeRealPath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isSamePath(a, b) {
  const pa = normalizeRealPath(a);
  const pb = normalizeRealPath(b);
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

export function isNonCodeAnalysisGoal(goal) {
  const text = String(goal || '').trim();
  if (!text) return false;
  if (STRICT_READ_ONLY_REGEX.test(text)) return true;
  return ANALYSIS_DOC_REGEX.test(text) && !CODE_INTENT_REGEX.test(text);
}

export function pickRankedAiClis(availableClis) {
  const ai = Object.values(availableClis || {})
    .filter((c) => c.available && !c.builtin_shell && c.id !== 'shell')
    .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0))
    .map((c) => c.id);
  return ai.length > 0 ? ai : ['shell'];
}

function detectRepoHints(cwd) {
  const hints = { hasFrontend: false, hasBackend: false, hasTests: false, verifyCmd: '' };
  try {
    if (!cwd || !fs.existsSync(cwd)) return hints;
    const entries = fs.readdirSync(cwd).map((e) => e.toLowerCase());
    hints.hasFrontend = entries.some((e) => ['public', 'web', 'client', 'ui', 'frontend', 'pages'].includes(e));
    hints.hasBackend = entries.some((e) => ['src', 'server', 'api', 'backend', 'services'].includes(e));
    hints.hasTests = entries.some((e) => ['test', 'tests', '__tests__', 'spec'].includes(e));
    const pkgPath = path.join(cwd, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.scripts?.test && !String(pkg.scripts.test).includes('no test specified')) {
        hints.verifyCmd = 'npm test';
      }
    }
  } catch {}
  return hints;
}

/**
 * First-Principles Auto-Planner:
 * Dynamically decomposes a user goal into either a lean 2-node chain (for simple tasks)
 * or a multi-parallel fan-out/fan-in DAG (when multi-domain intent is detected),
 * optionally attaching an automated Cross-Model Review Gate.
 */
export function planGoalTopology({
  goal,
  cwd,
  availableClis = {},
  preferredCli = 'auto',
  verifyCmd = '',
  crossReview = false,
  disableShell = false,
  baseY = 120,
}) {
  const cleanGoal = String(goal || '').trim();
  if (!cleanGoal) throw new Error('请输入任务目标');

  const ranked = pickRankedAiClis(availableClis);
  const primaryCli =
    preferredCli && preferredCli !== 'auto' ? preferredCli : ranked[0] || 'shell';
  if (primaryCli === 'shell' && disableShell) {
    throw Object.assign(new Error('Shell 已禁用，请选择可用的 AI CLI'), { statusCode: 403 });
  }
  const secondaryCli = ranked.find((id) => id !== primaryCli) || primaryCli;
  const repoHints = detectRepoHints(cwd);
  const explicitVerify = String(verifyCmd || '').trim();
  let resolvedVerify = disableShell ? '' : explicitVerify;
  let verifySkippedReason = '';
  let verifyInferred = false;
  if (!disableShell && !explicitVerify && repoHints.verifyCmd) {
    if (isSamePath(cwd, HOST_ROOT)) {
      verifySkippedReason = 'host_repo_default';
    } else if (isNonCodeAnalysisGoal(cleanGoal)) {
      verifySkippedReason = 'non_code_goal';
    } else {
      resolvedVerify = repoHints.verifyCmd;
      verifyInferred = true;
    }
  }

  const lower = cleanGoal.toLowerCase();
  const wantsBackend = /(后端|接口|api|鉴权|限流|数据库|存储|并发|服务|auth|backend|server|db|sql|cache)/.test(lower);
  const wantsFrontend = /(前端|界面|画布|视觉|样式|弹窗|组件|交互|ui|ux|css|html|frontend|canvas|modal|minimap)/.test(lower);
  const wantsDocsOrTest = /(测试|单测|压测|文档|契约|schema|test|e2e|doc|spec)/.test(lower);

  const domainTracks = [];
  if (wantsBackend) {
    domainTracks.push({
      key: 'backend',
      label: '后端与核心逻辑',
      cli: primaryCli,
      prompt: `[后端子任务] 围绕目标「${cleanGoal}」实现服务端/核心逻辑与边界防护，严格遵守写域隔离。`,
    });
  }
  if (wantsFrontend) {
    domainTracks.push({
      key: 'frontend',
      label: '前端交互与视觉',
      cli: secondaryCli,
      prompt: `[前端子任务] 围绕目标「${cleanGoal}」实现前端界面与交互体验，保持风格一致。`,
    });
  }
  if (wantsDocsOrTest && domainTracks.length > 0) {
    domainTracks.push({
      key: 'spec',
      label: '测试与契约补全',
      cli: ranked[2] || secondaryCli,
      prompt: `[测试与契约子任务] 围绕目标「${cleanGoal}」补充边界回归测试与接口文档。`,
    });
  }

  const shortGoal = cleanGoal.length > 24 ? `${cleanGoal.slice(0, 24)}…` : cleanGoal;
  const nodes = [];
  const edges = [];

  // Multi-domain parallel DAG (Fan-out -> Parallel Workers -> [Cross-Review] -> Verify/Merge)
  if (domainTracks.length >= 2) {
    const midY = baseY + Math.floor(((domainTracks.length - 1) * 210) / 2);
    nodes.push({
      key: 'plan',
      title: `拆解规划 · ${shortGoal}`,
      cli_type: primaryCli,
      prompt: `分析目标「${cleanGoal}」，划定各并行分支互不重叠的文件写域与接口契约。`,
      isolate_worktree: false,
      x: 80,
      y: midY,
      meta: { autopilot: true, role: 'plan', goal: cleanGoal },
    });

    const workerKeys = [];
    domainTracks.forEach((track, idx) => {
      const wKey = `work_${track.key}`;
      workerKeys.push(wKey);
      nodes.push({
        key: wKey,
        title: `${track.label} · ${track.cli.toUpperCase()}`,
        cli_type: track.cli,
        prompt: track.prompt,
        verify_cmd: resolvedVerify,
        isolate_worktree: availableClis?.[track.cli]?.type !== 'http_api',
        x: 460,
        y: baseY + idx * 210,
        meta: { autopilot: true, role: 'worker', track: track.key, goal: cleanGoal, ...(verifyInferred ? { verify_inferred: true } : {}) },
      });
      edges.push(['plan', wKey]);
    });

    let mergeUpstreamKeys = workerKeys;
    let nextX = 840;

    if (crossReview) {
      const revKey = 'cross_review';
      nodes.push({
        key: revKey,
        title: `双模型交叉审查 · ${secondaryCli.toUpperCase()}`,
        cli_type: secondaryCli,
        prompt: `对目标「${cleanGoal}」的全部并行改动执行独立交叉审查。若无阻塞问题请输出 PASS；若有 P0/P1 严重问题请明确标注 P0/P1 与修复建议。`,
        isolate_worktree: false,
        x: nextX,
        y: midY,
        meta: {
          autopilot: true,
          role: 'review',
          target_worker_keys: workerKeys,
          max_rework_rounds: 2,
          goal: cleanGoal,
        },
      });
      for (const wk of workerKeys) edges.push([wk, revKey]);
      mergeUpstreamKeys = [revKey];
      nextX += 380;
    }

    if (!disableShell) {
      nodes.push({
        key: 'verify',
        title: resolvedVerify ? `汇流验收 · ${resolvedVerify}` : '汇流验收 · 组合核验',
        cli_type: 'shell',
        prompt: `汇流验证目标「${cleanGoal}」的所有改动`,
        command: resolvedVerify || '',
        isolate_worktree: false,
        x: nextX,
        y: midY,
        meta: { autopilot: true, role: 'verify', goal: cleanGoal },
      });
      for (const uk of mergeUpstreamKeys) edges.push([uk, 'verify']);
    }

    return {
      mode: 'parallel_dag',
      goal: cleanGoal,
      primary_cli: primaryCli,
      secondary_cli: secondaryCli,
      verify_cmd: resolvedVerify,
      ...(verifySkippedReason ? { verify_skipped_reason: verifySkippedReason } : {}),
      nodes,
      edges,
    };
  }

  // Lean single-domain chain: Worker -> [Optional Cross-Review] -> [Optional Shell Verify]
  const isHttpApi = availableClis?.[primaryCli]?.type === 'http_api';
  nodes.push({
    key: 'worker',
    title: `${isHttpApi ? 'API' : '实现'} · ${shortGoal}`,
    cli_type: primaryCli,
    prompt: cleanGoal,
    verify_cmd: resolvedVerify,
    isolate_worktree: !isHttpApi,
    x: 110,
    y: baseY,
    meta: { autopilot: true, role: 'worker', goal: cleanGoal, ...(verifyInferred ? { verify_inferred: true } : {}) },
  });

  let prevKey = 'worker';
  let nextX = 510;

  if (crossReview) {
    nodes.push({
      key: 'cross_review',
      title: `双模型交叉审查 · ${secondaryCli.toUpperCase()}`,
      cli_type: secondaryCli,
      prompt: `对目标「${cleanGoal}」的实现结果进行独立第二视角交叉审查。无阻塞输出 PASS；存在 P0/P1 严重缺陷请标注 P0/P1 与修复建议。`,
      isolate_worktree: false,
      x: nextX,
      y: baseY,
      meta: {
        autopilot: true,
        role: 'review',
        target_worker_keys: ['worker'],
        max_rework_rounds: 2,
        goal: cleanGoal,
      },
    });
    edges.push([prevKey, 'cross_review']);
    prevKey = 'cross_review';
    nextX += 400;
  }

  if (!disableShell) {
    nodes.push({
      key: 'verify',
      title: resolvedVerify ? `自动验收 · ${resolvedVerify}` : '自动验收 · 产物核验',
      cli_type: 'shell',
      prompt: `Verify changes for goal: ${cleanGoal}`,
      command: resolvedVerify || '',
      isolate_worktree: false,
      x: nextX,
      y: baseY,
      meta: { autopilot: true, role: 'verify', goal: cleanGoal },
    });
    edges.push([prevKey, 'verify']);
  }

  return {
    mode: 'lean_chain',
    goal: cleanGoal,
    primary_cli: primaryCli,
    secondary_cli: secondaryCli,
    verify_cmd: resolvedVerify,
    ...(verifySkippedReason ? { verify_skipped_reason: verifySkippedReason } : {}),
    nodes,
    edges,
  };
}

// Match two glob patterns against each other. A star can skip or consume one token.
function intersects(a, b, star, matches) {
  const pending = [[0, 0]];
  const seen = new Set();
  while (pending.length) {
    const [i, j] = pending.pop();
    if (i === a.length && j === b.length) return true;
    const key = i * (b.length + 1) + j;
    if (seen.has(key)) continue;
    seen.add(key);
    const x = a[i], y = b[j];
    if (x === star) pending.push([i + 1, j]);
    if (y === star) pending.push([i, j + 1]);
    if (x === undefined || y === undefined) continue;
    if (x === star) pending.push([i, j + 1]);
    else if (y === star) pending.push([i + 1, j]);
    else if (matches(x, y)) pending.push([i + 1, j + 1]);
  }
  return false;
}

function overlaps(left, right) {
  const parts = (p) => {
    const normalized = path.posix.normalize(p.trim().replaceAll('\\', '/')).replace(/\/$/, '');
    const segments = (process.platform === 'win32' ? normalized.toLowerCase() : normalized).split('/');
    if (!/[*?]/.test(p)) segments.push('**'); // Literal paths also own descendants.
    return segments;
  };
  return intersects(parts(left), parts(right), '**', (a, b) =>
    intersects(a, b, '*', (x, y) => x === y || x === '?' || y === '?'));
}

export function detectOwnershipConflicts(nodes, edges) {
  const owners = nodes.filter((n) => !n.archived && n.type !== 'capsule' &&
    !['Settled', 'Archived', 'Capsule'].includes(n.status) &&
    Array.isArray(n.meta?.owned_paths) && n.meta.owned_paths.length);
  const children = new Map();
  for (const { source_id, target_id } of edges) {
    if (!children.has(source_id)) children.set(source_id, []);
    children.get(source_id).push(target_id);
  }
  const reachable = owners.map(({ id }) => {
    const seen = new Set([id]);
    for (const key of seen) for (const child of children.get(key) || []) seen.add(child);
    return seen;
  });
  const conflicts = [];
  for (const [i, a] of owners.entries()) {
    for (let j = i + 1; j < owners.length; j++) {
      const b = owners[j];
      if (reachable[i].has(b.id) || reachable[j].has(a.id)) continue;
      const paths = new Set();
      for (const x of a.meta.owned_paths) {
        for (const y of b.meta.owned_paths) {
          if (typeof x === 'string' && typeof y === 'string' && overlaps(x, y)) {
            paths.add(x).add(y);
          }
        }
      }
      if (paths.size) conflicts.push({ node_a: a.id, node_b: b.id, overlapping_paths: [...paths] });
    }
  }
  return conflicts;
}
