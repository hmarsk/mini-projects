/**
 * PTDeck 双源解析引擎：
 * 1. NexusPHP RSS XML 解析（零掉线、无需 Cookie）
 * 2. NexusPHP torrents.php HTML 解析（完整做种数、优惠标签、搜索支持）
 * 3. 媒体规格徽章提取（4K/HDR/DoVi/REMUX/中字/国语/评分等）
 */

const ENTITY_MAP = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

export function decodeHtml(str = '') {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/gi, (m) => ENTITY_MAP[m.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripTags(html = '') {
  return decodeHtml(String(html).replace(/<[^>]+>/g, ' '));
}

export function parseSizeToBytes(text = '') {
  const cleaned = String(text).replace(/,/g, '').trim();
  const match = cleaned.match(/([\d.]+)\s*(B|KB|KiB|MB|MiB|GB|GiB|TB|TiB)/i);
  if (!match) {
    const num = Number(cleaned);
    return Number.isFinite(num) && num > 0 ? num : 0;
  }
  const value = parseFloat(match[1]);
  const unit = match[2].toUpperCase();
  const mult = {
    B: 1,
    KB: 1024,
    KIB: 1024,
    MB: 1024 ** 2,
    MIB: 1024 ** 2,
    GB: 1024 ** 3,
    GIB: 1024 ** 3,
    TB: 1024 ** 4,
    TIB: 1024 ** 4,
  }[unit] || 1;
  return Math.round(value * mult);
}

export function formatBytes(bytes = 0) {
  if (!bytes || bytes <= 0) return '未知';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
}

export function extractEpisodeLabel(title = '', subtitle = '', category = '') {
  if (category === '电影' || category === '游戏' || category === '资料') return '';
  const combined = `${subtitle} ${title}`;

  // 1. 明确的中文「全XX集」
  const fullCn = combined.match(/全\s*(\d{1,4})\s*集/);
  if (fullCn) return `全${fullCn[1]}集`;

  // 2. 英文标准季+集范围，如 S01E01-E15 / S02E01-12 / S06E01
  const seRange = title.match(/\bS(\d{1,2})\s*E(\d{1,3})\s*[-~]\s*E?(\d{1,3})\b/i);
  if (seRange) {
    const s = parseInt(seRange[1], 10);
    return s > 1 ? `S${seRange[1]} 第${seRange[2]}-${seRange[3]}集` : `第${seRange[2]}-${seRange[3]}集`;
  }
  const seSingle = title.match(/\bS(\d{1,2})\s*E(\d{1,3})\b/i);
  if (seSingle) {
    const s = parseInt(seSingle[1], 10);
    return s > 1 ? `S${seSingle[1]} 第${seSingle[2]}集` : `第${seSingle[2]}集`;
  }

  // 3. 明确的中文阿拉伯数字集数范围/单集，如 第01-15集 / 第12集 / 更新至第8集
  const cnRange = combined.match(/第\s*(\d{1,4}\s*[-~]\s*\d{1,4})\s*集/);
  if (cnRange) return `第${cnRange[1].replace(/\s+/g, '')}集`;
  const cnSingle = combined.match(/第\s*(\d{1,4})\s*集/);
  if (cnSingle) return `第${cnSingle[1]}集`;

  // 4. 动漫常见 [01-12+SP] / [01-24 Fin] / EP01-12
  const animeRange = title.match(/[\[\s](?:EP?|TV\s*)?(\d{2,3}\s*-\s*\d{2,3}(?:\s*\+\s*(?:SP|OVA))?)/i);
  if (animeRange) return `第${animeRange[1].replace(/\s+/g, '')}集`;

  // 5. 仅含季标如 S01 + Complete / Fin / 全季
  const seasonOnly = title.match(/\bS(\d{1,2})\b/i);
  if (seasonOnly && /complete|fin|全季|全集|合集/i.test(combined)) {
    return `第${parseInt(seasonOnly[1], 10)}季全集`;
  }
  if (seasonOnly) return `第${parseInt(seasonOnly[1], 10)}季`;

  return '';
}

export function extractMediaTags(title = '', subtitle = '') {
  const combined = `${title} ${subtitle}`;
  const tags = [];
  const rules = [
    [/\b(2160p|4K|UHD)\b/i, '4K', 'res'],
    [/\b1080p\b/i, '1080p', 'res'],
    [/\b(DoVi|Dolby\s*Vision|DV)\b/i, '杜比视界', 'hdr'],
    [/\b(HDR10\+|HDR10|HDR|HLG)\b/i, 'HDR', 'hdr'],
    [/\bREMUX\b/i, 'REMUX', 'codec'],
    [/\b(BluRay|Blu-ray|BDRip)\b/i, '蓝光', 'codec'],
    [/\b(WEB-DL|WEBRip)\b/i, 'WEB-DL', 'codec'],
    [/\b(Atmos|TrueHD|DTS-HD)\b/i, '全景声', 'audio'],
    [/(中字|中英|简繁|双语字幕|特效字幕|内封字幕|硬字幕)/, '中字', 'lang'],
    [/(国语|国粤|粤语|普通话)/, '国/粤语', 'lang'],
    [/(全集|合集|Complete|S\d{2}\b(?!E\d{2}))/i, '合集/全季', 'pack'],
  ];
  const seen = new Set();
  for (const [regex, label, kind] of rules) {
    if (regex.test(combined) && !seen.has(label)) {
      seen.add(label);
      tags.push({ label, kind });
    }
  }
  return tags;
}

export function detectPromoFromText(text = '') {
  const s = String(text);
  if (/2x\s*free|2xfree|免费\s*2x|2x\s*免费/i.test(s)) return '2xFree';
  if (/\bfree\b|\[免费\]|免费/i.test(s)) return 'Free';
  if (/2x\s*50%|50%\s*2x/i.test(s)) return '2x50%';
  if (/30%/i.test(s)) return '30%';
  if (/50%/i.test(s)) return '50%';
  if (/\b2x\b/i.test(s)) return '2x';
  return '';
}

export function normalizeCategory(raw = '') {
  const s = String(raw).trim();
  if (!s) return '综合';
  if (/电影|movie/i.test(s)) return '电影';
  if (/剧集|电视|tv|series|美剧|日剧|韩剧|大陆剧|港台剧/i.test(s)) return '剧集';
  if (/动漫|动画|anime/i.test(s)) return '动漫';
  if (/纪录|doc/i.test(s)) return '纪录片';
  if (/综艺|show/i.test(s)) return '综艺';
  if (/音乐|music|mv/i.test(s)) return '音乐';
  if (/游戏|game/i.test(s)) return '游戏';
  if (/体育|sport/i.test(s)) return '体育';
  if (/学习|资料|软件|电子书|book/i.test(s)) return '资料';
  return s.slice(0, 10);
}

/**
 * 解析 NexusPHP RSS XML
 */
export function parseRssXml(xml, feedMeta = {}) {
  const items = [];
  const itemMatches = String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi);

  for (const match of itemMatches) {
    const block = match[1];
    const getTag = (tag) => {
      const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return m ? decodeHtml(m[1]) : '';
    };

    const rawTitle = getTag('title');
    const link = getTag('link');
    const guid = getTag('guid');
    const categoryRaw = getTag('category');
    const pubDateRaw = getTag('pubDate');
    const descRaw = getTag('description');

    const encMatch = block.match(/<enclosure\b([^>]*?)\/?>/i);
    let downloadUrl = '';
    let sizeBytes = 0;
    if (encMatch) {
      const attrs = encMatch[1];
      const urlM = attrs.match(/\burl=["']([^"']+)["']/i);
      const lenM = attrs.match(/\blength=["'](\d+)["']/i);
      if (urlM) downloadUrl = decodeHtml(urlM[1]);
      if (lenM) sizeBytes = Number(lenM[1]) || 0;
    }

    // 尝试提取种子 ID
    const idMatch = (downloadUrl || link || guid).match(/[?&]id=(\d+)/i);
    const id = idMatch ? `t-${idMatch[1]}` : `rss-${Buffer.from(rawTitle || link).toString('base64').slice(0, 14)}`;

    // 拆分 NexusPHP 常见的 "主标题 [大小] [副标题]" 或 "[分类] 主标题"
    let title = rawTitle;
    let subtitle = '';
    const sizeInTitle = rawTitle.match(/\[([\d.]+\s*(?:GB|MB|TB|KB|GiB|MiB))\]/i);
    if (sizeInTitle && !sizeBytes) {
      sizeBytes = parseSizeToBytes(sizeInTitle[1]);
    }
    // 有些 NexusPHP RSS 把副标题放在 description 里，但 TJUPT 放的是纯详情页 URL，需过滤掉
    const descText = stripTags(descRaw);
    if (!subtitle && descText && descText.length < 220 && descText !== rawTitle && !/^https?:\/\/\S+$/i.test(descText)) {
      subtitle = descText;
    }

    // 尝试从 description 里捞海报图
    let poster = '';
    const imgMatch = descRaw.match(/<img[^>]+src=["']([^"']+)["']/i);
    if (imgMatch && /^https?:\/\//i.test(imgMatch[1])) {
      poster = decodeHtml(imgMatch[1]);
    }

    const promo = feedMeta.markFree ? 'Free' : detectPromoFromText(`${rawTitle} ${subtitle}`);
    const publishedAt = pubDateRaw ? new Date(pubDateRaw).getTime() : Date.now();
    const safeTs = Number.isFinite(publishedAt) ? publishedAt : Date.now();

    items.push({
      id,
      torrentId: idMatch ? idMatch[1] : '',
      source: 'rss',
      sourceName: feedMeta.name || 'RSS',
      title: title || '未命名种子',
      subtitle,
      category: normalizeCategory(categoryRaw || inferCategoryFromTitle(title)),
      categoryRaw: categoryRaw || '',
      promo,
      sticky: false,
      sizeBytes,
      sizeText: formatBytes(sizeBytes),
      seeders: null,
      leechers: null,
      snatched: null,
      rating: extractRating(`${rawTitle} ${subtitle}`),
      poster,
      detailUrl: link || '',
      downloadUrl: downloadUrl || link || '',
      publishedAt: safeTs,
      tags: extractMediaTags(title, subtitle),
    });
  }

  return items;
}

function inferCategoryFromTitle(title = '') {
  if (/\[电影\]|Movie/i.test(title)) return '电影';
  if (/\[剧集\]|S\d{2}E\d{2}|第\d+季/i.test(title)) return '剧集';
  if (/\[动漫\]|Anime/i.test(title)) return '动漫';
  if (/\[纪录片\]/i.test(title)) return '纪录片';
  if (/\[综艺\]/i.test(title)) return '综艺';
  return '综合';
}

function extractRating(text = '') {
  const m = String(text).match(/(?:豆瓣|IMDb|评分)[:：\s]*([0-9]\.[0-9])/i);
  return m ? m[1] : '';
}

/**
 * 解析 NexusPHP torrents.php HTML（兼容 TJUPT / BYR 等标准架构）
 */
export function parseNexusPhpHtml(html, siteUrl = 'https://tjupt.org', siteName = 'TJUPT') {
  const baseUrl = siteUrl.replace(/\/+$/, '');
  const abs = (u) => (u.startsWith('http') ? u : `${baseUrl}/${u.replace(/^\/+/, '')}`);
  const items = [];
  const s = String(html);
  const tblIdx = s.search(/<table[^>]*class=["'][^"']*\btorrents\b/i);
  const scope = tblIdx >= 0 ? s.slice(tblIdx) : s;

  // 每个种子行都以「分类单元格（含 cat=）」开头；种子名在嵌套的 torrentname 表格里
  const chunks = scope.split(/(?=<tr\b[^>]*>\s*<td\b[^>]*>\s*<a\s+href=["'][^"']*(?:\?|&)cat=\d+)/i).slice(1);

  for (const chunk of chunks) {
    const linkM = chunk.match(/<a\b[^>]*\btitle=["']([^"']+)["'][^>]*href=["']([^"']*details\.php\?id=(\d+)[^"']*)["']/i)
      || chunk.match(/<a\b[^>]*href=["']([^"']*details\.php\?id=(\d+)[^"']*)["'][^>]*\btitle=["']([^"']+)["']/i);
    if (!linkM) continue;
    const isTitleFirst = linkM[3] && /^\d+$/.test(linkM[3]);
    const title = decodeHtml(isTitleFirst ? linkM[1] : linkM[3]);
    const torrentId = isTitleFirst ? linkM[3] : linkM[2];
    const detailUrl = abs(decodeHtml(isTitleFirst ? linkM[2] : linkM[1]));

    const catM = chunk.match(/\?cat=\d+[^>]*>\s*<img\b[^>]*\balt=["']([^"']+)["']/i);
    const categoryRaw = catM ? decodeHtml(catM[1]) : '';

    // 种子名所在单元格：主链接之后、<br> 之后的文字作为副标题
    let subtitle = '';
    const nameCell = chunk.slice(chunk.indexOf(linkM[0]));
    const cellEnd = nameCell.search(/<\/td>/i);
    const cell = cellEnd > 0 ? nameCell.slice(0, cellEnd) : '';
    const brIdx = cell.search(/<br\s*\/?>/i);
    if (brIdx > 0) subtitle = stripTags(cell.slice(brIdx));

    // 优惠：兼容 TJUPT（font class）与标准 NexusPHP（img pro_*）
    let promo = '';
    if (/twoupfree|pro_free2up/i.test(chunk)) promo = '2xFree';
    else if (/class=["']free["']|pro_free\b/i.test(chunk)) promo = 'Free';
    else if (/twouphalfdown|pro_50pctdown2up/i.test(chunk)) promo = '2x50%';
    else if (/thirtypercent|pro_30pctdown/i.test(chunk)) promo = '30%';
    else if (/halfdown|pro_50pctdown/i.test(chunk)) promo = '50%';
    else if (/class=["']twoup["']|pro_2up/i.test(chunk)) promo = '2x';

    const sticky = /sticky_bg|class=["']sticky_\d|alt=["']Sticky["']/i.test(chunk);

    // torrentname 嵌套表结束后的 rowfollow 单元格：评论/时间/大小/做种/下载/完成/发布者
    const tailIdx = chunk.indexOf('</table>', chunk.indexOf(linkM[0]));
    const tail = tailIdx > 0 ? chunk.slice(tailIdx) : chunk;
    const tds = [...tail.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => stripTags(x[1].replace(/<br\s*\/?>/gi, ' ')));
    let sizeBytes = 0;
    let sizeText = '未知';
    let seeders = null;
    let leechers = null;
    let snatched = null;
    const toInt = (v) => {
      const n = parseInt(String(v || '').replace(/,/g, ''), 10);
      return Number.isFinite(n) ? n : null;
    };
    const sizeIdx = tds.findIndex((t) => /^[\d.,]+\s*(B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)$/i.test(t));
    if (sizeIdx !== -1) {
      sizeText = tds[sizeIdx].replace(/iB$/i, 'B');
      sizeBytes = parseSizeToBytes(tds[sizeIdx]);
      seeders = toInt(tds[sizeIdx + 1]);
      leechers = toInt(tds[sizeIdx + 2]);
      snatched = toInt(tds[sizeIdx + 3]);
    }

    let publishedAt = Date.now();
    const tailText = tds.join(' ');
    const dateM = tailText.match(/(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/) || chunk.match(/title=["'](\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})["']/);
    if (dateM) {
      const ts = new Date(`${dateM[1]}T${dateM[2]}+08:00`).getTime();
      if (Number.isFinite(ts)) publishedAt = ts;
    }

    const dlM = chunk.match(/href=["']([^"']*download\.php\?id=\d+[^"']*)["']/i);
    const downloadUrl = dlM ? abs(decodeHtml(dlM[1])) : `${baseUrl}/download.php?id=${torrentId}`;

    items.push({
      id: `t-${torrentId}`,
      torrentId,
      source: 'html',
      sourceName: siteName,
      title,
      subtitle,
      category: normalizeCategory(categoryRaw || inferCategoryFromTitle(title)),
      categoryRaw,
      promo,
      sticky,
      sizeBytes,
      sizeText,
      seeders,
      leechers,
      snatched,
      rating: extractRating(`${title} ${subtitle}`),
      poster: '',
      detailUrl,
      downloadUrl,
      publishedAt,
      tags: extractMediaTags(title, subtitle),
    });
  }

  return items;
}

/**
 * 解析种子详情页：提取海报、简介、豆瓣评分、中文片名
 */
export function parseDetailHtml(html = '', siteUrl = 'https://tjupt.org') {
  const s = String(html);
  const start = s.search(/id=["']kdescr["']/);
  const scope = start >= 0 ? s.slice(start, start + 60000) : '';
  const base = siteUrl.replace(/\/+$/, '');
  let poster = '';
  for (const m of scope.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const src = (tag.match(/\bdata-src=["']([^"']+)["']/i) || tag.match(/\bsrc=["']([^"']+)["']/i) || [])[1];
    if (!src || /^\/?pic\/|\.svg(\?|$)|\.gif(\?|$)|smilies|attachments\/.*thumb/i.test(src)) continue;
    poster = decodeHtml(src);
    if (poster.startsWith('/')) poster = `${base}${poster}`;
    if (/^https?:\/\//i.test(poster)) break;
    poster = '';
  }
  const text = scope.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ');
  const field = (re) => {
    const m = text.match(re);
    return m ? decodeHtml(m[1]).replace(/\s+/g, ' ').trim() : '';
  };
  const intro = field(/◎\s*简\s*介\s*([\s\S]{4,600}?)(?:\n|◎|$)/);
  const rating = field(/◎\s*豆瓣评分\s*([0-9]\.[0-9])/) || field(/◎\s*IMDb评分\s*([0-9]\.[0-9])/);
  const cnTitle = field(/◎\s*(?:译\s*名|片\s*名)\s*([^\n/]{1,40})/);
  const peerMatch = s.match(/id=["']peercount["'][^>]*>([\s\S]*?)<\/div>/i);
  const peerText = peerMatch ? stripTags(peerMatch[1]) : '';
  const seedM = peerText.match(/(\d+)\s*(?:个做种者|seeder)/i);
  const leechM = peerText.match(/(\d+)\s*(?:个下载者|leecher)/i);
  const seeders = seedM ? parseInt(seedM[1], 10) : null;
  const leechers = leechM ? parseInt(leechM[1], 10) : null;
  return { poster, intro: intro.slice(0, 220), rating, cnTitle, seeders, leechers };
}

/**
 * 拆分 TJUPT 风格标题：[地区][中文名][英文原始标题]
 */
export function splitBracketTitle(title = '') {
  const t = String(title).trim();
  if (!/^(\[[^\]]+\])+$/.test(t)) return null;
  const groups = [...t.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]);
  if (groups.length === 3) return { region: groups[0], cnTitle: groups[1], rawTitle: groups[2] };
  // 动漫等多段标题：取第一个含中文的段作为片名
  const cn = groups.slice(1).find((g) => /[\u4e00-\u9fa5]/.test(g) && !/^\d{4}年/.test(g));
  return cn ? { region: '', cnTitle: cn, rawTitle: t } : null;
}

/**
 * 合并去重（HTML 信息更完整，优先保留做种数/优惠信息）
 */
export function mergeTorrents(lists = []) {
  const map = new Map();
  for (const list of lists) {
    for (const item of list) {
      const key = item.torrentId ? `id:${item.torrentId}` : `title:${item.title}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, item);
      } else {
        map.set(key, {
          ...existing,
          ...item,
          promo: item.promo || existing.promo,
          subtitle: item.subtitle || existing.subtitle,
          poster: item.poster || existing.poster,
          seeders: item.seeders ?? existing.seeders,
          leechers: item.leechers ?? existing.leechers,
          snatched: item.snatched ?? existing.snatched,
          sizeBytes: item.sizeBytes || existing.sizeBytes,
          sizeText: item.sizeBytes ? item.sizeText : existing.sizeText,
          downloadUrl: item.downloadUrl?.includes('passkey=') ? item.downloadUrl : (existing.downloadUrl || item.downloadUrl),
        });
      }
    }
  }
  return [...map.values()].sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
}

/**
 * 首次未配置时的内置演示数据（直观展示看板效果）
 */
export function getDemoTorrents() {
  const now = Date.now();
  const demo = [
    {
      id: 'demo-1',
      torrentId: '900001',
      source: 'demo',
      sourceName: '演示数据',
      title: 'Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR.TrueHD.Atmos.7.1',
      subtitle: '沙丘2 | 4K杜比视界原盘REMUX | 简繁特效中英双语字幕 | 豆瓣 8.2',
      category: '电影',
      promo: '2xFree',
      sticky: true,
      sizeBytes: 76.4 * 1024 ** 3,
      seeders: 186,
      leechers: 42,
      snatched: 1240,
      publishedAt: now - 15 * 60 * 1000,
    },
    {
      id: 'demo-2',
      torrentId: '900002',
      source: 'demo',
      sourceName: '演示数据',
      title: 'Severance.S02.Complete.2160p.ATVP.WEB-DL.DDP5.1.Atmos.DV.HDR',
      subtitle: '人生切割术 第二季全集 | 苹果4K杜比视界 | 官方简繁中字 | 豆瓣 9.0',
      category: '剧集',
      promo: 'Free',
      sticky: false,
      sizeBytes: 42.8 * 1024 ** 3,
      seeders: 94,
      leechers: 27,
      snatched: 518,
      publishedAt: now - 48 * 60 * 1000,
    },
    {
      id: 'demo-3',
      torrentId: '900003',
      source: 'demo',
      sourceName: '演示数据',
      title: 'Planet.Earth.III.2023.2160p.UHD.BluRay.HDR.10bit.x265',
      subtitle: '地球脉动 第三季全8集 | BBC 4K HDR | 国语/英语双音轨 内封中字 | 豆瓣 9.7',
      category: '纪录片',
      promo: 'Free',
      sticky: false,
      sizeBytes: 31.2 * 1024 ** 3,
      seeders: 63,
      leechers: 11,
      snatched: 389,
      publishedAt: now - 2 * 3600 * 1000,
    },
    {
      id: 'demo-4',
      torrentId: '900004',
      source: 'demo',
      sourceName: '演示数据',
      title: 'Frieren.Beyond.Journeys.End.S01.Complete.1080p.BluRay.FLAC.x265',
      subtitle: '葬送的芙莉莲 全28集完结合集 | 1080p蓝光压制 | 简繁日多语字幕 | 豆瓣 9.5',
      category: '动漫',
      promo: '50%',
      sticky: false,
      sizeBytes: 18.6 * 1024 ** 3,
      seeders: 112,
      leechers: 9,
      snatched: 870,
      publishedAt: now - 5 * 3600 * 1000,
    },
  ];
  return demo.map((d) => ({
    ...d,
    categoryRaw: d.category,
    sizeText: formatBytes(d.sizeBytes),
    rating: extractRating(`${d.title} ${d.subtitle}`),
    poster: '',
    detailUrl: 'https://tjupt.org',
    downloadUrl: '',
    tags: extractMediaTags(d.title, d.subtitle),
  }));
}
