#!/usr/bin/env node
import { runFullCheck } from "./runner.mjs";

const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
};

function badge(level) {
  if (level === "pass") return `${C.green}[PASS]${C.reset}`;
  if (level === "warn") return `${C.yellow}[WARN]${C.reset}`;
  return `${C.red}[FAIL]${C.reset}`;
}

function printReport(r) {
  console.log(`\n${C.bold}${C.cyan}=== AIEnvCheck · Google AI / Codex / Claude 账号与环境体检 ===${C.reset}`);
  console.log(`${C.dim}检测时间: ${new Date(r.checkedAt).toLocaleString()} | 系统: ${r.local.os} | Node: ${r.local.nodeVersion}${C.reset}\n`);

  // 1. 出口 IP
  console.log(`${C.bold}1. 公网出口 IP 与纯净度${C.reset}`);
  if (r.ip.ok) {
    const loc = [r.ip.country, r.ip.city].filter(Boolean).join(" / ");
    console.log(`   IP 地址  : ${C.bold}${r.ip.ip}${C.reset} (${loc || "未知"} · 来源: ${r.ip.source})`);
    console.log(`   地区研判 : ${badge(r.ip.region.level)} ${r.ip.region.label}`);
    console.log(`   IP 类型  : ${badge(r.ip.ipType.level)} ${r.ip.ipType.label} (${r.ip.ipType.reason})`);
  } else {
    console.log(`   ${badge("fail")} ${r.ip.error}`);
  }

  // 2. 三大平台连通性
  console.log(`\n${C.bold}2. 三大 AI 平台可达性与延迟${C.reset}`);
  for (const p of r.probes) {
    const ms = `${p.latencyMs}ms`.padStart(6);
    console.log(`   ${badge(p.level)} ${p.platform.padEnd(19)} ${p.kind.padEnd(14)} ${ms}  ${p.verdict} ${C.dim}(${p.detail})${C.reset}`);
  }

  // 3. 本机代理与 CLI / Key
  console.log(`\n${C.bold}3. 本机代理与 AI 开发环境${C.reset}`);
  const sysP = r.local.proxy.system;
  console.log(`   系统代理 : ${sysP.enabled ? `${C.green}已开启${C.reset} (${sysP.server || "已启用"})` : "未开启"}`);
  console.log(
    `   终端代理 : ${
      r.local.proxy.hasTerminalProxy
        ? `${C.green}已设置${C.reset} (HTTPS=${r.local.proxy.env.httpsProxy || "-"}, HTTP=${r.local.proxy.env.httpProxy || "-"})`
        : `${C.dim}未设置环境变量${C.reset}`
    }`
  );

  for (const cli of r.local.clis) {
    console.log(
      `   CLI 工具 : ${cli.name.padEnd(18)} ${cli.installed ? `${C.green}已安装${C.reset} (${cli.version})` : `${C.dim}未安装${C.reset}`}`
    );
  }

  const configuredKeys = r.local.keys.filter((k) => k.configured);
  if (configuredKeys.length > 0) {
    for (const k of configuredKeys) {
      console.log(`   环境变量 : ${k.envName.padEnd(20)} ${C.green}${k.displayValue}${C.reset}`);
    }
  } else {
    console.log(`   环境变量 : ${C.dim}未检测到 GEMINI / OPENAI / ANTHROPIC API Key 环境变量${C.reset}`);
  }

  const dirsText = r.local.authDirs
    .map((d) => `${d.label}:${d.exists ? `${C.green}存在${C.reset}` : `${C.dim}无${C.reset}`}`)
    .join("  ");
  console.log(`   登录目录 : ${dirsText}`);

  // 4. 综合评分与建议
  const scoreColor = r.summary.score >= 85 ? C.green : r.summary.score >= 65 ? C.yellow : C.red;
  console.log(`\n${C.bold}4. 综合体检结论${C.reset}`);
  console.log(`   综合评分 : ${scoreColor}${C.bold}${r.summary.score} / 100${C.reset} — ${r.summary.grade}`);
  if (r.summary.advice.length > 0) {
    console.log(`   优化建议 :`);
    for (const tip of r.summary.advice) {
      console.log(`     • ${tip}`);
    }
  }
  console.log("");
}

const jsonMode = process.argv.includes("--json");
const report = await runFullCheck();
if (jsonMode) {
  console.log(JSON.stringify(report, null, 2));
} else {
  printReport(report);
}
