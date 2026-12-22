import { buildCompactContext, formatUpstreamArtifact } from './adapters.mjs';
import { isSafeWebhookUrl } from './notifier.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { detectOwnershipConflicts } from './planner.mjs';

export const SCHEMA_VERSION = '1.0';
export const MAX_ARTIFACT_SUMMARY_CHARS = 3200; // ~1k tokens hard cap
export const MAX_DISTILLED_MEMORY_CHARS = 4800; // ~1.5k tokens hard cap

export function computeContextFingerprint(upstreamArtifacts) {
  const inputs = upstreamArtifacts.map(({ source_node_id, artifact }) => {
    const { summary, changed_files, assertions, open_risks, pinned_note, artifact_id, verified } = artifact;
    return { source_node_id, artifact: { summary, changed_files, assertions, open_risks, pinned_note, artifact_id, verified } };
  });
  const json = JSON.stringify(inputs, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value);
  return crypto.createHash('sha256').update(json).digest('hex');
}

export const SWITCH_REGISTRY = Object.freeze({
  max_diff_lines: { category: 'complexity', m3_verify: false },
  max_changed_files: { category: 'complexity', m3_verify: false },
  forbid_new_deps: { category: 'complexity', m3_verify: false },
  max_concurrent_runs: { category: 'execution', m3_verify: true, metric: 'conflict_rate' },
  enforce_worktree_isolation: { category: 'isolation', m3_verify: true, metric: 'git_failure_rate' },
  auto_verify_on_merge: { category: 'verification', m3_verify: true, metric: 'settled_rate' },
  run_timeout_seconds: { category: 'execution', m3_verify: false },
  lru_terminal_budget: { category: 'ui', m3_verify: false },
  stale_node_hours: { category: 'ui', m3_verify: false },
  webhook_url: { category: 'notification', m3_verify: false },
});

export const RUN_STATUS = Object.freeze({
  QUEUED: 'Queued',
  PROVISIONING: 'Provisioning',
  RUNNING: 'Running',
  WAITING_INPUT: 'WaitingInput',
  CANCELLING: 'Cancelling',
  CANCELLED: 'Cancelled',
  VERIFYING: 'Verifying',
  READY_TO_MERGE: 'ReadyToMerge',
  MERGING: 'Merging',
  SETTLED: 'Settled',
  STALE: 'Stale',
  CONFLICT: 'Conflict',
  FAILED: 'Failed',
  INTERRUPTED: 'Interrupted',
});

export function genId(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export function sanitizeArtifactEnvelope(input) {
  const summaryRaw = String(input.summary ?? '').trim();
  const summary =
    summaryRaw.length > MAX_ARTIFACT_SUMMARY_CHARS
      ? `${summaryRaw.slice(0, MAX_ARTIFACT_SUMMARY_CHARS - 24)}\n...[truncated <=1k tok]`
      : summaryRaw;

  const changedFiles = Array.isArray(input.changed_files)
    ? [...new Set(input.changed_files.map((f) => String(f).trim()).filter(Boolean))].slice(0, 200)
    : [];

  const openRisks = Array.isArray(input.open_risks)
    ? input.open_risks.map((r) => String(r).trim()).filter(Boolean).slice(0, 20)
    : [];

  const assertions =
    input.assertions && typeof input.assertions === 'object' ? input.assertions : {};

  return {
    schema_version: SCHEMA_VERSION,
    artifact_id: input.artifact_id || genId('art'),
    run_id: String(input.run_id || ''),
    node_id: String(input.node_id || ''),
    base_sha: String(input.base_sha || ''),
    head_sha: String(input.head_sha || ''),
    summary: summary || '(empty summary)',
    changed_files: changedFiles,
    assertions,
    open_risks: openRisks,
    raw_log_ref: String(input.raw_log_ref || ''),
    verified: Boolean(input.verified),
    created_at: input.created_at || nowIso(),
  };
}

function validateOwnership(paths) {
  if (paths !== undefined && (!Array.isArray(paths) ||
      paths.some((p) => typeof p !== 'string' || !p.trim()))) {
    throw new Error('owned_paths must be an array of non-empty strings');
  }
}

function validateBudget(budget = {}) {
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) throw new Error('Invalid budget');
  for (const [key, value] of Object.entries(budget)) {
    if (SWITCH_REGISTRY[key]?.category !== 'complexity' ||
        (key === 'forbid_new_deps' ? typeof value !== 'boolean' : !Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`Invalid budget: ${key}`);
    }
  }
}

/**
 * Star-Topology Single Source of Truth Bus G.
 * Enforces single-writer serialization via synchronous DatabaseSync (WAL mode)
 * and broadcasts incremental events to spatial canvas projections.
 */
export class StrategyBusG extends EventEmitter {
  constructor(dbPath) {
    super();
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,            -- cli | gate | capsule | note
        title TEXT NOT NULL,
        cli_type TEXT NOT NULL DEFAULT 'shell', -- claude | codex | gemini | shell | none
        prompt TEXT NOT NULL DEFAULT '',
        command TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        verify_cmd TEXT NOT NULL DEFAULT '',
        isolate_worktree INTEGER NOT NULL DEFAULT 1,
        x REAL NOT NULL DEFAULT 120,
        y REAL NOT NULL DEFAULT 120,
        width REAL NOT NULL DEFAULT 300,
        height REAL NOT NULL DEFAULT 170,
        status TEXT NOT NULL DEFAULT 'Idle',
        collapsed_into TEXT,           -- capsule node id if collapsed
        archived INTEGER NOT NULL DEFAULT 0,
        latest_run_id TEXT,
        latest_artifact_id TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS requirements (
        id TEXT PRIMARY KEY, workflow_id TEXT, text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_progress','verified','unverified','drifted')),
        node_id TEXT, evidence_run_id TEXT, evidence_note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assumptions (
        id TEXT PRIMARY KEY, workflow_id TEXT, statement TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'unverified' CHECK(status IN ('unverified','confirmed','refuted')),
        source_node_id TEXT, dependent_node_ids_json TEXT NOT NULL DEFAULT '[]',
        evidence_note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS edges (
        context_config_json TEXT NOT NULL DEFAULT '{}',
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        artifact_id TEXT,
        label TEXT NOT NULL DEFAULT 'artifact',
        created_at TEXT NOT NULL,
        UNIQUE(source_id, target_id),
        FOREIGN KEY (source_id) REFERENCES nodes(id) ON DELETE CASCADE,
        FOREIGN KEY (target_id) REFERENCES nodes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        cli_type TEXT NOT NULL,
        status TEXT NOT NULL,
        base_sha TEXT NOT NULL DEFAULT '',
        head_sha TEXT NOT NULL DEFAULT '',
        branch_name TEXT NOT NULL DEFAULT '',
        worktree_path TEXT NOT NULL DEFAULT '',
        port_offset INTEGER NOT NULL DEFAULT 0,
        pid INTEGER,
        exit_code INTEGER,
        raw_log_ref TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        context_fingerprint TEXT,
        lease_expires_at TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        base_sha TEXT NOT NULL DEFAULT '',
        head_sha TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL,
        changed_files_json TEXT NOT NULL DEFAULT '[]',
        assertions_json TEXT NOT NULL DEFAULT '{}',
        open_risks_json TEXT NOT NULL DEFAULT '[]',
        raw_log_ref TEXT NOT NULL DEFAULT '',
        verified INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS artifacts_by_run ON artifacts(run_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,            -- merge | interrupt | policy | plan
        node_id TEXT,
        run_id TEXT,
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
        reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS memory_rules (
        id TEXT PRIMARY KEY,
        tier TEXT NOT NULL DEFAULT 'pinned', -- pinned | distilled
        rule_text TEXT NOT NULL,
        source_decision_id TEXT,
        hit_count INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_hit_at TEXT
      );

      CREATE TABLE IF NOT EXISTS blueprints (
        id TEXT PRIMARY KEY,
        definition TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS switches (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        kind TEXT NOT NULL,            -- switch_tuning | cli_routing | rule_pruning
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        switch_key TEXT,
        proposed_value_json TEXT,
        evidence_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
        reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS switch_history (
        id TEXT PRIMARY KEY,
        switch_key TEXT NOT NULL,
        previous_value_json TEXT,
        new_value_json TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual', -- proposal | manual | rollback
        proposal_id TEXT,
        status TEXT NOT NULL DEFAULT 'observing', -- observing | solidified | rolled_back | superseded
        baseline_json TEXT NOT NULL DEFAULT '{}',
        after_run_rowid INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        verified_at TEXT
      );

      CREATE TABLE IF NOT EXISTS verifications (
        id TEXT PRIMARY KEY,
        switch_history_id TEXT NOT NULL,
        switch_key TEXT NOT NULL,
        verdict TEXT NOT NULL,         -- observing | solidified | rolled_back
        rationale TEXT NOT NULL,
        baseline_json TEXT NOT NULL DEFAULT '{}',
        observed_json TEXT NOT NULL DEFAULT '{}',
        rollback_executed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `);

    try { this.db.exec('ALTER TABLE runs ADD COLUMN context_fingerprint TEXT'); } catch {}
    try { this.db.exec("ALTER TABLE edges ADD COLUMN context_config_json TEXT NOT NULL DEFAULT '{}'"); } catch {}

    const setMeta = this.db.prepare(
      'INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)'
    );
    setMeta.run('schema_version', SCHEMA_VERSION);

    // Default outer-loop switches (Knob defaults)
    const defaults = [
      ['max_diff_lines', 0, '最大增删行数，0 表示不限'],
      ['max_changed_files', 0, '最大变更文件数，0 表示不限'],
      ['forbid_new_deps', false, '禁止新增依赖'],
      ['run_timeout_seconds', 600, '运行超时秒数，0 表示禁用'],
      ['max_concurrent_runs', 3, '内循环最大并发 CLI 数量'],
      ['enforce_worktree_isolation', true, 'Git 仓库节点默认开启 Worktree 隔离'],
      ['auto_verify_on_merge', true, '串行合入队列强制执行组合复验'],
      ['lru_terminal_budget', 4, '前端画布最多同时保活的终端实例数'],
      ['stale_node_hours', 24, '孤立节点标黄归档提醒阈值（小时）'],
    ];
    const insertSwitch = this.db.prepare(
      'INSERT OR IGNORE INTO switches (key, value_json, description, updated_at) VALUES (?, ?, ?, ?)'
    );
    const ts = nowIso();
    for (const [k, v, desc] of defaults) {
      insertSwitch.run(k, JSON.stringify(v), desc, ts);
    }
  }

  close() {
    this.db.close();
  }

  _emitChange(type, payload) {
    this.emit('bus:event', { type, payload, ts: nowIso() });
  }

  // ---------- Switches ----------
  getSwitches() {
    const rows = this.db.prepare('SELECT key, value_json, description, updated_at FROM switches').all();
    const out = {};
    for (const r of rows) {
      out[r.key] = {
        value: JSON.parse(r.value_json),
        description: r.description,
        updated_at: r.updated_at,
      };
    }
    return out;
  }

  setSwitch(key, value, { source = 'manual', proposalId = null, recordHistory = true } = {}) {
    const k = String(key || '').trim();
    if (!k) throw new Error('Switch key is required');
    if (SWITCH_REGISTRY[k]?.category === 'complexity') validateBudget({ [k]: value });
    if (k === 'webhook_url' && value !== '' && !isSafeWebhookUrl(value)) {
      throw new Error('webhook_url 必须是安全的 HTTP(S) 地址，默认禁止私网和本机地址，可用空字符串清空');
    }
    if (k === 'run_timeout_seconds') {
      if (!Number.isFinite(value) || value < 0 || value * 1000 > 2147483647) {
        throw new Error('Invalid run_timeout_seconds');
      }
    } else if (['max_concurrent_runs', 'lru_terminal_budget', 'stale_node_hours'].includes(k)) {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 1000) {
        throw new Error(`Switch ${k} must be an integer between 1 and 1000`);
      }
      value = n;
    } else if (['enforce_worktree_isolation', 'auto_verify_on_merge'].includes(k)) {
      if (typeof value !== 'boolean') {
        throw new Error(`Switch ${k} must be a boolean`);
      }
    }
    const prevRow = this.db.prepare('SELECT value_json FROM switches WHERE key = ?').get(k);
    const prevJson = prevRow ? prevRow.value_json : null;
    const newJson = JSON.stringify(value);
    const ts = nowIso();

    this.db
      .prepare(
        `INSERT INTO switches (key, value_json, description, updated_at)
         VALUES (?, ?, COALESCE((SELECT description FROM switches WHERE key = ?), ''), ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(k, newJson, k, ts);

    if (recordHistory && prevJson !== newJson && SWITCH_REGISTRY[k]?.m3_verify !== false) {
      // Mark any older still-observing change on the same switch_key as superseded
      this.db
        .prepare(
          "UPDATE switch_history SET status = 'superseded', verified_at = ? WHERE switch_key = ? AND status = 'observing'"
        )
        .run(ts, k);

      const baseline = this.getMatureTelemetry({ gitOnly: SWITCH_REGISTRY[k]?.metric === 'git_failure_rate' });
      const maxRunRow = this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS max_id FROM runs').get();
      const afterRunRowid = Number(maxRunRow?.max_id || 0);
      const histStatus = source === 'rollback' ? 'solidified' : 'observing';
      this.db
        .prepare(
          `INSERT INTO switch_history (
            id, switch_key, previous_value_json, new_value_json, source, proposal_id,
            status, baseline_json, after_run_rowid, created_at, verified_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          genId('swh'),
          k,
          prevJson,
          newJson,
          source,
          proposalId,
          histStatus,
          JSON.stringify({
            total_mature: baseline.total_mature,
            settled_rate: baseline.settled_rate,
            conflict_rate: baseline.conflict_rate,
            failed: baseline.failed,
            git_fallback: baseline.git_fallback,
            conflict: baseline.conflict,
          }),
          afterRunRowid,
          ts,
          histStatus === 'solidified' ? ts : null
        );
    }

    const sw = this.getSwitches();
    this._emitChange('switches.updated', sw);
    return sw;
  }

  // ---------- Nodes ----------
  createNode(input) {
    validateBudget(input.meta?.budget);
    validateOwnership(input.meta?.owned_paths);
    const id = input.id || genId('node');
    const ts = nowIso();
    const node = {
      id,
      type: input.type || 'cli',
      title: String(input.title || 'Untitled Node'),
      cli_type: input.cli_type || (input.type === 'cli' ? 'shell' : 'none'),
      prompt: String(input.prompt || ''),
      command: String(input.command || ''),
      cwd: String(input.cwd || ''),
      verify_cmd: String(input.verify_cmd || ''),
      isolate_worktree: input.isolate_worktree === false ? 0 : 1,
      x: Number.isFinite(Number(input.x)) ? Number(input.x) : 120,
      y: Number.isFinite(Number(input.y)) ? Number(input.y) : 120,
      width: Number.isFinite(Number(input.width)) ? Number(input.width) : 310,
      height: Number.isFinite(Number(input.height)) ? Number(input.height) : 180,
      status: input.status || 'Idle',
      collapsed_into: input.collapsed_into || null,
      archived: input.archived ? 1 : 0,
      latest_run_id: input.latest_run_id || null,
      latest_artifact_id: input.latest_artifact_id || null,
      meta_json: JSON.stringify(input.meta || {}),
      created_at: ts,
      updated_at: ts,
    };

    this.db
      .prepare(
        `INSERT INTO nodes (
          id, type, title, cli_type, prompt, command, cwd, verify_cmd,
          isolate_worktree, x, y, width, height, status, collapsed_into,
          archived, latest_run_id, latest_artifact_id, meta_json, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )`
      )
      .run(
        node.id,
        node.type,
        node.title,
        node.cli_type,
        node.prompt,
        node.command,
        node.cwd,
        node.verify_cmd,
        node.isolate_worktree,
        node.x,
        node.y,
        node.width,
        node.height,
        node.status,
        node.collapsed_into,
        node.archived,
        node.latest_run_id,
        node.latest_artifact_id,
        node.meta_json,
        node.created_at,
        node.updated_at
      );

    const hydrated = this.getNode(id);
    this._emitChange('node.created', hydrated);
    return hydrated;
  }

  _hydrateNode(row) {
    if (!row) return null;
    return {
      ...row,
      isolate_worktree: Boolean(row.isolate_worktree),
      archived: Boolean(row.archived),
      meta: JSON.parse(row.meta_json || '{}'),
    };
  }

  getNode(id) {
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id);
    return this._hydrateNode(row);
  }

  listNodes({ includeArchived = false } = {}) {
    const rows = includeArchived
      ? this.db.prepare('SELECT * FROM nodes ORDER BY created_at ASC').all()
      : this.db.prepare('SELECT * FROM nodes WHERE archived = 0 ORDER BY created_at ASC').all();
    return rows.map((r) => this._hydrateNode(r));
  }

  listNodesByArena(arenaId) {
    if (!arenaId) return [];
    return this.db.prepare("SELECT * FROM nodes WHERE json_extract(meta_json, '$.arena_id') = ? ORDER BY created_at, rowid")
      .all(arenaId).map((row) => this._hydrateNode(row));
  }

  getArenaRunData(ids) {
    const runs = new Map();
    const artifacts = new Map();
    if (ids.length) {
      const params = ids.map(() => '?').join(',');
      for (const row of this.db.prepare('SELECT * FROM runs WHERE run_id IN (' + params + ')').all(...ids)) {
        runs.set(row.run_id, row);
      }
      const rows = this.db.prepare(`SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY run_id ORDER BY created_at DESC, rowid DESC) AS rank
        FROM artifacts WHERE run_id IN (${params})
      ) WHERE rank = 1`).all(...ids);
      for (const row of rows) artifacts.set(row.run_id, this._hydrateArtifact(row));
    }
    return { runs, artifacts };
  }

  updateNode(id, patch) {
    const existing = this.getNode(id);
    if (!existing) return null;

    const allowed = [
      'title',
      'cli_type',
      'prompt',
      'command',
      'cwd',
      'verify_cmd',
      'isolate_worktree',
      'x',
      'y',
      'width',
      'height',
      'status',
      'collapsed_into',
      'archived',
      'latest_run_id',
      'latest_artifact_id',
    ];
    const sets = [];
    const params = [];

    for (const key of allowed) {
      if (patch[key] !== undefined) {
        sets.push(`${key} = ?`);
        if (key === 'isolate_worktree' || key === 'archived') {
          params.push(patch[key] ? 1 : 0);
        } else {
          params.push(patch[key]);
        }
      }
    }
    if (patch.meta !== undefined) {
      validateBudget(patch.meta?.budget);
      validateOwnership(patch.meta?.owned_paths);
      sets.push('meta_json = ?');
      params.push(JSON.stringify({ ...existing.meta, ...patch.meta }));
    }
    if (sets.length === 0) return existing;

    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(id);

    this.db.prepare(`UPDATE nodes SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    const updated = this.getNode(id);
    if (updated.status !== existing.status || updated.latest_run_id !== existing.latest_run_id || updated.archived !== existing.archived) {
      this.syncRequirementsForRun({ node_id: id }, updated);
    }
    this._emitChange('node.updated', updated);
    return updated;
  }

  deleteNode(id) {
    const existing = this.getNode(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
    this.db.prepare(`UPDATE requirements SET node_id=NULL, updated_at=?,
      status=CASE WHEN status='pending' THEN status ELSE 'unverified' END,
      evidence_note=CASE WHEN status='pending' THEN evidence_note ELSE '节点已删除，原证据失效' END
      WHERE node_id=? OR (node_id IS NULL AND evidence_run_id=?)`).run(nowIso(), id, existing.latest_run_id);
    for (const a of this.listAssumptions()) {
      if (a.source_node_id !== id && !a.dependent_node_ids.includes(id)) continue;
      this.db.prepare('UPDATE assumptions SET source_node_id=?, dependent_node_ids_json=?, updated_at=? WHERE id=?')
        .run(a.source_node_id === id ? null : a.source_node_id, JSON.stringify(a.dependent_node_ids.filter((v) => v !== id)), nowIso(), a.id);
    }
    this.resyncRefutedAssumptions();
    this._emitChange('node.deleted', { id });
    return true;
  }

  // ---------- Edges ----------
  _wouldCreateCycle(sourceId, targetId) {
    if (sourceId === targetId) return true;
    const edges = this.listEdges();
    const adj = new Map();
    for (const e of edges) {
      if (!adj.has(e.source_id)) adj.set(e.source_id, []);
      adj.get(e.source_id).push(e.target_id);
    }
    const visited = new Set([targetId]);
    const queue = [targetId];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur === sourceId) return true;
      for (const next of adj.get(cur) || []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  }

  createEdge(sourceId, targetId, label = 'artifact') {
    if (sourceId === targetId) {
      throw new Error('Self-loop edges are forbidden in DAG bus G');
    }
    if (this._wouldCreateCycle(sourceId, targetId)) {
      const srcTitle = this.getNode(sourceId)?.title || sourceId;
      const dstTitle = this.getNode(targetId)?.title || targetId;
      throw new Error(`Cycle detected in DAG: adding edge "${srcTitle}" -> "${dstTitle}" creates a loop`);
    }
    const id = genId('edge');
    const ts = nowIso();
    const src = this.getNode(sourceId);
    const artifactId = src?.latest_artifact_id || null;
    this.db
      .prepare(
        `INSERT INTO edges (id, source_id, target_id, artifact_id, label, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, sourceId, targetId, artifactId, label, ts);
    const edge = this._getEdge(id);
    this.resyncRefutedAssumptions();
    this._emitChange('edge.created', edge);
    return edge;
  }

  /**
   * Incremental Stale Propagation: when an upstream node settles with a newer artifact,
   * mark already-settled downstream nodes as Stale so users know which branches need recomputation.
   */
  _markStale(id, reason) {
    this.db.prepare("UPDATE runs SET status='Stale' WHERE node_id=? AND status='ReadyToMerge'").run(id);
    this.updateNode(id, { status: RUN_STATUS.STALE, meta: { stale_reason: reason } });
  }

  markDownstreamStale(sourceNodeId) {
    const srcNode = this.getNode(sourceNodeId);
    const edges = this.listEdges();
    const adj = new Map();
    for (const e of edges) {
      if (!adj.has(e.source_id)) adj.set(e.source_id, []);
      adj.get(e.source_id).push(e.target_id);
    }

    const marked = [];
    const visited = new Set([sourceNodeId]);
    const queue = [...(adj.get(sourceNodeId) || [])];

    while (queue.length > 0) {
      const id = queue.shift();
      if (visited.has(id)) continue;
      visited.add(id);
      const n = this.getNode(id);
      if (!n || n.type === 'capsule') continue;
      if ([RUN_STATUS.SETTLED, RUN_STATUS.READY_TO_MERGE].includes(n.status)) {
        this._markStale(id, `上游「${srcNode?.title || sourceNodeId}」已更新产出`);
        marked.push(id);
      }
      for (const next of adj.get(id) || []) {
        if (!visited.has(next)) queue.push(next);
      }
    }
    return marked;
  }

  listEdges() {
    return this.db.prepare('SELECT * FROM edges ORDER BY created_at ASC').all()
      .map((e) => ({ ...e, context_config: JSON.parse(e.context_config_json) }));
  }

  _getEdge(id) {
    const edge = this.db.prepare('SELECT * FROM edges WHERE id=?').get(id);
    return edge && { ...edge, context_config: JSON.parse(edge.context_config_json) };
  }

  updateEdgeContext(id, config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid context_config');
    const { excluded_fields = [], pinned_note = '', max_summary_chars } = config;
    if (!Array.isArray(excluded_fields) ||
        excluded_fields.some((f) => !['summary', 'changed_files', 'assertions', 'open_risks'].includes(f)) ||
        typeof pinned_note !== 'string' || pinned_note.length > 600 ||
        (max_summary_chars !== undefined && (!Number.isSafeInteger(max_summary_chars) || max_summary_chars <= 0))) {
      throw new Error('Invalid context_config');
    }
    const json = JSON.stringify({ excluded_fields, pinned_note, max_summary_chars });
    if (!this.db.prepare('UPDATE edges SET context_config_json=? WHERE id=?').run(json, id).changes) return null;
    const edge = this._getEdge(id);
    const target = this.getNode(edge.target_id);
    const run = target?.latest_run_id && this.getRun(target.latest_run_id);
    if (run?.context_fingerprint && [RUN_STATUS.SETTLED, RUN_STATUS.READY_TO_MERGE].includes(target.status) &&
        run.context_fingerprint !== computeContextFingerprint(this.getUpstreamArtifacts(target.id))) {
      this._markStale(target.id, '连线上下文裁剪规则变更');
      this.markDownstreamStale(target.id);
    }
    this._emitChange('edge.updated', edge);
    return edge;
  }

  _filteredArtifact(src, config) {
    const art = src?.latest_artifact_id && this.getArtifact(src.latest_artifact_id);
    if (!art && !config.pinned_note) return null;
    const filtered = art || {};
    delete filtered.raw_log_ref;
    if (config.max_summary_chars && art) filtered.summary = art.summary.slice(0, config.max_summary_chars);
    for (const key of config.excluded_fields || []) delete filtered[key];
    if (config.pinned_note) filtered.pinned_note = config.pinned_note;
    return filtered;
  }

  getEdgeContextPreview(id) {
    const edge = this._getEdge(id);
    if (!edge) return null;
    const src = this.getNode(edge.source_id);
    const node = this.getNode(edge.target_id);
    const memoryRules = this.listMemoryRules();
    const upstreamArtifacts = this.getUpstreamArtifacts(node.id);
    const filtered = this._filteredArtifact(src, edge.context_config);
    const original = this._filteredArtifact(src, {});
    const block = (artifact) => artifact ? formatUpstreamArtifact({ source_title: src.title, artifact }) : '';
    const before = block(original);
    const after = block(filtered);
    const context = buildCompactContext({ node, upstreamArtifacts, memoryRules });
    const rules = buildCompactContext({ node: {}, upstreamArtifacts: [], memoryRules });
    const inputChars = upstreamArtifacts.reduce((sum, item) => sum + formatUpstreamArtifact(item).length, rules.length);
    const tokens = (text) => Math.ceil(text.length / 3.2);
    const target_total_tokens = tokens(context);
    return {
      edge, source_title: src?.title, target_title: node.title,
      context_config: edge.context_config, filtered_artifact: filtered,
      unfiltered_chars: before.length, filtered_chars: after.length,
      unfiltered_tokens: tokens(before), estimated_tokens: tokens(after),
      target_total_tokens, target_total_chars: context.length,
      source_share_pct: inputChars ? Math.round(1000 * after.length / inputChars) / 10 : 0,
      compact_context_preview: context.slice(0, 6000),
      budget_warning: target_total_tokens > 3000 ? '下游输入超过 3000 Token，建议裁剪摘要或排除无关字段。' : '',
      g4_rules: memoryRules,
    };
  }

  deleteEdge(id) {
    const res = this.db.prepare('DELETE FROM edges WHERE id = ?').run(id);
    if (res.changes > 0) {
      this.resyncRefutedAssumptions();
      this._emitChange('edge.deleted', { id });
      return true;
    }
    return false;
  }

  getUpstreamArtifacts(nodeId) {
    const edges = this.db.prepare('SELECT source_id, context_config_json FROM edges WHERE target_id = ?').all(nodeId);
    const results = [];
    for (const e of edges) {
      const src = this.getNode(e.source_id);
      if (!src) continue;
      const art = this._filteredArtifact(src, JSON.parse(e.context_config_json));
      if (art) {
        results.push({ source_node_id: src.id, source_title: src.title, artifact: art });
      }
    }
    return results;
  }

  // ---------- Reversible Capsule Collapse ----------
  collapseToCapsule(nodeIds, title = 'Settled Capsule') {
    const uniqueIds = [...new Set(nodeIds)].filter(Boolean);
    if (uniqueIds.length < 2) {
      throw new Error('Select at least 2 nodes to collapse into an Artifact Capsule');
    }
    const members = uniqueIds.map((id) => this.getNode(id)).filter(Boolean);
    if (members.length < 2) {
      throw new Error('Not enough valid nodes to collapse');
    }

    const avgX = Math.round(members.reduce((s, n) => s + n.x, 0) / members.length);
    const avgY = Math.round(members.reduce((s, n) => s + n.y, 0) / members.length);

    const summaries = [];
    const files = new Set();
    for (const m of members) {
      const art = m.latest_artifact_id ? this.getArtifact(m.latest_artifact_id) : null;
      summaries.push(`[${m.title}] ${art ? art.summary.slice(0, 180) : m.status}`);
      if (art) {
        for (const f of art.changed_files) files.add(f);
      }
    }

    const capsule = this.createNode({
      type: 'capsule',
      title,
      cli_type: 'none',
      x: avgX,
      y: avgY,
      width: 340,
      height: 190,
      status: RUN_STATUS.SETTLED,
      meta: {
        member_ids: uniqueIds,
        collapsed_summary: summaries.join('\n'),
        changed_files: [...files],
      },
    });

    const capsuleArt = this.saveArtifact({
      run_id: genId('caprun'),
      node_id: capsule.id,
      summary: summaries.join('\n'),
      changed_files: [...files],
      assertions: { capsule_members: uniqueIds.length },
      verified: members.every((m) => m.status === RUN_STATUS.SETTLED),
    });

    this.updateNode(capsule.id, { latest_artifact_id: capsuleArt.artifact_id });

    for (const id of uniqueIds) {
      this.updateNode(id, { collapsed_into: capsule.id });
    }

    this._emitChange('capsule.collapsed', { capsule_id: capsule.id, member_ids: uniqueIds });
    return this.getNode(capsule.id);
  }

  expandCapsule(capsuleId) {
    const capsule = this.getNode(capsuleId);
    if (!capsule || capsule.type !== 'capsule') {
      throw new Error('Target node is not a capsule');
    }
    const memberIds = Array.isArray(capsule.meta?.member_ids) ? capsule.meta.member_ids : [];
    for (const id of memberIds) {
      this.updateNode(id, { collapsed_into: null });
    }
    this.deleteNode(capsuleId);
    this._emitChange('capsule.expanded', { capsule_id: capsuleId, member_ids: memberIds });
    return { expanded: memberIds };
  }

  // ---------- Runs ----------
  createRun(input) {
    const runId = input.run_id || genId('run');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO runs (
          run_id, node_id, cli_type, status, base_sha, head_sha, branch_name,
          worktree_path, port_offset, pid, exit_code, raw_log_ref, error_message,
          context_fingerprint, lease_expires_at, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        runId,
        input.node_id,
        input.cli_type || 'shell',
        input.status || RUN_STATUS.QUEUED,
        input.base_sha || '',
        input.head_sha || '',
        input.branch_name || '',
        input.worktree_path || '',
        Number(input.port_offset || 0),
        input.pid ?? null,
        input.exit_code ?? null,
        input.raw_log_ref || '',
        input.error_message || '',
        input.context_fingerprint ?? null,
        input.lease_expires_at || null,
        ts,
        null
      );
    const run = this.getRun(runId);
    this.updateNode(input.node_id, { latest_run_id: runId, status: run.status });
    this._emitChange('run.created', run);
    return run;
  }

  getRun(runId) {
    return this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId) || null;
  }

  listRuns(limit = 100) {
    return this.db.prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?').all(limit);
  }

  listActiveRuns() {
    return this.db
      .prepare(
        `SELECT * FROM runs WHERE status IN (?, ?, ?, ?, ?, ?, ?)`
      )
      .all(
        RUN_STATUS.QUEUED,
        RUN_STATUS.PROVISIONING,
        RUN_STATUS.RUNNING,
        RUN_STATUS.WAITING_INPUT,
        RUN_STATUS.VERIFYING,
        RUN_STATUS.CANCELLING,
        RUN_STATUS.MERGING
      );
  }

  updateRun(runId, patch) {
    const existing = this.getRun(runId);
    if (!existing) return null;
    const allowed = [
      'status',
      'base_sha',
      'head_sha',
      'branch_name',
      'worktree_path',
      'port_offset',
      'pid',
      'exit_code',
      'raw_log_ref',
      'error_message',
      'context_fingerprint',
      'lease_expires_at',
      'finished_at',
    ];
    const sets = [];
    const params = [];
    for (const k of allowed) {
      if (patch[k] !== undefined) {
        sets.push(`${k} = ?`);
        params.push(patch[k]);
      }
    }
    if (sets.length === 0) return existing;
    params.push(runId);
    this.db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE run_id = ?`).run(...params);
    const updated = this.getRun(runId);
    if (patch.status !== undefined && this.getNode(existing.node_id)?.latest_run_id === runId) {
      this.updateNode(existing.node_id, { status: patch.status });
    }
    const leaseOnly = sets.length === 1 && patch.lease_expires_at !== undefined;
    this._emitChange('run.updated', leaseOnly ? { ...updated, lease_only: true } : updated);
    return updated;
  }

  listRequirements({ workflowId } = {}) {
    return this.db.prepare('SELECT * FROM requirements WHERE ? IS NULL OR workflow_id = ? ORDER BY rowid')
      .all(workflowId || null, workflowId || null);
  }

  createRequirement({ workflow_id = null, text, node_id = null }) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('Requirement text required');
    const ts = nowIso();
    const row = this.db.prepare('INSERT INTO requirements (id,workflow_id,text,node_id,created_at,updated_at) VALUES (?,?,?,?,?,?) RETURNING *')
      .get(genId('req'), workflow_id, text.trim(), node_id, ts, ts);
    this._emitChange('requirement.created', row);
    return row;
  }

  updateRequirement(id, patch) {
    const old = this.db.prepare('SELECT * FROM requirements WHERE id = ?').get(id);
    if (!old) return null;
    const r = { ...old, ...patch };
    if (typeof r.text !== 'string' || !r.text.trim()) throw new Error('Requirement text required');
    r.evidence_note ??= '';
    if (typeof r.evidence_note !== 'string') throw Object.assign(new Error('Invalid evidence_note'), { statusCode: 400 });
    if (r.text.trim() !== old.text && patch.status === undefined) {
      r.status = 'pending';
      r.evidence_run_id = null;
      r.evidence_note = '需求文案已变更，原证据失效';
    }
    const row = this.db.prepare(`UPDATE requirements SET workflow_id=?, text=?, status=?, node_id=?,
      evidence_run_id=?, evidence_note=?, updated_at=? WHERE id=? RETURNING *`)
      .get(r.workflow_id, r.text.trim(), r.status, r.node_id, r.evidence_run_id, r.evidence_note, nowIso(), id);
    this._emitChange('requirement.updated', row);
    return row;
  }

  deleteRequirement(id) {
    if (!this.db.prepare('DELETE FROM requirements WHERE id=?').run(id).changes) return false;
    this._emitChange('requirement.deleted', { id });
    return true;
  }

  syncRequirementsForRun(run, node = this.getNode(run.node_id)) {
    if (!node) return;
    const workflow = node.meta.workflow_id;
    const rows = this.db.prepare('SELECT * FROM requirements WHERE node_id=? OR (node_id IS NULL AND workflow_id=?)')
      .all(node.id, typeof workflow === 'string' ? workflow : null);
    let local, overall;
    for (const row of rows) {
      if (row.node_id) local ??= this._requirementEvidence([node], false);
      else if (!overall) {
        const members = this.listNodes().filter((n) => n.type !== 'capsule' && n.meta.workflow_id === workflow);
        overall = this._requirementEvidence(members, true);
      }
      const { status, reason, id } = row.node_id ? local : overall;
      const evidence_run_id = reason || status === 'in_progress' ? row.evidence_run_id || id : id;
      const evidence_note = reason ? reason + (evidence_run_id ? `，原证据 ${evidence_run_id} 失效` : '')
        : row.status === status && row.evidence_run_id === evidence_run_id ? row.evidence_note : '';
      if (row.status !== status || row.evidence_run_id !== evidence_run_id || row.evidence_note !== evidence_note) {
        this.updateRequirement(row.id, { status, evidence_run_id, evidence_note });
      }
    }
  }

  _requirementEvidence(nodes, workflow) {
    const failed = nodes.find((n) => ['Failed', 'Conflict'].includes(n.status));
    if (failed) return { status: 'drifted', id: failed.latest_run_id };
    const invalid = nodes.find((n) => ['Stale', 'Cancelled', 'Interrupted'].includes(n.status));
    if (invalid) return { status: 'unverified', id: invalid.latest_run_id,
      reason: invalid.status === 'Stale' ? '上游已过期' : '运行已取消或中断' };
    if (!nodes.length || nodes.every((n) => n.status === 'Idle' && !n.latest_run_id)) return { status: 'pending', id: null };
    const active = nodes.find((n) => n.status !== 'Settled');
    if (active) return { status: 'in_progress', id: active.latest_run_id };
    let evidence;
    for (const n of nodes) {
      const role = n.meta.role;
      if (workflow && ['plan', 'review'].includes(role)) continue;
      const id = n.latest_run_id;
      if (id && this.getArtifactByRunId(id)?.verified === true) {
        if (!evidence || role === 'verify') evidence = id;
      } else if (role === 'verify') return { status: 'unverified', id };
    }
    return { status: evidence ? 'verified' : 'unverified', id: evidence || nodes[0].latest_run_id };
  }

  _hydrateAssumption({ dependent_node_ids_json, ...row }) {
    return { ...row, dependent_node_ids: JSON.parse(dependent_node_ids_json) };
  }

  listAssumptions({ workflowId } = {}) {
    return this.db.prepare('SELECT * FROM assumptions WHERE ? IS NULL OR workflow_id = ? ORDER BY rowid')
      .all(workflowId || null, workflowId || null).map((row) => this._hydrateAssumption(row));
  }

  createAssumption(input) {
    return this._saveAssumption(genId('asm'), input, null);
  }

  updateAssumption(id, patch) {
    const row = this.db.prepare('SELECT * FROM assumptions WHERE id=?').get(id);
    return row ? this._saveAssumption(id, patch, this._hydrateAssumption(row)) : null;
  }

  _saveAssumption(id, patch, old) {
    const ts = nowIso();
    const { workflow_id = null, statement, status = 'unverified', source_node_id = null,
      dependent_node_ids = [], evidence_note = '' } = { ...old, ...patch };
    if (typeof statement !== 'string' || !statement.trim()) throw new Error('Assumption statement required');
    if (!Array.isArray(dependent_node_ids) || dependent_node_ids.some((v) => typeof v !== 'string' || !v)) {
      throw new Error('Invalid dependent_node_ids');
    }
    const row = this.db.prepare(`INSERT OR REPLACE INTO assumptions
      (id,workflow_id,statement,status,source_node_id,dependent_node_ids_json,evidence_note,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?) RETURNING *`)
      .get(id, workflow_id, statement.trim(), status, source_node_id, JSON.stringify([...new Set(dependent_node_ids)]),
        evidence_note, old?.created_at || ts, ts);
    const card = this._hydrateAssumption(row);
    if (old?.status === 'refuted' || status === 'refuted') {
      this._syncTaint(id, status === 'refuted' ? card : null, old?.status !== 'refuted');
    }
    this._emitChange(old ? 'assumption.updated' : 'assumption.created', card);
    return card;
  }

  deleteAssumption(id) {
    if (!this.db.prepare('DELETE FROM assumptions WHERE id=?').run(id).changes) return false;
    this._syncTaint(id, null);
    this._emitChange('assumption.deleted', { id });
    return true;
  }

  resyncRefutedAssumptions() {
    for (const card of this.listAssumptions()) {
      if (card.status === 'refuted') this._syncTaint(card.id, card, false);
    }
  }

  _syncTaint(id, card, notify) {
    const affected = new Set();
    if (card) {
      const children = new Map();
      for (const { source_id, target_id } of this.listEdges()) {
        if (!children.has(source_id)) children.set(source_id, []);
        children.get(source_id).push(target_id);
      }
      const roots = card.dependent_node_ids.length ? card.dependent_node_ids : children.get(card.source_node_id) || [];
      for (const root of roots) affected.add(root);
      for (const nodeId of affected) {
        for (const child of children.get(nodeId) || []) affected.add(child);
      }
    }
    const titles = [];
    for (const node of this.listNodes({ includeArchived: true })) {
      const active = !node.archived && affected.has(node.id);
      if (active) titles.push(node.title);
      const ids = Array.isArray(node.meta.tainted_by_assumptions) ? node.meta.tainted_by_assumptions : [];
      if (ids.includes(id) === active) continue;
      this.updateNode(node.id, { meta: { tainted_by_assumptions: active ? [...ids, id] : ids.filter((v) => v !== id) } });
    }
    const resolved = this.db.prepare(`UPDATE decisions SET status='superseded', reason=?, resolved_at=?
      WHERE kind='interrupt' AND status='pending' AND instr(detail, ?) = 1
      AND (? OR (run_id IS NOT NULL AND node_id NOT IN (SELECT value FROM json_each(?)))) RETURNING *`)
      .all('证伪影响已解除', nowIso(), id + ' · ', Number(!card), JSON.stringify([...affected]));
    for (const decision of resolved) this._emitChange('decision.resolved', { decision, pinned_rule: null });
    if (card && notify) this.createDecision({
      kind: 'interrupt', node_id: card.source_node_id, title: `假设已证伪，影响 ${titles.length} 个节点`,
      detail: `${id} · ${card.statement}\n${titles.join('、')}`,
    });
  }

  // ---------- Artifacts ----------
  saveArtifact(input) {
    const env = sanitizeArtifactEnvelope(input);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO artifacts (
          artifact_id, schema_version, run_id, node_id, base_sha, head_sha,
          summary, changed_files_json, assertions_json, open_risks_json,
          raw_log_ref, verified, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        env.artifact_id,
        env.schema_version,
        env.run_id,
        env.node_id,
        env.base_sha,
        env.head_sha,
        env.summary,
        JSON.stringify(env.changed_files),
        JSON.stringify(env.assertions),
        JSON.stringify(env.open_risks),
        env.raw_log_ref,
        env.verified ? 1 : 0,
        env.created_at
      );

    const node = env.node_id && this.getNode(env.node_id);
    if (node && (!node.latest_run_id || node.latest_run_id === env.run_id)) {
      this.updateNode(env.node_id, { latest_artifact_id: env.artifact_id });
      this.db
        .prepare('UPDATE edges SET artifact_id = ? WHERE source_id = ?')
        .run(env.artifact_id, env.node_id);
    }

    this._emitChange('artifact.saved', env);
    return env;
  }

  _hydrateArtifact(row) {
    if (!row) return null;
    return {
      schema_version: row.schema_version,
      artifact_id: row.artifact_id,
      run_id: row.run_id,
      node_id: row.node_id,
      base_sha: row.base_sha,
      head_sha: row.head_sha,
      summary: row.summary,
      changed_files: JSON.parse(row.changed_files_json || '[]'),
      assertions: JSON.parse(row.assertions_json || '{}'),
      open_risks: JSON.parse(row.open_risks_json || '[]'),
      raw_log_ref: row.raw_log_ref,
      verified: Boolean(row.verified),
      created_at: row.created_at,
    };
  }

  getArtifact(artifactId) {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE artifact_id = ?').get(artifactId);
    return this._hydrateArtifact(row);
  }

  getArtifactByRunId(runId) {
    const row = this.db
      .prepare('SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(runId);
    return this._hydrateArtifact(row);
  }

  listArtifacts(limit = 100) {
    return this.db
      .prepare('SELECT * FROM artifacts ORDER BY created_at DESC LIMIT ?')
      .all(limit)
      .map((r) => this._hydrateArtifact(r));
  }

  // ---------- G-2 Decisions (HITL Gate) ----------
  createDecision(input) {
    const id = genId('dec');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO decisions (id, kind, node_id, run_id, title, detail, status, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', '', ?)`
      )
      .run(
        id,
        input.kind || 'interrupt',
        input.node_id || null,
        input.run_id || null,
        String(input.title || 'Pending Decision'),
        String(input.detail || ''),
        ts
      );
    const dec = this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(id);
    this._emitChange('decision.created', dec);
    return dec;
  }

  listDecisions(status = null, limit = 100) {
    if (status) {
      return this.db
        .prepare('SELECT * FROM decisions WHERE status = ? ORDER BY created_at DESC')
        .all(status);
    }
    return this.db.prepare('SELECT * FROM decisions ORDER BY created_at DESC LIMIT ?').all(limit);
  }

  resolveDecision(id, { status, reason = '', pinRule = false }) {
    if (!['approved', 'rejected'].includes(status)) {
      throw new Error('Decision status must be approved or rejected');
    }
    let pinnedRule = null;
    let updated;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      updated = this.db.prepare(
        "UPDATE decisions SET status = ?, reason = ?, resolved_at = ? WHERE id = ? AND status = 'pending' RETURNING *"
      ).get(status, String(reason || ''), nowIso(), id);
      if (!updated && this.db.prepare('SELECT 1 FROM decisions WHERE id = ?').get(id)) {
        throw Object.assign(new Error('Decision already resolved'), { statusCode: 409 });
      }
      if (updated && status === 'rejected' && reason.trim() && pinRule) {
        pinnedRule = this.addMemoryRule({ tier: 'pinned', rule_text: reason.trim(), source_decision_id: id });
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    if (!updated) return null;
    this._emitChange('decision.resolved', { decision: updated, pinned_rule: pinnedRule });
    return { decision: updated, pinned_rule: pinnedRule };
  }

  supersedePendingDecisions({ runId, kind, reason, detailIncludes = '' }) {
    const rows = this.db.prepare(
      "UPDATE decisions SET status = 'superseded', reason = ?, resolved_at = ? WHERE run_id = ? AND kind = ? AND status = 'pending' AND (? = '' OR instr(detail, ?) > 0) RETURNING *"
    ).all(reason, nowIso(), runId, kind, detailIncludes, detailIncludes);
    for (const decision of rows) this._emitChange('decision.resolved', { decision, pinned_rule: null });
    return rows.length;
  }

  // ---------- G-4 Tiered Fixed-Length Memory ----------
  addMemoryRule({ tier = 'pinned', rule_text, source_decision_id = null }) {
    const clean = String(rule_text || '').trim();
    if (!clean) throw new Error('rule_text is required');
    if (!['pinned', 'distilled'].includes(tier)) {
      throw new Error('tier must be pinned or distilled');
    }
    const id = genId('mem');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO memory_rules (id, tier, rule_text, source_decision_id, hit_count, active, created_at)
         VALUES (?, ?, ?, ?, 0, 1, ?)`
      )
      .run(id, tier, clean, source_decision_id, ts);

    if (tier === 'distilled') {
      this._enforceDistilledBudget();
    }

    const rule = this.db.prepare('SELECT * FROM memory_rules WHERE id = ?').get(id);
    this._emitChange('memory.updated', this.listMemoryRules());
    return rule;
  }

  _enforceDistilledBudget() {
    const rows = this.db
      .prepare(
        `SELECT id, rule_text FROM memory_rules
         WHERE tier = 'distilled' AND active = 1
         ORDER BY created_at DESC`
      )
      .all();
    let total = 0;
    for (const r of rows) {
      total += r.rule_text.length;
      if (total > MAX_DISTILLED_MEMORY_CHARS) {
        this.db.prepare('UPDATE memory_rules SET active = 0 WHERE id = ?').run(r.id);
      }
    }
  }

  listMemoryRules({ activeOnly = true } = {}) {
    const rows = activeOnly
      ? this.db
          .prepare('SELECT * FROM memory_rules WHERE active = 1 ORDER BY tier DESC, created_at DESC')
          .all()
      : this.db.prepare('SELECT * FROM memory_rules ORDER BY active DESC, created_at DESC').all();
    return rows.map((r) => ({ ...r, active: Boolean(r.active) }));
  }

  toggleMemoryRule(id, active) {
    if (!this.db.prepare('SELECT 1 FROM memory_rules WHERE id=?').get(id)) return null;
    if (active) this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE memory_rules SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
      if (active) {
        const used = this.db.prepare("SELECT rule_text FROM memory_rules WHERE tier = 'distilled' AND active = 1")
          .all().reduce((sum, row) => sum + row.rule_text.length, 0);
        if (used > MAX_DISTILLED_MEMORY_CHARS) {
          throw Object.assign(new Error('Distilled memory budget exceeded'), { statusCode: 400 });
        }
        this.db.exec('COMMIT');
      }
    } catch (err) {
      if (active) this.db.exec('ROLLBACK');
      throw err;
    }
    this._emitChange('memory.updated', this.listMemoryRules());
    return this.listMemoryRules();
  }

  deleteMemoryRule(id) {
    if (!this.db.prepare('DELETE FROM memory_rules WHERE id=?').run(id).changes) return false;
    this._emitChange('memory.updated', this.listMemoryRules());
    return true;
  }

  recordMemoryHits(ruleIds) {
    if (!Array.isArray(ruleIds) || ruleIds.length === 0) return;
    const ts = nowIso();
    const stmt = this.db.prepare(
      'UPDATE memory_rules SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?'
    );
    for (const id of ruleIds) stmt.run(ts, id);
  }

  /**
   * Atomically replace Distilled layer rules while strictly preserving Pinned rules.
   * Enforces MAX_DISTILLED_MEMORY_CHARS hard budget inside a single SQLite transaction.
   */
  replaceDistilledRules(ruleTexts) {
    const fingerprint = (text) => text.trim().replace(/\s+/g, ' ').toLowerCase();
    const wanted = new Map();
    for (const raw of ruleTexts || []) {
      const text = String(raw || '').trim();
      const key = fingerprint(text);
      if (key && !wanted.has(key)) wanted.set(key, text);
    }
    const ts = nowIso();
    const inserted = [];
    let usedChars = 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare(
        "SELECT id, rule_text, active FROM memory_rules WHERE tier = 'distilled' ORDER BY active, rowid"
      ).all();
      const existing = new Map(rows.map((row) => [fingerprint(row.rule_text), row]));
      const retained = new Set();
      const toggle = this.db.prepare('UPDATE memory_rules SET active = ? WHERE id = ?');
      const insertStmt = this.db.prepare(
        `INSERT INTO memory_rules (id, tier, rule_text, source_decision_id, hit_count, active, created_at)
         VALUES (?, 'distilled', ?, NULL, 0, 1, ?)`
      );

      for (const [key, candidate] of wanted) {
        const row = existing.get(key);
        const text = row?.rule_text ?? candidate;
        if (usedChars + text.length > MAX_DISTILLED_MEMORY_CHARS) continue;
        usedChars += text.length;
        if (row) {
          retained.add(row.id);
          if (!row.active) toggle.run(1, row.id);
          continue;
        }
        const id = genId('mem');
        insertStmt.run(id, text, ts);
        inserted.push({ id, tier: 'distilled', rule_text: text, active: true, created_at: ts });
      }
      for (const row of rows) {
        if (row.active && !retained.has(row.id)) toggle.run(0, row.id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this._emitChange('memory.updated', this.listMemoryRules());
    return { inserted, used_chars: usedChars, budget_chars: MAX_DISTILLED_MEMORY_CHARS };
  }

  // ---------- G-1 Strategy Proposals (Rate-Limited by Fingerprint) ----------
  createProposal(input, { rejectCooldownMs = 7 * 24 * 3600 * 1000 } = {}) {
    const fingerprint = String(input.fingerprint || '').trim();
    if (!fingerprint) throw new Error('Proposal fingerprint is required');

    // Rate-limit: skip if an identical proposal is already pending
    const pending = this.db
      .prepare("SELECT id FROM proposals WHERE fingerprint = ? AND status = 'pending' LIMIT 1")
      .get(fingerprint);
    if (pending) return { created: false, reason: 'duplicate_pending', id: pending.id };

    // Rate-limit: respect cooldown if user recently rejected this fingerprint
    const recentReject = this.db
      .prepare(
        "SELECT id, resolved_at FROM proposals WHERE fingerprint = ? AND status = 'rejected' ORDER BY resolved_at DESC LIMIT 1"
      )
      .get(fingerprint);
    if (recentReject?.resolved_at) {
      const age = Date.now() - Date.parse(recentReject.resolved_at);
      if (Number.isFinite(age) && age < rejectCooldownMs) {
        return { created: false, reason: 'rejected_cooldown', id: recentReject.id };
      }
    }

    const id = genId('prop');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO proposals (
          id, fingerprint, kind, title, rationale, switch_key, proposed_value_json,
          evidence_json, status, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?)`
      )
      .run(
        id,
        fingerprint,
        String(input.kind || 'switch_tuning'),
        String(input.title || 'Strategy Proposal'),
        String(input.rationale || ''),
        input.switch_key || null,
        input.proposed_value !== undefined ? JSON.stringify(input.proposed_value) : null,
        JSON.stringify(input.evidence || {}),
        ts
      );

    const proposal = this._hydrateProposal(
      this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id)
    );
    this._emitChange('proposal.created', proposal);
    return { created: true, proposal };
  }

  _hydrateProposal(row) {
    if (!row) return null;
    return {
      ...row,
      proposed_value:
        row.proposed_value_json !== null && row.proposed_value_json !== undefined
          ? JSON.parse(row.proposed_value_json)
          : undefined,
      evidence: JSON.parse(row.evidence_json || '{}'),
    };
  }

  listProposals(status = null) {
    const rows = status
      ? this.db
          .prepare('SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC LIMIT 60')
          .all(status)
      : this.db.prepare('SELECT * FROM proposals ORDER BY created_at DESC LIMIT 60').all();
    return rows.map((r) => this._hydrateProposal(r));
  }

  resolveProposal(id, { status, reason = '', pinRule = false }) {
    if (!['approved', 'rejected'].includes(status)) {
      throw new Error('Proposal status must be approved or rejected');
    }
    const reasonStr = String(reason ?? '');
    const ts = nowIso();
    let appliedSwitch = null;
    let prunedRuleId = null;
    let pinnedRule = null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this._hydrateProposal(this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id));
      if (!existing) {
        this.db.exec('COMMIT');
        return null;
      }
      if (existing.status !== 'pending') {
        throw Object.assign(new Error('Proposal already resolved'), { statusCode: 409 });
      }
      if (status === 'approved' && existing.switch_key && existing.evidence?.current_value !== undefined &&
          JSON.stringify(this.getSwitches()[existing.switch_key]?.value) !== JSON.stringify(existing.evidence.current_value)) {
        throw Object.assign(new Error('开关已变更，请重新运行 M1 分析'), { statusCode: 409 });
      }
      this.db
        .prepare('UPDATE proposals SET status = ?, reason = ?, resolved_at = ? WHERE id = ?')
        .run(status, reasonStr, ts, id);

      if (status === 'approved') {
        if (existing.switch_key && existing.proposed_value !== undefined) {
          appliedSwitch = this.setSwitch(existing.switch_key, existing.proposed_value, {
            source: 'proposal',
            proposalId: id,
          });
        }
        if (existing.kind === 'rule_pruning' && existing.evidence?.rule_id) {
          this.toggleMemoryRule(existing.evidence.rule_id, false);
          prunedRuleId = existing.evidence.rule_id;
        }
      } else if (status === 'rejected' && reasonStr.trim() && pinRule) {
        pinnedRule = this.addMemoryRule({
          tier: 'pinned',
          rule_text: reasonStr.trim(),
          source_decision_id: id,
        });
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const updated = this._hydrateProposal(
      this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id)
    );
    this._emitChange('proposal.resolved', {
      proposal: updated,
      applied_switch: appliedSwitch,
      pruned_rule_id: prunedRuleId,
      pinned_rule: pinnedRule,
    });
    return {
      proposal: updated,
      applied_switch: appliedSwitch,
      pruned_rule_id: prunedRuleId,
      pinned_rule: pinnedRule,
    };
  }

  // ---------- Mature-Window Telemetry (Truth Hygiene: Loss Mask = 0 for unverified) ----------
  getMatureTelemetry({ windowRuns = 50, gitOnly = false } = {}) {
    const parsedWindow = Number(windowRuns);
    const safeWindow = Number.isFinite(parsedWindow)
      ? Math.max(1, Math.min(500, Math.trunc(parsedWindow)))
      : 50;
    let matureRows = this.db
      .prepare(
        `SELECT runs.*, (SELECT verified FROM artifacts WHERE artifacts.run_id = runs.run_id
                         ORDER BY created_at DESC, rowid DESC LIMIT 1) AS verified FROM runs
         WHERE status IN (?, ?, ?)
         ORDER BY started_at DESC
         LIMIT ?`
      )
      .all(RUN_STATUS.SETTLED, RUN_STATUS.FAILED, RUN_STATUS.CONFLICT, safeWindow);

    let gitFallback;
    if (gitOnly) {
      const gitRows = matureRows.filter((r) => r.worktree_path || r.base_sha);
      if (gitRows.length) matureRows = gitRows;
      else gitFallback = true;
    }

    const average = (rows) => {
      const times = rows.map((r) => Date.parse(r.finished_at) - Date.parse(r.started_at))
        .filter((ms) => ms >= 0);
      return times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : 0;
    };
    const byCli = Object.create(null);
    let settled = 0;
    let verifiedSettled = 0;
    let failed = 0;
    let conflict = 0;

    for (const r of matureRows) {
      if (!byCli[r.cli_type]) {
        byCli[r.cli_type] = { total: 0, settled: 0, failed: 0, conflict: 0, settled_rate: 0 };
      }
      const bucket = byCli[r.cli_type];
      bucket.total++;
      if (r.status === RUN_STATUS.SETTLED) {
        settled++;
        if (r.verified) verifiedSettled++;
        bucket.settled++;
      } else if (r.status === RUN_STATUS.CONFLICT) {
        conflict++;
        bucket.conflict++;
      } else {
        failed++;
        bucket.failed++;
      }
    }

    for (const [cli, b] of Object.entries(byCli)) {
      b.avg_duration_ms = average(matureRows.filter((r) => r.cli_type === cli));
      b.settled_rate = b.total > 0 ? Number((b.settled / b.total).toFixed(3)) : 0;
    }

    const total = matureRows.length;
    const activeRules = this.listMemoryRules({ activeOnly: true });
    const distilledChars = activeRules
      .filter((r) => r.tier === 'distilled')
      .reduce((s, r) => s + r.rule_text.length, 0);
    const pinnedCount = activeRules.filter((r) => r.tier === 'pinned').length;
    const pendingProposals = this.listProposals('pending').length;

    return {
      window_runs: safeWindow,
      ...(gitFallback && { git_fallback: true }),
      total_mature: total,
      settled,
      verified_settled: verifiedSettled,
      unverified_settled: settled - verifiedSettled,
      failed,
      conflict,
      settled_rate: total > 0 ? Number((settled / total).toFixed(3)) : 0,
      conflict_rate: total > 0 ? Number((conflict / total).toFixed(3)) : 0,
      avg_duration_ms: average(matureRows),
      by_cli: byCli,
      g4_pinned_count: pinnedCount,
      g4_distilled_chars: distilledChars,
      g4_distilled_budget: MAX_DISTILLED_MEMORY_CHARS,
      pending_proposals: pendingProposals,
      ts: nowIso(),
    };
  }

  // ---------- G-3 Switch History & Denoised Verifications ----------
  _hydrateSwitchHistory(row) {
    if (!row) return null;
    return {
      ...row,
      previous_value:
        row.previous_value_json !== null && row.previous_value_json !== undefined
          ? JSON.parse(row.previous_value_json)
          : undefined,
      new_value: JSON.parse(row.new_value_json),
      baseline: JSON.parse(row.baseline_json || '{}'),
    };
  }

  listSwitchHistory(status = null, limit = 50) {
    const rows = status
      ? this.db
          .prepare('SELECT * FROM switch_history WHERE status = ? ORDER BY created_at DESC LIMIT ?')
          .all(status, limit)
      : this.db
          .prepare('SELECT * FROM switch_history ORDER BY created_at DESC LIMIT ?')
          .all(limit);
    return rows.map((r) => this._hydrateSwitchHistory(r));
  }

  listMatureRunsAfterRowid(afterRunRowid, limit = 200) {
    return this.db
      .prepare(
        `SELECT * FROM runs
         WHERE status IN (?, ?, ?) AND rowid > ?
         ORDER BY rowid DESC
         LIMIT ?`
      )
      .all(RUN_STATUS.SETTLED, RUN_STATUS.FAILED, RUN_STATUS.CONFLICT, Number(afterRunRowid || 0), limit);
  }

  _hydrateVerification(row) {
    if (!row) return null;
    return {
      ...row,
      baseline: JSON.parse(row.baseline_json || '{}'),
      observed: JSON.parse(row.observed_json || '{}'),
      rollback_executed: Boolean(row.rollback_executed),
    };
  }

  listVerifications(limit = 50) {
    return this.db
      .prepare('SELECT * FROM verifications ORDER BY created_at DESC LIMIT ?')
      .all(limit)
      .map((r) => this._hydrateVerification(r));
  }

  /**
   * Atomically record M3 verification verdict (G-3) and execute guardrail rollback if needed.
   * Performs CAS re-check inside BEGIN IMMEDIATE to prevent stale observations overwriting newer switch values.
   */
  applyVerificationVerdict({
    switchHistoryId,
    verdict,
    rationale,
    baseline,
    observed,
    shouldRollback = false,
  }) {
    if (!['observing', 'solidified', 'rolled_back'].includes(verdict)) {
      throw new Error(`Invalid verification verdict: ${verdict}`);
    }

    const ts = nowIso();
    const verId = genId('ver');
    let rollbackExecuted = false;
    let alertDecision = null;
    let skippedResult = null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const hist = this._hydrateSwitchHistory(
        this.db.prepare('SELECT * FROM switch_history WHERE id = ?').get(switchHistoryId)
      );
      if (!hist) {
        this.db.exec('ROLLBACK');
        throw new Error(`Switch history not found: ${switchHistoryId}`);
      }
      if (hist.status !== 'observing') {
        this.db.exec('ROLLBACK');
        return { skipped: true, reason: `already_${hist.status}`, history: hist };
      }

      // CAS guard: ensure active switch value still matches hist.new_value_json
      const currentSwitchRow = this.db
        .prepare('SELECT value_json FROM switches WHERE key = ?')
        .get(hist.switch_key);
      if (currentSwitchRow && currentSwitchRow.value_json !== hist.new_value_json) {
        this.db
          .prepare("UPDATE switch_history SET status = 'superseded', verified_at = ? WHERE id = ?")
          .run(ts, switchHistoryId);
        this.db.exec('COMMIT');
        skippedResult = { skipped: true, reason: 'switch_value_changed', history: hist };
      } else {
        if (verdict !== 'observing') {
          this.db
            .prepare('UPDATE switch_history SET status = ?, verified_at = ? WHERE id = ?')
            .run(verdict, ts, switchHistoryId);
        }

        if (verdict === 'rolled_back' && shouldRollback && hist.previous_value !== undefined) {
          this.setSwitch(hist.switch_key, hist.previous_value, {
            source: 'rollback',
            proposalId: hist.proposal_id,
            recordHistory: true,
          });
          rollbackExecuted = true;
        }

        this.db
          .prepare(
            `INSERT INTO verifications (
              id, switch_history_id, switch_key, verdict, rationale,
              baseline_json, observed_json, rollback_executed, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            verId,
            switchHistoryId,
            hist.switch_key,
            verdict,
            String(rationale || ''),
            JSON.stringify(baseline || {}),
            JSON.stringify(observed || {}),
            rollbackExecuted ? 1 : 0,
            ts
          );

        if (rollbackExecuted) {
          const decId = genId('dec');
          this.db
            .prepare(
              `INSERT INTO decisions (id, kind, node_id, run_id, title, detail, status, reason, created_at)
               VALUES (?, 'policy', NULL, NULL, ?, ?, 'pending', '', ?)`
            )
            .run(
              decId,
              `[M3 硬护栏自动回滚] ${hist.switch_key} (${JSON.stringify(hist.new_value)} -> ${JSON.stringify(hist.previous_value)})`,
              String(rationale || ''),
              ts
            );
          alertDecision = this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(decId);
        }

        this.db.exec('COMMIT');
      }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }

    if (skippedResult) return skippedResult;

    const verification = this._hydrateVerification(
      this.db.prepare('SELECT * FROM verifications WHERE id = ?').get(verId)
    );
    this._emitChange('verification.recorded', {
      verification,
      rollback_executed: rollbackExecuted,
      alert_decision: alertDecision,
    });
    return {
      skipped: false,
      verification,
      rollback_executed: rollbackExecuted,
      alert_decision: alertDecision,
    };
  }

  // ---------- Full Projection Snapshot ----------
  getSnapshot() {
    const nodes = this.listNodes();
    const edges = this.listEdges();
    return {
      schema_version: SCHEMA_VERSION,
      nodes,
      edges,
      ownership_conflicts: detectOwnershipConflicts(nodes, edges),
      // Keep the recent window and the latest run for every visible task.
      runs: this.db.prepare(`
        SELECT * FROM runs WHERE run_id IN (
          SELECT run_id FROM (SELECT run_id FROM runs ORDER BY started_at DESC LIMIT 60)
          UNION SELECT latest_run_id FROM nodes WHERE archived = 0 AND latest_run_id IS NOT NULL
        ) ORDER BY started_at DESC
      `).all(),
      artifacts: this.db.prepare(`
        SELECT * FROM artifacts WHERE artifact_id IN (
          SELECT artifact_id FROM (SELECT artifact_id FROM artifacts ORDER BY created_at DESC LIMIT 60)
          UNION SELECT latest_artifact_id FROM nodes WHERE archived = 0 AND latest_artifact_id IS NOT NULL
        ) ORDER BY created_at DESC
      `).all().map((row) => this._hydrateArtifact(row)),
      decisions: this.listDecisions(),
      requirements: this.listRequirements(),
      assumptions: this.listAssumptions(),
      proposals: this.listProposals(),
      switch_history: this.listSwitchHistory(null, 30),
      verifications: this.listVerifications(30),
      memory_rules: this.listMemoryRules(),
      switches: this.getSwitches(),
      telemetry: this.getMatureTelemetry(),
      ts: nowIso(),
    };
  }
}
