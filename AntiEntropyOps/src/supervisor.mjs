// 【内循环】确定性服务托管、多态开关执行、进程树清理、健康探活与熔断自愈
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import { detectPhysicalLanIp } from './bus.mjs';

const TEN_MINUTES_MS = 10 * 60 * 1000;

function killProcessTree(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve();
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      resolve();
    }
  });
}

function probeMcpStdio(svc) {
  return new Promise((resolve) => {
    if (!fs.existsSync(svc.command) || (svc.args?.[0] && !fs.existsSync(svc.args[0]))) {
      return resolve({ ok: false, ms: 0, error: 'MCP executable or script not found' });
    }
    const t0 = Date.now();
    const timeoutMs = Number(svc.knobs?.healthTimeoutMs || 6000);
    const child = spawn(svc.command, svc.args || [], {
      cwd: svc.cwd && fs.existsSync(svc.cwd) ? svc.cwd : process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let done = false;
    let buf = '';
    let errText = '';
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, ms: Date.now() - t0, error: `MCP handshake timeout (${timeoutMs}ms)` });
    }, timeoutMs);

    child.stderr?.on('data', (d) => { errText += d.toString('utf8'); });
    child.on('error', (err) => finish({ ok: false, ms: Date.now() - t0, error: err.message }));
    child.stdout?.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 2 && Array.isArray(msg.result?.tools)) {
            const tools = msg.result.tools.map((t) => t.name);
            return finish({ ok: true, ms: Date.now() - t0, tools });
          }
        } catch {}
      }
    });
    child.on('exit', () => {
      if (!done) finish({ ok: false, ms: Date.now() - t0, error: errText.trim() || 'MCP exited before handshake' });
    });

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'aeops-probe', version: '1.0' } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  });
}

export class ServiceSupervisor {
  constructor(bus) {
    this.bus = bus;
    this.children = new Map();       // serviceId -> ChildProcess
    this.restartTimers = new Map();  // serviceId -> Timeout
    this.healthTimer = null;
    this.stopping = false;
  }

  startAll() {
    this.stopping = false;
    for (const [id, svc] of Object.entries(this.bus.state.services)) {
      if (svc.knobs?.enabled !== false) {
        this.startService(id);
      } else {
        this.bus.state.runtime[id].status = 'stopped';
      }
    }
    this.bus.save();
    if (!this.healthTimer) {
      this.healthTimer = setInterval(() => this.runHealthChecks().catch(() => {}), 60000);
      if (typeof this.healthTimer.unref === 'function') this.healthTimer.unref();
    }
  }

  async stopAll() {
    this.stopping = true;
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    for (const timer of this.restartTimers.values()) clearTimeout(timer);
    this.restartTimers.clear();
    await Promise.all([...this.children.keys()].map((id) => this.stopService(id)));
    this.bus.save();
  }

  buildEffectiveArgs(svc) {
    const args = [...(svc.args || [])];
    // 针对 cloudflared：若开启 autoBindPhysicalIp 或更新了 edgeBindAddress 开关，动态替换绑定地址
    if (svc.id === 'ptdeck-tunnel' && svc.knobs?.edgeBindAddress) {
      const idx = args.indexOf('--edge-bind-address');
      if (idx >= 0 && idx + 1 < args.length) {
        args[idx + 1] = String(svc.knobs.edgeBindAddress);
      }
    }
    return args;
  }

  startService(id, source = 'boot') {
    const svc = this.bus.state.services[id];
    const rt = this.bus.state.runtime[id];
    if (!svc || !rt) return false;
    if (svc.kind === 'mcp-stdio') {
      rt.status = 'standby';
      rt.pid = null;
      this.bus.appendLog(id, 'MCP stdio on-demand mode ready; scheduling initial handshake probe');
      this.bus.save();
      this.probeSingleMcp(id).catch(() => {});
      return true;
    }
    if (this.children.has(id)) return true;

    if (!fs.existsSync(svc.command)) {
      rt.status = 'degraded';
      rt.lastError = `Executable not found: ${svc.command}`;
      this.bus.appendLog(id, rt.lastError);
      this.bus.save();
      return false;
    }

    const args = this.buildEffectiveArgs(svc);
    const child = spawn(svc.command, args, {
      cwd: svc.cwd && fs.existsSync(svc.cwd) ? svc.cwd : process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const childStartedAt = Date.now();
    this.children.set(id, child);
    rt.status = 'running';
    rt.pid = child.pid;
    rt.startedAt = childStartedAt;
    rt.lastError = '';
    this.bus.recordLifecycle(id, { type: 'start', source, pid: child.pid });
    this.bus.appendLog(id, `[LIFECYCLE] start pid=${child.pid} source=${source}`);

    const onChunk = (prefix) => (buf) => {
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (const l of lines) {
        if (l.trim()) this.bus.appendLog(id, prefix ? `${prefix}${l}` : l);
      }
    };
    child.stdout?.on('data', onChunk(''));
    child.stderr?.on('data', onChunk('[ERR] '));

    child.on('exit', (code, signal) => {
      const isActive = this.children.get(id) === child;
      const uptimeSec = Number(((Date.now() - childStartedAt) / 1000).toFixed(1));
      this.bus.recordLifecycle(id, {
        type: 'exit',
        source: isActive ? 'unexpected' : 'replaced',
        pid: child.pid,
        code,
        signal: signal || 'none',
        uptimeSec,
      });
      this.bus.appendLog(id, `[LIFECYCLE] exit pid=${child.pid} uptime=${uptimeSec}s code=${code} signal=${signal || 'none'} active=${isActive}`);

      // 旧进程迟到的 exit 回调绝不能覆盖新进程 pid/status 或误触发自愈重启
      if (!isActive) {
        this.bus.save();
        return;
      }

      this.children.delete(id);
      rt.pid = null;
      if (this.stopping || svc.knobs?.enabled === false) {
        rt.status = 'stopped';
        this.bus.save();
        return;
      }
      this._scheduleRestart(id, `process exited (code=${code}, uptime=${uptimeSec}s)`);
    });

    child.on('error', (err) => {
      if (this.children.get(id) === child) rt.lastError = err.message;
      this.bus.appendLog(id, `Spawn error (pid=${child.pid || '-'}): ${err.message}`);
    });

    this.bus.save();
    return true;
  }

  async stopService(id, reason = 'stop') {
    const timer = this.restartTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.restartTimers.delete(id);
    }
    const child = this.children.get(id);
    this.children.delete(id);
    const rt = this.bus.state.runtime[id];
    const pid = child?.pid || rt?.pid;
    if (pid) {
      await killProcessTree(pid);
      // 给 Windows 短暂时间释放监听端口，防止紧接着重启撞上 EADDRINUSE
      await new Promise((r) => setTimeout(r, 350));
    }
    if (rt) {
      rt.pid = null;
      rt.status = 'stopped';
      this.bus.recordLifecycle(id, { type: 'stop', source: reason, pid: pid || null });
      this.bus.appendLog(id, `[LIFECYCLE] stop pid=${pid || '-'} reason=${reason}`);
    }
    this.bus.save();
  }

  async probeSingleMcp(id) {
    const svc = this.bus.state.services[id];
    const rt = this.bus.state.runtime[id];
    if (!svc || !rt || svc.kind !== 'mcp-stdio') return;
    const res = await probeMcpStdio(svc);
    this.bus.recordHealth(id, { ok: res.ok, ms: res.ms, error: res.error || '' });
    if (res.ok) {
      rt.status = 'standby';
      rt.consecutiveFails = 0;
      rt.tools = res.tools || [];
      this.bus.appendLog(id, `MCP handshake OK (${res.ms}ms, tools=${rt.tools.join(',')})`);
    } else {
      rt.status = 'degraded';
      rt.consecutiveFails = (rt.consecutiveFails || 0) + 1;
      this.bus.appendLog(id, `MCP handshake FAILED: ${res.error}`);
    }
    this.bus.save();
  }

  async restartService(id, reason = 'manual') {
    const svc = this.bus.state.services[id];
    const rt = this.bus.state.runtime[id];
    if (svc?.kind === 'mcp-stdio') {
      if (rt) this.bus.appendLog(id, `Manual MCP handshake probe (${reason})`);
      await this.probeSingleMcp(id);
      return;
    }
    if (rt) {
      rt.consecutiveFails = 0;
      this.bus.appendLog(id, `Restart requested (${reason})`);
    }
    await this.stopService(id, `restart:${reason}`);
    if (svc && svc.knobs?.enabled !== false) {
      this.startService(id, reason);
    }
  }

  _scheduleRestart(id, reason) {
    const svc = this.bus.state.services[id];
    const rt = this.bus.state.runtime[id];
    if (!svc || !rt) return;

    const now = Date.now();
    rt.restarts = (rt.restarts || []).filter((ts) => now - ts < TEN_MINUTES_MS);
    const maxRestarts = Number(svc.knobs?.maxRestartsPer10m || 5);

    if (rt.restarts.length >= maxRestarts) {
      rt.status = 'circuit_open';
      rt.lastError = `熔断保护：10 分钟内重启超过 ${maxRestarts} 次 (${reason})`;
      this.bus.appendLog(id, rt.lastError);
      this.bus.save();
      return;
    }

    rt.restarts.push(now);
    rt.totalRestarts = (rt.totalRestarts || 0) + 1;
    rt.status = 'degraded';
    rt.lastError = reason;

    const baseBackoff = Number(svc.knobs?.restartBackoffMs || 3000);
    const delay = Math.min(60000, baseBackoff * Math.pow(2, Math.min(4, rt.restarts.length - 1)));
    this.bus.appendLog(id, `Auto-healing restart in ${(delay / 1000).toFixed(1)}s (${reason})`);
    this.bus.save();

    if (this.restartTimers.has(id)) clearTimeout(this.restartTimers.get(id));
    const timer = setTimeout(() => {
      this.restartTimers.delete(id);
      if (!this.stopping && svc.knobs?.enabled !== false) {
        this.startService(id, `auto-heal:${reason}`);
      }
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    this.restartTimers.set(id, timer);
  }

  async runHealthChecks() {
    if (this.stopping) return;
    const now = Date.now();
    let changed = false;

    for (const [id, svc] of Object.entries(this.bus.state.services)) {
      const rt = this.bus.state.runtime[id];
      if (!rt || svc.knobs?.enabled === false) continue;

      const interval = Number(svc.knobs?.healthIntervalMs || 60000);
      if (now - (rt.lastHealthAt || 0) < interval - 1000) continue;

      if (svc.kind === 'mcp-stdio') {
        await this.probeSingleMcp(id);
        continue;
      }

      // 无 healthUrl 的服务（如 ESPBridge）检查子进程存活即可
      if (!svc.healthUrl) {
        const alive = this.children.has(id);
        this.bus.recordHealth(id, { ok: alive, ms: 0, error: alive ? '' : 'process not running' });
        changed = true;
        continue;
      }

      if (!this.children.has(id)) {
        this.bus.recordHealth(id, { ok: false, ms: 0, error: 'process down' });
        changed = true;
        continue;
      }

      const t0 = Date.now();
      const timeoutMs = Number(svc.knobs?.healthTimeoutMs || 4000);
      try {
        const res = await fetch(svc.healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
        const ms = Date.now() - t0;
        const ok = res.ok;
        this.bus.recordHealth(id, { ok, ms, error: ok ? '' : `HTTP ${res.status}` });
        if (ok) {
          rt.consecutiveFails = 0;
          if (rt.status !== 'running') rt.status = 'running';
        } else {
          rt.consecutiveFails += 1;
        }
      } catch (err) {
        const ms = Date.now() - t0;
        rt.consecutiveFails += 1;
        this.bus.recordHealth(id, { ok: false, ms, error: err?.message || 'health probe failed' });
      }
      changed = true;

      // 连续 3 次健康探测失败触发确定性自愈重启
      if (rt.consecutiveFails >= 3 && rt.status !== 'circuit_open') {
        rt.consecutiveFails = 0;
        await this.stopService(id);
        this._scheduleRestart(id, '3 consecutive health probe failures');
      }
    }

    if (changed) this.bus.save();
  }

  getDetectedLanIp() {
    return detectPhysicalLanIp();
  }
}
