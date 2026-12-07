// 本机 AI 开发环境体检：代理配置、claude / codex / gemini CLI 安装态、API Key 脱敏检查（零明文泄露）
import { execFile } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function maskSecret(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (raw.length <= 8) return "****";
  return `${raw.slice(0, 6)}...${raw.slice(-4)}`;
}

async function runCmd(cmd, args, timeoutMs = 4000) {
  try {
    const isWin = process.platform === "win32";
    const { stdout, stderr } = await execFileAsync(
      isWin ? "cmd.exe" : cmd,
      isWin ? ["/c", cmd, ...args] : args,
      { timeout: timeoutMs, windowsHide: true }
    );
    return { ok: true, output: (stdout || stderr || "").trim() };
  } catch {
    return { ok: false, output: "" };
  }
}

async function detectSystemProxy() {
  if (process.platform === "win32") {
    const res = await runCmd("reg", [
      "query",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
    ]);
    if (!res.ok) return { enabled: false, server: "" };
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(res.output);
    const match = res.output.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    return { enabled, server: match ? match[1].trim() : "" };
  }

  if (process.platform === "darwin") {
    const res = await runCmd("scutil", ["--proxy"]);
    if (!res.ok) return { enabled: false, server: "" };
    const enabled = /HTTPEnable\s*:\s*1|HTTPSEnable\s*:\s*1|SOCKSEnable\s*:\s*1/.test(res.output);
    const hostMatch = res.output.match(/(?:HTTPProxy|HTTPSProxy|SOCKSProxy)\s*:\s*(\S+)/);
    const portMatch = res.output.match(/(?:HTTPPort|HTTPSPort|SOCKSPort)\s*:\s*(\d+)/);
    const server = hostMatch && portMatch ? `${hostMatch[1]}:${portMatch[1]}` : "";
    return { enabled, server };
  }

  return { enabled: false, server: "" };
}

async function checkCLI(name, command) {
  const res = await runCmd(command, ["--version"]);
  if (res.ok && res.output) {
    const firstLine = res.output.split(/\r?\n/)[0].trim();
    return { name, command, installed: true, version: firstLine };
  }
  return { name, command, installed: false, version: "" };
}

export function inspectEnvKeys(env = process.env) {
  const specs = [
    { platform: "Google AI", envName: "GEMINI_API_KEY", isSecret: true },
    { platform: "Google AI", envName: "GOOGLE_API_KEY", isSecret: true },
    { platform: "OpenAI / Codex", envName: "OPENAI_API_KEY", isSecret: true },
    { platform: "OpenAI / Codex", envName: "OPENAI_BASE_URL", isSecret: false },
    { platform: "Anthropic Claude", envName: "ANTHROPIC_API_KEY", isSecret: true },
    { platform: "Anthropic Claude", envName: "ANTHROPIC_BASE_URL", isSecret: false },
  ];

  return specs.map((s) => {
    const val = (env[s.envName] || "").trim();
    return {
      ...s,
      configured: Boolean(val),
      displayValue: val ? (s.isSecret ? maskSecret(val) : val) : "未设置",
    };
  });
}

function checkAuthDirs() {
  const home = os.homedir();
  const dirs = [
    { platform: "Antigravity (反重力)", label: "~/.gemini/antigravity", fullPath: path.join(home, ".gemini", "antigravity") },
    { platform: "Google AI / Gemini", label: "~/.gemini", fullPath: path.join(home, ".gemini") },
    { platform: "OpenAI / Codex", label: "~/.codex", fullPath: path.join(home, ".codex") },
    { platform: "Anthropic Claude", label: "~/.claude", fullPath: path.join(home, ".claude") },
  ];
  return dirs.map((d) => ({
    platform: d.platform,
    label: d.label,
    exists: fs.existsSync(d.fullPath),
  }));
}

export function classifyResolvedIP(ip) {
  if (!ip) return { mode: "failed", dnsLabel: "解析失败" };
  if (/^198\.1[89]\./.test(ip)) return { mode: "fake-ip", dnsLabel: `TUN Fake-IP (${ip})` };
  if (/^(127\.|0\.0\.0\.0|::1$)/.test(ip)) return { mode: "hijacked", dnsLabel: `本地回环/劫持 (${ip})` };
  return { mode: "real-ip", dnsLabel: ip };
}

async function checkCoreDNS() {
  const hosts = [
    { label: "Google AI", host: "generativelanguage.googleapis.com" },
    { label: "Antigravity", host: "antigravity.google" },
    { label: "OpenAI", host: "api.openai.com" },
    { label: "Claude", host: "api.anthropic.com" },
  ];

  return Promise.all(
    hosts.map(async (item) => {
      try {
        const res = await dns.lookup(item.host);
        return { ...item, ok: true, ip: res.address, ...classifyResolvedIP(res.address) };
      } catch (err) {
        return { ...item, ok: false, ip: "", mode: "failed", dnsLabel: `解析失败 (${err?.code || "ERR"})` };
      }
    })
  );
}

export async function checkLocalEnvironment(env = process.env) {
  const [sysProxy, agyCli, claudeCli, codexCli, geminiCli, dnsChecks] = await Promise.all([
    detectSystemProxy(),
    checkCLI("Antigravity CLI", "agy"),
    checkCLI("Claude Code", "claude"),
    checkCLI("OpenAI Codex CLI", "codex"),
    checkCLI("Gemini CLI", "gemini"),
    checkCoreDNS(),
  ]);

  const envProxy = {
    httpProxy: env.HTTP_PROXY || env.http_proxy || "",
    httpsProxy: env.HTTPS_PROXY || env.https_proxy || "",
    allProxy: env.ALL_PROXY || env.all_proxy || "",
    noProxy: env.NO_PROXY || env.no_proxy || "",
  };

  const hasTerminalProxy = Boolean(envProxy.httpProxy || envProxy.httpsProxy || envProxy.allProxy);
  const noProxyLower = envProxy.noProxy.toLowerCase();
  const noProxyHasLocal = noProxyLower.includes("localhost") && noProxyLower.includes("127.0.0.1");

  return {
    os: `${process.platform} (${os.arch()})`,
    nodeVersion: process.version,
    proxy: {
      system: sysProxy,
      env: envProxy,
      hasTerminalProxy,
      mismatchWarning: sysProxy.enabled && !hasTerminalProxy,
      noProxyLocalWarning: hasTerminalProxy && !noProxyHasLocal,
    },
    clis: [agyCli, geminiCli, codexCli, claudeCli],
    keys: inspectEnvKeys(env),
    authDirs: checkAuthDirs(),
    dnsChecks,
  };
}
