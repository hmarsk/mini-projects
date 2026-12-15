// 【阶段二 · M1 旁路 AI 诊断参谋】
// 严格只读沙盒 (-s read-only)，消费总线 G 定长日志 + G-4 历史先验，产出结构化 L2 根因与修复提案
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const CODEX_NATIVE_EXE = path.join(
  process.env.APPDATA || '',
  'npm',
  'node_modules',
  '@openai',
  'codex',
  'node_modules',
  '@openai',
  'codex-win32-x64',
  'vendor',
  'x86_64-pc-windows-msvc',
  'bin',
  'codex.exe'
);
const CODEX_BIN = fs.existsSync(CODEX_NATIVE_EXE) ? CODEX_NATIVE_EXE : 'codex';
const AI_TIMEOUT_MS = Number(process.env.AEOPS_AI_TIMEOUT_MS || 90000);

function buildDiagnosisPrompt({ svc, rt, cognition, reason }) {
  const recentLogs = (rt.logs || []).slice(-35).join('\n') || '(无日志)';
  const lifecycleText = (rt.lifecycle || []).slice(-10).map((e) => JSON.stringify(e)).join('\n') || '(无)';
  const dismissed = (cognition.dismissedPatterns || []).map((d) => `${d.patternKey}: ${d.reason}`).join('; ') || '无';
  const playbooks = (cognition.provenPlaybooks || []).map((p) => p.title).join('; ') || '无';

  return `你是 AntiEntropyOps 的只读旁路诊断参谋（阶段二受控 RSI）。请严格只读分析，不要修改任何文件。
服务信息：
- id: ${svc.id}
- name: ${svc.name}
- cwd: ${svc.cwd}
- command: ${svc.command} ${(svc.args || []).join(' ')}
- knobs: ${JSON.stringify(svc.knobs || {})}
- 触发原因: ${reason}
- 运行态: status=${rt.status}, restarts=${rt.totalRestarts || 0}, lastHealthOk=${rt.lastHealthOk}, lastError=${rt.lastError || '无'}

G-4 历史自认知先验：
- 摘要: ${cognition.summary || '无'}
- 已固化先验: ${playbooks}
- 人工驳回免打扰边界: ${dismissed}

最近结构化生命周期事件（最多 10 条）：
${lifecycleText}

最近定长日志（最多 35 行）：
${recentLogs}

请输出严格 JSON（不要加 markdown 代码块以外的多余前后缀），字段如下：
{
  "title": "一句话问题/优化标题（<=35字）",
  "rootCause": "精确根因分析或健康评估（<=150字）",
  "patchPlan": "具体可执行的代码或配置改进建议（<=220字；若当前健康则给出1条最高价值预防性建议）",
  "verifySteps": "如何验证改动有效及失败回滚条件（<=100字）"
}`;
}

function parseAdvisorJson(rawText, svc) {
  const text = String(rawText || '').trim();
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const obj = JSON.parse(match[0]);
      if (obj && typeof obj === 'object') {
        return {
          title: String(obj.title || `${svc.name} AI 诊断建议`).slice(0, 80),
          rootCause: String(obj.rootCause || text).slice(0, 400),
          patchPlan: String(obj.patchPlan || '请结合根因检查源码与配置').slice(0, 600),
          verifySteps: String(obj.verifySteps || '运行单测并在 M3 观察窗确认探活稳定').slice(0, 300),
        };
      }
    } catch {}
  }
  return {
    title: `${svc.name} Codex 诊断报告`,
    rootCause: text.slice(0, 400) || 'Codex 未返回结构化内容',
    patchPlan: '请人工复核上述诊断结论',
    verifySteps: '修复后运行单元测试并观察 M3 探活窗口',
  };
}

export async function runCodexAdvisor({ svc, rt, cognition, reason = 'manual-diagnosis' }) {
  const prompt = buildDiagnosisPrompt({ svc, rt, cognition, reason });
  const outFile = path.join(os.tmpdir(), `aeops-codex-${crypto.randomUUID()}.txt`);
  const cliArgs = [
    'exec',
    '--ephemeral',
    '--skip-git-repo-check',
    '--color', 'never',
    '-s', 'read-only',
    '-c', 'model_reasoning_effort="medium"',
    '-o', outFile,
  ];
  const workDir = svc.cwd && fs.existsSync(svc.cwd) ? svc.cwd : process.cwd();
  cliArgs.push('-C', workDir, prompt);

  const started = Date.now();
  const res = await new Promise((resolve) => {
    const child = spawn(CODEX_BIN, cliArgs, {
      cwd: workDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, AI_TIMEOUT_MS);

    child.stdout?.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });

  let finalMsg = '';
  try {
    if (fs.existsSync(outFile)) {
      finalMsg = fs.readFileSync(outFile, 'utf8').trim();
      fs.unlinkSync(outFile);
    }
  } catch {}

  const elapsedSec = Number(((Date.now() - started) / 1000).toFixed(1));
  if (res.timedOut) {
    throw new Error(`Codex AI 诊断超时 (${elapsedSec}s)`);
  }
  const output = finalMsg || res.stdout.trim();
  if (res.code !== 0 && !finalMsg) {
    throw new Error(`Codex AI 诊断失败 (code=${res.code}): ${(res.stderr || output).slice(0, 200)}`);
  }

  return {
    advisor: 'codex (read-only)',
    elapsedSec,
    ...parseAdvisorJson(output, svc),
  };
}
