import { runAllProbes } from "./endpoints.mjs";
import { checkExitIP } from "./ip-check.mjs";
import { checkLocalEnvironment } from "./local-env.mjs";
import { normalizeProxyUrl } from "./proxy-fetch.mjs";

export function evaluatePlatformVerdicts(ip, probes) {
  const specs = [
    { key: "google", name: "Google AI (Gemini)", prefix: "google-", strictIP: false },
    { key: "antigravity", name: "Antigravity (反重力)", prefix: "antigravity-", strictIP: false },
    { key: "codex", name: "OpenAI / Codex", prefix: "codex-", strictIP: true },
    { key: "claude", name: "Anthropic Claude", prefix: "claude-", strictIP: true },
  ];

  const regionBlocked = ip?.ok && ip.region?.level === "fail";
  const highRiskIP = ip?.ok && ip.ipType?.level === "fail";
  const datacenterIP = ip?.ok && ip.ipType?.kind === "datacenter";

  return specs.map((spec) => {
    const sub = probes.filter((p) => String(p.id || "").startsWith(spec.prefix));
    const failed = sub.filter((p) => p.level === "fail");
    const warned = sub.filter((p) => p.level === "warn");
    const validMs = sub.filter((p) => p.status > 0).map((p) => p.latencyMs);
    const avgMs = validMs.length ? Math.round(validMs.reduce((a, b) => a + b, 0) / validMs.length) : 0;

    if (regionBlocked || failed.length === sub.length) {
      return { ...spec, level: "fail", label: "不可用 / 受限", note: "当前地区或网络被拦截", avgMs };
    }
    if (failed.length > 0 || highRiskIP) {
      return { ...spec, level: "warn", label: "部分受阻", note: failed[0]?.verdict || "出口 IP 风控偏高", avgMs };
    }
    if (warned.length > 0) {
      return { ...spec, level: "warn", label: "API 通 / 网页有盾", note: warned[0].verdict, avgMs };
    }
    if (spec.strictIP && datacenterIP) {
      return { ...spec, level: "warn", label: "可用（机房 IP）", note: "日常可用，注册/养号建议家宽", avgMs };
    }
    return { ...spec, level: "pass", label: "畅通推荐", note: "连通与地区均正常", avgMs };
  });
}

export function computeSummary(report) {
  let score = 100;
  const advice = [];

  if (!report.ip.ok) {
    score -= 35;
    advice.push("无法获取公网出口 IP，请检查本机联网或代理设置。");
  } else {
    if (report.ip.region.level === "fail") {
      score -= 35;
      advice.push(report.ip.region.advice);
    } else if (report.ip.region.level === "warn") {
      score -= 10;
      advice.push(report.ip.region.advice);
    }

    if (report.ip.ipType.level === "fail") {
      score -= 22;
      advice.push(report.ip.ipType.advice);
    } else if (report.ip.ipType.kind === "datacenter") {
      score -= 10;
      advice.push(report.ip.ipType.advice);
    }

    const ds = report.ip.dualStack?.assessment;
    if (ds?.leaked) {
      score -= ds.level === "fail" ? 20 : 8;
      advice.push(ds.detail);
    }
  }

  let failProbes = 0;
  let warnProbes = 0;
  for (const p of report.probes) {
    if (p.level === "fail") {
      failProbes++;
      score -= 8;
    } else if (p.level === "warn") {
      warnProbes++;
      score -= 4;
    }
  }

  if (report.local?.proxy?.mismatchWarning && !report.usedProxy) {
    const srv = report.local.proxy.system.server;
    const proxyUrl = normalizeProxyUrl(srv);
    advice.push(
      `检测到系统代理已开启 (${srv})，但终端未配置 HTTPS_PROXY；在终端运行 CLI 工具前建议先设置：` +
      (process.platform === "win32"
        ? `$env:HTTPS_PROXY="${proxyUrl}"; $env:NODE_USE_ENV_PROXY="1"`
        : `export HTTPS_PROXY="${proxyUrl}" NODE_USE_ENV_PROXY=1`)
    );
  }

  if (report.local?.proxy?.noProxyLocalWarning) {
    advice.push(
      "终端代理已设置，但 NO_PROXY 未放行 localhost,127.0.0.1，可能导致 Antigravity 插件 OAuth 本地回调超时，建议设置 NO_PROXY=localhost,127.0.0.1。"
    );
  }

  score = Math.max(0, Math.min(100, score));
  const grade =
    score >= 85 ? "优秀（适合三大 AI 日常与账号使用）"
    : score >= 65 ? "可用（存在部分风控或连通提醒）"
    : "高风险 / 受阻（建议切换节点或修复代理）";

  return {
    score,
    grade,
    passProbes: report.probes.length - failProbes - warnProbes,
    warnProbes,
    failProbes,
    platforms: evaluatePlatformVerdicts(report.ip, report.probes),
    advice,
  };
}

export async function runFullCheck({ fetchImpl = null, env = process.env, proxyUrl = "" } = {}) {
  const checkedAt = new Date().toISOString();
  const usedProxy = normalizeProxyUrl(proxyUrl);
  const netOpts = fetchImpl ? { fetchImpl } : { proxyUrl: usedProxy };

  const [ip, probes, local] = await Promise.all([
    checkExitIP(netOpts),
    runAllProbes(netOpts),
    checkLocalEnvironment(env),
  ]);

  const report = { checkedAt, serverEpochMs: Date.now(), usedProxy, ip, probes, local };
  report.summary = computeSummary(report);
  return report;
}

export async function compareNodes(rawEntries = []) {
  const entries = rawEntries
    .map((line) => String(line || "").trim())
    .filter((v, idx, arr) => arr.indexOf(v) === idx)
    .slice(0, 6);

  if (entries.length === 0) return [];

  const results = await Promise.all(
    entries.map(async (entry) => {
      const isDirect = entry === "direct" || entry === "直连";
      const proxyUrl = isDirect ? "" : normalizeProxyUrl(entry);
      const label = isDirect ? "直连 (无代理)" : proxyUrl;

      const [ip, probes] = await Promise.all([
        checkExitIP({ proxyUrl }),
        runAllProbes({ proxyUrl }),
      ]);

      const passCount = probes.filter((p) => p.level === "pass").length;
      const validLatencies = probes.filter((p) => p.status > 0).map((p) => p.latencyMs);
      const avgLatencyMs =
        validLatencies.length > 0
          ? Math.round(validLatencies.reduce((a, b) => a + b, 0) / validLatencies.length)
          : 9999;

      const summary = computeSummary({ ip, probes, local: { proxy: { mismatchWarning: false } }, usedProxy: proxyUrl });
      return {
        label,
        proxyUrl,
        score: summary.score,
        ip: ip.ok ? ip.ip : "获取失败",
        countryCode: ip.countryCode || "--",
        purityScore: ip.ipType?.purityScore ?? 0,
        ipTypeLabel: ip.ipType?.label || "未知",
        passCount,
        totalProbes: probes.length,
        avgLatencyMs,
        platforms: summary.platforms,
      };
    })
  );

  // 按综合评分降序、延迟升序排
  results.sort((a, b) => b.score - a.score || a.avgLatencyMs - b.avgLatencyMs);
  return results;
}
