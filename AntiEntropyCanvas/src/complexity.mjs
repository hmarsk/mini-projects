import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function runGitAsync(cwd, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return String(stdout || '').trim();
}

export async function computeGitComplexity(repoRoot, baseSha, targetRef) {
  const result = { status: 'complete', added_lines: 0, deleted_lines: 0, changed_files_count: 0, new_deps: [] };
  if (!repoRoot || ![baseSha, targetRef].every((ref) => typeof ref === 'string' && ref && !ref.startsWith('-'))) {
    return { ...result, status: 'failed', error: 'Missing repository or invalid Git ref' };
  }
  if (baseSha === targetRef) return result;
  try {
    const stats = await runGitAsync(repoRoot, ['diff', '--numstat', baseSha, targetRef, '--']);
    for (const line of stats.split('\n').filter(Boolean)) {
      const [added, deleted] = line.split('\t');
      result.added_lines += Number(added) || 0;
      result.deleted_lines += Number(deleted) || 0;
      result.changed_files_count++;
    }
    if (!stats) return result;
    const changes = await runGitAsync(repoRoot, ['diff', '--name-status', '--no-renames', '-z', baseSha, targetRef, '--']);
    const packages = async (ref, file) => {
      const pkg = JSON.parse(await runGitAsync(repoRoot, ['show', ref + ':' + file]));
      return new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }));
    };
    const fields = changes.split('\0');
    for (let i = 0; i < fields.length - 1; i += 2) {
      const file = fields[i + 1];
      if (fields[i] === 'D' || !/(^|\/)package\.json$/.test(file)) continue;
      try {
        const before = fields[i] === 'A' ? new Set() : await packages(baseSha, file);
        for (const name of await packages(targetRef, file)) {
          if (!before.has(name)) result.new_deps.push(file === 'package.json' ? name : file + ':' + name);
        }
      } catch (err) {
        result.status = 'partial';
        result.error ??= file + ': ' + err.message;
      }
    }
  } catch (err) {
    return { ...result, status: 'failed', error: err.message };
  }
  return result;
}
