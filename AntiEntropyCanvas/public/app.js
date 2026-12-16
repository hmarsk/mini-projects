const state = {
  nodes: [],
  edges: [],
  runs: [],
  artifacts: [],
  decisions: [],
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
  activeDrawer: null, // null | 'inspector' | 'inbox' | 'rules'
  connectMode: false,
  connectSourceId: null,

  lruPool: new Map(),
  activeTerminalRunId: null,
  terminalOpenSeq: 0,
};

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
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, 3400);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function getArtifactById(id) {
  return state.artifacts.find((a) => a.artifact_id === id) || null;
}

function getRunById(id) {
  return state.runs.find((r) => r.run_id === id) || null;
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
}

function openDrawer(pane) {
  state.activeDrawer = pane;
  const drawer = $('#drawer');
  drawer.classList.remove('hidden');
  document.querySelectorAll('.drawer-pane').forEach((el) => el.classList.add('hidden'));
  $(`#pane-${pane}`).classList.remove('hidden');
  const titles = { inspector: '节点详情', inbox: '待处理', rules: '团队约定与自愈' };
  $('#drawer-title').textContent = titles[pane] || '详情';
}

function closeDrawer() {
  state.activeDrawer = null;
  $('#drawer').classList.add('hidden');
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
  if (['ReadyToMerge', 'WaitingInput'].includes(status)) return 'warn';
  if (['Failed', 'Conflict', 'Interrupted'].includes(status)) return 'danger';
  return 'muted';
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
  const node = state.nodes.find((n) => n.id === nodeId);
  if (!node) return null;
  if (node.collapsed_into) {
    return state.nodes.find((n) => n.id === node.collapsed_into) || null;
  }
  return node;
}

function renderCliPills() {
  const el = $('#cli-pills');
  el.innerHTML = '';
  for (const cli of Object.values(state.available_clis)) {
    const span = document.createElement('span');
    span.className = `badge ${cli.available ? 'ok' : 'muted'}`;
    span.textContent = `${cli.label}${cli.available ? ' ✓' : ''}`;
    el.appendChild(span);
  }
}

function renderEdges() {
  const svg = $('#edges-layer');
  const defs = svg.querySelector('defs');
  svg.innerHTML = '';
  if (defs) svg.appendChild(defs);
  const drawnPairs = new Set();

  for (const edge of state.edges) {
    const src = resolveAnchorNode(edge.source_id);
    const dst = resolveAnchorNode(edge.target_id);
    if (!src || !dst || src.id === dst.id) continue;
    const key = `${src.id}->${dst.id}`;
    if (drawnPairs.has(key)) continue;
    drawnPairs.add(key);

    const x1 = src.x + 316;
    const y1 = src.y + 76;
    const x2 = dst.x - 4;
    const y2 = dst.y + 76;
    const dx = Math.max(60, Math.abs(x2 - x1) * 0.45);
    const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    const art = edge.artifact_id ? getArtifactById(edge.artifact_id) : null;
    path.setAttribute('class', `edge-path ${art?.verified ? 'verified' : ''}`);
    svg.appendChild(path);
  }
}

function renderNodes() {
  const layer = $('#nodes-layer');
  layer.innerHTML = '';

  const nodes = visibleNodes();
  $('#empty-canvas').classList.toggle('hidden', nodes.length > 0);

  for (const node of nodes) {
    const card = document.createElement('div');
    const isSelected = state.selectedIds.has(node.id);
    card.className = `node-card ${node.type === 'capsule' ? 'capsule' : ''} status-${node.status} ${isSelected ? 'selected' : ''}`;
    card.style.left = `${node.x}px`;
    card.style.top = `${node.y}px`;
    card.dataset.id = node.id;

    const art = node.latest_artifact_id ? getArtifactById(node.latest_artifact_id) : null;
    const run = node.latest_run_id ? getRunById(node.latest_run_id) : null;

    const header = document.createElement('div');
    header.className = 'node-header';
    header.innerHTML = `
      <span class="node-title" title="${escapeHtml(node.title)}">${escapeHtml(node.title)}</span>
      <span class="badge ${statusBadgeClass(node.status)}">${escapeHtml(STATUS_LABELS[node.status] || node.status)}</span>
    `;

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

    card.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (state.connectMode) {
        handleConnectClick(node.id);
        return;
      }
      selectNode(node.id, ev.ctrlKey || ev.metaKey || ev.shiftKey, !(ev.ctrlKey || ev.metaKey || ev.shiftKey));
    });

    if (node.type === 'capsule') {
      card.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        api(`/api/capsules/${node.id}/expand`, { method: 'POST' }).catch((e) => showToast(e.message, 'danger'));
      });
    }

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

      if (node.status === 'ReadyToMerge' && run) {
        actions.appendChild(
          makeBtn('合入主干', 'btn sm accent', () => {
            api(`/api/runs/${run.run_id}/merge`, { method: 'POST', body: {} })
              .then(() => showToast(`「${node.title}」已合入并验收通过`, 'ok'))
              .catch((e) => showToast(e.message, 'danger'));
          })
        );
      }

      if (run) {
        actions.appendChild(makeBtn('终端', 'btn sm', () => openTerminalForRun(run.run_id, node.title)));
      }
    }

    footer.appendChild(actions);
    card.append(header, body, footer);
    layer.appendChild(card);
  }

  const collapseBtn = $('#btn-collapse');
  collapseBtn.textContent = `收纳选中节点为胶囊 (${state.selectedIds.size})`;
  collapseBtn.disabled = state.selectedIds.size < 2;
}

function renderInspector() {
  const form = $('#inspector-form');
  const node = state.nodes.find((n) => n.id === state.focusedNodeId);
  if (!node || node.type === 'capsule') return;

  form.elements.title.value = node.title || '';
  form.elements.cli_type.value = node.cli_type || 'shell';
  form.elements.isolate_worktree.checked = Boolean(node.isolate_worktree);
  form.elements.cwd.value = node.cwd || '';
  form.elements.prompt.value = node.prompt || '';
  form.elements.command.value = node.command || '';
  form.elements.verify_cmd.value = node.verify_cmd || '';

  const art = node.latest_artifact_id ? getArtifactById(node.latest_artifact_id) : null;
  $('#inspector-artifact').textContent = art
    ? `${art.summary}\n\n变更文件: ${art.changed_files.length ? art.changed_files.join(', ') : '(无)'}`
    : '暂无产出';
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
    actions.appendChild(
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

function renderAll() {
  renderCliPills();
  renderNodes();
  renderEdges();
  renderInspector();
  renderInbox();
  renderRulesAndHealth();
  renderTerminalTabs();
}

// ---------- Helpers ----------
function makeBtn(label, cls, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = cls;
  btn.textContent = label;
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

function bindEvents() {
  const viewport = $('#viewport');

  // One-Line Spotlight Launcher
  $('#launch-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const goalInput = $('#launch-goal');
    const cwdInput = $('#launch-cwd');
    const cliSelect = $('#launch-cli');
    const goal = goalInput.value.trim();
    if (!goal) return;

    try {
      const res = await api('/api/launch', {
        method: 'POST',
        body: {
          goal,
          cwd: cwdInput.value.trim() || state.default_cwd,
          cli: cliSelect.value,
        },
      });
      goalInput.value = '';
      showToast(`已启动自动编排（${res.primary_cli.toUpperCase()} → 自动验收）`, 'ok');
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
      if (!dragged && state.activeDrawer === 'inspector') closeDrawer();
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

  // Manual node creation inside "More" menu
  document.querySelectorAll('[data-add-cli]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      $('#more-menu').classList.add('hidden');
      const cliType = btn.dataset.addCli;
      const offset = visibleNodes().length * 36;
      const node = await api('/api/nodes', {
        method: 'POST',
        body: {
          type: 'cli',
          title: `${cliType.toUpperCase()} 任务 #${state.nodes.length + 1}`,
          cli_type: cliType,
          cwd: $('#launch-cwd').value.trim() || state.default_cwd,
          x: Math.round((160 - state.panX) / state.zoom + (offset % 240)),
          y: Math.round((140 - state.panY) / state.zoom + (offset % 180)),
        },
      });
      selectNode(node.id, false, true);
    });
  });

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

  $('#btn-fit').addEventListener('click', () => {
    $('#more-menu').classList.add('hidden');
    state.panX = 40;
    state.panY = 40;
    state.zoom = 1;
    applyTransform();
  });

  // Inspector form
  $('#inspector-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!state.focusedNodeId) return;
    const f = ev.target.elements;
    await api(`/api/nodes/${state.focusedNodeId}`, {
      method: 'PATCH',
      body: {
        title: f.title.value,
        cli_type: f.cli_type.value,
        isolate_worktree: f.isolate_worktree.checked,
        cwd: f.cwd.value,
        prompt: f.prompt.value,
        command: f.command.value,
        verify_cmd: f.verify_cmd.value,
      },
    });
    showToast('节点配置已保存', 'ok');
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

async function refreshSnapshot() {
  const snap = await api('/api/snapshot');
  state.nodes = snap.nodes || [];
  state.edges = snap.edges || [];
  state.runs = snap.runs || [];
  state.artifacts = snap.artifacts || [];
  state.decisions = snap.decisions || [];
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
  renderAll();
}

function connectSse() {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', () => $('#bus-dot').classList.add('live'));
  es.addEventListener('bus', () => refreshSnapshot().catch(console.error));
  es.addEventListener('terminal', (ev) => {
    const data = JSON.parse(ev.data);
    appendTerminalChunk(data.run_id, data.chunk);
  });
  es.onerror = () => $('#bus-dot').classList.remove('live');
}

async function main() {
  bindEvents();
  applyTransform();
  await refreshSnapshot();
  connectSse();
}

main().catch(console.error);
