// 【唯一星型总线 G】结构化《服务周期状态表》原子持久化 + 定长压缩守恒
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.AEOPS_DATA_DIR || path.resolve(__dirname, '../data');
export const STATE_PATH = path.join(DATA_DIR, 'daemon.state.json');

const MAX_LOG_LINES = 80;       // 单服务定长日志环（防爆盘与内存膨胀）
const MAX_LIFECYCLE_EVENTS = 20;// 单服务定长结构化生命周期事件环
const MAX_PROPOSALS = 30;       // G-1/G-2/G-3 周期记录定长上限
const MAX_COGNITION_RULES = 20; // G-4 自认知先验定长上限
const MAX_METRICS_WINDOW = 30;  // 单服务健康采样滑动窗口

export function detectPhysicalLanIp() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (/tun|tap|singbox|vethernet|wsl|vmware|virtualbox|loopback/i.test(name)) continue;
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(addr.address)) {
        const priority = /wlan|wi-fi|wifi|以太网|ethernet/i.test(name) ? 0 : 1;
        candidates.push({ ip: addr.address, name, priority });
      }
    }
  }
  candidates.sort((a, b) => a.priority - b.priority);
  return candidates[0]?.ip || '192.168.50.180';
}

export function createDefaultState() {
  const nodeExe = process.execPath;
  const userHome = os.homedir();
  const lanIp = detectPhysicalLanIp();

  return {
    version: 1,
    updatedAt: Date.now(),
    // 内循环多态开关与服务注册表（旋钮 Knobs）
    services: {
      ptdeck: {
        id: 'ptdeck',
        name: 'PTDeck 找片看板',
        command: nodeExe,
        args: ['f:\\W\\AAA\\PTDeck\\src\\server.mjs'],
        cwd: 'f:\\W\\AAA\\PTDeck',
        healthUrl: 'http://127.0.0.1:8795/api/health',
        knobs: {
          enabled: true,
          healthIntervalMs: 60000,
          healthTimeoutMs: 4000,
          restartBackoffMs: 3000,
          maxRestartsPer10m: 5,
        },
      },
      'ptdeck-tunnel': {
        id: 'ptdeck-tunnel',
        name: 'Cloudflare 隧道 (pt.u1s1.cc)',
        command: path.join(userHome, '.local', 'bin', 'cloudflared.exe'),
        args: [
          'tunnel',
          '--protocol', 'http2',
          '--edge-bind-address', lanIp,
          '--metrics', '127.0.0.1:20241',
          '--config', path.join(userHome, '.cloudflared', 'ptdeck.yml'),
          'run', 'ptdeck',
        ],
        cwd: userHome,
        healthUrl: 'http://127.0.0.1:20241/ready',
        knobs: {
          enabled: true,
          autoBindPhysicalIp: true,
          edgeBindAddress: lanIp,
          healthIntervalMs: 60000,
          healthTimeoutMs: 5000,
          restartBackoffMs: 5000,
          maxRestartsPer10m: 5,
        },
      },
      espbridge: {
        id: 'espbridge',
        name: 'ESPBridge 云端中继',
        command: nodeExe,
        args: [
          'f:\\W\\AAA\\ESPBridge\\agent\\bridge.mjs',
          '--target', 'http://192.168.50.176',
          '--relay', 'https://esp-bridge.huangkunchn.workers.dev',
          '--token', '9527',
        ],
        cwd: 'f:\\W\\AAA\\ESPBridge',
        healthUrl: '',
        knobs: {
          enabled: true,
          healthIntervalMs: 60000,
          healthTimeoutMs: 4000,
          restartBackoffMs: 5000,
          maxRestartsPer10m: 5,
        },
      },
      aienvcheck: {
        id: 'aienvcheck',
        name: 'AIEnvCheck 体检面板',
        command: nodeExe,
        args: ['f:\\W\\AAA\\AIEnvCheck\\src\\server.mjs'],
        cwd: 'f:\\W\\AAA\\AIEnvCheck',
        healthUrl: 'http://127.0.0.1:8790/',
        knobs: {
          enabled: true,
          healthIntervalMs: 60000,
          healthTimeoutMs: 4000,
          restartBackoffMs: 3000,
          maxRestartsPer10m: 5,
        },
      },
      'mcp-codex': {
        id: 'mcp-codex',
        kind: 'mcp-stdio',
        name: 'MCP · Codex 双模型代理',
        command: nodeExe,
        args: [path.join(userHome, '.gemini', 'mcp', 'codex-mcp-server.mjs')],
        cwd: path.join(userHome, '.gemini', 'mcp'),
        healthUrl: '',
        knobs: {
          enabled: true,
          healthIntervalMs: 300000,
          healthTimeoutMs: 6000,
          restartBackoffMs: 5000,
          maxRestartsPer10m: 5,
        },
      },
      'mcp-multi-llm': {
        id: 'mcp-multi-llm',
        kind: 'mcp-stdio',
        name: 'MCP · Multi-LLM 多模型圆桌',
        command: nodeExe,
        args: [path.join(userHome, '.gemini', 'mcp', 'multi-llm-mcp-server.mjs')],
        cwd: path.join(userHome, '.gemini', 'mcp'),
        healthUrl: '',
        knobs: {
          enabled: true,
          healthIntervalMs: 300000,
          healthTimeoutMs: 6000,
          restartBackoffMs: 5000,
          maxRestartsPer10m: 5,
        },
      },
    },
    // 运行时真值 Out & R（单服务状态、定长指标窗与日志环）
    runtime: {},
    // G-1/G-2/G-3 策略周期状态表（每个提案经历 proposed -> approved/rejected -> verifying -> solidified/rolled_back）
    proposals: [],
    // G-4 自认知进化积累库（定长压缩：免打扰常识 + 高胜率修复先验）
    cognition: {
      dismissedPatterns: [], // 人工驳回沉淀（避免重复打扰）
      provenPlaybooks: [],   // 验证固化成功的先验规则
      summary: '初始化完成：等待内循环采集真实运行样本。',
      lastDistilledAt: 0,
    },
  };
}

export class StateBusG {
  constructor(statePath = STATE_PATH) {
    this.statePath = statePath;
    this.state = this._load();
    this._ensureRuntimeSlots();
  }

  _load() {
    const fallback = createDefaultState();
    for (const p of [this.statePath, `${this.statePath}.bak`]) {
      if (!fs.existsSync(p)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (parsed && typeof parsed.services === 'object') {
          return {
            ...fallback,
            ...parsed,
            services: { ...fallback.services, ...parsed.services },
            cognition: { ...fallback.cognition, ...(parsed.cognition || {}) },
            proposals: Array.isArray(parsed.proposals) ? parsed.proposals.slice(-MAX_PROPOSALS) : [],
          };
        }
      } catch {}
    }
    return fallback;
  }

  _ensureRuntimeSlots() {
    for (const id of Object.keys(this.state.services)) {
      if (!this.state.runtime[id]) {
        this.state.runtime[id] = {
          status: 'stopped', // running | degraded | stopped | circuit_open
          pid: null,
          startedAt: 0,
          restarts: [],      // timestamps in recent 10m
          totalRestarts: 0,
          consecutiveFails: 0,
          lastHealthAt: 0,
          lastHealthOk: null,
          lastLatencyMs: null,
          lastError: '',
          metrics: [],       // sliding window { ok, ms, at }
          lifecycle: [],     // structured lifecycle events { type, source, pid, code, signal, uptimeSec, at }
          logs: [],          // ring buffer
        };
      } else if (!Array.isArray(this.state.runtime[id].lifecycle)) {
        this.state.runtime[id].lifecycle = [];
      }
    }
  }

  // 原子落盘：写临时文件 -> 备份旧快照 -> 原子替换（防断电/并发写损坏）
  save() {
    this.state.updatedAt = Date.now();
    this.state.proposals = this.state.proposals.slice(-MAX_PROPOSALS);
    this.state.cognition.dismissedPatterns = (this.state.cognition.dismissedPatterns || []).slice(-MAX_COGNITION_RULES);
    this.state.cognition.provenPlaybooks = (this.state.cognition.provenPlaybooks || []).slice(-MAX_COGNITION_RULES);
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.tmp.${process.pid}`;
    const payload = JSON.stringify(this.state, null, 2);
    fs.writeFileSync(tmp, payload, 'utf8');
    if (fs.existsSync(this.statePath)) {
      try { fs.copyFileSync(this.statePath, `${this.statePath}.bak`); } catch {}
    }
    fs.renameSync(tmp, this.statePath);
  }

  appendLog(serviceId, line) {
    this._ensureRuntimeSlots();
    const rt = this.state.runtime[serviceId];
    if (!rt) return;
    const text = String(line || '').trim();
    if (!text) return;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    rt.logs.push(`[${stamp}] ${text.slice(0, 300)}`);
    if (rt.logs.length > MAX_LOG_LINES) rt.logs.splice(0, rt.logs.length - MAX_LOG_LINES);
  }

  recordLifecycle(serviceId, event) {
    this._ensureRuntimeSlots();
    const rt = this.state.runtime[serviceId];
    if (!rt) return;
    rt.lifecycle.push({ ...event, at: Date.now() });
    if (rt.lifecycle.length > MAX_LIFECYCLE_EVENTS) {
      rt.lifecycle.splice(0, rt.lifecycle.length - MAX_LIFECYCLE_EVENTS);
    }
  }

  recordHealth(serviceId, { ok, ms, error = '' }) {
    this._ensureRuntimeSlots();
    const rt = this.state.runtime[serviceId];
    if (!rt) return;
    const now = Date.now();
    rt.lastHealthAt = now;
    rt.lastHealthOk = Boolean(ok);
    rt.lastLatencyMs = ms ?? null;
    if (error) rt.lastError = String(error).slice(0, 240);
    else if (ok) rt.lastError = '';
    rt.metrics.push({ ok: Boolean(ok), ms: ms ?? 0, at: now });
    if (rt.metrics.length > MAX_METRICS_WINDOW) rt.metrics.splice(0, rt.metrics.length - MAX_METRICS_WINDOW);
  }

  getActiveProposalFor(serviceId) {
    return this.state.proposals.find(
      (p) => p.serviceId === serviceId && (p.stage === 'proposed' || p.stage === 'verifying')
    );
  }

  addProposal(proposal) {
    this.state.proposals.push(proposal);
    if (this.state.proposals.length > MAX_PROPOSALS) {
      this.state.proposals.splice(0, this.state.proposals.length - MAX_PROPOSALS);
    }
    this.save();
    return proposal;
  }

  getSnapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }
}
