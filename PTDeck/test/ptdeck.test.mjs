import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 隔离测试数据目录，避免污染真实配置
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptdeck-test-'));
process.env.PTDECK_DATA_DIR = tmpDir;

const { parseRssXml, parseNexusPhpHtml, extractMediaTags, mergeTorrents, parseDetailHtml, splitBracketTitle, extractEpisodeLabel } = await import('../src/parser.mjs');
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

  const urlDescXml = `<rss><channel><item><title>Test</title><description><![CDATA[https://tjupt.org/details.php?id=99]]></description></item></channel></rss>`;
  assert.equal(parseRssXml(urlDescXml)[0].subtitle, '');
});

test('NexusPHP HTML 解析：提取优惠、体积、做种数/下载数、副标题', () => {
  const html = `
  <table class="torrents"><tr><td class="colhead">类型</td></tr>
    <tr class="triple_sticky_bg"><td class="rowfollow nowrap" valign="middle"><a href="?cat=401"><img class="c_movies" src="pic/cattrans.gif" alt="电影" /></a></td>
      <td class="rowfollow"><table class="torrentname"><tr><td class="embedded"><img class='sticky_3' alt='Sticky' /></td>
        <td class="embedded"><a title="Interstellar.2014.2160p.DV.HDR" href="details.php?id=654321&amp;hit=1"><b>Interstellar</b></a><br />星际穿越 | 国语/中英双字 | 豆瓣 9.4</td>
        <td class="embedded"><a href='/download.php?id=654321'>DL</a></td></tr>
        <tr><td class='embedded' align='center'>[<font class='twoupfree'>2X免费</font>]</td></tr></table></td>
      <td class="rowfollow"><a href="#">2</a></td>
      <td class="rowfollow nowrap">2026-12-09<br />20:00:00</td>
      <td class="rowfollow">52.30<br />GiB</td>
      <td class="rowfollow"><b><a href="#">215</a></b></td>
      <td class="rowfollow">38</td>
      <td class="rowfollow"><a href="#"><b>1,900</b></a></td>
      <td class="rowfollow">uploader</td>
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
  assert.equal(items[0].category, '电影');
  assert.equal(items[0].sizeText, '52.30 GB');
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

test('详情页海报/简介/做种数提取 & TJUPT 标题拆分', () => {
  const html = `<div id='kdescr'><img src="/pic/Infinity-1.2s-64px.svg" data-src="https://img9.doubanio.com/p1.webp" /><br />
  ◎译 名 宝珠 / Taming<br />◎豆瓣评分 7.6/10<br />◎简 介 一个古装爱情故事。<br /></div>
  <div id="peercount"><b>12个做种者</b> | <b>3个下载者</b></div>`;
  const meta = parseDetailHtml(html);
  assert.equal(meta.poster, 'https://img9.doubanio.com/p1.webp');
  assert.equal(meta.cnTitle, '宝珠');
  assert.equal(meta.rating, '7.6');
  assert.equal(meta.intro, '一个古装爱情故事。');
  assert.equal(meta.seeders, 12);
  assert.equal(meta.leechers, 3);

  const sp = splitBracketTitle('[大陆][宝珠][Taming.the.Husband.S01.2026.2160p.WEB-DL]');
  assert.deepEqual(sp, { region: '大陆', cnTitle: '宝珠', rawTitle: 'Taming.the.Husband.S01.2026.2160p.WEB-DL' });
  assert.equal(splitBracketTitle('[TV][mawen1250][青空][AIR][1080p]').cnTitle, '青空');
  assert.equal(extractEpisodeLabel('[大陆][此刻的生活][Live.S01E01-E15.1080p]', '第01-15集', '剧集'), '第01-15集');
  assert.equal(extractEpisodeLabel('[大陆][宝珠][Taming.S01.2160p]', '全26集', '剧集'), '全26集');
  assert.equal(extractEpisodeLabel('[美剧][小学风云][Abbott.S06E01.1080p]', '第六季第一集', '剧集'), 'S06 第01集');
  assert.equal(extractEpisodeLabel('[美国][回到未来3][Back.to.the.Future.III]', '回到未来第三集', '电影'), '');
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

    // 开启外网访问密码后，未登录应返回 401，登录后带 Cookie 可正常访问
    saveConfig({ accessPassword: 'test-pass-123' });
    const unauth = await fetch(`${base}/api/torrents`);
    assert.equal(unauth.status, 401);

    const badLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const okLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-pass-123' }),
    });
    assert.equal(okLogin.status, 200);
    const cookie = (okLogin.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.startsWith('ptdeck_session='));

    const authed = await fetch(`${base}/api/torrents`, { headers: { Cookie: cookie } });
    assert.equal(authed.status, 200);

    // 1. /api/img 拦截内网 IP（防 SSRF）
    const ssrfImg = await fetch(`${base}/api/img?u=${encodeURIComponent('http://127.0.0.1:8795/api/health')}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(ssrfImg.status, 400);

    // 2. /api/push 拦截非同源外部下载链接（防泄露站点 Cookie/Passkey）
    const badPush = await fetch(`${base}/api/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ downloadUrl: 'https://evil.example.com/download.php?id=1' }),
    });
    assert.equal(badPush.status, 400);

    // 3. 超大请求体返回 413（防 OOM）
    const hugeBody = JSON.stringify({ password: 'a'.repeat(1100 * 1024) });
    const tooLarge = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: hugeBody,
    });
    assert.equal(tooLarge.status, 413);

    // 4. 登录防爆破：同一 IP 连续错误 8 次后返回 429
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      assert.equal(r.status, 401);
    }
    const blocked = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
      body: JSON.stringify({ password: 'test-pass-123' }),
    });
    assert.equal(blocked.status, 429);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
