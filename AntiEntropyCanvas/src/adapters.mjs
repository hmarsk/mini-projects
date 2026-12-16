import { execFileSync } from 'node:child_process';

const IS_WIN = process.platform === 'win32';

function detectCommandAll(bin) {
  try {
    const checker = IS_WIN ? 'where.exe' : 'which';
    const out = execFileSync(checker, [bin], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function detectCommand(bin) {
  const all = detectCommandAll(bin);
  if (IS_WIN) {
    // Prefer direct .exe or .ps1 over .cmd to avoid cmd.exe shell parsing
    return (
      all.find((p) => /\.exe$/i.test(p)) ||
      all.find((p) => /\.ps1$/i.test(p)) ||
      all[0] ||
      null
    );
  }
  return all[0] || null;
}

export function detectAvailableClis() {
  const agyBin = detectCommand('agy');
  const codexBin = detectCommand('codex');
  const claudeBin = detectCommand('claude');
  return {
    agy: {
      id: 'agy',
      label: 'AGY CLI',
      binary: agyBin,
      available: Boolean(agyBin),
    },
    codex: {
      id: 'codex',
      label: 'Codex CLI',
      binary: codexBin,
      available: Boolean(codexBin),
    },
    claude: {
      id: 'claude',
      label: 'Claude Code',
      binary: claudeBin,
      available: Boolean(claudeBin),
    },
    shell: {
      id: 'shell',
      label: 'Shell / Test Runner',
      binary: IS_WIN ? 'powershell.exe' : process.env.SHELL || '/bin/sh',
      available: true,
    },
  };
}

/**
 * Build compact, anti-entropy context envelope injected into CLI runs.
 * Strictly forbids raw upstream PTY logs — only structured Artifacts + G-4 Memory Rules.
 */
export function buildCompactContext({ node, upstreamArtifacts, memoryRules }) {
  const sections = [];

  const pinned = memoryRules.filter((r) => r.tier === 'pinned');
  const distilled = memoryRules.filter((r) => r.tier === 'distilled');

  if (pinned.length > 0) {
    sections.push(
      '## Hard Constraints (G-4 Pinned Rules - MUST OBEY)\n' +
        pinned.map((r, i) => `${i + 1}. ${r.rule_text}`).join('\n')
    );
  }
  if (distilled.length > 0) {
    sections.push(
      '## Distilled Project Heuristics (G-4)\n' +
        distilled.map((r, i) => `${i + 1}. ${r.rule_text}`).join('\n')
    );
  }
  if (upstreamArtifacts.length > 0) {
    const blocks = upstreamArtifacts.map(({ source_title, artifact }) => {
      const files =
        artifact.changed_files.length > 0
          ? `Changed files: ${artifact.changed_files.join(', ')}`
          : 'Changed files: (none)';
      const risks =
        artifact.open_risks.length > 0
          ? `Open risks: ${artifact.open_risks.join('; ')}`
          : '';
      return [
        `### Upstream [${source_title}] (${artifact.artifact_id}, verified=${artifact.verified})`,
        artifact.summary,
        files,
        risks,
      ]
        .filter(Boolean)
        .join('\n');
    });
    sections.push('## Upstream Structured Artifacts (No Raw Logs)\n' + blocks.join('\n\n'));
  }

  const taskPrompt = String(node.prompt || '').trim();
  if (taskPrompt) {
    sections.push(`## Current Node Task (${node.title})\n${taskPrompt}`);
  }

  return sections.join('\n\n').trim();
}

/**
 * Resolve spawn specification for each supported CLI executor.
 * Always disables shell:true for AI CLIs to prevent command injection from upstream artifacts.
 */
function buildDirectCliSpec(binName, args) {
  const resolved = detectCommand(binName);
  if (IS_WIN && resolved && /\.ps1$/i.test(resolved)) {
    return {
      file: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolved, ...args],
      useShell: false,
    };
  }
  return {
    file: resolved || binName,
    args,
    useShell: false,
  };
}

export function buildSpawnSpec({ cliType, command, prompt }) {
  const customCmd = String(command || '').trim();
  if (cliType === 'shell' || customCmd) {
    const cmdLine = customCmd || prompt || (IS_WIN ? 'Write-Output "Shell node ready"' : 'echo "Shell node ready"');
    if (IS_WIN) {
      return {
        file: 'powershell.exe',
        args: ['-NoLogo', '-NoProfile', '-Command', cmdLine],
        useShell: false,
      };
    }
    return {
      file: '/bin/sh',
      args: ['-lc', cmdLine],
      useShell: false,
    };
  }

  const safePrompt = prompt || 'Inspect repository and report concise status.';
  if (cliType === 'agy' || cliType === 'gemini') {
    return buildDirectCliSpec('agy', ['-p', safePrompt]);
  }
  if (cliType === 'codex') {
    return buildDirectCliSpec('codex', ['exec', safePrompt]);
  }
  if (cliType === 'claude') {
    return buildDirectCliSpec('claude', ['-p', safePrompt]);
  }

  throw new Error(`Unsupported cliType: ${cliType}`);
}
