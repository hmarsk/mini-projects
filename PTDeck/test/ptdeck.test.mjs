import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 隔离测试数据目录，避免污染真实配置
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptdeck-test-'));
process.env.PTDECK_DATA_DIR = tmpDir;

const { parseRssXml, parseNexusPhpHtml, extractMediaTags, mergeTorrents } = await import('../src/parser.mjs');
const { saveConfig, loadConfig, sanitizeConfigForClient } = await import('../src/config.mjs');
const { createPTDeckServer } = await import('../src/server.mjs');

test('RSS XML 解析：正确提取标题、大小、Free 标记、下载链接和媒体徽章', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
  <rss version="2.0"><channel>
    <item>
      <title><![CDATA[Oppenheimer.2023.2160p.UHD.BluRay.REMUX.HDR.TrueHD.Atmos [68.5 GB]]]></title>
      <link>https://tjupt.org/details.php?id=123456</link>
      <category>电影</category>
      <description><![CDATA[奥本海默 4K原盘 特效中字 豆瓣 8.8]]></description>
      <enclosure url="https://tjupt.org/download.php?id=123456&amp;passkey=secret123" length="73551314944" type="application/x-bittorrent" />
      <pubDate>Wed, 09 Dec 2026 12:00:00 +0800</pubDate>
    </item>
  </channel></rss>`;

  const items = parseRssXml(xml, { name: '天大 Free', markFree: true });
  assert.equal(items.length, 1);
  assert.equal(items[0].torrentId, '123456');
  assert.equal(items[0].promo, 'Free');
  assert.equal(items[0].category, '电影');
  assert.equal(items[0].rating, '8.8');
  assert.ok(items[0].downloadUrl.includes('passkey=secret123'));
  assert.ok(items[0].tags.some((t) => t.label === '4K'));
  assert.ok(items[0].tags.some((t) => t.label === 'REMUX'));
  assert.ok(items[0].tags.some((t) => t.label === '中字'));
});

test('NexusPHP HTML 解析：提取优惠、体积、做种数/下载数、副标题', () => {
  const html = `
  <table class="torrents">
    <tr class="sticky_top">
      <td><a href="?cat=401"><img alt="电影" class="c_movies" /></a></td>
      <td class="embedded">
        <a title="Interstellar.2014.2160p.DV.HDR" href="details.php?id=654321&amp;hit=1"><b>Interstellar</b></a>
        <img class="pro_free2up" alt="2X Free" />
        <br />星际穿越 | 国语/中英双字 | 豆瓣 9.4
      </td>
      <td><a href="download.php?id=654321">DL</a></td>
      <td>2026-12-09 20:00:00</td>
      <td>52.30 GB</td>
      <td>215</td>
      <td>38</td>
      <td>1900</td>
    </tr>
  </table>`;

  const items = parseNexusPhpHtml(html, 'https://tjupt.org', 'TJUPT');
  assert.equal(items.length, 1);
  assert.equal(items[0].torrentId, '654321');
  assert.equal(items[0].promo, '2xFree');
  assert.equal(items[0].sticky, true);
  assert.equal(items[0].seeders, 215);
  assert.equal(items[0].leechers, 38);
  assert.equal(items[0].snatched, 1900);
  assert.equal(items[0].rating, '9.4');
  assert.ok(items[0].subtitle.includes('星际穿越'));
});

test('媒体徽章提取与合并去重逻辑', () => {
  const tags = extractMediaTags('Show.S01.Complete.1080p.WEB-DL.DDP5.1', '全集 国语 中字');
  const labels = tags.map((t) => t.label);
  assert.ok(labels.includes('1080p'));
  assert.ok(labels.includes('WEB-DL'));
  assert.ok(labels.includes('合集/全季'));
  assert.ok(labels.includes('中字'));

  const merged = mergeTorrents([
    [{ id: 't-1', torrentId: '1', title: 'A', promo: '', seeders: null, downloadUrl: 'https://tjupt.org/download.php?id=1&passkey=abc', publishedAt: 100 }],
    [{ id: 't-1', torrentId: '1', title: 'A', promo: 'Free', seeders: 42, downloadUrl: 'https://tjupt.org/download.php?id=1', publishedAt: 100 }],
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].promo, 'Free');
  assert.equal(merged[0].seeders, 42);
  assert.ok(merged[0].downloadUrl.includes('passkey=abc'));
});

test('配置持久化与脱敏：支持 __KEEP__ 保留密码和已有 RSS', () => {
  saveConfig({
    qbUsername: 'admin',
    qbPassword: 'my-secret-password',
    siteCookie: 'c_secure_uid=123',
    rssFeeds: [{ id: 'rss-1', name: '全站', url: 'https://tjupt.org/torrentrss.php?passkey=topsecret', markFree: true }],
  });

  // 新增第二条 RSS 时保留第一条
  saveConfig({
    qbPassword: '__KEEP__',
    siteCookie: '__KEEP__',
    rssFeeds: [
      { id: 'rss-1', name: '全站修改名', url: '__KEEP__', markFree: true },
      { id: 'rss-2', name: '电影', url: 'https://tjupt.org/torrentrss.php?cat=401&passkey=abc', markFree: false },
    ],
  });

  const cfg = loadConfig();
  assert.equal(cfg.qbPassword, 'my-secret-password');
  assert.equal(cfg.rssFeeds.length, 2);
  assert.equal(cfg.rssFeeds[0].name, '全站修改名');
  assert.ok(cfg.rssFeeds[0].url.includes('topsecret'));

  const safe = sanitizeConfigForClient(cfg);
  assert.equal(safe.hasQbPassword, true);
  assert.equal(safe.qbPassword, undefined);
  assert.ok(safe.rssFeeds[0].urlMasked.includes('passkey=******'));
});

test('HTTP 服务接口联调：健康检查、页面渲染、配置与演示数据', async () => {
  // 清空配置进入演示模式
  saveConfig({ siteCookie: '', rssFeeds: [] });
  const server = createPTDeckServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('PTDeck'));

    const torrents = await fetch(`${base}/api/torrents`).then((r) => r.json());
    assert.equal(torrents.isDemo, true);
    assert.ok(torrents.items.length >= 4);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
