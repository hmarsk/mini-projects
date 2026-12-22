let boards = [];
let events;
const canvasState = (boardId = '') => ({
  boardId,
  conflicts: new Map(),
  snapshotReady: false,
  nodes: [],
  edges: [],
  runs: [],
  artifacts: [],
  decisions: [],
  requirements: [],
  assumptions: [],
  edgeId: null,
  scoreSeq: 0,
  arenaSig: null,
  proposals: [],
  switch_history: [],
  verifications: [],
  memory_rules: [],
  switches: {},
  telemetry: null,
  available_clis: {},
  default_cwd: '',

  panX: 40,
  panY: 40,
  zoom: 1,

  selectedIds: new Set(),
  focusedNodeId: null,
  draft: null,
  activeDrawer: null,
  connectMode: false,
  connectSourceId: null,

  lruPool: new Map(),
  activeTerminalRunId: null,
  terminalOpenSeq: 0,

  // Fast O(1) lookup indexes rebuilt on snapshot refresh
  nodeMap: new Map(),
  artifactMap: new Map(),
  runMap: new Map(),

  // Kinetic RSI Dynamic Island state
  pulseLog: [],
  islandTimer: null,
  auroraFlashUntil: 0,
  hasAutoFitted: false,
  refreshTimer: null,
  refreshing: false,
  refreshPending: false,

  // Minimap & ⌘K & Incremental DOM Reconciliation state
  minimapBounds: null,
  cmdkIndex: 0,
  cmdkMatches: [],
  loadedDiffRunId: null,
  nodeDomMap: new Map(), // nodeId -> { el, sig }
});
let state = canvasState();

const STATUS_LABELS = {
  Idle: '待开始',
  Queued: '排队中',
  Provisioning: '准备隔离环境',
  Running: '执行中',
  WaitingInput: '等待输入',
  Verifying: '自动验收中',
  ReadyToMerge: '待合入',
  Merging: '合入中',
  Settled: '已完成',
  Stale: '已过期',
  Conflict: '有冲突',
  Failed: '未通过',
  Cancelled: '已停止',
  Interrupted: '已中断',
};

const $ = (sel) => document.querySelector(sel);

function showToast(message, tone = 'ok') {
  const stack = $('#toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast-item ${tone}`;
  el.innerHTML = escapeHtml(message);
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, 3400);
}

async function api(path, opts = {}, boardId = state.boardId) {
  const origin = state;
  const headers = { 'Content-Type': 'application/json' };
  if (boardId) headers['X-Workspace-Id'] = boardId;
  const res = await fetch(path, {
    headers,
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (origin !== state) throw new Error('已切换画布，忽略旧画布响应');
  if (res.status === 401) {
    $('#auth-overlay')?.classList.remove('hidden');
  }
  if (res.status === 403 && path === '/api/boards' && !opts.method) return { boards: [] };
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

function getArtifactById(id) {
  return state.artifactMap.get(id) || null;
}

function getRunById(id) {
  return state.runMap.get(id) || null;
}

function getZoomTier(z) {
  if (z < 0.38) return 'macro';
  if (z <= 0.85) return 'mid';
  return 'micro';
}

function applyTransform() {
  const world = $('#world');
  const viewport = $('#viewport');
  world.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
  const tier = getZoomTier(state.zoom);
  viewport.dataset.zoomTier = tier;
  $('#zoom-pct').textContent = `${Math.round(state.zoom * 100)}%`;
  const labels = { macro: '全局健康灯', mid: '任务概览', micro: '细节视图' };
  $('#zoom-tier-badge').textContent = labels[tier];
  renderMinimap();
}

function openDrawer(pane) {
  $('#more-menu').classList.add('hidden');
  state.activeDrawer = pane;
  const drawer = $('#drawer');
  drawer.classList.remove('hidden');
  document.querySelectorAll('.drawer-pane').forEach((el) => el.classList.add('hidden'));
  $(`#pane-${pane}`).classList.remove('hidden');
  const titles = { inspector: '节点详情', inbox: '待处理', rules: '团队约定与自愈', blueprints: '工作流模板',
    ledger: '守恒', edge: '连线上下文', arena: '平行宇宙竞速' };
  if (pane === 'ledger') renderLedger();
  if (pane === 'rules') {
    const fields = $('#switch-form').elements;
    for (const key of budgetLimits) fields[key].value = state.switches[key]?.value ?? 0;
    fields.forbid_new_deps.checked = !!state.switches.forbid_new_deps?.value;
    $('#run-timeout').value = state.switches.run_timeout_seconds?.value ?? 600;
    $('#webhook-url').value = state.switches.webhook_url?.value || '';
    $('#webhook-row').classList.toggle('hidden', !state.boardId);
    renderNotificationButton();
  }
  $('#drawer-title').textContent = titles[pane] || '详情';
}

function closeDrawer() {
  state.activeDrawer = null;
  $('#drawer').classList.add('hidden');
}

function fitToContent() {
  const nodes = visibleNodes();
  const vp = $('#viewport')?.getBoundingClientRect();
  if (!vp || nodes.length === 0) {
    state.panX = 40;
    state.panY = 40;
    state.zoom = 1;
    applyTransform();
    return;
  }
  const minX = Math.min(...nodes.map((n) => n.x));
  const minY = Math.min(...nodes.map((n) => n.y));
  const maxX = Math.max(...nodes.map((n) => n.x + 316));
  const maxY = Math.max(...nodes.map((n) => n.y + 185));
  const contentW = Math.max(320, maxX - minX);
  const contentH = Math.max(200, maxY - minY);
  const padX = 72;
  const padTop = 86;
  const padBottom = 110;
  const availW = Math.max(240, vp.width - padX * 2);
  const availH = Math.max(200, vp.height - padTop - padBottom);
  const zoom = Math.max(0.22, Math.min(1.0, Math.min(availW / contentW, availH / contentH)));
  state.zoom = Number(zoom.toFixed(3));
  state.panX = Math.round((vp.width - contentW * state.zoom) / 2 - minX * state.zoom);
  state.panY = Math.round(padTop + (availH - contentH * state.zoom) / 2 - minY * state.zoom);
  applyTransform();
}

function focusOnNode(nodeId) {
  const node = state.nodes.find((n) => n.id === nodeId);
  if (!node) return;
  const vp = $('#viewport').getBoundingClientRect();
  state.zoom = Math.max(0.8, Math.min(1.05, state.zoom));
  state.panX = vp.width / 2 - (node.x + 158) * state.zoom;
  state.panY = vp.height / 2 - (node.y + 90) * state.zoom;
  state.selectedIds = new Set([nodeId]);
  state.focusedNodeId = nodeId;
  applyTransform();
  renderAll();
}

function statusBadgeClass(status) {
  if (status === 'Settled') return 'ok';
  if (['Running', 'Provisioning', 'Verifying', 'Merging'].includes(status)) return 'running';
  if (['ReadyToMerge', 'WaitingInput', 'Stale'].includes(status)) return 'warn';
  if (['Failed', 'Conflict', 'Interrupted'].includes(status)) return 'danger';
  return 'muted';
}

/**
 * Compute full upstream + downstream lineage set for the currently focused node.
 */
function computeLineageSet(focusId) {
  if (!focusId || !state.nodeMap.has(focusId)) return null;
  const upAdj = new Map();
  const downAdj = new Map();
  for (const e of state.edges) {
    const src = resolveAnchorNode(e.source_id);
    const dst = resolveAnchorNode(e.target_id);
    if (!src || !dst || src.id === dst.id) continue;
    if (!downAdj.has(src.id)) downAdj.set(src.id, []);
    downAdj.get(src.id).push(dst.id);
    if (!upAdj.has(dst.id)) upAdj.set(dst.id, []);
    upAdj.get(dst.id).push(src.id);
  }
  const result = new Set([focusId]);
  const bfs = (adj) => {
    const q = [focusId];
    while (q.length > 0) {
      const cur = q.shift();
      for (const next of adj.get(cur) || []) {
        if (!result.has(next)) {
          result.add(next);
          q.push(next);
        }
      }
    }
  };
  bfs(upAdj);
  bfs(downAdj);
  return result;
}

async function autoLayoutDag() {
  const nodes = visibleNodes();
  if (nodes.length === 0) return;
  const ids = new Set(nodes.map((n) => n.id));
  const indeg = new Map();
  const adj = new Map();
  for (const n of nodes) {
    indeg.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of state.edges) {
    const src = resolveAnchorNode(e.source_id);
    const dst = resolveAnchorNode(e.target_id);
    if (!src || !dst || src.id === dst.id || !ids.has(src.id) || !ids.has(dst.id)) continue;
    adj.get(src.id).push(dst.id);
    indeg.set(dst.id, (indeg.get(dst.id) || 0) + 1);
  }

  const layerOf = new Map();
  const q = [];
  for (const [id, deg] of indeg.entries()) {
    if (deg === 0) {
      layerOf.set(id, 0);
      q.push(id);
    }
  }
  while (q.length > 0) {
    const cur = q.shift();
    const curL = layerOf.get(cur) || 0;
    for (const next of adj.get(cur) || []) {
      layerOf.set(next, Math.max(layerOf.get(next) || 0, curL + 1));
      indeg.set(next, indeg.get(next) - 1);
      if (indeg.get(next) === 0) q.push(next);
    }
  }
  for (const n of nodes) {
    if (!layerOf.has(n.id)) layerOf.set(n.id, 0);
  }

  const groups = new Map();
  for (const n of nodes) {
    const l = layerOf.get(n.id) || 0;
    if (!groups.has(l)) groups.set(l, []);
    groups.get(l).push(n);
  }
  const maxGroupSize = Math.max(...[...groups.values()].map((g) => g.length));
  const totalHeight = Math.max(1, maxGroupSize - 1) * 240;

  const updates = [];
  for (const [l, list] of groups.entries()) {
    const gHeight = Math.max(0, list.length - 1) * 240;
    const startY = Math.round(60 + (totalHeight - gHeight) / 2);
    list.forEach((n, idx) => {
      n.x = 60 + l * 380;
      n.y = startY + idx * 240;
      updates.push(api(`/api/nodes/${n.id}`, { method: 'PATCH', body: { x: n.x, y: n.y } }));
    });
  }
  renderNodes();
  renderEdges();
  fitToContent();
  await Promise.allSettled(updates);
  showToast(`已按 DAG 拓扑层级整齐排版 ${nodes.length} 个节点`, 'ok');
}

// ---------- LRU Terminal Pool ----------
function getLruBudget() {
  return Number(state.switches.lru_terminal_budget?.value ?? 4);
}

async function openTerminalForRun(runId, nodeTitle) {
  if (!runId) return;
  const seq = ++state.terminalOpenSeq;
  const dock = $('#terminal-dock');
  dock.classList.remove('collapsed');
  $('#btn-toggle-dock').textContent = '收起';

  const container = $('#terminal-containers');
  let entry;
  let needLoad = false;

  if (state.lruPool.has(runId)) {
    entry = state.lruPool.get(runId);
    state.lruPool.delete(runId);
    state.lruPool.set(runId, entry);
  } else {
    const budget = getLruBudget();
    while (state.lruPool.size >= budget) {
      const oldestKey = state.lruPool.keys().next().value;
      const oldest = state.lruPool.get(oldestKey);
      oldest.el.remove();
      state.lruPool.delete(oldestKey);
      if (state.activeTerminalRunId === oldestKey) state.activeTerminalRunId = null;
    }
    const pre = document.createElement('pre');
    pre.className = 'term-view';
    pre.textContent = '加载输出中…\n';
    container.appendChild(pre);
    entry = { runId, nodeTitle: nodeTitle || runId, el: pre };
    state.lruPool.set(runId, entry);
    needLoad = true;
  }

  state.activeTerminalRunId = runId;
  renderTerminalTabs();

  if (needLoad) {
    try {
      const data = await api(`/api/runs/${runId}/log`);
      if (state.lruPool.get(runId) !== entry) return;
      entry.el.textContent = data.content || '(暂无输出)';
      entry.el.scrollTop = entry.el.scrollHeight;
    } catch (err) {
      if (state.lruPool.get(runId) !== entry) return;
      entry.el.textContent = `[错误] ${err.message}`;
    }
    if (seq === state.terminalOpenSeq && state.lruPool.has(runId)) {
      state.activeTerminalRunId = runId;
      renderTerminalTabs();
    }
  }
}

function appendTerminalChunk(runId, chunk) {
  const entry = state.lruPool.get(runId);
  if (!entry) return;
  const nearBottom = entry.el.scrollHeight - entry.el.scrollTop - entry.el.clientHeight < 40;
  entry.el.textContent += chunk;
  if (nearBottom) entry.el.scrollTop = entry.el.scrollHeight;
}

function renderTerminalTabs() {
  const tabsEl = $('#terminal-tabs');
  tabsEl.innerHTML = '';
  for (const [runId, entry] of state.lruPool.entries()) {
    const isActive = runId === state.activeTerminalRunId;
    entry.el.classList.toggle('active', isActive);
    const btn = document.createElement('button');
    btn.className = `term-tab ${isActive ? 'active' : ''}`;
    btn.textContent = `${entry.nodeTitle}`;
    btn.onclick = () => {
      state.activeTerminalRunId = runId;
      renderTerminalTabs();
    };
    tabsEl.appendChild(btn);
  }
  $('#lru-budget-badge').textContent = `${state.lruPool.size}/${getLruBudget()}`;
}

// ---------- Rendering ----------
function visibleNodes() {
  return state.nodes.filter((n) => !n.collapsed_into && !n.archived);
}

function resolveAnchorNode(nodeId) {
  const node = state.nodeMap.get(nodeId);
  if (!node) return null;
  if (node.collapsed_into) {
    return state.nodeMap.get(node.collapsed_into) || null;
  }
  return node;
}

function renderCliPills() {
  const clis = Object.values(state.available_clis);

  // 1. Status badges in "More" menu
  const el = $('#cli-pills');
  el.innerHTML = '';
  for (const cli of clis) {
    const span = document.createElement('span');
    span.className = `badge ${cli.available ? 'ok' : 'muted'}`;
    span.textContent = `${cli.label}${cli.available ? ' ✓' : ''}`;
    el.appendChild(span);
  }

  // 2. Dynamic Spotlight CLI selector
  const launchSel = $('#launch-cli');
  if (launchSel && clis.length > 0) {
    const prev = launchSel.value || 'auto';
    launchSel.innerHTML = '<option value="auto">自动选择 CLI</option>';
    for (const cli of clis) {
      const opt = document.createElement('option');
      opt.value = cli.id;
      opt.textContent = cli.available ? cli.label : `${cli.label} (未安装)`;
      launchSel.appendChild(opt);
    }
    if ([...launchSel.options].some((o) => o.value === prev)) launchSel.value = prev;
  }

  // 3. Dynamic Inspector CLI selector
  const inspSel = $('#inspector-form')?.elements?.cli_type;
  if (inspSel && clis.length > 0) {
    const prev = inspSel.value;
    inspSel.innerHTML = '';
    for (const cli of clis) {
      const opt = document.createElement('option');
      opt.value = cli.id;
      opt.textContent = cli.label;
      inspSel.appendChild(opt);
    }
    if (prev && [...inspSel.options].some((o) => o.value === prev)) inspSel.value = prev;
  }

  // 4. Dynamic "More -> Add node" items
  const addWrap = $('#menu-add-clis');
  if (addWrap) {
    addWrap.innerHTML = '';
    for (const cli of clis) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'menu-item';
      btn.textContent = `+ 添加 ${cli.label} 节点`;
      btn.onclick = async () => {
        $('#more-menu').classList.add('hidden');
        const offset = visibleNodes().length * 36;
        const node = await api('/api/nodes', {
          method: 'POST',
          body: {
            type: 'cli',
            title: `${cli.label} 任务 #${state.nodes.length + 1}`,
            cli_type: cli.id,
            cwd: $('#launch-cwd').value.trim() || state.default_cwd,
            x: Math.round((160 - state.panX) / state.zoom + (offset % 240)),
            y: Math.round((140 - state.panY) / state.zoom + (offset % 180)),
          },
        });
        selectNode(node.id, false, true);
      };
      addWrap.appendChild(btn);
    }
  }
}

function renderEdges() {
  const svg = $('#edges-layer');
  const defs = svg.querySelector('defs');
  svg.innerHTML = '';
  if (defs) svg.appendChild(defs);
  const drawnPairs = new Set();
  const lineage = computeLineageSet(state.focusedNodeId);

  for (const edge of state.edges) {
    const src = resolveAnchorNode(edge.source_id);
    const dst = resolveAnchorNode(edge.target_id);
    if (!src || !dst || src.id === dst.id) continue;
    const key = `${src.id}->${dst.id}`;
    if (drawnPairs.has(key)) continue;
    drawnPairs.add(key);

    const dimmed = lineage && (!lineage.has(src.id) || !lineage.has(dst.id));
    const dimCls = dimmed ? ' dimmed' : '';

    const x1 = src.x + 316;
    const y1 = src.y + 76;
    const x2 = dst.x - 4;
    const y2 = dst.y + 76;
    const dx = Math.max(60, Math.abs(x2 - x1) * 0.45);
    const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    const art = edge.artifact_id ? getArtifactById(edge.artifact_id) : null;
    const isVerified = Boolean(art?.verified);
    path.setAttribute('class', `edge-path ${isVerified ? 'verified' : ''}${dimCls}`);
    svg.appendChild(path);
    const hit = path.cloneNode();
    hit.setAttribute('class', 'edge-hit');
    hit.onclick = () => showEdge(edge.id).catch(reportError);
    svg.appendChild(hit);

    // Active-Frontier Flow: only animate kinetic stream & glowing orb on active wave edges
    const activeStatuses = ['Queued', 'Provisioning', 'Running', 'Verifying', 'Merging'];
    const isFrontier =
      activeStatuses.includes(src.status) ||
      (src.status === 'Settled' && activeStatuses.includes(dst.status));
    if (isFrontier) {
      const flow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      flow.setAttribute('d', d);
      flow.setAttribute('class', `edge-flow ${isVerified ? 'verified' : ''}${dimCls}`);
      svg.appendChild(flow);

      const orb = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      orb.setAttribute('r', '3.6');
      orb.setAttribute('class', `edge-orb ${isVerified ? 'verified' : ''}${dimCls}`);
      const anim = document.createElementNS('http://www.w3.org/2000/svg', 'animateMotion');
      anim.setAttribute('dur', '1.35s');
      anim.setAttribute('repeatCount', 'indefinite');
      anim.setAttribute('path', d);
      orb.appendChild(anim);
      svg.appendChild(orb);
    }
  }
}

function duration(ms) {
  if (!(ms >= 0)) return '—';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function runDuration(run) {
  return duration((run.finished_at ? Date.parse(run.finished_at) : Date.now()) - Date.parse(run.started_at));
}

function renderNodes() {
  const layer = $('#nodes-layer');
  const nodes = visibleNodes();
  const visibleIds = new Set(nodes.map((n) => n.id));
  const lineage = computeLineageSet(state.focusedNodeId);
  $('#empty-canvas').classList.toggle('hidden', nodes.length > 0);

  // Remove DOM elements for nodes no longer visible
  for (const [id, rec] of state.nodeDomMap.entries()) {
    if (!visibleIds.has(id)) {
      rec.el.remove();
      state.nodeDomMap.delete(id);
    }
  }

  for (const node of nodes) {
    const isSelected = state.selectedIds.has(node.id);
    const isDimmed = Boolean(lineage && !lineage.has(node.id));
    const isAurora =
      ['Running', 'Provisioning', 'Verifying', 'Merging'].includes(node.status) ||
      Date.now() < state.auroraFlashUntil;
    const art = node.latest_artifact_id ? getArtifactById(node.latest_artifact_id) : null;
    const run = node.latest_run_id ? getRunById(node.latest_run_id) : null;

    const cls = `node-card ${node.type === 'capsule' ? 'capsule' : ''} status-${node.status} ${isSelected ? 'selected' : ''} ${isAurora ? 'aurora-active' : ''} ${isDimmed ? 'dimmed' : ''}`;
    const sig = `${node.title}|${node.status}|${node.cli_type}|${node.isolate_worktree}|${art?.artifact_id || ''}|${art?.summary?.length || 0}|${art?.changed_files?.length || 0}|${run?.run_id || ''}|${node.meta?.member_ids?.length || 0}`;

    const collision = state.conflicts.get(node.id);
    const stats = art?.assertions?.complexity;
    const taints = node.meta?.tainted_by_assumptions || [];
    const statements = taints.map((id) => state.assumptions.find((a) => a.id === id)?.statement || id);
    const cardSig = JSON.stringify([sig, collision, run?.finished_at, stats, taints, statements, node.meta?.arena_hold_merge]);
    let rec = state.nodeDomMap.get(node.id);
    if (rec && rec.sig === cardSig) {
      // Fast path: incremental patch of classes & coordinates without rebuilding inner DOM
      if (rec.el.className !== cls) rec.el.className = cls;
      rec.el.style.left = `${node.x}px`;
      rec.el.style.top = `${node.y}px`;
      continue;
    }

    const card = rec ? rec.el : document.createElement('div');
    card.className = cls;
    card.style.left = `${node.x}px`;
    card.style.top = `${node.y}px`;
    card.dataset.id = node.id;
    card.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'node-header';
    header.innerHTML = `
      <span class="node-title" title="${escapeHtml(node.title)}">${escapeHtml(node.title)}</span>
      <span class="badge ${statusBadgeClass(node.status)}">${escapeHtml(STATUS_LABELS[node.status] || node.status)}</span>
    `;

    if (taints.length) {
      const badge = makeBtn('假设已证伪', 'badge danger taint', () => {
        openDrawer('ledger');
        const target = document.querySelector('[data-assumption="' + CSS.escape(taints[0]) + '"]');
        target?.classList.add('highlight');
        target?.scrollIntoView({ block: 'center' });
      });
      badge.title = statements.join('\n');
      badge.onmousedown = (ev) => ev.stopPropagation();
      header.append(badge);
    }
    if (collision) {
      const badge = makeBtn('写域碰撞', 'badge warn collision', () => {
        selectNode(node.id, false, true);
        $('#ownership-detail').scrollIntoView({ block: 'nearest' });
      });
      badge.title = collision;
      badge.onmousedown = (ev) => ev.stopPropagation();
      header.appendChild(badge);
    }
    header.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      selectNode(node.id, ev.ctrlKey || ev.metaKey || ev.shiftKey, false);
      const startX = ev.clientX;
      const startY = ev.clientY;
      const origX = node.x;
      const origY = node.y;
      let moved = false;

      const onMove = (mEv) => {
        const dx = (mEv.clientX - startX) / state.zoom;
        const dy = (mEv.clientY - startY) / state.zoom;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
        node.x = Math.round(origX + dx);
        node.y = Math.round(origY + dy);
        card.style.left = `${node.x}px`;
        card.style.top = `${node.y}px`;
        renderEdges();
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (moved) {
          api(`/api/nodes/${node.id}`, { method: 'PATCH', body: { x: node.x, y: node.y } }).catch(console.error);
        }
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    card.onclick = (ev) => {
      ev.stopPropagation();
      if (state.connectMode) {
        handleConnectClick(node.id);
        return;
      }
      selectNode(node.id, ev.ctrlKey || ev.metaKey || ev.shiftKey, !(ev.ctrlKey || ev.metaKey || ev.shiftKey));
    };

    card.ondblclick =
      node.type === 'capsule'
        ? (ev) => {
            ev.stopPropagation();
            api(`/api/capsules/${node.id}/expand`, { method: 'POST' }).catch((e) =>
              showToast(e.message, 'danger')
            );
          }
        : null;

    const body = document.createElement('div');
    body.className = 'node-body';
    const metaLine =
      node.type === 'capsule'
        ? `已收纳 ${node.meta?.member_ids?.length || 0} 个任务 · 变更 ${art?.changed_files?.length || 0} 文件`
        : `${node.cli_type.toUpperCase()}${node.isolate_worktree ? ' · 隔离分支' : ''}${art?.changed_files?.length ? ` · ${art.changed_files.length} 文件变更` : ''}`;

    const summaryText = art
      ? art.summary
      : node.prompt || node.command || '等待执行…';

    body.innerHTML = `
      <div>${escapeHtml(metaLine)}</div>
      <div class="node-summary">${escapeHtml(summaryText)}</div>
    `;

    const footer = document.createElement('div');
    footer.className = 'node-footer';
    const actions = document.createElement('div');
    actions.className = 'node-actions';

    if (node.type === 'capsule') {
      actions.appendChild(
        makeBtn('展开', 'btn sm accent', () => {
          api(`/api/capsules/${node.id}/expand`, { method: 'POST' }).catch((e) => showToast(e.message, 'danger'));
        })
      );
    } else {
      const isRunning = ['Queued', 'Provisioning', 'Running', 'WaitingInput', 'Verifying'].includes(node.status);
      if (isRunning && run) {
        actions.appendChild(
          makeBtn('停止', 'btn sm danger', () => {
            api(`/api/runs/${run.run_id}/cancel`, { method: 'POST' }).catch((e) => showToast(e.message, 'danger'));
          })
        );
      } else {
        actions.appendChild(
          makeBtn(run ? '重跑' : '运行', 'btn sm primary', () => {
            api(`/api/nodes/${node.id}/run`, { method: 'POST' })
              .then((r) => openTerminalForRun(r.run_id, node.title))
              .catch((e) => showToast(e.message, 'danger'));
          })
        );
      }

      if (node.status === 'ReadyToMerge' && node.meta?.arena_hold_merge) {
        actions.append(makeBtn('查看竞速', 'btn sm accent', () => openArena(node.meta.arena_id)));
      } else if (node.status === 'ReadyToMerge' && run) {
        actions.appendChild(
          makeBtn('合入主干', 'btn sm accent', () => {
            api(`/api/runs/${run.run_id}/merge`, { method: 'POST', body: {} })
              .then(() => showToast(`「${node.title}」已合入并验收通过`, 'ok'))
              .catch((e) => showToast(e.message, 'danger'));
          })
        );
      }

      if (['Failed', 'Conflict', 'Interrupted'].includes(node.status)) {
        actions.appendChild(
          makeBtn('断点续跑', 'btn sm accent', () => {
            api(`/api/nodes/${node.id}/retry`, { method: 'POST', body: { mode: 'inplace' } })
              .then((r) => {
                showToast(`已携带报错上下文断点续跑「${node.title}」`, 'ok');
                if (r.run?.run_id) openTerminalForRun(r.run.run_id, node.title);
              })
              .catch((e) => showToast(e.message, 'danger'));
          })
        );
        actions.appendChild(
          makeBtn('分叉重试', 'btn sm', () => {
            api(`/api/nodes/${node.id}/retry`, { method: 'POST', body: { mode: 'fork' } })
              .then((r) => {
                showToast(`已创建带报错上下文的重试分支`, 'ok');
                if (r.run?.run_id) openTerminalForRun(r.run.run_id, r.node?.title);
              })
              .catch((e) => showToast(e.message, 'danger'));
          })
        );
      }

      if (run) {
        actions.appendChild(makeBtn('终端', 'btn sm', () => openTerminalForRun(run.run_id, node.title)));
      }
    }

    footer.appendChild(actions);
    if (stats && (stats.added_lines || stats.deleted_lines || stats.changed_files_count || stats.new_deps?.length)) {
      const chip = document.createElement('span');
      chip.className = 'badge muted mono';
      chip.textContent = diffLabel(stats);
      footer.append(chip);
      if (stats.new_deps?.length) {
        const deps = document.createElement('span');
        deps.className = 'badge warn';
        deps.textContent = '+' + stats.new_deps.length + ' dep';
        deps.title = stats.new_deps.join('、');
        footer.append(deps);
      }
    }
    if (run) {
      const time = document.createElement('span');
      time.className = 'run-duration mono tabular';
      time.title = '本次运行耗时';
      time.textContent = runDuration(run);
      if (!run.finished_at) time.dataset.running = run.run_id;
      footer.appendChild(time);
    }
    card.append(header, body, footer);
    if (!rec) {
      layer.appendChild(card);
    }
    state.nodeDomMap.set(node.id, { el: card, sig: cardSig });
  }

  if (state.activeDrawer === 'ledger') renderLedger();
  const scope = selectedWorkflowId() ? '选中节点所属工作流' : '当前画布';
  $('#btn-report').textContent = '导出' + scope + '复盘报告 (.md)';
  $('#blueprint-save').previousElementSibling.textContent = '将' + scope + '保存为模板';

  const collapseBtn = $('#btn-collapse');
  collapseBtn.textContent = `收纳选中节点为胶囊 (${state.selectedIds.size})`;
  collapseBtn.disabled = state.selectedIds.size < 2;

  const staleCount = nodes.filter((n) => n.status === 'Stale').length;
  const staleBtn = $('#btn-rerun-stale');
  if (staleBtn) {
    staleBtn.textContent = `重算已过期分支 (${staleCount})`;
    staleBtn.disabled = staleCount === 0;
  }
}

function renderInspector() {
  const form = $('#inspector-form');
  const node = state.nodes.find((n) => n.id === state.focusedNodeId);
  if (state.draft?.id !== node?.id) state.draft = null;
  if (!node || node.type === 'capsule') return;

  const fields = {
    title: node.title || '', cli_type: node.cli_type || 'shell',
    isolate_worktree: Boolean(node.isolate_worktree), cwd: node.cwd || '',
    owned_paths: (node.meta?.owned_paths || []).join(', '),
    prompt: node.prompt || '', command: node.command || '', verify_cmd: node.verify_cmd || '',
  };
  for (const key of [...budgetLimits, 'forbid_new_deps']) fields[key] = node.meta?.budget?.[key] ?? '';
  const draft = state.draft ??= { id: node.id, dirty: new Set(), baseline: {}, revision: 0 };
  let conflict = false;
  for (const [name, value] of Object.entries(fields)) {
    if (draft.dirty.has(name)) {
      if (draft.baseline[name] !== value) conflict = true;
      continue;
    }
    draft.baseline[name] = value;
    const input = form.elements[name];
    if (input.type === 'checkbox') input.checked = value;
    else input.value = value;
  }
  $('#draft-warning').classList.toggle('hidden', !conflict);
  const collision = state.conflicts.get(node.id);
  $('#ownership-detail').innerHTML = escapeHtml(collision);
  $('#ownership-detail').classList.toggle('hidden', !collision);
  const art = node.latest_artifact_id ? getArtifactById(node.latest_artifact_id) : null;
  $('#inspector-artifact').textContent = art
    ? `${art.summary}\n\n变更文件: ${art.changed_files.length ? art.changed_files.join(', ') : '(无)'}`
    : '暂无产出';

  const run = node.latest_run_id ? getRunById(node.latest_run_id) : null;
  loadInspectorDiff(node.latest_run_id, run);
}

async function loadInspectorDiff(runId, runObj = null) {
  const diffEl = $('#inspector-diff');
  const badgeEl = $('#diff-meta-badge');
  if (!diffEl) return;
  if (!runId) {
    state.loadedDiffRunId = null;
    diffEl.textContent = '暂无代码变更';
    if (badgeEl) badgeEl.textContent = '';
    return;
  }
  const cacheKey = `${runId}:${runObj?.status || ''}:${runObj?.head_sha || ''}`;
  if (state.loadedDiffRunId === cacheKey) return;
  state.loadedDiffRunId = cacheKey;
  diffEl.innerHTML = '<div class="diff-line">加载 Diff 中…</div>';
  try {
    const data = await api(`/api/runs/${runId}/diff`);
    if (state.loadedDiffRunId !== cacheKey) return;
    if (badgeEl) {
      badgeEl.textContent = data.changed_files?.length
        ? `${data.changed_files.length} 文件${data.synthetic ? ' · Demo' : ''}`
        : '';
    }
    if (!data.diff) {
      diffEl.innerHTML = '<div class="diff-line">该次执行无 Git 文件变更</div>';
      return;
    }
    diffEl.innerHTML = data.diff
      .split(/\r?\n/)
      .map((line) => {
        let cls = 'diff-line';
        if (line.startsWith('diff --git')) cls += ' file';
        else if (line.startsWith('@@')) cls += ' hunk';
        else if (line.startsWith('+') && !line.startsWith('+++')) cls += ' add';
        else if (line.startsWith('-') && !line.startsWith('---')) cls += ' del';
        return `<div class="${cls}">${escapeHtml(line || ' ')}</div>`;
      })
      .join('');
  } catch (err) {
    diffEl.innerHTML = `<div class="diff-line">${escapeHtml(err.message)}</div>`;
  }
}

function renderMinimap() {
  const svg = $('#minimap-svg');
  const vp = $('#viewport')?.getBoundingClientRect();
  if (!svg || !vp) return;
  const nodes = visibleNodes();
  if (nodes.length === 0) {
    svg.innerHTML = '';
    state.minimapBounds = null;
    return;
  }

  const W = 180;
  const H = 108;
  const pad = 10;
  const minX = Math.min(...nodes.map((n) => n.x)) - 80;
  const minY = Math.min(...nodes.map((n) => n.y)) - 80;
  const maxX = Math.max(...nodes.map((n) => n.x + 316)) + 80;
  const maxY = Math.max(...nodes.map((n) => n.y + 180)) + 80;
  const worldW = Math.max(400, maxX - minX);
  const worldH = Math.max(260, maxY - minY);
  const scale = Math.min((W - pad * 2) / worldW, (H - pad * 2) / worldH);
  const offX = (W - worldW * scale) / 2;
  const offY = (H - worldH * scale) / 2;
  state.minimapBounds = { minX, minY, scale, offX, offY };

  const rects = nodes
    .map((n) => {
      const rx = offX + (n.x - minX) * scale;
      const ry = offY + (n.y - minY) * scale;
      const rw = Math.max(4, 316 * scale);
      const rh = Math.max(3, 170 * scale);
      let fill = '#6e6e73';
      if (n.status === 'Settled') fill = '#30d158';
      else if (['Running', 'Provisioning', 'Verifying', 'Merging'].includes(n.status)) fill = '#0a84ff';
      else if (['Failed', 'Conflict'].includes(n.status)) fill = '#ff453a';
      else if (['ReadyToMerge', 'WaitingInput'].includes(n.status)) fill = '#ff9f0a';
      return `<rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${rw.toFixed(1)}" height="${rh.toFixed(1)}" rx="2" fill="${fill}" opacity="0.88" />`;
    })
    .join('');

  // Current viewport box in world coordinates
  const vx = (-state.panX / state.zoom - minX) * scale + offX;
  const vy = (-state.panY / state.zoom - minY) * scale + offY;
  const vw = (vp.width / state.zoom) * scale;
  const vh = (vp.height / state.zoom) * scale;

  svg.innerHTML = `${rects}<rect x="${vx.toFixed(1)}" y="${vy.toFixed(1)}" width="${Math.max(8, vw).toFixed(1)}" height="${Math.max(6, vh).toFixed(1)}" rx="2" fill="rgba(255,255,255,0.08)" stroke="rgba(255,255,255,0.55)" stroke-width="1" />`;
}

function openCmdk() {
  const overlay = $('#cmdk-overlay');
  const input = $('#cmdk-input');
  if (!overlay || !input) return;
  overlay.classList.remove('hidden');
  input.value = '';
  state.cmdkIndex = 0;
  renderCmdkList('');
  input.focus();
}

function closeCmdk() {
  $('#cmdk-overlay')?.classList.add('hidden');
}

function renderCmdkList(query) {
  const list = $('#cmdk-list');
  if (!list) return;
  const q = String(query || '').trim().toLowerCase();
  const matches = visibleNodes().filter((n) => {
    if (!q) return true;
    const label = (STATUS_LABELS[n.status] || n.status).toLowerCase();
    const art = n.latest_artifact_id ? getArtifactById(n.latest_artifact_id) : null;
    const files = (art?.changed_files || []).join(' ').toLowerCase();
    return (
      n.title.toLowerCase().includes(q) ||
      n.cli_type.toLowerCase().includes(q) ||
      label.includes(q) ||
      files.includes(q)
    );
  });
  state.cmdkMatches = matches;
  if (state.cmdkIndex >= matches.length) state.cmdkIndex = 0;

  list.innerHTML = '';
  if (matches.length === 0) {
    list.innerHTML = '<div class="cmdk-item"><span class="cmdk-sub">未找到匹配节点</span></div>';
    return;
  }
  matches.slice(0, 14).forEach((n, idx) => {
    const row = document.createElement('div');
    row.className = `cmdk-item ${idx === state.cmdkIndex ? 'active' : ''}`;
    row.innerHTML = `
      <div>
        <div>${escapeHtml(n.title)}</div>
        <div class="cmdk-sub">${escapeHtml(n.cli_type.toUpperCase())}</div>
      </div>
      <span class="badge ${statusBadgeClass(n.status)}">${escapeHtml(STATUS_LABELS[n.status] || n.status)}</span>
    `;
    row.onclick = () => {
      closeCmdk();
      focusOnNode(n.id);
      if (n.type !== 'capsule') openDrawer('inspector');
    };
    list.appendChild(row);
  });
}

function renderInbox() {
  const propList = $('#proposals-list');
  propList.innerHTML = '';
  const pendingProps = state.proposals.filter((p) => p.status === 'pending');
  const pendingDecs = state.decisions.filter((d) => d.status === 'pending');
  const totalPending = pendingProps.length + pendingDecs.length;

  const badge = $('#inbox-count');
  badge.textContent = String(totalPending);
  badge.classList.toggle('hidden', totalPending === 0);

  for (const prop of pendingProps) {
    const item = document.createElement('div');
    item.className = 'card-item';
    item.innerHTML = `
      <div class="card-item-head">
        <strong>${escapeHtml(prop.title)}</strong>
        <span class="badge warn">优化建议</span>
      </div>
      <div class="card-item-body">${escapeHtml(prop.rationale)}</div>
    `;
    const actions = document.createElement('div');
    actions.className = 'card-item-actions';
    actions.appendChild(
      makeBtn('同意并生效', 'btn sm primary', async () => {
        await api(`/api/proposals/${prop.id}/resolve`, { method: 'POST', body: { status: 'approved' } });
        showToast('已采纳，后台将持续观察效果并在异常时自动回滚', 'ok');
      })
    );
    actions.appendChild(
      makeBtn('不需要', 'btn sm danger', async () => {
        const reason = prompt('可选：告诉系统原因，以后不再打扰：');
        if (reason === null) return;
        await api(`/api/proposals/${prop.id}/resolve`, {
          method: 'POST',
          body: { status: 'rejected', reason, pin_rule: Boolean(reason.trim()) },
        });
        showToast('已忽略并记住你的偏好', 'ok');
      })
    );
    item.appendChild(actions);
    propList.appendChild(item);
  }

  const decList = $('#decisions-list');
  decList.innerHTML = '';
  for (const dec of pendingDecs) {
    const item = document.createElement('div');
    item.className = 'card-item';
    item.innerHTML = `
      <div class="card-item-head">
        <strong>${escapeHtml(dec.title)}</strong>
        <span class="badge warn">需确认</span>
      </div>
      <div class="card-item-body">${escapeHtml(dec.detail || '')}</div>
    `;
    const actions = document.createElement('div');
    actions.className = 'card-item-actions';
    if (dec.node_id) {
      actions.appendChild(makeBtn('定位', 'btn sm', () => focusOnNode(dec.node_id)));
    }
    const tainted = dec.kind === 'interrupt' && [dec.title, dec.detail].some((s) => s?.includes('受证伪假设污染'));
    if (dec.run_id && (tainted || dec.kind === 'budget')) {
      const arena = state.nodeMap.get(dec.node_id)?.meta?.arena_id;
      const label = tainted ? '确认风险并合入' : arena ? '允许超额并择优合入' : '允许超额合入';
      actions.append(makeBtn(label, 'btn sm primary', async () => {
        try {
          if (tainted && !confirm('此方案受证伪假设污染，确认承担风险并合入吗？')) return;
          const opts = tainted ? { ignoreTaint: true } : { ignoreBudget: true };
          if (arena) return await selectWinner(arena, dec.node_id, opts);
          await mergeWithConfirmation('/api/runs/' + encodeURIComponent(dec.run_id) + '/merge', {}, opts);
        } catch (err) { reportError(err); }
      }));
    } else actions.appendChild(
      makeBtn('同意', 'btn sm primary', async () => {
        await api(`/api/decisions/${dec.id}/resolve`, { method: 'POST', body: { status: 'approved' } });
        if (dec.kind === 'merge' && dec.run_id) {
          await api(`/api/runs/${dec.run_id}/merge`, { method: 'POST', body: {} }).catch((e) =>
            showToast(e.message, 'danger')
          );
        }
      })
    );
    actions.appendChild(
      makeBtn('驳回并记规矩', 'btn sm danger', async () => {
        const reason = prompt('写一句原因，以后所有任务都会自动遵守：');
        if (reason === null) return;
        await api(`/api/decisions/${dec.id}/resolve`, {
          method: 'POST',
          body: { status: 'rejected', reason, pin_rule: Boolean(reason.trim()) },
        });
        showToast('已驳回并记入团队约定', 'ok');
      })
    );
    item.appendChild(actions);
    decList.appendChild(item);
  }

  if (totalPending === 0) {
    decList.innerHTML = '<div class="section-desc">一切运转正常，暂无需要你拍板的事项。</div>';
  }
}

function renderRulesAndHealth() {
  const tCard = $('#telemetry-card');
  const t = state.telemetry;
  if (t) {
    const settledPct = Math.round(t.settled_rate * 100);
    const conflictPct = Math.round(t.conflict_rate * 100);
    tCard.innerHTML = `
      <div class="card-item-head">
        <strong>后台自动运转健康度</strong>
        <span class="badge ok">自动运行中</span>
      </div>
      <div class="metric-bars">
        <div>
          <div class="metric-row"><span>任务一次通过率</span><span class="tabular">${settledPct}% (${t.settled}/${t.total_mature})</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${settledPct}%"></div></div>
        </div>
        <div>
          <div class="metric-row"><span>并发冲突率</span><span class="tabular">${conflictPct}% (${t.conflict})</span></div>
          <div class="bar-track"><div class="bar-fill warn" style="width:${conflictPct}%"></div></div>
        </div>
      </div>
    `;
  }

  const memList = $('#memory-list');
  memList.innerHTML = '';
  for (const r of state.memory_rules) {
    const item = document.createElement('div');
    item.className = 'card-item';
    item.innerHTML = `
      <div class="card-item-head">
        <span class="badge ${r.tier === 'pinned' ? 'warn' : 'muted'}">${r.tier === 'pinned' ? '硬规矩' : '自动经验'}</span>
        <span class="badge mono tabular">已生效 ${r.hit_count} 次</span>
      </div>
      <div class="card-item-body">${escapeHtml(r.rule_text)}</div>
    `;
    const actions = document.createElement('div');
    actions.className = 'card-item-actions';
    actions.appendChild(
      makeBtn('移除', 'btn sm', () => {
        api(`/api/memory/${r.id}`, { method: 'PATCH', body: { active: false } }).catch(console.error);
      })
    );
    item.appendChild(actions);
    memList.appendChild(item);
  }

  const verList = $('#verifications-list');
  verList.innerHTML = '';
  for (const v of state.verifications.slice(0, 6)) {
    const item = document.createElement('div');
    item.className = 'card-item';
    const cls = v.verdict === 'solidified' ? 'ok' : 'danger';
    item.innerHTML = `
      <div class="card-item-head">
        <span class="badge mono">${escapeHtml(v.switch_key)}</span>
        <span class="badge ${cls}">${v.verdict === 'solidified' ? '已固化' : '已自动回滚'}</span>
      </div>
      <div class="card-item-body">${escapeHtml(v.rationale)}</div>
    `;
    verList.appendChild(item);
  }
  if (state.verifications.length === 0) {
    verList.innerHTML = '<div class="section-desc">系统会在后台静默观察每次参数调整，效果变差自动回滚。</div>';
  }
}

function triggerIslandPulse({ title, detail = '', tone = 'aurora', stage = 'distill' }) {
  const island = $('#rsi-island');
  const titleEl = $('#island-title');
  const subEl = $('#island-sub');
  if (!island) return;

  state.pulseLog.unshift({ title, detail, tone, stage, ts: new Date().toLocaleTimeString() });
  if (state.pulseLog.length > 12) state.pulseLog.pop();

  island.classList.remove('tone-ok', 'tone-warn', 'tone-danger', 'tone-aurora');
  island.classList.add('pulsing', `tone-${tone}`);
  titleEl.textContent = title;
  if (detail) {
    subEl.textContent = detail;
    subEl.classList.remove('hidden');
  } else {
    subEl.classList.add('hidden');
  }

  // Briefly flash Apple Intelligence aurora ring onto canvas nodes during memory distillation
  if (stage === 'distill') {
    state.auroraFlashUntil = Date.now() + 3400;
    renderNodes();
    setTimeout(() => renderNodes(), 3500);
  }

  renderPulseOverlay();

  if (state.islandTimer) clearTimeout(state.islandTimer);
  state.islandTimer = setTimeout(() => {
    island.classList.remove('pulsing', 'tone-ok', 'tone-warn', 'tone-danger', 'tone-aurora');
    subEl.classList.add('hidden');
    renderIslandAmbient();
  }, 3800);
}

function renderIslandAmbient() {
  const island = $('#rsi-island');
  if (!island || island.classList.contains('pulsing')) return;
  const nodes = visibleNodes();
  const activeCount = nodes.filter((n) =>
    ['Queued', 'Provisioning', 'Running', 'Verifying', 'Merging'].includes(n.status)
  ).length;
  const settledCount = nodes.filter((n) => n.status === 'Settled').length;
  const maxConc = Number(state.switches.max_concurrent_runs?.value ?? 3);

  if (activeCount > 0) {
    $('#island-title').textContent = `⚡ ${activeCount}/${maxConc} 路并发推进中`;
    $('#island-rate').textContent = `${settledCount}/${nodes.length}`;
    return;
  }

  const t = state.telemetry;
  const pct = t && t.total_mature > 0 ? `${Math.round(t.settled_rate * 100)}%` : '就绪';
  $('#island-title').textContent = '自愈运行中';
  $('#island-rate').textContent = pct;
}

function renderPulseOverlay() {
  const t = state.telemetry;
  const matureRuns = state.runs
    .filter((r) => ['Settled', 'Failed', 'Conflict'].includes(r.status))
    .slice(0, 20)
    .reverse();

  $('#pulse-samples-badge').textContent = `${t?.total_mature || 0} 成熟样本`;
  $('#pulse-duration').textContent = '平均耗时 ' + (t?.total_mature ? duration(t.avg_duration_ms) : '—');
  $('#pulse-trend-label').textContent =
    t && t.total_mature > 0 ? `${Math.round(t.settled_rate * 100)}% 通过` : '等待样本';

  // Render smooth SVG entropy-reduction area curve
  const svg = $('#pulse-svg');
  if (svg) {
    const W = 320;
    const H = 124;
    const padX = 10;
    const padY = 14;
    const points = [];
    let okCount = 0;

    if (matureRuns.length === 0) {
      points.push({ x: padX, y: H - padY, status: 'Settled' });
      points.push({ x: W - padX, y: H - padY, status: 'Settled' });
    } else {
      matureRuns.forEach((r, idx) => {
        if (r.status === 'Settled') okCount++;
        const rate = okCount / (idx + 1);
        const x =
          matureRuns.length === 1
            ? W / 2
            : padX + (idx / (matureRuns.length - 1)) * (W - padX * 2);
        const y = H - padY - rate * (H - padY * 2);
        points.push({ x, y, status: r.status });
      });
    }

    const lineD = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L ${points[points.length - 1].x.toFixed(1)} ${H - padY} L ${points[0].x.toFixed(1)} ${H - padY} Z`;

    const dots = points
      .map((p) => {
        const fill = p.status === 'Settled' ? '#30d158' : p.status === 'Conflict' ? '#ff9f0a' : '#ff453a';
        return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.2" fill="${fill}" />`;
      })
      .join('');

    svg.innerHTML = `
      <defs>
        <linearGradient id="pulseAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#30d158" stop-opacity="0.38" />
          <stop offset="100%" stop-color="#30d158" stop-opacity="0.02" />
        </linearGradient>
      </defs>
      <line x1="${padX}" y1="${padY}" x2="${W - padX}" y2="${padY}" stroke="rgba(255,255,255,0.06)" stroke-dasharray="3 3" />
      <line x1="${padX}" y1="${H / 2}" x2="${W - padX}" y2="${H / 2}" stroke="rgba(255,255,255,0.06)" stroke-dasharray="3 3" />
      <path d="${areaD}" fill="url(#pulseAreaGrad)" />
      <path d="${lineD}" fill="none" stroke="#30d158" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
      ${dots}
    `;
  }

  // Merge live pulseLog + persisted verifications + distilled rules
  const feed = $('#pulse-feed');
  if (!feed) return;
  const items = [...state.pulseLog];
  for (const v of state.verifications.slice(0, 4)) {
    items.push({
      tone: v.verdict === 'solidified' ? 'ok' : 'danger',
      title: v.verdict === 'solidified' ? `固化 ${v.switch_key}` : `自动回滚 ${v.switch_key}`,
      detail: v.rationale,
    });
  }
  for (const r of state.memory_rules.filter((m) => m.tier === 'distilled').slice(0, 3)) {
    items.push({ tone: 'aurora', title: '自动经验沉淀', detail: r.rule_text });
  }

  feed.innerHTML = '';
  if (items.length === 0) {
    feed.innerHTML = '<div class="section-desc">尚无进化事件，点击上方「演示一轮进化」可预览动态效果。</div>';
    return;
  }
  for (const it of items.slice(0, 6)) {
    const row = document.createElement('div');
    row.className = 'pulse-event';
    row.innerHTML = `
      <span class="pulse-event-dot ${escapeHtml(it.tone || 'ok')}"></span>
      <div><strong>${escapeHtml(it.title)}</strong>${it.detail ? `<div style="color:var(--label-secondary);font-size:11px">${escapeHtml(it.detail)}</div>` : ''}</div>
    `;
    feed.appendChild(row);
  }
}

function renderAll() {
  if (state.activeDrawer === 'arena') refreshArenaHistory();
  renderCliPills();
  renderNodes();
  renderEdges();
  renderInspector();
  renderInbox();
  renderRulesAndHealth();
  renderTerminalTabs();
  renderIslandAmbient();
  renderPulseOverlay();
  renderMinimap();
}

// ---------- Helpers ----------
function makeBtn(label, cls, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = cls;
  btn.innerHTML = escapeHtml(label);
  btn.onclick = (e) => {
    e.stopPropagation();
    onClick();
  };
  return btn;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function selectNode(id, multi, openInspectorDrawer) {
  if (multi) {
    if (state.selectedIds.has(id)) state.selectedIds.delete(id);
    else state.selectedIds.add(id);
  } else {
    state.selectedIds = new Set([id]);
  }
  state.focusedNodeId = id;
  renderNodes();
  renderInspector();
  if (openInspectorDrawer) {
    const node = state.nodes.find((n) => n.id === id);
    if (node && node.type !== 'capsule') openDrawer('inspector');
  }
}

async function handleConnectClick(nodeId) {
  if (!state.connectSourceId) {
    state.connectSourceId = nodeId;
    showToast('已选定起点，请点击目标节点', 'ok');
    return;
  }
  if (state.connectSourceId !== nodeId) {
    try {
      await api('/api/edges', {
        method: 'POST',
        body: { source_id: state.connectSourceId, target_id: nodeId, label: 'artifact' },
      });
      showToast('已建立结构化产物连线', 'ok');
    } catch (err) {
      showToast(err.message, 'danger');
    }
  }
  state.connectSourceId = null;
  state.connectMode = false;
  $('#btn-connect-mode').textContent = '连线模式：关';
}

function reportError(err) {
  showToast(err.message, 'danger');
}

async function loadBlueprints() {
  const list = $('#blueprint-list');
  list.replaceChildren();
  const { blueprints } = await api('/api/blueprints');
  for (const bp of blueprints) {
    const card = document.createElement('div');
    card.className = 'card-item';
    card.innerHTML = `<div class="card-item-head"><strong>${escapeHtml(bp.name)}</strong></div>
      <div class="section-desc">${bp.builtin ? '内置' : '自定义'} · ${escapeHtml(bp.nodes.length)} 个节点</div>`;
    const apply = makeBtn('套用并运行', 'btn sm accent', async () => {
      const input = $('#blueprint-goal');
      const goal = input.value.trim();
      if (!goal) {
        input.focus();
        return showToast('请输入任务目标', 'warn');
      }
      apply.disabled = true;
      try {
        await api(`/api/blueprints/${encodeURIComponent(bp.id)}/apply`, {
          method: 'POST', body: { goal, cwd: $('#launch-cwd').value.trim() || state.default_cwd },
        });
        input.value = '';
        if (state.activeDrawer === 'blueprints') closeDrawer();
        await refreshSnapshot();
        fitToContent();
        showToast('工作流已启动');
      } catch (err) { reportError(err); }
      finally { apply.disabled = false; }
    });
    card.firstElementChild.appendChild(apply);
    list.appendChild(card);
  }
}

function selectedWorkflowId() {
  if (state.selectedIds.size !== 1) return;
  return state.nodeMap.get([...state.selectedIds][0])?.meta?.workflow_id;
}

async function exportReport() {
  const id = selectedWorkflowId();
  const query = id ? '?workflow_id=' + encodeURIComponent(id) : '';
  const { markdown, filename } = await api('/api/export/report' + query);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  showToast('复盘报告已开始下载');
}

function renderNotificationButton() {
  const btn = $('#btn-notify');
  const permission = window.Notification?.permission;
  btn.disabled = !permission || permission === 'denied' || permission === 'granted';
  btn.textContent = !permission ? '浏览器不支持通知' : permission === 'granted' ? '桌面通知已开启'
    : permission === 'denied' ? '通知已被浏览器阻止' : '开启桌面通知';
}

function notifyChanges(snap) {
  if (!state.snapshotReady || window.Notification?.permission !== 'granted') return;
  const pending = new Set(state.decisions.map((d) => d.id));
  for (const d of snap.decisions) {
    if (d.status === 'pending' && !pending.has(d.id)) new Notification('新的待处理决策', { body: d.title });
  }
  const tasks = snap.nodes.filter((n) => n.meta?.autopilot && n.type !== 'capsule');
  if (tasks.length && tasks.every((n) => n.status === 'Settled') && tasks.some((n) => {
    const prev = state.nodeMap.get(n.id);
    return prev?.status !== 'Settled' || prev.latest_run_id !== n.latest_run_id;
  })) new Notification('Autopilot 全部完成', { body: `${tasks.length} 个节点已完成` });
}

const requirementLabels = { pending: '待处理', in_progress: '进行中', verified: '已验证', unverified: '未验证', drifted: '已偏离' };
const assumptionLabels = { unverified: '未验证', confirmed: '已证实', refuted: '已证伪' };
const tones = { verified: 'ok', confirmed: 'ok', unverified: 'warn', drifted: 'danger', refuted: 'danger', in_progress: 'running', pending: 'muted' };

async function updateLedger(path, method, body, form) {
  await api(path, { method, body });
  form?.reset();
  await refreshSnapshot();
}

function renderLedger() {
  const workflow = selectedWorkflowId();
  const rows = state.requirements.filter((r) => !workflow || r.workflow_id === workflow);
  $('#requirements').classList.toggle('scrollable', rows.length > 6);
  const count = rows.filter((r) => r.status === 'verified').length;
  const progress = $('#ledger-progress');
  progress.textContent = (workflow || '全画布') + ' · 已验证 ' + count + '/' + rows.length;
  const bar = document.createElement('progress');
  bar.max = rows.length || 1;
  bar.value = count;
  progress.append(bar);

  const link = $('#assumption-form').elements.link;
  const ids = [...state.selectedIds].filter((id) => state.nodeMap.has(id));
  link.disabled = !ids.length;
  if (link.dataset.ids !== JSON.stringify(ids)) link.checked = false;
  link.dataset.ids = JSON.stringify(ids);
  const title = (id) => state.nodeMap.get(id)?.title || id || '无';
  $('#dependent-label').textContent = ids.length ? '关联下游 · ' + ids.map(title).join('、') : '选中节点后可关联下游';

  for (const [kind, items] of [['requirements', rows], ['assumptions', state.assumptions]]) {
    const list = $('#' + kind);
    list.replaceChildren();
    for (const row of items) {
      const path = '/api/' + kind + '/' + encodeURIComponent(row.id);
      const card = document.createElement('div');
      card.className = 'card-item';
      const actions = document.createElement('div');
      actions.className = 'card-item-actions';
      const patch = (status) => updateLedger(path, 'PATCH', { status }).catch((err) => {
        reportError(err);
        renderLedger();
      });
      if (kind === 'requirements') {
        card.textContent = row.text;
        const select = document.createElement('select');
        select.className = 'badge ' + tones[row.status];
        select.setAttribute('aria-label', '需求状态');
        for (const [value, label] of Object.entries(requirementLabels)) select.add(new Option(label, value));
        select.value = row.status;
        select.onchange = () => patch(select.value);
        actions.append(select);
      } else {
        card.dataset.assumption = row.id;
        card.innerHTML = `<div class="card-item-head"><strong>${escapeHtml(row.statement)}</strong>
          <span class="badge ${escapeHtml(tones[row.status])}">${escapeHtml(assumptionLabels[row.status])}</span></div>
          <div class="card-item-body">来源 · ${escapeHtml(title(row.source_node_id))}<br>下游 · ${escapeHtml(row.dependent_node_ids.map(title).join('、') || '无')}</div>`;
        for (const status of ['confirmed', 'refuted']) {
          if (row.status !== status) actions.append(makeBtn(assumptionLabels[status], 'btn sm', () => patch(status)));
        }
      }
      actions.append(makeBtn('删除', 'btn sm danger', () => updateLedger(path, 'DELETE').catch(reportError)));
      card.append(actions);
      list.append(card);
    }
  }
}

async function showEdge(id) {
  openDrawer('edge');
  state.edgeId = id;
  const form = $('#edge-form');
  form.hidden = true;
  $('#edge-title').textContent = '读取连线上下文…';
  $('#edge-input').textContent = $('#edge-warning').textContent = '';
  $('#edge-stats').textContent = $('#edge-preview').textContent = '';
  const data = await api('/api/edges/' + encodeURIComponent(id) + '/context');
  if (state.edgeId !== id || state.activeDrawer !== 'edge') return;
  $('#edge-title').textContent = data.source_title + ' → ' + data.target_title;
  $('#edge-stats').textContent = `本边裁剪前后约 ${data.unfiltered_tokens} → ${data.estimated_tokens} Token · 下游共约 ${data.target_total_tokens} Token · 本边占上游与 G-4 的 ${data.source_share_pct}%（规矩 ${data.g4_rules.length} 条）`;
  $('#edge-warning').textContent = data.budget_warning;
  $('#edge-input').textContent = data.compact_context_preview +
    (data.target_total_chars > data.compact_context_preview.length ? '\n…（仅展示前 6000 字符）' : '');
  $('#edge-preview').textContent = JSON.stringify(data.filtered_artifact, null, 2) ?? '暂无产出';
  const config = data.context_config;
  for (const box of form.elements.exclude) box.checked = !!config.excluded_fields?.includes(box.value);
  form.elements.max_summary_chars.value = config.max_summary_chars ?? '';
  form.elements.pinned_note.value = config.pinned_note || '';
  form.hidden = false;
}

function updateArenaInputs() {
  const form = $('#arena-form');
  const clis = new FormData(form).getAll('clis');
  const shell = clis.includes('shell');
  $('#arena-shell').classList.toggle('hidden', !shell);
  form.elements.command.required = shell;
  form.querySelector('button').disabled = clis.length < 2;
}

function openArena(id) {
  openDrawer('arena');
  const list = $('#arena-clis');
  const checked = new FormData($('#arena-form')).getAll('clis');
  list.replaceChildren();
  for (const cli of Object.values(state.available_clis)) {
    if (!cli.available) continue;
    const label = document.createElement('label');
    label.textContent = cli.label;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.name = 'clis';
    box.value = cli.id;
    box.checked = checked.includes(cli.id);
    label.prepend(box);
    list.append(label);
  }
  updateArenaInputs();
  refreshArenaHistory(id, true);
}

function refreshArenaHistory(id = $('#arena-history').value, force = false) {
  const history = $('#arena-history');
  const arenas = new Map();
  for (const node of state.nodes) {
    if (node.meta?.arena_id) arenas.set(node.meta.arena_id, node.prompt);
  }
  const options = JSON.stringify([...arenas]);
  if (history.dataset.options !== options) {
    history.dataset.options = options;
    history.replaceChildren();
    for (const [key, goal] of arenas) history.add(new Option(goal + ' · ' + key, key));
  }
  if (arenas.has(id)) history.value = id;
  else history.selectedIndex = arenas.size - 1;
  id = history.value;
  history.disabled = !id;
  const sig = JSON.stringify([id, ...state.nodes.filter((n) => id && n.meta?.arena_id === id)
    .map((n) => [n.id, n.status, n.latest_run_id, n.meta.arena_outcome, n.latest_artifact_id])]);
  if (!force && state.arenaSig === sig) return;
  state.arenaSig = sig;
  renderArena(id).catch(reportError);
}

async function renderArena(id) {
  const scores = $('#arena-scores');
  const seq = ++state.scoreSeq;
  if (scores.dataset.id !== id) {
    scores.dataset.id = id;
    scores.textContent = id ? '读取计分卡…' : '暂无竞速记录';
  }
  if (!id) return;
  const { scorecard } = await api('/api/arena/' + encodeURIComponent(id));
  if (seq !== state.scoreSeq || state.activeDrawer !== 'arena') return;
  const decided = scorecard.some((s) => s.arena_outcome === 'winner');
  scores.replaceChildren();
  for (const s of scorecard) {
    const card = document.createElement('div');
    card.className = 'card-item';
    const outcome = { winner: '胜出 · ', eliminated: '淘汰 · ' }[s.arena_outcome] || '';
    card.innerHTML = `<strong>${escapeHtml(s.cli_type)}</strong>
      <div class="card-item-body">${escapeHtml(outcome + (STATUS_LABELS[s.status] || s.status))}<br>${escapeHtml(duration(s.duration_ms))}
      <br>节点验真 · ${s.node_verified ? '通过' : '未确认'}　合入复验 · ${s.merge_verified ? '通过' : '未确认'}
      <br>实际变更 · ${s.has_changes ? escapeHtml(diffLabel(s)) : '<strong>⚠ 零变更</strong>'}<br>新增依赖 · ${escapeHtml(s.new_deps.join('、') || '无')}</div>`;
    if (!decided && ['ReadyToMerge', 'Settled'].includes(s.status)) {
      card.append(makeBtn('择优合入', 'btn sm primary', () => {
        if (!s.has_changes && scorecard.some((other) => other.has_changes) &&
            !confirm('该方案为零变更，其他候选有实际变更。仍要让该方案胜出并淘汰其他候选吗？')) return;
        selectWinner(id, s.node_id).catch(reportError);
      }));
    }
    scores.append(card);
  }
}

function selectWinner(id, winner_node_id, opts = {}) {
  return mergeWithConfirmation('/api/arena/' + encodeURIComponent(id) + '/select', { winner_node_id }, opts);
}

async function mergeWithConfirmation(path, body, { ignoreBudget, ignoreTaint }) {
  if (ignoreBudget) body.ignore_budget = true;
  if (ignoreTaint) body.ignore_taint = true;
  while (true) {
    try {
      await api(path, { method: 'POST', body });
      break;
    } catch (err) {
      if (err.status !== 409) throw err;
      const budget = err.message.startsWith('复杂度超额');
      const tainted = err.message.includes('受证伪假设污染');
      if (budget && !body.ignore_budget) {
        if (!confirm(err.message + '\n仍要允许超额合入吗？')) return;
        body.ignore_budget = true;
      } else if (tainted && !body.ignore_taint) {
        if (!confirm(err.message + '\n确认风险并合入吗？')) return;
        body.ignore_taint = true;
      } else throw err;
    }
  }
  await refreshSnapshot();
  showToast(body.winner_node_id ? '已择优合入' : '已合入');
}

function diffLabel(stats) {
  return '+' + stats.added_lines + '/-' + stats.deleted_lines + ' · ' + stats.changed_files_count + 'f';
}

const budgetLimits = ['max_diff_lines', 'max_changed_files'];

function readBudget(fields) {
  const budget = {};
  for (const key of budgetLimits) {
    if (fields[key].value !== '') budget[key] = fields[key].valueAsNumber;
  }
  const deps = fields.forbid_new_deps;
  if (deps.type === 'checkbox') budget.forbid_new_deps = deps.checked;
  else if (deps.value) budget.forbid_new_deps = deps.value === 'true';
  return budget;
}

function bindEvents() {
  $('#btn-ledger').onclick = () => openDrawer('ledger');
  $('#btn-arena').onclick = () => openArena();
  $('#requirement-form').onsubmit = (ev) => {
    ev.preventDefault();
    const form = ev.target;
    updateLedger('/api/requirements', 'POST', {
      text: form.elements.text.value.trim(), workflow_id: selectedWorkflowId(),
    }, form).catch(reportError);
  };
  $('#assumption-form').onsubmit = (ev) => {
    ev.preventDefault();
    const f = ev.target.elements;
    updateLedger('/api/assumptions', 'POST', {
      statement: f.statement.value.trim(), workflow_id: selectedWorkflowId(),
      dependent_node_ids: f.link.checked ? [...state.selectedIds] : [],
    }, ev.target).catch(reportError);
  };
  $('#edge-delete').onclick = async () => {
    const id = state.edgeId;
    try {
      await api('/api/edges/' + encodeURIComponent(id), { method: 'DELETE' });
      if (state.activeDrawer === 'edge' && state.edgeId === id) closeDrawer();
      await refreshSnapshot();
      showToast('连线已删除');
    } catch (err) { reportError(err); }
  };
  $('#edge-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const id = state.edgeId;
    const data = new FormData(ev.target);
    const context_config = {
      excluded_fields: data.getAll('exclude'),
      max_summary_chars: Number(data.get('max_summary_chars')) || undefined,
      pinned_note: data.get('pinned_note'),
    };
    try {
      await api('/api/edges/' + encodeURIComponent(id), { method: 'PATCH', body: { context_config } });
      if (state.activeDrawer === 'edge' && state.edgeId === id) await showEdge(id);
      showToast('裁剪规则已保存');
    } catch (err) { reportError(err); }
  };
  $('#arena-clis').onchange = updateArenaInputs;
  $('#arena-history').onchange = () => refreshArenaHistory();
  $('#arena-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const form = ev.target;
    const data = new FormData(form);
    const clis = data.getAll('clis');
    if (clis.length < 2) return;
    const body = {
      clis, goal: data.get('goal').trim(), verify_cmd: data.get('verify_cmd').trim(),
      command: clis.includes('shell') ? data.get('command').trim() : '',
      cwd: $('#launch-cwd').value.trim(),
    };
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      const { arena_id } = await api('/api/arena', { method: 'POST', body });
      form.reset();
      await refreshSnapshot();
      if (state.activeDrawer === 'arena') refreshArenaHistory(arena_id);
      showToast('竞速已开始');
    } catch (err) { reportError(err); }
    finally { updateArenaInputs(); }
  };

  const viewport = $('#viewport');

  $('#btn-blueprints').onclick = () => {
    $('#more-menu').classList.add('hidden');
    openDrawer('blueprints');
    $('#blueprint-goal').focus();
    loadBlueprints().catch(reportError);
  };
  $('#blueprint-save').onsubmit = async (ev) => {
    ev.preventDefault();
    const input = ev.target.elements.name;
    try {
      const workflow_id = selectedWorkflowId();
      await api('/api/blueprints', { method: 'POST', body: { name: input.value.trim(), workflow_id } });
      input.value = '';
      showToast(workflow_id ? '所选工作流已保存为模板' : '当前画布已保存为模板');
      await loadBlueprints();
    } catch (err) { reportError(err); }
  };
  $('#btn-report').onclick = () => {
    $('#more-menu').classList.add('hidden');
    exportReport().catch(reportError);
  };
  $('#btn-notify').onclick = async () => {
    try {
      await Notification.requestPermission();
      renderNotificationButton();
    } catch (err) { reportError(err); }
  };
  $('#switch-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const values = { run_timeout_seconds: $('#run-timeout').valueAsNumber, ...readBudget(ev.target.elements) };
    if (state.boardId) values.webhook_url = $('#webhook-url').value.trim();
    try {
      for (const [key, value] of Object.entries(values)) {
        if ((state.switches[key]?.value ?? '') !== value) {
          await api('/api/switches', { method: 'PATCH', body: { key, value } });
        }
      }
      await refreshSnapshot();
      showToast('运行与通知配置已保存');
    } catch (err) { reportError(err); }
  };

  // Cloud Auth Login Form
  $('#auth-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = $('#auth-token-input');
    const token = input.value.trim();
    if (!token) return;
    try {
      await api('/api/auth/login', { method: 'POST', body: { token } });
      input.value = '';
      $('#auth-overlay').classList.add('hidden');
      await initializeCanvas();
      showToast('已解锁进入画布', 'ok');
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  // One-Line Spotlight Launcher
  $('#launch-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const goalInput = $('#launch-goal');
    const cwdInput = $('#launch-cwd');
    const cliSelect = $('#launch-cli');
    const crossReview = Boolean($('#launch-cross-review')?.checked);
    const goal = goalInput.value.trim();
    if (!goal) return;

    try {
      const res = await api('/api/launch', {
        method: 'POST',
        body: {
          goal,
          cwd: cwdInput.value.trim() || state.default_cwd,
          cli: cliSelect.value,
          cross_review: crossReview,
        },
      });
      goalInput.value = '';
      showToast(
        `已智能拆解 ${res.nodes.length} 节点并启动${crossReview ? '（含双模型交叉审查）' : ''}`,
        'ok'
      );
      if (res.initial_run?.run_id) {
        openTerminalForRun(res.initial_run.run_id, res.nodes[0]?.title);
      }
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  // Pan canvas & dismiss popovers on blank click
  viewport.addEventListener('mousedown', (ev) => {
    if (ev.target !== viewport && ev.target !== $('#world')) return;
    $('#more-menu').classList.add('hidden');
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origPanX = state.panX;
    const origPanY = state.panY;
    let dragged = false;

    const onMove = (mEv) => {
      if (Math.abs(mEv.clientX - startX) > 3 || Math.abs(mEv.clientY - startY) > 3) dragged = true;
      state.panX = origPanX + (mEv.clientX - startX);
      state.panY = origPanY + (mEv.clientY - startY);
      applyTransform();
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (!dragged) {
        if (state.activeDrawer === 'inspector') closeDrawer();
        if (state.focusedNodeId) {
          state.focusedNodeId = null;
          state.draft = null;
          state.selectedIds.clear();
          renderNodes();
          renderEdges();
        }
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  // Zoom around cursor
  viewport.addEventListener(
    'wheel',
    (ev) => {
      if (ev.target.closest('.terminal-dock') || ev.target.closest('.floating-drawer')) return;
      ev.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const mx = ev.clientX - rect.left;
      const my = ev.clientY - rect.top;
      const factor = ev.deltaY < 0 ? 1.1 : 0.9;
      const nextZoom = Math.max(0.18, Math.min(2.0, state.zoom * factor));
      state.panX = mx - ((mx - state.panX) / state.zoom) * nextZoom;
      state.panY = my - ((my - state.panY) / state.zoom) * nextZoom;
      state.zoom = nextZoom;
      applyTransform();
    },
    { passive: false }
  );

  // Demo Scenario Bar buttons (only visible in AEC_DEMO_MODE)
  $('#btn-demo-loop').onclick = async () => {
    try {
      const { arena_id } = await api('/api/demo/launch-closed-loop', { method: 'POST', body: {} });
      await refreshSnapshot();
      fitToContent();
      openArena(arena_id);
      showToast('方案 A 胜出。打开守恒查看证伪影响，点击回归连线查看裁剪。');
    } catch (err) { reportError(err); }
  };

  $('#btn-demo-launch')?.addEventListener('click', async () => {
    try {
      await api('/api/demo/launch-pipeline', { method: 'POST', body: {} });
      await refreshSnapshot();
      fitToContent();
      showToast('已启动 18 节点 7 阶段长链路：4 路并行扇出 → 串行接力 → 多级汇流 → 发布', 'ok');
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  $('#btn-demo-rsi')?.addEventListener('click', async () => {
    try {
      await api('/api/demo/simulate-rsi', { method: 'POST', body: {} });
      $('#pulse-overlay').classList.remove('hidden');
      showToast('正在直播完整 RSI 自愈闭环（硬护栏回滚 → 蒸馏记忆 → 参谋提案）', 'warn');
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  $('#btn-demo-reset')?.addEventListener('click', async () => {
    try {
      await api('/api/demo/reset', { method: 'POST', body: {} });
      state.selectedIds.clear();
      closeDrawer();
      await refreshSnapshot();
      fitToContent();
      showToast('已重置为 18 节点 7 阶段多并行演示拓扑', 'ok');
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  // Dynamic Island & Evolution Pulse Overlay
  $('#rsi-island').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#pulse-overlay').classList.toggle('hidden');
  });
  $('#btn-close-pulse').addEventListener('click', () => {
    $('#pulse-overlay').classList.add('hidden');
  });
  $('#btn-demo-pulse').addEventListener('click', async () => {
    await api('/api/outer/demo-pulse', { method: 'POST', body: {} }).catch((e) =>
      showToast(e.message, 'danger')
    );
  });

  // ⌘K / Ctrl+K Spotlight Finder & Minimap click-to-pan
  $('#btn-cmdk')?.addEventListener('click', openCmdk);
  $('#cmdk-overlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'cmdk-overlay') closeCmdk();
  });
  $('#cmdk-input')?.addEventListener('input', (e) => {
    state.cmdkIndex = 0;
    renderCmdkList(e.target.value);
  });
  $('#cmdk-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeCmdk();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (state.cmdkMatches.length > 0) {
        state.cmdkIndex = (state.cmdkIndex + 1) % Math.min(14, state.cmdkMatches.length);
        renderCmdkList(e.target.value);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const len = Math.min(14, state.cmdkMatches.length);
      if (len > 0) {
        state.cmdkIndex = (state.cmdkIndex - 1 + len) % len;
        renderCmdkList(e.target.value);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const pick = state.cmdkMatches[state.cmdkIndex];
      if (pick) {
        closeCmdk();
        focusOnNode(pick.id);
        if (pick.type !== 'capsule') openDrawer('inspector');
      }
    }
  });
  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      const isHidden = $('#cmdk-overlay')?.classList.contains('hidden');
      if (isHidden) openCmdk();
      else closeCmdk();
    }
  });

  const panFromMinimapEvent = (ev) => {
    const b = state.minimapBounds;
    const svg = $('#minimap-svg');
    const vp = $('#viewport')?.getBoundingClientRect();
    if (!b || !svg || !vp) return;
    const rect = svg.getBoundingClientRect();
    const sx = ((ev.clientX - rect.left) / rect.width) * 180;
    const sy = ((ev.clientY - rect.top) / rect.height) * 108;
    const worldX = (sx - b.offX) / b.scale + b.minX;
    const worldY = (sy - b.offY) / b.scale + b.minY;
    state.panX = Math.round(vp.width / 2 - worldX * state.zoom);
    state.panY = Math.round(vp.height / 2 - worldY * state.zoom);
    applyTransform();
  };
  $('#minimap-box')?.addEventListener('mousedown', (ev) => {
    ev.stopPropagation();
    panFromMinimapEvent(ev);
    const onMove = (mEv) => panFromMinimapEvent(mEv);
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  // Top-right drawers & menu
  $('#btn-open-inbox').addEventListener('click', () => {
    $('#more-menu').classList.add('hidden');
    if (state.activeDrawer === 'inbox') closeDrawer();
    else openDrawer('inbox');
  });
  $('#btn-open-rules').addEventListener('click', () => {
    $('#more-menu').classList.add('hidden');
    if (state.activeDrawer === 'rules') closeDrawer();
    else openDrawer('rules');
  });
  $('#btn-close-drawer').addEventListener('click', closeDrawer);

  $('#btn-more-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#more-menu').classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.menu-wrap')) $('#more-menu').classList.add('hidden');
  });

  // Collapse capsule inside "More" menu
  $('#btn-collapse').addEventListener('click', async () => {
    $('#more-menu').classList.add('hidden');
    const ids = [...state.selectedIds];
    if (ids.length < 2) return;
    const title = prompt('胶囊名称：', `已完成任务组 (${ids.length})`);
    if (!title) return;
    try {
      await api('/api/capsules/collapse', { method: 'POST', body: { node_ids: ids, title } });
      state.selectedIds.clear();
      showToast('已收纳为成果胶囊，双击可随时展开', 'ok');
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  $('#btn-connect-mode').addEventListener('click', () => {
    $('#more-menu').classList.add('hidden');
    state.connectMode = !state.connectMode;
    state.connectSourceId = null;
    $('#btn-connect-mode').textContent = state.connectMode ? '连线模式：开' : '连线模式：关';
    if (state.connectMode) showToast('请依次点击上游节点和下游节点', 'ok');
  });

  $('#btn-auto-layout')?.addEventListener('click', () => {
    $('#more-menu').classList.add('hidden');
    autoLayoutDag().catch((e) => showToast(e.message, 'danger'));
  });

  $('#btn-rerun-stale')?.addEventListener('click', async () => {
    $('#more-menu').classList.add('hidden');
    try {
      const res = await api('/api/nodes/rerun-stale', { method: 'POST', body: {} });
      showToast(`已触发重算 ${res.queued_count} 个已过期下游节点`, 'ok');
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  $('#btn-fit').addEventListener('click', () => {
    $('#more-menu').classList.add('hidden');
    fitToContent();
  });

  // Inspector form
  const inspector = $('#inspector-form');
  for (const event of ['input', 'change']) {
    inspector.addEventListener(event, ({ target }) => {
      if (!target.name || !state.draft) return;
      state.draft.dirty.add(target.name);
      state.draft.revision++;
    });
  }
  inspector.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!state.focusedNodeId || !state.draft) return;
    const f = ev.target.elements;
    const draft = state.draft;
    const revision = draft.revision;
    const saved = await api(`/api/nodes/${state.focusedNodeId}`, {
      method: 'PATCH',
      body: {
        title: f.title.value,
        cli_type: f.cli_type.value,
        isolate_worktree: f.isolate_worktree.checked,
        cwd: f.cwd.value,
        meta: { budget: readBudget(f), owned_paths: f.owned_paths.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean) },
        prompt: f.prompt.value,
        command: f.command.value,
        verify_cmd: f.verify_cmd.value,
      },
    }).catch(reportError);
    if (saved && state.draft === draft && draft.revision === revision) {
      draft.dirty.clear();
      $('#draft-warning').classList.add('hidden');
      showToast('节点配置已保存', 'ok');
    }
  });

  $('#btn-delete-node').addEventListener('click', async () => {
    if (!state.focusedNodeId) return;
    await api(`/api/nodes/${state.focusedNodeId}`, { method: 'DELETE' });
    state.selectedIds.delete(state.focusedNodeId);
    state.focusedNodeId = null;
    closeDrawer();
  });

  // Rules form
  $('#memory-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target.elements;
    await api('/api/memory', {
      method: 'POST',
      body: { tier: 'pinned', rule_text: f.rule_text.value },
    });
    f.rule_text.value = '';
    showToast('已记入硬规矩，后续所有任务自动遵守', 'ok');
  });

  // Terminal dock
  $('#btn-toggle-dock').addEventListener('click', () => {
    const dock = $('#terminal-dock');
    const collapsed = dock.classList.toggle('collapsed');
    $('#btn-toggle-dock').textContent = collapsed ? '终端' : '收起';
  });

  $('#terminal-input-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!state.activeTerminalRunId) return;
    const input = $('#terminal-stdin');
    const text = input.value;
    if (!text) return;
    try {
      await api(`/api/runs/${state.activeTerminalRunId}/input`, {
        method: 'POST',
        body: { text: `${text}\n` },
      });
      input.value = '';
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });
}

function renderBoards() {
  const bar = $('#boards');
  bar.replaceChildren();
  bar.classList.toggle('hidden', !boards.length);
  if (!boards.length) return;
  for (const board of boards) {
    const tab = makeBtn(board.name, '', () => {
      if (board.id !== state.boardId) switchBoard(board.id).catch(reportError);
    });
    tab.title = board.name;
    if (board.id === state.boardId) tab.setAttribute('aria-current', 'page');
    bar.appendChild(tab);
  }
  bar.appendChild(makeBtn('+ 新建画布', '', async () => {
    const name = prompt('画布名称')?.trim();
    if (!name) return;
    try {
      const id = crypto.randomUUID();
      boards.push(await api('/api/boards', { method: 'POST', body: { id, name } }));
      renderBoards();
      await switchBoard(id);
    } catch (err) { reportError(err); }
  }));
  bar.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

async function switchBoard(id) {
  const bar = $('#boards');
  bar.inert = true;
  try {
    const snap = await api('/api/snapshot', {}, id);
    events?.close();
    clearTimeout(state.refreshTimer);
    clearTimeout(state.islandTimer);
    closeDrawer();
    closeCmdk();
    state = canvasState(id);
    for (const form of document.querySelectorAll('#drawer form')) form.reset();
    $('#node-budget').open = false;
    for (const el of document.querySelectorAll('#requirements, #assumptions, #ledger-progress, #edge-preview, #edge-input, #edge-warning, #edge-title, #edge-stats, #arena-history, #arena-scores, #arena-clis')) el.replaceChildren();
    delete $('#arena-history').dataset.options;
    state.arenaSig = null;
    delete $('#arena-scores').dataset.id;
    $('#more-menu').classList.add('hidden');
    $('#bus-dot').classList.remove('live');
    $('#nodes-layer').replaceChildren();
    $('#terminal-containers').replaceChildren();
    $('#terminal-dock').classList.add('collapsed');
    $('#btn-toggle-dock').textContent = '终端';
    $('#btn-connect-mode').textContent = '连线模式：关';
    $('#rsi-island').classList.remove('pulsing', 'tone-ok', 'tone-warn', 'tone-danger', 'tone-aurora');
    $('#island-sub').classList.add('hidden');
    $('#pulse-overlay').classList.add('hidden');
    $('#launch-form').reset();
    $('#blueprint-goal').value = '';
    $('#terminal-input-form').reset();
    applyTransform();
    renderBoards();
    applySnapshot(snap);
    connectSse();
  } finally {
    bar.inert = false;
  }
}

async function initializeCanvas() {
  ({ boards } = await api('/api/boards'));
  await switchBoard(boards.length ? 'default' : '');
}

async function refreshSnapshot() {
  const snap = await api('/api/snapshot');
  if (snap.ts && snap.ts < state.snapshotTime) return;
  applySnapshot(snap);
}

function applySnapshot(snap) {
  try { notifyChanges(snap); } catch (err) { console.warn(err); }
  state.snapshotReady = true;
  state.snapshotTime = snap.ts;
  state.nodes = snap.nodes || [];
  state.edges = snap.edges || [];
  state.runs = snap.runs || [];
  state.artifacts = snap.artifacts || [];
  state.nodeMap = new Map(state.nodes.map((n) => [n.id, n]));
  state.conflicts.clear();
  for (const { node_a, node_b, overlapping_paths } of snap.ownership_conflicts || []) {
    for (const [id, other] of [[node_a, node_b], [node_b, node_a]]) {
      const line = `与「${state.nodeMap.get(other)?.title || other}」重叠：${overlapping_paths.join('，')}`;
      const previous = state.conflicts.get(id);
      state.conflicts.set(id, previous ? previous + '\n' + line : line);
    }
  }
  state.artifactMap = new Map(state.artifacts.map((a) => [a.artifact_id, a]));
  state.runMap = new Map(state.runs.map((r) => [r.run_id, r]));
  state.decisions = snap.decisions || [];
  state.requirements = snap.requirements || [];
  state.assumptions = snap.assumptions || [];
  state.proposals = snap.proposals || [];
  state.switch_history = snap.switch_history || [];
  state.verifications = snap.verifications || [];
  state.memory_rules = snap.memory_rules || [];
  state.switches = snap.switches || {};
  state.telemetry = snap.telemetry || null;
  state.available_clis = snap.available_clis || {};
  state.default_cwd = snap.default_cwd || '';

  const cwdInput = $('#launch-cwd');
  if (cwdInput && !cwdInput.value) cwdInput.value = state.default_cwd;
  const verEl = $('#app-version');
  if (verEl && snap.version) verEl.textContent = `v${snap.version}`;
  const isDemo = Boolean(snap.demo_mode);
  $('#demo-badge')?.classList.toggle('hidden', !isDemo);
  $('#demo-bar')?.classList.toggle('hidden', !isDemo);
  renderAll();
  if (!state.hasAutoFitted && state.nodes.length > 0) {
    state.hasAutoFitted = true;
    fitToContent();
  }
}

function scheduleRefreshSnapshot() {
  if (state.refreshTimer) return;
  if (state.refreshing) {
    state.refreshPending = true;
    return;
  }
  const board = state;
  board.refreshTimer = setTimeout(async () => {
    board.refreshTimer = null;
    board.refreshing = true;
    try { await refreshSnapshot(); }
    catch (err) { if (board === state) console.error(err); }
    finally {
      board.refreshing = false;
      if (board === state && board.refreshPending) {
        board.refreshPending = false;
        scheduleRefreshSnapshot();
      }
    }
  }, 100);
}

function connectSse() {
  const query = state.boardId ? '?board=' + encodeURIComponent(state.boardId) : '';
  const es = new EventSource('/api/events' + query);
  events = es;
  es.addEventListener('hello', () => {
    if (events !== es) return;
    $('#bus-dot').classList.add('live');
    scheduleRefreshSnapshot();
  });
  es.addEventListener('bus', (ev) => {
    if (events !== es) return;
    try {
      const evt = JSON.parse(ev.data);
      if (evt.type === 'run.updated' && evt.payload?.lease_only) return;
      if (evt.type === 'rsi.pulse' && evt.payload) {
        triggerIslandPulse(evt.payload);
        return;
      }
    } catch {}
    scheduleRefreshSnapshot();
  });
  es.addEventListener('terminal', (ev) => {
    if (events !== es) return;
    const data = JSON.parse(ev.data);
    appendTerminalChunk(data.run_id, data.chunk);
  });
  es.onerror = () => {
    if (events === es) $('#bus-dot').classList.remove('live');
  };
}

async function main() {
  bindEvents();
  setInterval(() => {
    for (const el of document.querySelectorAll('[data-running]')) {
      const run = getRunById(el.dataset.running);
      if (run) el.textContent = runDuration(run);
    }
  }, 1000);
  await initializeCanvas();
  if (new URLSearchParams(window.location.search).get('pulse') === '1') {
    $('#pulse-overlay').classList.remove('hidden');
    triggerIslandPulse({
      stage: 'distill',
      tone: 'aurora',
      title: '定长蒸馏完成 · 注入新一代节点记忆',
      detail: '提炼高胜率引擎画像与边界约定',
    });
  }
}

main().catch(console.error);
