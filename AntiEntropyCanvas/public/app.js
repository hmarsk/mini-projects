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

  // Canvas viewport transform
  panX: 40,
  panY: 40,
  zoom: 1,

  // Selection & interaction
  selectedIds: new Set(),
  focusedNodeId: null,
  connectMode: false,
  connectSourceId: null,

  // LRU Terminal Pool (budget from switch, default 4)
  lruPool: new Map(), // runId -> { runId, nodeTitle, el, content }
  activeTerminalRunId: null,
  terminalOpenSeq: 0,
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
  }, 3600);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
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
  const labels = {
    macro: '远景 · 健康灯',
    mid: '中景 · Artifact',
    micro: '近景 · 终端交互',
  };
  $('#zoom-tier-badge').textContent = labels[tier];
}

function focusOnNode(nodeId) {
  const node = state.nodes.find((n) => n.id === nodeId);
  if (!node) return;
  const vp = $('#viewport').getBoundingClientRect();
  state.zoom = Math.max(0.75, Math.min(1.1, state.zoom));
  state.panX = vp.width / 2 - (node.x + 155) * state.zoom;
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
  $('#btn-toggle-dock').textContent = '收起终端';

  const container = $('#terminal-containers');
  let entry;
  let needLoad = false;

  if (state.lruPool.has(runId)) {
    // Refresh LRU order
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
      if (state.activeTerminalRunId === oldestKey) {
        state.activeTerminalRunId = null;
      }
    }
    const pre = document.createElement('pre');
    pre.className = 'term-view';
    pre.textContent = '[loading ring buffer...]\n';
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
      if (state.lruPool.get(runId) !== entry) return; // Evicted while fetching
      entry.el.textContent = data.content || '(no output yet)';
      entry.el.scrollTop = entry.el.scrollHeight;
    } catch (err) {
      if (state.lruPool.get(runId) !== entry) return;
      entry.el.textContent = `[error] ${err.message}`;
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
  const nearBottom =
    entry.el.scrollHeight - entry.el.scrollTop - entry.el.clientHeight < 40;
  entry.el.textContent += chunk;
  if (nearBottom) {
    entry.el.scrollTop = entry.el.scrollHeight;
  }
}

function renderTerminalTabs() {
  const tabsEl = $('#terminal-tabs');
  tabsEl.innerHTML = '';
  for (const [runId, entry] of state.lruPool.entries()) {
    const isActive = runId === state.activeTerminalRunId;
    entry.el.classList.toggle('active', isActive);
    const btn = document.createElement('button');
    btn.className = `term-tab ${isActive ? 'active' : ''}`;
    btn.textContent = `${entry.nodeTitle} (${runId.slice(-4)})`;
    btn.onclick = () => {
      state.activeTerminalRunId = runId;
      renderTerminalTabs();
    };
    tabsEl.appendChild(btn);
  }
  $('#lru-budget-badge').textContent = `LRU ${state.lruPool.size}/${getLruBudget()}`;
}

// ---------- Rendering ----------
function renderCliPills() {
  const el = $('#cli-pills');
  el.innerHTML = '';
  for (const cli of Object.values(state.available_clis)) {
    const span = document.createElement('span');
    span.className = `badge ${cli.available ? 'ok' : 'muted'}`;
    span.textContent = `${cli.label}${cli.available ? ' ✓' : ''}`;
    span.title = cli.binary || '未检测到本机 CLI';
    el.appendChild(span);
  }
}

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
      <span class="badge ${statusBadgeClass(node.status)}">${escapeHtml(node.status)}</span>
    `;

    // Drag node
    header.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      selectNode(node.id, ev.ctrlKey || ev.metaKey || ev.shiftKey);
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
          api(`/api/nodes/${node.id}`, {
            method: 'PATCH',
            body: { x: node.x, y: node.y },
          }).catch(console.error);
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
      selectNode(node.id, ev.ctrlKey || ev.metaKey || ev.shiftKey);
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
        ? `胶囊成员: ${node.meta?.member_ids?.length || 0} 个节点 · 变更文件: ${art?.changed_files?.length || 0}`
        : `CLI: ${node.cli_type.toUpperCase()} · Worktree: ${node.isolate_worktree ? 'ON' : 'OFF'}${art ? ` · 文件: ${art.changed_files.length}` : ''}`;

    const summaryText = art
      ? art.summary
      : node.prompt || node.command || '点击右侧检查器配置 Prompt / 命令后运行';

    body.innerHTML = `
      <div>${escapeHtml(metaLine)}</div>
      <div class="node-summary">${escapeHtml(summaryText)}</div>
    `;

    const footer = document.createElement('div');
    footer.className = 'node-footer';
    const actions = document.createElement('div');
    actions.className = 'node-actions';

    if (node.type === 'capsule') {
      const expandBtn = makeBtn('展开回溯', 'btn sm accent', () => {
        api(`/api/capsules/${node.id}/expand`, { method: 'POST' }).catch((e) => showToast(e.message, 'danger'));
      });
      actions.appendChild(expandBtn);
    } else {
      const isRunning = ['Queued', 'Provisioning', 'Running', 'WaitingInput', 'Verifying'].includes(
        node.status
      );
      if (isRunning && run) {
        actions.appendChild(
          makeBtn('停止', 'btn sm danger', () => {
            api(`/api/runs/${run.run_id}/cancel`, { method: 'POST' }).catch((e) => showToast(e.message, 'danger'));
          })
        );
      } else {
        actions.appendChild(
          makeBtn('运行', 'btn sm primary', () => {
            api(`/api/nodes/${node.id}/run`, { method: 'POST' })
              .then((r) => openTerminalForRun(r.run_id, node.title))
              .catch((e) => showToast(e.message, 'danger'));
          })
        );
      }

      if (node.status === 'ReadyToMerge' && run) {
        actions.appendChild(
          makeBtn('串行合入', 'btn sm accent', () => {
            api(`/api/runs/${run.run_id}/merge`, { method: 'POST', body: {} })
              .then(() => showToast(`节点「${node.title}」合入并复验成功`, 'ok'))
              .catch((e) => showToast(e.message, 'danger'));
          })
        );
      }

      if (run) {
        actions.appendChild(
          makeBtn('终端', 'btn sm', () => openTerminalForRun(run.run_id, node.title))
        );
      }
    }

    footer.appendChild(actions);
    card.append(header, body, footer);
    layer.appendChild(card);
  }

  const collapseBtn = $('#btn-collapse');
  collapseBtn.textContent = `坍缩胶囊 (${state.selectedIds.size})`;
  collapseBtn.disabled = state.selectedIds.size < 2;
}

function renderInspector() {
  const empty = $('#inspector-empty');
  const form = $('#inspector-form');
  const node = state.nodes.find((n) => n.id === state.focusedNodeId);
  if (!node || node.type === 'capsule') {
    empty.classList.remove('hidden');
    form.classList.add('hidden');
    return;
  }
  empty.classList.add('hidden');
  form.classList.remove('hidden');

  form.elements.title.value = node.title || '';
  form.elements.cli_type.value = node.cli_type || 'shell';
  form.elements.isolate_worktree.checked = Boolean(node.isolate_worktree);
  form.elements.cwd.value = node.cwd || '';
  form.elements.prompt.value = node.prompt || '';
  form.elements.command.value = node.command || '';
  form.elements.verify_cmd.value = node.verify_cmd || '';

  const art = node.latest_artifact_id ? getArtifactById(node.latest_artifact_id) : null;
  $('#inspector-artifact').textContent = art ? JSON.stringify(art, null, 2) : '暂无产物';
}

function renderInbox() {
  const propList = $('#proposals-list');
  propList.innerHTML = '';
  const pendingProps = state.proposals.filter((p) => p.status === 'pending');

  if (state.proposals.length === 0) {
    propList.innerHTML = '<div class="empty-tip">暂无 M1 策略提案（可在 G-4 面板触发旁路巡检）。</div>';
  } else {
    for (const prop of state.proposals) {
      const item = document.createElement('div');
      item.className = 'card-item';
      item.innerHTML = `
        <div class="card-item-head">
          <strong>${escapeHtml(prop.title)}</strong>
          <span class="badge ${prop.status === 'pending' ? 'warn' : prop.status === 'approved' ? 'ok' : 'danger'}">${escapeHtml(prop.status)}</span>
        </div>
        <div class="card-item-body">${escapeHtml(prop.rationale)}${prop.switch_key ? `\n开关变更: ${prop.switch_key} = ${JSON.stringify(prop.proposed_value)}` : ''}</div>
      `;
      if (prop.status === 'pending') {
        const actions = document.createElement('div');
        actions.className = 'card-item-actions';
        actions.appendChild(
          makeBtn('采纳执行', 'btn sm primary', async () => {
            await api(`/api/proposals/${prop.id}/resolve`, {
              method: 'POST',
              body: { status: 'approved' },
            });
          })
        );
        actions.appendChild(
          makeBtn('驳回并 Pin 到 G-4', 'btn sm danger', async () => {
            const reason = prompt('请输入驳回理由（将写入冷却期，可选 Pin 到 G-4 免打扰）：');
            if (reason === null) return;
            await api(`/api/proposals/${prop.id}/resolve`, {
              method: 'POST',
              body: { status: 'rejected', reason, pin_rule: Boolean(reason.trim()) },
            });
          })
        );
        item.appendChild(actions);
      }
      propList.appendChild(item);
    }
  }

  const list = $('#decisions-list');
  list.innerHTML = '';
  const pendingDecs = state.decisions.filter((d) => d.status === 'pending');
  $('#inbox-count').textContent = String(pendingProps.length + pendingDecs.length);

  if (state.decisions.length === 0) {
    list.innerHTML = '<div class="empty-tip">暂无待处理决策事件。</div>';
    return;
  }

  for (const dec of state.decisions) {
    const item = document.createElement('div');
    item.className = 'card-item';
    item.innerHTML = `
      <div class="card-item-head">
        <strong>${escapeHtml(dec.title)}</strong>
        <span class="badge ${dec.status === 'pending' ? 'warn' : dec.status === 'approved' ? 'ok' : 'danger'}">${escapeHtml(dec.status)}</span>
      </div>
      <div class="card-item-body">${escapeHtml(dec.detail || dec.reason || '')}</div>
    `;
    const actions = document.createElement('div');
    actions.className = 'card-item-actions';

    if (dec.node_id) {
      actions.appendChild(makeBtn('定位节点', 'btn sm', () => focusOnNode(dec.node_id)));
    }
    if (dec.status === 'pending') {
      actions.appendChild(
        makeBtn('批准 (Approve)', 'btn sm primary', async () => {
          await api(`/api/decisions/${dec.id}/resolve`, {
            method: 'POST',
            body: { status: 'approved' },
          });
          if (dec.kind === 'merge' && dec.run_id) {
            await api(`/api/runs/${dec.run_id}/merge`, { method: 'POST', body: {} }).catch((e) =>
              alert(e.message)
            );
          }
        })
      );
      actions.appendChild(
        makeBtn('驳回并 Pin 到 G-4', 'btn sm danger', async () => {
          const reason = prompt('请输入驳回理由（将作为硬约束自动 Pin 入 G-4，供后续所有 CLI 遵守）：');
          if (reason === null) return;
          await api(`/api/decisions/${dec.id}/resolve`, {
            method: 'POST',
            body: { status: 'rejected', reason, pin_rule: Boolean(reason.trim()) },
          });
        })
      );
    }
    item.appendChild(actions);
    list.appendChild(item);
  }
}

function renderMemoryAndSwitches() {
  const tCard = $('#telemetry-card');
  const t = state.telemetry;
  if (t) {
    const settledPct = Math.round(t.settled_rate * 100);
    const conflictPct = Math.round(t.conflict_rate * 100);
    const budgetPct = Math.min(
      100,
      Math.round((t.g4_distilled_chars / Math.max(1, t.g4_distilled_budget)) * 100)
    );
    tCard.innerHTML = `
      <div class="card-item-head">
        <strong>成熟窗真值遥测 (Loss Mask = 0)</strong>
        <span class="badge mono tabular">${t.total_mature} 样本</span>
      </div>
      <div class="metric-bars">
        <div>
          <div class="metric-row"><span>Settled 验真通过率</span><span class="tabular">${settledPct}% (${t.settled}/${t.total_mature})</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${settledPct}%"></div></div>
        </div>
        <div>
          <div class="metric-row"><span>合入冲突率</span><span class="tabular">${conflictPct}% (${t.conflict}) · 失败 ${t.failed}</span></div>
          <div class="bar-track"><div class="bar-fill warn" style="width:${conflictPct}%"></div></div>
        </div>
        <div>
          <div class="metric-row"><span>G-4 定长记忆预算</span><span class="tabular">Pinned ${t.g4_pinned_count} · ${t.g4_distilled_chars}/${t.g4_distilled_budget}</span></div>
          <div class="bar-track"><div class="bar-fill blue" style="width:${budgetPct}%"></div></div>
        </div>
      </div>
    `;
  } else {
    tCard.innerHTML = '<div class="empty-tip">暂无成熟窗样本</div>';
  }

  const memList = $('#memory-list');
  memList.innerHTML = '';
  for (const r of state.memory_rules) {
    const item = document.createElement('div');
    item.className = 'card-item';
    item.innerHTML = `
      <div class="card-item-head">
        <span class="badge ${r.tier === 'pinned' ? 'warn' : 'muted'}">${r.tier}</span>
        <span class="badge mono">hits: ${r.hit_count}</span>
      </div>
      <div class="card-item-body">${escapeHtml(r.rule_text)}</div>
    `;
    const actions = document.createElement('div');
    actions.className = 'card-item-actions';
    actions.appendChild(
      makeBtn('停用瘦身', 'btn sm', () => {
        api(`/api/memory/${r.id}`, { method: 'PATCH', body: { active: false } }).catch(console.error);
      })
    );
    item.appendChild(actions);
    memList.appendChild(item);
  }

  const verList = $('#verifications-list');
  verList.innerHTML = '';
  const observingHist = state.switch_history.filter((h) => h.status === 'observing');
  for (const h of observingHist) {
    const item = document.createElement('div');
    item.className = 'card-item';
    item.innerHTML = `
      <div class="card-item-head">
        <span class="badge mono">${escapeHtml(h.switch_key)}: ${escapeHtml(JSON.stringify(h.previous_value))} → ${escapeHtml(JSON.stringify(h.new_value))}</span>
        <span class="badge warn">observing</span>
      </div>
      <div class="card-item-body">来源: ${escapeHtml(h.source)} · 等待成熟样本后由 M3 去噪验真。</div>
    `;
    verList.appendChild(item);
  }
  for (const v of state.verifications.slice(0, 8)) {
    const item = document.createElement('div');
    item.className = 'card-item';
    const cls = v.verdict === 'solidified' ? 'ok' : v.verdict === 'rolled_back' ? 'danger' : 'warn';
    item.innerHTML = `
      <div class="card-item-head">
        <span class="badge mono">${escapeHtml(v.switch_key)}</span>
        <span class="badge ${cls}">${escapeHtml(v.verdict)}</span>
      </div>
      <div class="card-item-body">${escapeHtml(v.rationale)}</div>
    `;
    verList.appendChild(item);
  }
  if (observingHist.length === 0 && state.verifications.length === 0) {
    verList.innerHTML = '<div class="empty-tip">暂无开关变更验真记录。</div>';
  }

  const swList = $('#switches-list');
  swList.innerHTML = '';
  for (const [key, entry] of Object.entries(state.switches)) {
    const item = document.createElement('div');
    item.className = 'card-item';
    item.innerHTML = `
      <div class="card-item-head">
        <span class="badge mono">${escapeHtml(key)}</span>
        <span class="badge ok">${escapeHtml(String(entry.value))}</span>
      </div>
      <div class="card-item-body">${escapeHtml(entry.description || '')}</div>
    `;
    swList.appendChild(item);
  }
}

function renderAll() {
  renderCliPills();
  renderNodes();
  renderEdges();
  renderInspector();
  renderInbox();
  renderMemoryAndSwitches();
  renderTerminalTabs();
}

// ---------- Helpers & Interactions ----------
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

function selectNode(id, multi) {
  if (multi) {
    if (state.selectedIds.has(id)) state.selectedIds.delete(id);
    else state.selectedIds.add(id);
  } else {
    state.selectedIds = new Set([id]);
  }
  state.focusedNodeId = id;
  renderNodes();
  renderInspector();
}

async function handleConnectClick(nodeId) {
  if (!state.connectSourceId) {
    state.connectSourceId = nodeId;
    $('#btn-connect-mode').textContent = '连线模式: 请点目标节点';
    return;
  }
  if (state.connectSourceId === nodeId) {
    state.connectSourceId = null;
    $('#btn-connect-mode').textContent = '连线模式: 请点源节点';
    return;
  }
  try {
    await api('/api/edges', {
      method: 'POST',
      body: { source_id: state.connectSourceId, target_id: nodeId, label: 'artifact' },
    });
  } catch (err) {
    alert(err.message);
  }
  state.connectSourceId = null;
  state.connectMode = false;
  $('#btn-connect-mode').textContent = '连线模式: 关';
}

function bindEvents() {
  const viewport = $('#viewport');

  // Pan canvas
  viewport.addEventListener('mousedown', (ev) => {
    if (ev.target !== viewport && ev.target !== $('#world')) return;
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origPanX = state.panX;
    const origPanY = state.panY;

    const onMove = (mEv) => {
      state.panX = origPanX + (mEv.clientX - startX);
      state.panY = origPanY + (mEv.clientY - startY);
      applyTransform();
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  // Zoom around cursor
  viewport.addEventListener(
    'wheel',
    (ev) => {
      if (ev.target.closest('.terminal-dock')) return;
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

  // Add CLI node buttons
  document.querySelectorAll('[data-add-cli]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cliType = btn.dataset.addCli;
      const offset = visibleNodes().length * 36;
      const node = await api('/api/nodes', {
        method: 'POST',
        body: {
          type: 'cli',
          title: `${cliType.toUpperCase()} 节点 #${state.nodes.length + 1}`,
          cli_type: cliType,
          cwd: state.default_cwd,
          x: Math.round((160 - state.panX) / state.zoom + (offset % 240)),
          y: Math.round((140 - state.panY) / state.zoom + (offset % 180)),
        },
      });
      selectNode(node.id, false);
    });
  });

  // Collapse capsule
  $('#btn-collapse').addEventListener('click', async () => {
    const ids = [...state.selectedIds];
    if (ids.length < 2) return;
    const title = prompt('输入成果胶囊名称：', `成果胶囊 (${ids.length} 节点)`);
    if (!title) return;
    try {
      await api('/api/capsules/collapse', { method: 'POST', body: { node_ids: ids, title } });
      state.selectedIds.clear();
    } catch (err) {
      alert(err.message);
    }
  });

  // Connect mode
  $('#btn-connect-mode').addEventListener('click', () => {
    state.connectMode = !state.connectMode;
    state.connectSourceId = null;
    $('#btn-connect-mode').textContent = state.connectMode
      ? '连线模式: 请点源节点'
      : '连线模式: 关';
  });

  // Fit view
  $('#btn-fit').addEventListener('click', () => {
    state.panX = 40;
    state.panY = 40;
    state.zoom = 1;
    applyTransform();
  });

  // Side tabs
  document.querySelectorAll('.side-tabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.side-tabs .tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      tab.classList.add('active');
      $(`#pane-${tab.dataset.tab}`).classList.add('active');
    });
  });

  // Inspector submit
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
  });

  $('#btn-delete-node').addEventListener('click', async () => {
    if (!state.focusedNodeId) return;
    await api(`/api/nodes/${state.focusedNodeId}`, { method: 'DELETE' });
    state.selectedIds.delete(state.focusedNodeId);
    state.focusedNodeId = null;
  });

  // Memory add & Outer-loop triggers (M1 / M4)
  $('#memory-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target.elements;
    await api('/api/memory', {
      method: 'POST',
      body: { tier: f.tier.value, rule_text: f.rule_text.value },
    });
    f.rule_text.value = '';
  });

  $('#btn-run-m1').addEventListener('click', async () => {
    const res = await api('/api/outer/m1/analyze', { method: 'POST', body: {} });
    showToast(
      `M1 旁路参谋完成：新增 ${res.submitted_count} 条 G-1 提案（限流跳过 ${res.skipped.length} 条）`,
      res.submitted_count > 0 ? 'warn' : 'ok'
    );
  });

  $('#btn-run-m3').addEventListener('click', async () => {
    const res = await api('/api/outer/m3/verify', { method: 'POST', body: {} });
    showToast(
      `M3 去噪验真完成：固化 ${res.solidified} · 自动回滚 ${res.rolled_back} · 观测中 ${res.observing}`,
      res.rolled_back > 0 ? 'danger' : 'ok'
    );
  });

  $('#btn-run-m4').addEventListener('click', async () => {
    const res = await api('/api/outer/m4/distill', { method: 'POST', body: {} });
    showToast(
      `M4 定长蒸馏完成：刷新 ${res.inserted.length} 条经验（${res.used_chars}/${res.budget_chars} chars）`,
      'ok'
    );
  });

  // Terminal dock toggle & stdin
  $('#btn-toggle-dock').addEventListener('click', () => {
    const dock = $('#terminal-dock');
    const collapsed = dock.classList.toggle('collapsed');
    $('#btn-toggle-dock').textContent = collapsed ? '展开终端' : '收起终端';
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
      alert(err.message);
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
  renderAll();
}

function connectSse() {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', () => {
    $('#bus-dot').classList.add('live');
  });
  es.addEventListener('bus', () => {
    refreshSnapshot().catch(console.error);
  });
  es.addEventListener('terminal', (ev) => {
    const data = JSON.parse(ev.data);
    appendTerminalChunk(data.run_id, data.chunk);
  });
  es.onerror = () => {
    $('#bus-dot').classList.remove('live');
  };
}

async function main() {
  bindEvents();
  applyTransform();
  await refreshSnapshot();
  connectSse();
}

main().catch(console.error);
