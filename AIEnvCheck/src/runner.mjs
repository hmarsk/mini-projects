import { runAllProbes } from "./endpoints.mjs";
import { checkExitIP } from "./ip-check.mjs";
import { checkLocalEnvironment } from "./local-env.mjs";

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

    if (report.ip.ipType.kind === "datacenter") {
      score -= 10;
      advice.push(report.ip.ipType.advice);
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

  if (report.local.proxy.mismatchWarning) {
    const srv = report.local.proxy.system.server;
    const proxyUrl = /^https?:\/\//i.test(srv) ? srv : `http://${srv}`;
    advice.push(
      `检测到系统代理已开启 (${srv})，但终端未配置 HTTPS_PROXY；在终端运行 CLI 工具前建议先设置：` +
      (process.platform === "win32"
        ? `$env:HTTPS_PROXY="${proxyUrl}"; $env:NODE_USE_ENV_PROXY="1"`
        : `export HTTPS_PROXY="${proxyUrl}" NODE_USE_ENV_PROXY=1`)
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
    advice,
  };
}

export async function runFullCheck({ fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const checkedAt = new Date().toISOString();
  const [ip, probes, local] = await Promise.all([
    checkExitIP(fetchImpl),
    runAllProbes(fetchImpl),
    checkLocalEnvironment(env),
  ]);

  const report = { checkedAt, ip, probes, local };
  report.summary = computeSummary(report);
  return report;
}
