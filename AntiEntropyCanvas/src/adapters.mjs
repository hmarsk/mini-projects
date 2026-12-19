import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const IS_WIN = process.platform === 'win32';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROVIDERS_FILE = path.resolve(__dirname, '../cli-providers.json');

const FALLBACK_PROVIDERS = [
  { id: 'agy', label: 'AGY CLI', binary: 'agy', args: ['-p', '{{prompt}}'], priority: 100 },
  { id: 'codex', label: 'Codex CLI', binary: 'codex', args: ['exec', '{{prompt}}'], priority: 90 },
  { id: 'claude', label: 'Claude Code', binary: 'claude', args: ['-p', '{{prompt}}'], priority: 80 },
  { id: 'shell', label: 'Shell / Test Runner', binary: 'shell', builtin_shell: true, priority: 10 },
];

function detectCommandAll(bin) {
  if (!bin) return [];
  if (path.isAbsolute(bin) && fs.existsSync(bin)) return [bin];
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
    return (
      all.find((p) => /\.exe$/i.test(p)) ||
      all.find((p) => /\.ps1$/i.test(p)) ||
      all[0] ||
      null
    );
  }
  return all[0] || null;
}

export function validateProvidersFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: true, exists: false, file: filePath, errors: [], providers: [] };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      exists: true,
      file: filePath,
      errors: [`JSON parse error in ${filePath}: ${err.message}`],
      providers: [],
    };
  }
  const errors = [];
  const valid = [];
  if (!Array.isArray(raw?.providers)) {
    errors.push(`${filePath}: root "providers" must be an array`);
  } else {
    raw.providers.forEach((p, idx) => {
      if (!p || typeof p !== 'object') {
        errors.push(`${filePath}: providers[${idx}] must be an object`);
        return;
      }
      if (typeof p.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(p.id.trim())) {
        errors.push(`${filePath}: providers[${idx}].id must match /^[a-z0-9][a-z0-9_-]{0,31}$/`);
        return;
      }
      const pType = p.type || 'cli';
      if (!['cli', 'http_api'].includes(pType)) {
        errors.push(`${filePath}: providers[${idx}].type must be "cli" or "http_api"`);
        return;
      }
      if (pType === 'http_api') {
        if (!p.api_url && !p.api_url_env) {
          errors.push(`${filePath}: http_api provider "${p.id}" requires api_url or api_url_env`);
          return;
        }
        if (!p.api_key_env) {
          errors.push(`${filePath}: http_api provider "${p.id}" requires api_key_env`);
          return;
        }
      } else {
        if (typeof p.binary !== 'string' || !p.binary.trim()) {
          errors.push(`${filePath}: providers[${idx}].binary is required`);
          return;
        }
        if (p.args !== undefined && !Array.isArray(p.args)) {
          errors.push(`${filePath}: providers[${idx}].args must be an array of strings`);
          return;
        }
      }
      valid.push({ ...p, type: pType, id: p.id.trim() });
    });
  }
  return { ok: errors.length === 0, exists: true, file: filePath, errors, providers: valid };
}

function readProvidersFromFile(filePath) {
  const res = validateProvidersFile(filePath);
  if (!res.ok) {
    console.warn(`[AntiEntropyCanvas] Invalid CLI provider config:\n  - ${res.errors.join('\n  - ')}`);
  }
  return res.providers;
}

export function checkProvidersConfig({ dataDir = path.resolve(__dirname, '../data') } = {}) {
  const baseCheck = validateProvidersFile(DEFAULT_PROVIDERS_FILE);
  const localCheck = validateProvidersFile(path.join(dataDir, 'cli-providers.json'));
  const errors = [...baseCheck.errors, ...localCheck.errors];
  const detected = detectAvailableClis({ dataDir });
  return {
    ok: errors.length === 0,
    errors,
    files_checked: [baseCheck.file, localCheck.exists ? localCheck.file : `${localCheck.file} (optional, not created)`],
    detected_clis: Object.values(detected).map((c) => ({
      id: c.id,
      label: c.label,
      available: c.available,
      binary: c.binary,
      priority: c.priority,
    })),
  };
}

/**
 * Load declarative CLI providers from cli-providers.json + optional user override data/cli-providers.json.
 */
export function loadCliProviders({ dataDir = null } = {}) {
  const map = new Map();
  const baseList = readProvidersFromFile(DEFAULT_PROVIDERS_FILE);
  const seed = baseList.length > 0 ? baseList : FALLBACK_PROVIDERS;
  for (const p of seed) map.set(p.id.trim(), { ...p, id: p.id.trim() });

  if (dataDir) {
    const localFile = path.join(dataDir, 'cli-providers.json');
    for (const p of readProvidersFromFile(localFile)) {
      map.set(p.id.trim(), { ...p, id: p.id.trim() });
    }
  }

  return [...map.values()].sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0));
}

export function resolveHttpApiConfig(provider) {
  const url = (provider.api_url_env && process.env[provider.api_url_env]) || provider.api_url || '';
  const model = (provider.model_env && process.env[provider.model_env]) || provider.model || '';
  const apiKey = (provider.api_key_env && process.env[provider.api_key_env]) || '';
  return { url: String(url).trim(), model: String(model).trim(), apiKey: String(apiKey).trim() };
}

export function detectAvailableClis({ dataDir = null, disableShell = false } = {}) {
  const providers = loadCliProviders({ dataDir });
  const result = {};
  for (const p of providers) {
    if (p.builtin_shell || p.id === 'shell') {
      result[p.id] = {
        id: p.id,
        type: 'cli',
        label: p.label || 'Shell / Test Runner',
        binary: IS_WIN ? 'powershell.exe' : process.env.SHELL || '/bin/sh',
        available: !disableShell,
        priority: Number(p.priority || 10),
        builtin_shell: true,
      };
      continue;
    }
    if (p.type === 'http_api') {
      const cfg = resolveHttpApiConfig(p);
      // Never expose raw API keys to frontend/API responses
      result[p.id] = {
        id: p.id,
        type: 'http_api',
        label: p.label || p.id.toUpperCase(),
        api_url: cfg.url,
        model: cfg.model,
        api_key_env: p.api_key_env,
        available: Boolean(cfg.url && cfg.apiKey),
        priority: Number(p.priority || 55),
      };
      continue;
    }
    const resolved = detectCommand(p.binary || p.id);
    result[p.id] = {
      id: p.id,
      type: 'cli',
      label: p.label || p.id.toUpperCase(),
      binary: resolved,
      configured_binary: p.binary || p.id,
      args: Array.isArray(p.args) ? p.args : ['{{prompt}}'],
      available: Boolean(resolved),
      priority: Number(p.priority || 50),
    };
  }
  return result;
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
        artifact.changed_files?.length > 0
          ? `Changed files: ${artifact.changed_files.join(', ')}`
          : artifact.changed_files ? 'Changed files: (none)' : '';
      const risks =
        artifact.open_risks?.length > 0
          ? `Open risks: ${artifact.open_risks.join('; ')}`
          : '';
      return [
        `### Upstream [${source_title}]` + (artifact.artifact_id ? ` (${artifact.artifact_id}, verified=${artifact.verified})` : ''),
        artifact.pinned_note && `Pinned note: ${artifact.pinned_note}`,
        artifact.assertions && `Assertions: ${JSON.stringify(artifact.assertions)}`,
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

  const feedback = String(node.meta?.rework_feedback || '').trim();
  if (feedback) {
    sections.push(`## Previous Failure / Cross-Review Feedback (MUST FIX)\n${feedback}`);
  }

  return sections.join('\n\n').trim();
}

/**
 * Resolve spawn specification for any configured CLI executor.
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

export function buildSpawnSpec({
  cliType,
  command,
  prompt,
  contextFile = '',
  cwd = '',
  dataDir = null,
}) {
  const customCmd = String(command || '').trim();
  if (cliType === 'shell' || customCmd) {
    const cmdLine =
      customCmd ||
      prompt ||
      (IS_WIN ? 'Write-Output "Shell node ready"' : 'echo "Shell node ready"');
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

  // Backward-compatible alias: legacy "gemini" nodes map to "agy"
  const normalizedType = cliType === 'gemini' ? 'agy' : cliType;
  const providers = loadCliProviders({ dataDir });
  const provider = providers.find((p) => p.id === normalizedType);
  if (!provider) {
    throw new Error(
      `Unsupported cliType: ${cliType}. Add it to cli-providers.json or data/cli-providers.json.`
    );
  }

  if (provider.type === 'http_api') {
    const cfg = resolveHttpApiConfig(provider);
    if (!cfg.url) {
      throw new Error(`HTTP API provider "${provider.id}" has no api_url configured`);
    }
    if (!cfg.apiKey) {
      throw new Error(
        `HTTP API provider "${provider.id}" requires env var ${provider.api_key_env} to be set`
      );
    }
    return {
      mode: 'http_api',
      providerId: provider.id,
      url: cfg.url,
      model: cfg.model || 'gpt-4o-mini',
      apiKey: cfg.apiKey,
      systemPrompt:
        provider.system_prompt ||
        'You are a focused engineering agent inside AntiEntropyCanvas. Return concise, high-signal structured output.',
      prompt: prompt || 'Inspect context and provide concise output.',
    };
  }

  const safePrompt = prompt || 'Inspect repository and report concise status.';
  const templateArgs = Array.isArray(provider.args) ? provider.args : ['{{prompt}}'];
  const renderedArgs = templateArgs.map((arg) =>
    String(arg)
      .replaceAll('{{prompt}}', safePrompt)
      .replaceAll('{{context_file}}', contextFile)
      .replaceAll('{{cwd}}', cwd)
  );

  return { mode: 'cli', ...buildDirectCliSpec(provider.binary || provider.id, renderedArgs) };
}
