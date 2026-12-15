import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns/promises';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, sanitizeConfigForClient, DATA_DIR } from './config.mjs';
import { parseRssXml, parseNexusPhpHtml, mergeTorrents, getDemoTorrents, parseDetailHtml, splitBracketTitle, extractEpisodeLabel } from './parser.mjs';
import { QBClient } from './qb.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PORT = Number(process.env.PORT || 8795);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_IMG_BYTES = 10 * 1024 * 1024;
const MAX_IMG_CACHE_FILES = 500;
const MAX_IMG_CACHE_BYTES = 200 * 1024 * 1024;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILS = 8;

function isPrivateIp(ip) {
  if (!ip) return true;
  const clean = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    const [a, b] = clean.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const lower = clean.toLowerCase();
  return lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:');
}

async function assertPublicHttpUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null;
  if (net.isIP(host)) return isPrivateIp(host) ? null : parsed;
  try {
    const records = await dns.lookup(host, { all: true });
    if (!records.length || records.some((r) => isPrivateIp(r.address))) return null;
  } catch {
    return null;
  }
  return parsed;
}

function pipeFileSafely(filePath, res) {
  pipeline(fs.createReadStream(filePath), res, (err) => {
    if (err && !res.writableEnded) {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export function createPTDeckServer() {
  const qb = new QBClient();
  const state = {
    items: [],
    seenIds: new Set(),
    pushedIds: new Set(),
    lastUpdated: 0,
    lastErrors: [],
    isFetching: false,
    timer: null,
    enriching: false,
  };

  // ===== 海报/简介缓存（详情页抓取一次永久缓存） =====
  const META_PATH = path.join(DATA_DIR, 'meta-cache.json');
  const IMG_DIR = path.join(DATA_DIR, 'img-cache');
  let metaCache = {};
  try { metaCache = JSON.parse(fs.readFileSync(META_PATH, 'utf8')); } catch { metaCache = {}; }
  const saveMeta = () => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(META_PATH, JSON.stringify(metaCache));
    } catch {}
  };

  function decorate(item) {
    const split = splitBracketTitle(item.title);
    const meta = item.torrentId ? metaCache[item.torrentId] : null;
    const cleanSubtitle = item.subtitle && !/^https?:\/\/\S+$/i.test(item.subtitle.trim()) ? item.subtitle : '';
    return {
      ...item,
      subtitle: cleanSubtitle,
      displayTitle: split?.cnTitle || meta?.cnTitle || '',
      region: split?.region || '',
      rawTitle: split?.rawTitle || item.title,
      episode: extractEpisodeLabel(item.title, cleanSubtitle, item.category),
      poster: item.poster || meta?.poster || '',
      intro: meta?.intro || '',
      rating: item.rating || meta?.rating || '',
      seeders: item.seeders ?? meta?.seeders ?? null,
      leechers: item.leechers ?? meta?.leechers ?? null,
      pushed: state.pushedIds.has(item.id),
    };
  }

  async function enrichMeta(items) {
    const cfg = loadConfig();
    if (!cfg.siteCookie || state.enriching) return;
    const todo = items.filter((i) => {
      if (!i.torrentId) return false;
      const m = metaCache[i.torrentId];
      if (!m) return true;
      return i.seeders === null && m.seeders === undefined;
    }).slice(0, 60);
    if (todo.length === 0) return;
    state.enriching = true;
    const base = cfg.siteUrl.replace(/\/+$/, '');
    try {
      // 低并发 + 间隔，避免给 PT 站造成压力
      const queue = [...todo];
      const worker = async () => {
        while (queue.length) {
          const it = queue.shift();
          try {
            const res = await fetch(`${base}/details.php?id=${it.torrentId}`, {
              headers: { Cookie: cfg.siteCookie, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Safari/537.36', Referer: `${base}/torrents.php` },
              signal: AbortSignal.timeout(15000),
            });
            if (res.ok) {
              metaCache[it.torrentId] = { ...parseDetailHtml(await res.text(), base), at: Date.now() };
              saveMeta();
            }
          } catch {}
          await new Promise((r) => setTimeout(r, 400));
        }
      };
      await Promise.all([worker(), worker()]);
    } finally {
      state.enriching = false;
    }
  }

  let imgCacheWrites = 0;
  function pruneImgCache() {
    try {
      const entries = fs.readdirSync(IMG_DIR)
        .filter((name) => !name.endsWith('.type'))
        .map((name) => {
          const full = path.join(IMG_DIR, name);
          const st = fs.statSync(full);
          return { full, size: st.size, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => a.mtimeMs - b.mtimeMs);
      let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
      while (entries.length > MAX_IMG_CACHE_FILES || totalBytes > MAX_IMG_CACHE_BYTES) {
        const oldest = entries.shift();
        if (!oldest) break;
        totalBytes -= oldest.size;
        try { fs.unlinkSync(oldest.full); } catch {}
        try { fs.unlinkSync(`${oldest.full}.type`); } catch {}
      }
    } catch {}
  }

  async function proxyImage(res, url) {
    const parsed = await assertPublicHttpUrl(url);
    if (!parsed) {
      res.writeHead(400);
      return res.end();
    }
    const key = crypto.createHash('sha1').update(parsed.href).digest('hex');
    const file = path.join(IMG_DIR, key);
    if (fs.existsSync(file) && fs.existsSync(`${file}.type`)) {
      res.writeHead(200, { 'Content-Type': fs.readFileSync(`${file}.type`, 'utf8'), 'Cache-Control': 'public, max-age=2592000' });
      return pipeFileSafely(file, res);
    }
    const cfg = loadConfig();
    const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Safari/537.36' };
    const siteHost = new URL(cfg.siteUrl).host;
    if (parsed.host === siteHost && cfg.siteCookie) headers.Cookie = cfg.siteCookie;
    const upstream = await fetch(parsed.href, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
    const type = upstream.headers.get('content-type') || '';
    const contentLen = Number(upstream.headers.get('content-length') || 0);
    if (!upstream.ok || !type.startsWith('image/') || contentLen > MAX_IMG_BYTES) {
      res.writeHead(contentLen > MAX_IMG_BYTES ? 413 : 502);
      return res.end();
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of upstream.body || []) {
      total += chunk.length;
      if (total > MAX_IMG_BYTES) {
        res.writeHead(413);
        return res.end();
      }
      chunks.push(chunk);
    }
    const buf = Buffer.concat(chunks);
    try {
      fs.mkdirSync(IMG_DIR, { recursive: true });
      fs.writeFileSync(file, buf);
      fs.writeFileSync(`${file}.type`, type);
      if (++imgCacheWrites % 10 === 0) pruneImgCache();
    } catch {}
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=2592000' });
    res.end(buf);
  }

  async function fetchRssFeed(feed) {
    const res = await fetch(feed.url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) PTDeck/1.0',
        Accept: 'application/rss+xml, application/xml, text/xml, */*',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`RSS [${feed.name}] HTTP ${res.status}`);
    const xml = await res.text();
    if (!/<item\b/i.test(xml) && /<html/i.test(xml)) {
      throw new Error(`RSS [${feed.name}] 返回了网页而非 XML，请检查链接或 passkey`);
    }
    return parseRssXml(xml, feed);
  }

  function extractCatIds(cfg) {
    if (Array.isArray(cfg.siteCategories) && cfg.siteCategories.length > 0) {
      return [...new Set(cfg.siteCategories.map(String).filter((id) => /^\d+$/.test(id)))];
    }
    const ids = new Set();
    for (const feed of cfg.rssFeeds || []) {
      const matches = String(feed.url || '').matchAll(/[?&]cat(\d+)=1\b/gi);
      for (const m of matches) ids.add(m[1]);
    }
    return [...ids];
  }

  async function fetchSingleSitePage(cfg, { search = '', page = 0, promoOnly = false, catId = '' } = {}) {
    const base = cfg.siteUrl.replace(/\/+$/, '');
    const params = new URLSearchParams();
    if (search) params.set('search', search);
    if (catId) params.set('cat', String(catId));
    if (page > 0) params.set('page', String(page));
    if (promoOnly) params.set('spstate', '2'); // NexusPHP 标准: 2=Free
    const url = `${base}/torrents.php${params.toString() ? `?${params.toString()}` : ''}`;

    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
        Cookie: cfg.siteCookie,
        Referer: `${base}/`,
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`站点列表 HTTP ${res.status}`);
    const html = await res.text();
    if (/login\.php|takelogin\.php|请先登录/i.test(html) && !/class=["'][^"']*\btorrents\b/i.test(html)) {
      throw new Error('站点 Cookie 已失效或未登录，请重新复制 Cookie');
    }
    return parseNexusPhpHtml(html, base, cfg.siteName);
  }

  async function fetchSiteHtml(cfg, { search = '', page = 0, promoOnly = false } = {}) {
    const catIds = !search ? extractCatIds(cfg) : [];
    if (catIds.length === 0) {
      return fetchSingleSitePage(cfg, { search, page, promoOnly });
    }
    const lists = await Promise.all(
      catIds.map((catId) => fetchSingleSitePage(cfg, { page, promoOnly, catId })),
    );
    return mergeTorrents(lists);
  }

  async function refreshAll(force = false) {
    const cfg = loadConfig();
    if (!cfg.siteCookie && cfg.rssFeeds.length === 0) {
      return {
        isDemo: true,
        items: getDemoTorrents(),
        lastUpdated: Date.now(),
        errors: [],
        newCount: 0,
      };
    }

    const cacheTtlMs = Math.max(2, cfg.refreshMinutes) * 60 * 1000;
    if (!force && state.items.length > 0 && Date.now() - state.lastUpdated < cacheTtlMs) {
      return {
        isDemo: false,
        items: state.items,
        lastUpdated: state.lastUpdated,
        errors: state.lastErrors,
        newCount: state.items.filter((i) => i.isNew).length,
      };
    }

    if (state.isFetching && state.items.length > 0) {
      return {
        isDemo: false,
        items: state.items,
        lastUpdated: state.lastUpdated,
        errors: state.lastErrors,
        newCount: state.items.filter((i) => i.isNew).length,
      };
    }

    state.isFetching = true;
    const errors = [];
    const lists = [];

    try {
      const tasks = [];
      // 有 Cookie 时直接按勾选分类抓站点网页（自带做种数/优惠/副标题/翻页），无需再重复拉 RSS
      if (cfg.siteCookie) {
        tasks.push(
          fetchSiteHtml(cfg)
            .then((list) => lists.push(list))
            .catch((err) => errors.push(err.message)),
        );
      } else {
        for (const feed of cfg.rssFeeds) {
          tasks.push(
            fetchRssFeed(feed)
              .then((list) => lists.push(list))
              .catch((err) => errors.push(err.message)),
          );
        }
      }

      await Promise.all(tasks);
      const merged = mergeTorrents(lists);

      const isFirstLoad = state.seenIds.size === 0;
      let newCount = 0;
      const enriched = merged.map((item) => {
        const isNew = !isFirstLoad && !state.seenIds.has(item.id);
        if (isNew) newCount++;
        state.seenIds.add(item.id);
        return {
          ...item,
          isNew,
          pushed: state.pushedIds.has(item.id),
        };
      });

      if (enriched.length > 0 || errors.length === 0) {
        state.items = enriched;
        state.lastUpdated = Date.now();
      }
      state.lastErrors = errors;

      return {
        isDemo: false,
        items: state.items,
        lastUpdated: state.lastUpdated,
        errors,
        newCount,
      };
    } finally {
      state.isFetching = false;
    }
  }

  function scheduleBackgroundRefresh() {
    if (state.timer) clearInterval(state.timer);
    const cfg = loadConfig();
    if (!cfg.autoRefresh || (!cfg.siteCookie && cfg.rssFeeds.length === 0)) return;
    const ms = Math.max(2, cfg.refreshMinutes) * 60 * 1000;
    state.timer = setInterval(() => {
      refreshAll(true).catch(() => {});
    }, ms);
    if (typeof state.timer.unref === 'function') state.timer.unref();
  }

  async function downloadTorrentFile(cfg, downloadUrl) {
    let parsedTarget;
    let parsedSite;
    try {
      parsedTarget = new URL(downloadUrl);
      parsedSite = new URL(cfg.siteUrl);
    } catch {
      const err = new Error('无效的种子下载链接');
      err.statusCode = 400;
      throw err;
    }
    if (parsedTarget.origin !== parsedSite.origin) {
      const err = new Error('拒绝向非配置站点的外部域名发送站点凭证');
      err.statusCode = 400;
      throw err;
    }
    let targetUrl = parsedTarget.href;
    if (cfg.sitePasskey && !/passkey=/i.test(targetUrl) && /download\.php\?id=\d+/i.test(targetUrl)) {
      targetUrl += `&passkey=${encodeURIComponent(cfg.sitePasskey)}`;
    }
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) PTDeck/1.0',
    };
    if (cfg.siteCookie && !/passkey=/i.test(targetUrl)) {
      headers.Cookie = cfg.siteCookie;
    }

    const res = await fetch(targetUrl, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`下载种子文件失败 HTTP ${res.status}`);
    const contentType = res.headers.get('content-type') || '';
    const buf = Buffer.from(await res.arrayBuffer());
    if (/text\/html/i.test(contentType) || buf.slice(0, 15).toString('utf8').trim().startsWith('<')) {
      throw new Error('下载到的不是有效种子文件（可能 Cookie 已过期或缺少 passkey）');
    }
    return buf;
  }

  async function readJsonBody(req) {
    const contentLen = Number(req.headers['content-length'] || 0);
    if (contentLen > MAX_BODY_BYTES) {
      req.resume();
      const err = new Error('请求体过大');
      err.statusCode = 413;
      throw err;
    }
    const chunks = [];
    let total = 0;
    let exceeded = false;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        exceeded = true;
        chunks.length = 0;
        continue;
      }
      if (!exceeded) chunks.push(chunk);
    }
    if (exceeded) {
      const err = new Error('请求体过大');
      err.statusCode = 413;
      throw err;
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      const err = new Error('无效的 JSON 请求体');
      err.statusCode = 400;
      throw err;
    }
  }

  function sendJson(res, status, data) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(data));
  }

  const SESSION_COOKIE = 'ptdeck_session';
  const SESSION_TTL_SEC = 30 * 24 * 3600;
  let fallbackSecret = crypto.randomBytes(32).toString('hex');

  function getActivePassword(cfg) {
    return (process.env.PTDECK_ACCESS_PASS || cfg.accessPassword || '').trim();
  }

  function getAuthSecret(cfg) {
    return cfg.authSecret || fallbackSecret;
  }

  function signSession(cfg) {
    const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
    const payload = `${exp}`;
    const sig = crypto.createHmac('sha256', getAuthSecret(cfg)).update(`${payload}:${getActivePassword(cfg)}`).digest('hex');
    return `${payload}.${sig}`;
  }

  function verifySession(req, cfg) {
    const pwd = getActivePassword(cfg);
    if (!pwd) return true;
    const cookieHeader = req.headers.cookie || '';
    const m = cookieHeader.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
    if (!m) return false;
    const [expStr, sig] = m[1].split('.');
    const exp = Number(expStr);
    if (!exp || !sig || exp < Math.floor(Date.now() / 1000)) return false;
    const expected = crypto.createHmac('sha256', getAuthSecret(cfg)).update(`${expStr}:${pwd}`).digest('hex');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function checkPasswordEqual(input, expected) {
    const a = crypto.createHash('sha256').update(String(input || '')).digest();
    const b = crypto.createHash('sha256').update(String(expected || '')).digest();
    return crypto.timingSafeEqual(a, b);
  }

  const loginFailures = new Map();
  function getClientIp(req) {
    return String(req.headers['cf-connecting-ip'] || req.socket?.remoteAddress || 'unknown').trim();
  }
  function isLoginBlocked(ip) {
    const rec = loginFailures.get(ip);
    if (!rec) return false;
    if (Date.now() > rec.resetAt) {
      loginFailures.delete(ip);
      return false;
    }
    return rec.count >= LOGIN_MAX_FAILS;
  }
  function recordLoginFailure(ip) {
    const now = Date.now();
    const rec = loginFailures.get(ip);
    if (!rec || now > rec.resetAt) {
      loginFailures.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    } else {
      rec.count += 1;
      rec.resetAt = now + LOGIN_WINDOW_MS;
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = urlObj.pathname;

      // API 路由
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, version: '1.0.0', uptime: Math.round(process.uptime()) });
      }

      if (pathname === '/api/auth/status' && req.method === 'GET') {
        const cfg = loadConfig();
        const enabled = Boolean(getActivePassword(cfg));
        return sendJson(res, 200, { enabled, authenticated: !enabled || verifySession(req, cfg) });
      }

      if (pathname === '/api/auth/login' && req.method === 'POST') {
        const cfg = loadConfig();
        const pwd = getActivePassword(cfg);
        if (!pwd) return sendJson(res, 200, { ok: true });
        const clientIp = getClientIp(req);
        if (isLoginBlocked(clientIp)) {
          return sendJson(res, 429, { ok: false, error: '尝试次数过多，请 5 分钟后再试' });
        }
        const body = await readJsonBody(req);
        if (!checkPasswordEqual(body.password, pwd)) {
          recordLoginFailure(clientIp);
          return sendJson(res, 401, { ok: false, error: '访问密码错误' });
        }
        loginFailures.delete(clientIp);
        const token = signSession(cfg);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}`,
          'Cache-Control': 'no-store',
        });
        return res.end(JSON.stringify({ ok: true }));
      }

      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
          'Cache-Control': 'no-store',
        });
        return res.end(JSON.stringify({ ok: true }));
      }

      // 除白名单外，其余所有 /api/* 路由在开启密码后强制校验登录态
      if (pathname.startsWith('/api/')) {
        const cfg = loadConfig();
        if (!verifySession(req, cfg)) {
          return sendJson(res, 401, { ok: false, needAuth: true, error: '请先输入访问密码' });
        }
      }

      if (pathname === '/api/config' && req.method === 'GET') {
        return sendJson(res, 200, sanitizeConfigForClient(loadConfig()));
      }

      if (pathname === '/api/config' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const saved = saveConfig(body);
        // 清理旧缓存以便立即按新配置拉取
        state.lastUpdated = 0;
        scheduleBackgroundRefresh();
        const headers = {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        };
        // 如果刚刚设置了新的访问密码，自动为当前浏览器签发会话 Cookie，避免自己被踢出
        if (getActivePassword(saved)) {
          headers['Set-Cookie'] = `${SESSION_COOKIE}=${signSession(saved)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}`;
        }
        res.writeHead(200, headers);
        return res.end(JSON.stringify({ ok: true, config: sanitizeConfigForClient(saved) }));
      }

      if (pathname === '/api/img' && req.method === 'GET') {
        return await proxyImage(res, urlObj.searchParams.get('u') || '');
      }

      if (pathname === '/api/torrents' && req.method === 'GET') {
        const force = urlObj.searchParams.get('refresh') === '1';
        const page = Math.max(0, parseInt(urlObj.searchParams.get('page') || '0', 10) || 0);
        const remoteSearch = (urlObj.searchParams.get('remoteSearch') || '').trim();
        const cfg = loadConfig();

        // 如果用户明确发起站内实时搜索且配了 Cookie
        if (remoteSearch && cfg.siteCookie) {
          try {
            const list = await fetchSiteHtml(cfg, { search: remoteSearch, page });
            enrichMeta(list).catch(() => {});
            return sendJson(res, 200, {
              isDemo: false,
              isRemoteSearch: true,
              query: remoteSearch,
              page,
              hasMore: list.length >= 20,
              items: list.map(decorate),
              enriching: state.enriching,
              lastUpdated: Date.now(),
              errors: [],
              newCount: 0,
            });
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err.message });
          }
        }

        // 加载下一页（page >= 1），直接抓取站点对应页并合并进缓存
        if (page > 0 && cfg.siteCookie) {
          try {
            const nextList = await fetchSiteHtml(cfg, { page });
            const merged = mergeTorrents([state.items, nextList]);
            state.items = merged.map((it) => ({ ...it, pushed: state.pushedIds.has(it.id) }));
            enrichMeta(nextList).catch(() => {});
            return sendJson(res, 200, {
              isDemo: false,
              page,
              addedCount: nextList.length,
              hasMore: nextList.length >= 20,
              items: state.items.map(decorate),
              enriching: state.enriching,
              lastUpdated: state.lastUpdated || Date.now(),
              errors: [],
              newCount: 0,
            });
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err.message });
          }
        }

        const data = await refreshAll(force);
        if (!data.isDemo) {
          enrichMeta(data.items).catch(() => {});
          return sendJson(res, 200, {
            ...data,
            page: 0,
            hasMore: Boolean(cfg.siteCookie),
            items: data.items.map(decorate),
            enriching: state.enriching,
          });
        }
        return sendJson(res, 200, data);
      }

      if (pathname === '/api/qb/status' && req.method === 'GET') {
        const status = await qb.getStatus(loadConfig());
        return sendJson(res, 200, status);
      }

      if (pathname === '/api/qb/test' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const current = loadConfig();
        const testCfg = {
          ...current,
          qbUrl: body.qbUrl !== undefined ? String(body.qbUrl).trim().replace(/\/+$/, '') : current.qbUrl,
          qbUsername: body.qbUsername !== undefined ? String(body.qbUsername).trim() : current.qbUsername,
          qbPassword: body.qbPassword && body.qbPassword !== '__KEEP__' ? body.qbPassword : current.qbPassword,
        };
        const tempQb = new QBClient();
        const status = await tempQb.getStatus(testCfg);
        return sendJson(res, status.online ? 200 : 400, status);
      }

      if (pathname === '/api/push' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cfg = loadConfig();
        if (!cfg.qbUrl || !cfg.qbUsername) {
          return sendJson(res, 400, { ok: false, error: '请先在右上角「配置」中填写 NAS qBittorrent 账号密码' });
        }
        const downloadUrl = String(body.downloadUrl || '').trim();
        if (!downloadUrl) {
          return sendJson(res, 400, { ok: false, error: '该条演示/资源缺少真实下载链接，请先配置天大 RSS 或 Cookie' });
        }

        let result;
        const safeName = `${String(body.torrentId || body.id || 'ptdeck').replace(/[^\w.-]/g, '_')}.torrent`;
        // 优先后端下载 .torrent 文件直接上传给 qB（最稳，无需 NAS 访问 PT 站）
        try {
          const torrentBuffer = await downloadTorrentFile(cfg, downloadUrl);
          result = await qb.addTorrent(cfg, {
            torrentBuffer,
            filename: safeName,
            savepath: body.savepath,
            category: body.category,
            tags: body.tags,
          });
        } catch (dlErr) {
          // 如果链接本身含 passkey，降级尝试让 qB 直接拉取 URL
          if (/passkey=/i.test(downloadUrl)) {
            result = await qb.addTorrent(cfg, {
              url: downloadUrl,
              savepath: body.savepath,
              category: body.category,
              tags: body.tags,
            });
          } else {
            throw dlErr;
          }
        }

        if (body.id) {
          state.pushedIds.add(body.id);
          const found = state.items.find((i) => i.id === body.id);
          if (found) found.pushed = true;
        }
        return sendJson(res, 200, result);
      }

      // 静态文件服务
      let filePath = pathname === '/' ? '/index.html' : pathname;
      const safeRel = path.normalize(filePath).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = path.join(PUBLIC_DIR, safeRel);
      if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }

      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      pipeFileSafely(fullPath, res);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || '服务器内部错误' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  scheduleBackgroundRefresh();
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = createPTDeckServer();
  server.listen(PORT, HOST, () => {
    console.log(`\n🎬 PTDeck 个人找片看板已启动！`);
    console.log(`   本机访问: http://127.0.0.1:${PORT}`);
    console.log(`   局域网/手机访问: http://<本机局域网IP>:${PORT}\n`);
  });
}
