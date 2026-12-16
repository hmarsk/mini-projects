import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = '1.0';
export const MAX_ARTIFACT_SUMMARY_CHARS = 3200; // ~1k tokens hard cap
export const MAX_DISTILLED_MEMORY_CHARS = 4800; // ~1.5k tokens hard cap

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

      CREATE TABLE IF NOT EXISTS edges (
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

      CREATE TABLE IF NOT EXISTS switches (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
    `);

    const setMeta = this.db.prepare(
      'INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)'
    );
    setMeta.run('schema_version', SCHEMA_VERSION);

    // Default outer-loop switches (Knob defaults)
    const defaults = [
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

  setSwitch(key, value) {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO switches (key, value_json, description, updated_at)
         VALUES (?, ?, COALESCE((SELECT description FROM switches WHERE key = ?), ''), ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), key, ts);
    const sw = this.getSwitches();
    this._emitChange('switches.updated', sw);
    return sw;
  }

  // ---------- Nodes ----------
  createNode(input) {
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
      sets.push('meta_json = ?');
      params.push(JSON.stringify({ ...existing.meta, ...patch.meta }));
    }
    if (sets.length === 0) return existing;

    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(id);

    this.db.prepare(`UPDATE nodes SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    const updated = this.getNode(id);
    this._emitChange('node.updated', updated);
    return updated;
  }

  deleteNode(id) {
    const existing = this.getNode(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
    this._emitChange('node.deleted', { id });
    return true;
  }

  // ---------- Edges ----------
  createEdge(sourceId, targetId, label = 'artifact') {
    if (sourceId === targetId) {
      throw new Error('Self-loop edges are forbidden in DAG bus G');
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
    const edge = this.db.prepare('SELECT * FROM edges WHERE id = ?').get(id);
    this._emitChange('edge.created', edge);
    return edge;
  }

  listEdges() {
    return this.db.prepare('SELECT * FROM edges ORDER BY created_at ASC').all();
  }

  deleteEdge(id) {
    const res = this.db.prepare('DELETE FROM edges WHERE id = ?').run(id);
    if (res.changes > 0) {
      this._emitChange('edge.deleted', { id });
      return true;
    }
    return false;
  }

  getUpstreamArtifacts(nodeId) {
    const edges = this.db.prepare('SELECT source_id FROM edges WHERE target_id = ?').all(nodeId);
    const results = [];
    for (const e of edges) {
      const src = this.getNode(e.source_id);
      if (!src || !src.latest_artifact_id) continue;
      const art = this.getArtifact(src.latest_artifact_id);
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
          lease_expires_at, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        `SELECT * FROM runs WHERE status IN (?, ?, ?, ?, ?, ?)`
      )
      .all(
        RUN_STATUS.QUEUED,
        RUN_STATUS.PROVISIONING,
        RUN_STATUS.RUNNING,
        RUN_STATUS.WAITING_INPUT,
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
    if (patch.status !== undefined) {
      this.updateNode(existing.node_id, { status: patch.status });
    }
    this._emitChange('run.updated', updated);
    return updated;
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

    if (env.node_id) {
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
      .prepare('SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at DESC LIMIT 1')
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

  listDecisions(status = null) {
    if (status) {
      return this.db
        .prepare('SELECT * FROM decisions WHERE status = ? ORDER BY created_at DESC')
        .all(status);
    }
    return this.db.prepare('SELECT * FROM decisions ORDER BY created_at DESC LIMIT 100').all();
  }

  resolveDecision(id, { status, reason = '', pinRule = false }) {
    if (!['approved', 'rejected'].includes(status)) {
      throw new Error('Decision status must be approved or rejected');
    }
    const existing = this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(id);
    if (!existing) return null;
    const ts = nowIso();
    this.db
      .prepare('UPDATE decisions SET status = ?, reason = ?, resolved_at = ? WHERE id = ?')
      .run(status, String(reason || ''), ts, id);

    let pinnedRule = null;
    if (status === 'rejected' && reason.trim() && pinRule) {
      pinnedRule = this.addMemoryRule({
        tier: 'pinned',
        rule_text: reason.trim(),
        source_decision_id: id,
      });
    }

    const updated = this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(id);
    this._emitChange('decision.resolved', { decision: updated, pinned_rule: pinnedRule });
    return { decision: updated, pinned_rule: pinnedRule };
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
    this.db.prepare('UPDATE memory_rules SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
    this._emitChange('memory.updated', this.listMemoryRules());
    return this.listMemoryRules();
  }

  recordMemoryHits(ruleIds) {
    if (!Array.isArray(ruleIds) || ruleIds.length === 0) return;
    const ts = nowIso();
    const stmt = this.db.prepare(
      'UPDATE memory_rules SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?'
    );
    for (const id of ruleIds) stmt.run(ts, id);
  }

  // ---------- Full Projection Snapshot ----------
  getSnapshot() {
    return {
      schema_version: SCHEMA_VERSION,
      nodes: this.listNodes(),
      edges: this.listEdges(),
      runs: this.listRuns(60),
      artifacts: this.listArtifacts(60),
      decisions: this.listDecisions(),
      memory_rules: this.listMemoryRules(),
      switches: this.getSwitches(),
      ts: nowIso(),
    };
  }
}
