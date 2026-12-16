import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Constant-time token comparison using SHA-256 digests so length differences never leak timing.
 */
export function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const h1 = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const h2 = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(h1, h2);
}

export function deriveSessionCookie(secretToken) {
  return crypto
    .createHmac('sha256', String(secretToken || ''))
    .update('aec-session-v1')
    .digest('hex');
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function parseAllowedRoots(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(/[,;]/);
  return list
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .map((p) => {
      const resolved = path.resolve(p);
      try {
        return fs.realpathSync(resolved);
      } catch {
        return resolved;
      }
    });
}

function resolveWithRealAncestors(targetPath) {
  let cur = path.resolve(targetPath);
  const suffix = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(path.basename(cur));
    cur = parent;
  }
  let realBase = cur;
  try {
    realBase = fs.realpathSync(cur);
  } catch {}
  return suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
}

/**
 * Enforce workspace directory allowlist (prevents path traversal & symlink escape in cloud deployments).
 */
export function assertAllowedPath(targetPath, allowedRoots) {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    return path.resolve(targetPath);
  }
  const normalizedTarget = resolveWithRealAncestors(targetPath);
  const isWin = process.platform === 'win32';
  for (const root of allowedRoots) {
    const a = isWin ? root.toLowerCase() : root;
    const b = isWin ? normalizedTarget.toLowerCase() : normalizedTarget;
    const rel = path.relative(a, b);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return normalizedTarget;
    }
  }
  const err = new Error(`Workspace path "${targetPath}" is outside AEC_ALLOWED_ROOTS allowlist`);
  err.statusCode = 403;
  throw err;
}
