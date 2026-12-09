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
    // 有些 NexusPHP RSS 把副标题放在 title 末尾括号或 description 里
    const descText = stripTags(descRaw);
    if (!subtitle && descText && descText.length < 220 && descText !== rawTitle) {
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
  const items = [];

  // 定位 torrents 主表格
  const tableMatch = String(html).match(/<table[^>]*class=["'][^"']*\btorrents\b[^"']*["'][^>]*>([\s\S]*?)<\/table>/i);
  const scope = tableMatch ? tableMatch[1] : String(html);

  // 匹配包含 details.php?id= 的行
  const rowRegex = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = rowRegex.exec(scope)) !== null) {
    const trAttrs = m[1] || '';
    const trBody = m[2] || '';
    const detailMatch = trBody.match(/href=["']([^"']*details\.php\?id=(\d+)[^"']*)["']/i);
    if (!detailMatch) continue;

    const detailRel = decodeHtml(detailMatch[1]);
    const torrentId = detailMatch[2];
    const detailUrl = detailRel.startsWith('http') ? detailRel : `${baseUrl}/${detailRel.replace(/^\/+/, '')}`;

    // 主标题（通常在 details.php 的 <a> 的 title 属性或文本中）
    const anchorMatch = trBody.match(/<a[^>]*href=["'][^"']*details\.php\?id=\d+[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    const titleAttrMatch = anchorMatch?.[0].match(/\btitle=["']([^"']+)["']/i);
    const title = titleAttrMatch ? decodeHtml(titleAttrMatch[1]) : stripTags(anchorMatch?.[1] || '');
    if (!title) continue;

    // 副标题（通常是 details 链接所在 td 里 <br> 之后或 class="subtitle" / 最后一行文字）
    let subtitle = '';
    const subSpan = trBody.match(/class=["'][^"']*subtitle[^"']*["'][^>]*>([\s\S]*?)<\//i);
    if (subSpan) {
      subtitle = stripTags(subSpan[1]);
    } else {
      const nameTdMatch = trBody.match(/<td[^>]*class=["'][^"']*embedded[^"']*["'][^>]*>([\s\S]*?)<\/td>/i);
      if (nameTdMatch) {
        const parts = nameTdMatch[1].split(/<br\s*\/?>/i);
        if (parts.length > 1) {
          subtitle = stripTags(parts[parts.length - 1]);
        }
      }
    }

    // 分类
    let categoryRaw = '';
    const catImg = trBody.match(/<img[^>]+(?:alt|title)=["']([^"']+)["'][^>]*class=["'][^"']*cat|c_/i)
      || trBody.match(/<a[^>]+href=["'][^"']*cat=\d+[^"']*["'][^>]*>[\s\S]*?(?:alt|title)=["']([^"']+)["']/i);
    if (catImg) categoryRaw = decodeHtml(catImg[1]);

    // 优惠标签
    let promo = '';
    if (/pro_free2up|2xfree/i.test(trBody)) promo = '2xFree';
    else if (/pro_free\b|free\.gif|免费/i.test(trBody)) promo = 'Free';
    else if (/pro_50pctdown2up/i.test(trBody)) promo = '2x50%';
    else if (/pro_30pctdown/i.test(trBody)) promo = '30%';
    else if (/pro_50pctdown/i.test(trBody)) promo = '50%';
    else if (/pro_2up/i.test(trBody)) promo = '2x';

    const sticky = /sticky|置顶/i.test(trAttrs) || /class=["'][^"']*sticky/i.test(trBody);

    // 抓取所有 <td> 单元格提取时间、体积、做种数、下载数、完成数
    const tds = [...trBody.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => stripTags(x[1]));
    let sizeBytes = 0;
    let sizeText = '未知';
    let seeders = null;
    let leechers = null;
    let snatched = null;
    let publishedAt = Date.now();

    // 找体积列（如 12.34 GB），紧接着通常是 seeders / leechers / snatched
    const sizeIdx = tds.findIndex((t) => /^[\d.,]+\s*(B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)$/i.test(t));
    if (sizeIdx !== -1) {
      sizeText = tds[sizeIdx];
      sizeBytes = parseSizeToBytes(sizeText);
      const toInt = (s) => {
        if (!s) return null;
        const n = parseInt(s.replace(/,/g, ''), 10);
        return Number.isFinite(n) ? n : null;
      };
      seeders = toInt(tds[sizeIdx + 1]);
      leechers = toInt(tds[sizeIdx + 2]);
      snatched = toInt(tds[sizeIdx + 3]);
    }

    // 尝试找时间（如 2026-12-09 22:10:00）
    const dateMatch = trBody.match(/(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/);
    if (dateMatch) {
      const ts = new Date(dateMatch[1].replace(' ', 'T') + '+08:00').getTime();
      if (Number.isFinite(ts)) publishedAt = ts;
    }

    // 下载链接
    const dlMatch = trBody.match(/href=["']([^"']*download\.php\?id=\d+[^"']*)["']/i);
    const downloadUrl = dlMatch
      ? (decodeHtml(dlMatch[1]).startsWith('http') ? decodeHtml(dlMatch[1]) : `${baseUrl}/${decodeHtml(dlMatch[1]).replace(/^\/+/, '')}`)
      : `${baseUrl}/download.php?id=${torrentId}`;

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
