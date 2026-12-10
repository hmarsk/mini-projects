import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.PTDECK_DATA_DIR || path.resolve(__dirname, '../data');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

export const DEFAULT_CONFIG = {
  siteName: 'TJUPT 北洋园',
  siteUrl: 'https://tjupt.org',
  siteCookie: '',
  sitePasskey: '',
  siteCategories: ['401', '402'],
  rssFeeds: [],
  qbUrl: 'http://192.168.50.155:8888',
  qbUsername: '',
  qbPassword: '',
  qbCategory: '',
  qbTags: 'PTDeck',
  qbSavePath: '',
  accessPassword: '',
  authSecret: '',
  refreshMinutes: 10,
  autoRefresh: true,
};

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function loadConfig() {
  ensureDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    return { ...DEFAULT_CONFIG, rssFeeds: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      siteCategories: Array.isArray(raw.siteCategories) ? raw.siteCategories : DEFAULT_CONFIG.siteCategories,
      rssFeeds: Array.isArray(raw.rssFeeds) ? raw.rssFeeds : [],
    };
  } catch {
    return { ...DEFAULT_CONFIG, rssFeeds: [] };
  }
}

export function saveConfig(patch) {
  const current = loadConfig();
  const next = { ...current };

  if (typeof patch.siteName === 'string') next.siteName = patch.siteName.trim() || DEFAULT_CONFIG.siteName;
  if (typeof patch.siteUrl === 'string') next.siteUrl = patch.siteUrl.trim().replace(/\/+$/, '') || DEFAULT_CONFIG.siteUrl;
  if (typeof patch.siteCookie === 'string' && patch.siteCookie !== '__KEEP__') {
    next.siteCookie = patch.siteCookie.trim();
  }
  if (typeof patch.sitePasskey === 'string' && patch.sitePasskey !== '__KEEP__') {
    next.sitePasskey = patch.sitePasskey.trim();
  }
  if (Array.isArray(patch.siteCategories)) {
    next.siteCategories = [...new Set(patch.siteCategories.map(String).filter((x) => /^\d+$/.test(x)))];
  }
  if (Array.isArray(patch.rssFeeds)) {
    const existingById = new Map(current.rssFeeds.map((f) => [f.id, f]));
    next.rssFeeds = patch.rssFeeds
      .map((f, idx) => {
        if (!f) return null;
        const id = String(f.id || `rss-${idx + 1}`);
        const prev = existingById.get(id);
        const rawUrl = f.url === '__KEEP__' ? (prev?.url || '') : String(f.url || '').trim();
        // 防止不小心粘贴两遍 URL 拼在一起
        const dupIdx = rawUrl.indexOf('http', 8);
        const url = dupIdx > 0 ? rawUrl.slice(0, dupIdx).trim() : rawUrl;
        if (!url) return null;
        return {
          id,
          name: String(f.name || prev?.name || `订阅源 ${idx + 1}`).trim(),
          url,
          markFree: Boolean(f.markFree),
        };
      })
      .filter(Boolean);
  }
  if (typeof patch.qbUrl === 'string') next.qbUrl = patch.qbUrl.trim().replace(/\/+$/, '');
  if (typeof patch.qbUsername === 'string') next.qbUsername = patch.qbUsername.trim();
  if (typeof patch.qbPassword === 'string' && patch.qbPassword !== '__KEEP__') {
    next.qbPassword = patch.qbPassword;
  }
  if (typeof patch.qbCategory === 'string') next.qbCategory = patch.qbCategory.trim();
  if (typeof patch.qbTags === 'string') next.qbTags = patch.qbTags.trim();
  if (typeof patch.qbSavePath === 'string') next.qbSavePath = patch.qbSavePath.trim();
  if (typeof patch.accessPassword === 'string' && patch.accessPassword !== '__KEEP__') {
    next.accessPassword = patch.accessPassword.trim();
  }
  if (!next.authSecret) {
    next.authSecret = crypto.randomBytes(32).toString('hex');
  }
  if (patch.refreshMinutes !== undefined) {
    const n = Number(patch.refreshMinutes);
    next.refreshMinutes = Number.isFinite(n) ? Math.min(120, Math.max(2, Math.round(n))) : 10;
  }
  if (typeof patch.autoRefresh === 'boolean') next.autoRefresh = patch.autoRefresh;

  ensureDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function sanitizeConfigForClient(cfg) {
  return {
    siteName: cfg.siteName,
    siteUrl: cfg.siteUrl,
    hasSiteCookie: Boolean(cfg.siteCookie),
    hasSitePasskey: Boolean(cfg.sitePasskey),
    siteCategories: cfg.siteCategories || ['401', '402'],
    rssFeeds: cfg.rssFeeds.map((f) => ({
      id: f.id,
      name: f.name,
      urlMasked: maskPasskeyInUrl(f.url),
      markFree: Boolean(f.markFree),
    })),
    qbUrl: cfg.qbUrl,
    qbUsername: cfg.qbUsername,
    hasQbPassword: Boolean(cfg.qbPassword),
    qbCategory: cfg.qbCategory,
    qbTags: cfg.qbTags,
    qbSavePath: cfg.qbSavePath,
    hasAccessPassword: Boolean(process.env.PTDECK_ACCESS_PASS || cfg.accessPassword),
    refreshMinutes: cfg.refreshMinutes,
    autoRefresh: cfg.autoRefresh,
    isConfigured: Boolean(cfg.siteCookie || cfg.rssFeeds.length > 0),
  };
}

export function maskPasskeyInUrl(url) {
  if (!url) return '';
  return url.replace(/(passkey=)([^&]+)/gi, '$1******');
}
