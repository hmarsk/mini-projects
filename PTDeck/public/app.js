const $ = (id) => document.getElementById(id);

const appState = {
  config: null,
  items: [],
  isDemo: false,
  isRemoteSearch: false,
  remoteQuery: '',
  currentPage: 0,
  hasMore: false,
  qbStatus: null,
  filters: {
    q: '',
    hideMobile: localStorage.getItem('ptdeck_hide_mobile') !== '0',
    onlyFree: false,
    category: '全部',
    res: '',
    sort: 'time',
    view: localStorage.getItem('ptdeck_view') || 'card',
  },
  rssDraft: [],
  catDraft: new Set(['401', '402']),
};

const TJUPT_CATEGORIES = [
  { id: '401', name: '电影' },
  { id: '402', name: '剧集' },
  { id: '405', name: '动漫' },
  { id: '411', name: '纪录片' },
  { id: '403', name: '综艺' },
  { id: '406', name: '音乐' },
  { id: '409', name: '游戏' },
  { id: '407', name: '体育' },
  { id: '404', name: '资料' },
  { id: '408', name: '软件' },
  { id: '410', name: '其他' },
];

function showToast(msg, duration = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), duration);
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatSpeed(bps = 0) {
  if (!bps || bps < 1024) return '0 KB/s';
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}-${d.getDate()}`;
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.needAuth) {
    showAuthGate();
    throw new Error(data.error || '请先输入访问密码');
  }
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function showAuthGate() {
  $('authGate').classList.remove('hidden');
  setTimeout(() => $('authPasswordInput').focus(), 50);
}

async function loadConfig() {
  appState.config = await api('/api/config');
  $('siteTitle').textContent = appState.config.siteName || 'PTDeck';
  $('remoteSearchBtn').classList.toggle('hidden', !appState.config.hasSiteCookie);
}

async function loadQbStatus() {
  try {
    const st = await api('/api/qb/status');
    appState.qbStatus = st;
    const dot = $('qbDot');
    const txt = $('qbStatusText');
    dot.className = 'dot';
    if (!st.configured) {
      txt.textContent = 'qB 未配置';
    } else if (st.online) {
      dot.classList.add('online');
      txt.textContent = `↓ ${formatSpeed(st.dlSpeed)} · ↑ ${formatSpeed(st.upSpeed)}`;
    } else {
      dot.classList.add('offline');
      txt.textContent = 'qB 离线';
    }
  } catch {
    $('qbDot').className = 'dot offline';
    $('qbStatusText').textContent = 'qB 异常';
  }
}

async function loadTorrents({ force = false, remoteSearch = '' } = {}) {
  const icon = $('refreshIcon');
  icon.classList.add('spinning');
  $('refreshBtn').disabled = true;

  try {
    const params = new URLSearchParams();
    if (force) params.set('refresh', '1');
    if (remoteSearch) params.set('remoteSearch', remoteSearch);
    const data = await api(`/api/torrents?${params.toString()}`);

    appState.items = data.items || [];
    appState.isDemo = Boolean(data.isDemo);
    appState.isRemoteSearch = Boolean(data.isRemoteSearch);
    appState.remoteQuery = data.query || '';
    appState.currentPage = data.page || 0;
    appState.hasMore = Boolean(data.hasMore);

    $('clearRemoteBtn').classList.toggle('hidden', !appState.isRemoteSearch);
    $('updateMeta').textContent = appState.isDemo
      ? '演示模式 · 请先配置数据源'
      : `更新于 ${new Date(data.lastUpdated).toLocaleTimeString('zh-CN', { hour12: false })}`;

    renderBanner(data);
    renderCategories();
    renderList();
    schedulePosterPoll(data.enriching, remoteSearch);

    if (force && data.newCount > 0) {
      showToast(`✨ 发现 ${data.newCount} 个新发布资源`);
    } else if (force && !data.isDemo) {
      showToast('已同步最新资源');
    }
  } catch (err) {
    showToast(`拉取失败：${err.message}`, 4000);
  } finally {
    icon.classList.remove('spinning');
    $('refreshBtn').disabled = false;
  }
}

function schedulePosterPoll(enriching, remoteSearch) {
  clearTimeout(schedulePosterPoll._t);
  if (!enriching) return;
  schedulePosterPoll._t = setTimeout(async () => {
    try {
      const params = new URLSearchParams();
      if (remoteSearch) params.set('remoteSearch', remoteSearch);
      const data = await api(`/api/torrents?${params.toString()}`);
      appState.items = data.items || [];
      renderList();
      schedulePosterPoll(data.enriching, remoteSearch);
    } catch {}
  }, 4000);
}

function renderBanner(data) {
  const box = $('bannerBox');
  if (data.isDemo) {
    box.className = 'banner';
    box.innerHTML = `
      <span>👋 当前展示的是 <strong>演示卡片</strong>。点击右上角「配置源」粘贴你的天大 RSS（或 Cookie）与 NAS qB 账号，1 分钟即可开始刷片推送！</span>
      <button class="btn btn-primary btn-sm" id="bannerConfigBtn" type="button">立即配置</button>
    `;
    box.classList.remove('hidden');
    $('bannerConfigBtn').onclick = openSettings;
    return;
  }
  if (data.errors && data.errors.length > 0) {
    box.className = 'banner warn';
    box.innerHTML = `<span>⚠️ 部分数据源拉取失败：${escapeHtml(data.errors.join('；'))}</span>`;
    box.classList.remove('hidden');
    return;
  }
  box.classList.add('hidden');
}

function renderCategories() {
  const counts = new Map();
  let totalVisible = 0;
  for (const item of appState.items) {
    const c = item.category || '综合';
    if (appState.filters.hideMobile && c === '移动视频') continue;
    totalVisible++;
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  const cats = ['全部', ...[...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k)];
  if (!cats.includes(appState.filters.category)) appState.filters.category = '全部';

  $('catTabs').innerHTML = cats
    .map((c) => {
      const cnt = c === '全部' ? totalVisible : counts.get(c);
      const active = appState.filters.category === c ? 'active' : '';
      return `<button class="cat-chip ${active}" data-cat="${escapeHtml(c)}" type="button">${escapeHtml(c)} (${cnt})</button>`;
    })
    .join('');

  $('catTabs').querySelectorAll('.cat-chip').forEach((btn) => {
    btn.onclick = () => {
      appState.filters.category = btn.dataset.cat;
      renderCategories();
      renderList();
    };
  });
}

function getFilteredItems() {
  const { q, hideMobile, onlyFree, category, res, sort } = appState.filters;
  const kw = q.trim().toLowerCase();

  let list = appState.items.filter((item) => {
    if (hideMobile && item.category === '移动视频') return false;
    if (onlyFree && !/free/i.test(item.promo || '')) return false;
    if (category !== '全部' && item.category !== category) return false;
    if (res) {
      const hasTag = (item.tags || []).some((t) => t.label === res);
      if (!hasTag) return false;
    }
    if (kw && !appState.isRemoteSearch) {
      const hay = `${item.title} ${item.subtitle} ${item.category} ${(item.tags || []).map((t) => t.label).join(' ')}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  list = [...list];
  if (sort === 'seeders') list.sort((a, b) => (b.seeders ?? -1) - (a.seeders ?? -1));
  else if (sort === 'sizeDesc') list.sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
  else if (sort === 'sizeAsc') list.sort((a, b) => (a.sizeBytes || 0) - (b.sizeBytes || 0));
  else list.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));

  return list;
}

function promoBadgeHtml(promo) {
  if (!promo) return '';
  const cls = /2xfree/i.test(promo) ? 'p-2xfree' : /50%|30%/i.test(promo) ? 'p-half' : '';
  return `<span class="promo-badge ${cls}">${escapeHtml(promo)}</span>`;
}

function renderList() {
  const grid = $('torrentGrid');
  const items = getFilteredItems();

  grid.classList.toggle('list-mode', appState.filters.view === 'list');
  $('viewCardBtn').classList.toggle('active', appState.filters.view === 'card');
  $('viewListBtn').classList.toggle('active', appState.filters.view === 'list');

  $('resultCount').textContent = appState.isRemoteSearch
    ? `全站搜索「${appState.remoteQuery}」找到 ${items.length} 条`
    : `显示 ${items.length} / ${appState.items.length} 条资源`;
  $('activeHint').textContent = appState.filters.onlyFree ? '已开启仅看 Free 免费' : '';

  if (items.length === 0) {
    grid.innerHTML = '';
    $('emptyState').classList.remove('hidden');
    $('loadMoreWrap').classList.add('hidden');
    return;
  }
  $('emptyState').classList.add('hidden');
  $('loadMoreWrap').classList.toggle('hidden', appState.isDemo);
  $('loadMoreBtn').classList.toggle('hidden', !appState.hasMore);
  $('loadMoreBtn').textContent = `加载第 ${appState.currentPage + 2} 页更多资源`;

  const knownCats = new Set(['电影', '剧集', '动漫', '纪录片', '综艺']);

  grid.innerHTML = items
    .map((item) => {
      const catCls = knownCats.has(item.category) ? `cat-${item.category}` : 'cat-默认';
      const isFree = /free/i.test(item.promo || '');
      const mainTitle = item.displayTitle || item.subtitle || item.title;
      const subTitle = item.rawTitle && item.rawTitle !== mainTitle ? item.rawTitle : (item.subtitle ? item.title : '');
      const tagsHtml = (item.tags || [])
        .slice(0, 4)
        .map((t) => `<span class="media-tag t-${escapeHtml(t.kind)}">${escapeHtml(t.label)}</span>`)
        .join('');
      const hasPeers = item.seeders !== null && item.seeders !== undefined;
      const upSvg = '<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3M4 7l4-4 4 4"/></svg>';
      const downSvg = '<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v10M4 9l4 4 4-4"/></svg>';
      const sendSvg = '<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2L7 9"/><path d="M14 2l-4.5 12-2.5-5-5-2.5L14 2z"/></svg>';
      const peerHtml = hasPeers
        ? `<span class="peer-nums"><span class="peer-up" title="做种/上传人数">${upSvg}${item.seeders}</span><span class="peer-down" title="下载人数">${downSvg}${item.leechers ?? 0}</span></span>`
        : `<span class="peer-nums muted">人数同步中</span>`;
      const metaLine = [item.region, item.category, formatRelativeTime(item.publishedAt)].filter(Boolean).join(' · ');
      const imgHtml = item.poster
        ? `<img src="/api/img?u=${encodeURIComponent(item.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" />`
        : '';

      const cleanSub = item.subtitle && !/^https?:\/\/\S+$/i.test(item.subtitle.trim()) ? item.subtitle : '';
      // 清洗副标题里与主片名重复的开头，让第二行更有含金量
      let displaySub = cleanSub;
      if (displaySub && mainTitle && displaySub.startsWith(mainTitle)) {
        displaySub = displaySub.slice(mainTitle.length).replace(/^[\s/|·\-:：]+/, '').trim();
      }
      if (!displaySub) displaySub = metaLine;

      return `
        <article class="card ${isFree ? 'is-free' : ''}" data-id="${escapeHtml(item.id)}">
          <a class="poster" href="${escapeHtml(item.detailUrl || '#')}" target="_blank" rel="noopener">
            <div class="poster-fallback ${catCls}">
              <div class="fb-title">${escapeHtml(mainTitle)}</div>
              <div class="fb-sub">${escapeHtml(item.category || '')}</div>
            </div>
            ${imgHtml}
            ${item.intro ? `<div class="poster-intro">${escapeHtml(item.intro)}</div>` : ''}
            <div class="poster-top">
              <div class="left">${promoBadgeHtml(item.promo)}${item.isNew ? '<span class="new-badge">NEW</span>' : ''}</div>
              <div class="right">${item.rating ? `<span class="rating-badge">★ ${escapeHtml(item.rating)}</span>` : ''}</div>
            </div>
            <div class="poster-bottom">
              ${item.episode ? `<span class="ep-badge">${escapeHtml(item.episode)}</span>` : `<span>${escapeHtml(item.region || item.category || '')}</span>`}
              <span>${escapeHtml(formatRelativeTime(item.publishedAt))}</span>
            </div>
          </a>

          <div class="card-body">
            <div class="title-row">
              <a class="card-title-main" href="${escapeHtml(item.detailUrl || '#')}" target="_blank" rel="noopener" title="${escapeHtml(item.title)}">${escapeHtml(mainTitle)}</a>
              ${item.episode ? `<span class="ep-pill">${escapeHtml(item.episode)}</span>` : ''}
            </div>
            <div class="card-subtitle" title="${escapeHtml(cleanSub || subTitle)}">${escapeHtml(displaySub)}</div>
            <div class="tag-list">${tagsHtml}</div>
          </div>

          <div class="card-foot">
            <div class="foot-meta">
              <span class="foot-size">${escapeHtml(item.sizeText || '')}</span>
              ${peerHtml}
            </div>
            <button class="btn btn-push ${item.pushed ? 'pushed' : ''}" data-push-id="${escapeHtml(item.id)}" type="button">
              ${item.pushed ? '✓ 已推' : `${sendSvg}<span>推送</span>`}
            </button>
          </div>
        </article>
      `;
    })
    .join('');

  grid.querySelectorAll('[data-push-id]').forEach((btn) => {
    btn.onclick = () => handlePush(btn.dataset.pushId, btn);
  });
}

async function handlePush(id, btn) {
  const item = appState.items.find((i) => i.id === id);
  if (!item) return;
  if (appState.isDemo) {
    showToast('当前是演示数据，请先点右上角「配置源」填入天大 RSS 或 Cookie');
    openSettings();
    return;
  }
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = '推送中...';
  try {
    await api('/api/push', {
      method: 'POST',
      body: JSON.stringify({
        id: item.id,
        torrentId: item.torrentId,
        downloadUrl: item.downloadUrl,
        title: item.title,
      }),
    });
    item.pushed = true;
    btn.classList.add('pushed');
    btn.textContent = '✓ 已推送';
    showToast('✅ 已推送到 NAS qBittorrent 开始下载！');
    setTimeout(loadQbStatus, 1500);
  } catch (err) {
    btn.textContent = orig;
    showToast(`推送失败：${err.message}`, 4000);
  } finally {
    btn.disabled = false;
  }
}

/* ========== 配置弹窗 ========== */
function openSettings() {
  const cfg = appState.config || {};
  $('cfgSiteName').value = cfg.siteName || 'TJUPT 北洋园';
  $('cfgSiteUrl').value = cfg.siteUrl || 'https://tjupt.org';
  $('cfgSiteCookie').value = '';
  $('cookieHint').textContent = cfg.hasSiteCookie ? '✓ 已保存站点 Cookie（留空保持不变）' : '';
  $('cfgSitePasskey').value = '';
  $('passkeyHint').textContent = cfg.hasSitePasskey ? '✓ 已保存 Passkey（留空保持不变）' : '';
  $('cfgRefreshMin').value = cfg.refreshMinutes || 10;

  $('cfgQbUrl').value = cfg.qbUrl || 'http://192.168.50.155:8888';
  $('cfgQbUser').value = cfg.qbUsername || '';
  $('cfgQbPass').value = '';
  $('qbPassHint').textContent = cfg.hasQbPassword ? '✓ 已保存 qB 密码（留空保持不变）' : '';
  $('cfgQbTags').value = cfg.qbTags || 'PTDeck';
  $('cfgQbCategory').value = cfg.qbCategory || '';
  $('cfgQbSavePath').value = cfg.qbSavePath || '';
  $('cfgAccessPass').value = '';
  $('accessPassHint').textContent = cfg.hasAccessPassword ? '✓ 已开启外网访问密码保护（留空保持不变）' : '当前未设密码，暴露到公网前建议设置';
  $('testQbMsg').textContent = '';

  appState.catDraft = new Set(cfg.siteCategories && cfg.siteCategories.length ? cfg.siteCategories : ['401', '402']);
  renderCatPicker();

  appState.rssDraft = (cfg.rssFeeds || []).map((f) => ({
    id: f.id,
    name: f.name,
    url: '',
    urlMasked: f.urlMasked,
    markFree: f.markFree,
    existing: true,
  }));
  renderRssDraft();
  $('settingsModal').classList.remove('hidden');
}

function renderCatPicker() {
  const box = $('catPicker');
  box.innerHTML = TJUPT_CATEGORIES.map((c) => {
    const active = appState.catDraft.has(c.id) ? 'active' : '';
    return `<button type="button" class="cat-pick-btn ${active}" data-cat-id="${c.id}">${c.name}</button>`;
  }).join('');
  box.querySelectorAll('.cat-pick-btn').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.catId;
      if (appState.catDraft.has(id)) {
        if (appState.catDraft.size === 1) return showToast('至少保留一个分类');
        appState.catDraft.delete(id);
      } else {
        appState.catDraft.add(id);
      }
      renderCatPicker();
    };
  });
}

function renderRssDraft() {
  const box = $('rssList');
  box.innerHTML = appState.rssDraft
    .map(
      (f, idx) => `
      <div class="rss-item" data-idx="${idx}">
        <input type="text" class="rss-name" value="${escapeHtml(f.name)}" placeholder="名称(如天大Free)" />
        <input type="url" class="rss-url" value="${escapeHtml(f.url)}" placeholder="${escapeHtml(f.existing ? `已保存: ${f.urlMasked}（重新粘贴可覆盖）` : '粘贴 https://tjupt.org/torrentrss.php?...')}" />
        <label class="rss-free-chk">
          <input type="checkbox" class="rss-free" ${f.markFree ? 'checked' : ''} />
          <span>标为 Free</span>
        </label>
        <button class="btn btn-ghost btn-sm rss-del" type="button">删除</button>
      </div>
    `,
    )
    .join('');

  box.querySelectorAll('.rss-item').forEach((row) => {
    const idx = Number(row.dataset.idx);
    row.querySelector('.rss-name').oninput = (e) => { appState.rssDraft[idx].name = e.target.value; };
    row.querySelector('.rss-url').oninput = (e) => { appState.rssDraft[idx].url = e.target.value; };
    row.querySelector('.rss-free').onchange = (e) => { appState.rssDraft[idx].markFree = e.target.checked; };
    row.querySelector('.rss-del').onclick = () => {
      appState.rssDraft.splice(idx, 1);
      renderRssDraft();
    };
  });
}

function openQbDrawer() {
  const st = appState.qbStatus;
  const body = $('qbDrawerBody');
  if (!st || !st.configured) {
    body.innerHTML = `<p class="muted">尚未配置 NAS qBittorrent，请点击右上角「配置源 → NAS qBittorrent 推送」填写。</p>`;
  } else if (!st.online) {
    body.innerHTML = `<p style="color:var(--red)">❌ 无法连接到 qBittorrent：${escapeHtml(st.error || '请检查地址和账号密码')}</p>`;
  } else {
    const tasks = (st.downloading || []).length
      ? st.downloading
          .map(
            (t) => `
            <div class="qb-task-item">
              <div><strong>${escapeHtml(t.name)}</strong></div>
              <div class="muted">${t.progress}% · ↓ ${formatSpeed(t.dlspeed)}</div>
              <div class="qb-progress"><div style="width:${t.progress}%"></div></div>
            </div>
          `,
          )
          .join('')
      : '<p class="muted">当前没有正在下载的任务。</p>';
    body.innerHTML = `
      <div><strong>版本：</strong>${escapeHtml(st.version || '')} &nbsp; <strong>网络：</strong>${escapeHtml(st.connectionStatus || '')}</div>
      <div style="margin-top:6px"><strong>实时速率：</strong>↓ ${formatSpeed(st.dlSpeed)} &nbsp;/&nbsp; ↑ ${formatSpeed(st.upSpeed)}</div>
      <hr style="border:none;border-top:1px solid var(--border);margin:10px 0" />
      <div><strong>正在下载（${st.downloadingCount || 0}）</strong></div>
      ${tasks}
    `;
  }
  $('qbDrawer').classList.remove('hidden');
}

/* ========== 事件绑定 ========== */
function bindEvents() {
  $('refreshBtn').onclick = () => loadTorrents({ force: true });
  $('bottomRefreshBtn').onclick = () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    loadTorrents({ force: true });
  };
  $('backTopBtn').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });
  $('loadMoreBtn').onclick = async () => {
    const btn = $('loadMoreBtn');
    const nextPage = appState.currentPage + 1;
    btn.disabled = true;
    btn.textContent = `正在加载第 ${nextPage + 1} 页...`;
    try {
      const params = new URLSearchParams({ page: String(nextPage) });
      if (appState.isRemoteSearch && appState.remoteQuery) params.set('remoteSearch', appState.remoteQuery);
      const data = await api(`/api/torrents?${params.toString()}`);
      if (appState.isRemoteSearch) {
        const seen = new Set(appState.items.map((i) => i.id));
        const extra = (data.items || []).filter((i) => !seen.has(i.id));
        appState.items = [...appState.items, ...extra];
      } else {
        appState.items = data.items || appState.items;
      }
      appState.currentPage = nextPage;
      appState.hasMore = Boolean(data.hasMore);
      renderCategories();
      renderList();
      schedulePosterPoll(data.enriching, appState.isRemoteSearch ? appState.remoteQuery : '');
      showToast(`已加载第 ${nextPage + 1} 页，当前共 ${appState.items.length} 条`);
    } catch (err) {
      showToast(`加载下一页失败：${err.message}`, 4000);
    } finally {
      btn.disabled = false;
    }
  };
  $('settingsBtn').onclick = openSettings;
  $('qbStatusBtn').onclick = () => { loadQbStatus().then(openQbDrawer); };

  document.querySelectorAll('[data-close]').forEach((el) => {
    el.onclick = () => $(el.dataset.close).classList.add('hidden');
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
      btn.classList.add('active');
      $(btn.dataset.tab).classList.remove('hidden');
    };
  });

  $('addRssBtn').onclick = () => {
    appState.rssDraft.push({ id: `rss-${Date.now()}`, name: '新订阅源', url: '', markFree: false, existing: false });
    renderRssDraft();
  };

  $('searchInput').oninput = (e) => {
    appState.filters.q = e.target.value;
    if (!appState.isRemoteSearch) renderList();
  };
  $('searchInput').onkeydown = (e) => {
    if (e.key === 'Enter' && appState.config?.hasSiteCookie && $('searchInput').value.trim()) {
      loadTorrents({ remoteSearch: $('searchInput').value.trim() });
    }
  };
  $('remoteSearchBtn').onclick = () => {
    const q = $('searchInput').value.trim();
    if (!q) return showToast('请先输入片名或关键词');
    loadTorrents({ remoteSearch: q });
  };
  $('clearRemoteBtn').onclick = () => {
    $('searchInput').value = '';
    appState.filters.q = '';
    loadTorrents({ force: false });
  };

  $('hideMobileToggle').classList.toggle('active', appState.filters.hideMobile);
  $('hideMobileToggle').onclick = () => {
    appState.filters.hideMobile = !appState.filters.hideMobile;
    localStorage.setItem('ptdeck_hide_mobile', appState.filters.hideMobile ? '1' : '0');
    $('hideMobileToggle').classList.toggle('active', appState.filters.hideMobile);
    renderCategories();
    renderList();
  };

  $('freeToggle').onclick = () => {
    appState.filters.onlyFree = !appState.filters.onlyFree;
    $('freeToggle').classList.toggle('active', appState.filters.onlyFree);
    renderList();
  };
  $('resFilter').onchange = (e) => { appState.filters.res = e.target.value; renderList(); };
  $('sortSelect').onchange = (e) => { appState.filters.sort = e.target.value; renderList(); };
  $('viewCardBtn').onclick = () => {
    appState.filters.view = 'card';
    localStorage.setItem('ptdeck_view', 'card');
    renderList();
  };
  $('viewListBtn').onclick = () => {
    appState.filters.view = 'list';
    localStorage.setItem('ptdeck_view', 'list');
    renderList();
  };

  $('testQbBtn').onclick = async () => {
    const msg = $('testQbMsg');
    msg.textContent = '测试中...';
    try {
      const res = await api('/api/qb/test', {
        method: 'POST',
        body: JSON.stringify({
          qbUrl: $('cfgQbUrl').value.trim(),
          qbUsername: $('cfgQbUser').value.trim(),
          qbPassword: $('cfgQbPass').value || '__KEEP__',
        }),
      });
      msg.style.color = 'var(--green)';
      msg.textContent = `✅ 连接成功！qB ${res.version} (${res.connectionStatus})`;
    } catch (err) {
      msg.style.color = 'var(--red)';
      msg.textContent = `❌ ${err.message}`;
    }
  };

  $('settingsForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('saveSettingsBtn');
    btn.disabled = true;
    try {
      const payload = {
        siteName: $('cfgSiteName').value.trim(),
        siteUrl: $('cfgSiteUrl').value.trim(),
        siteCookie: $('cfgSiteCookie').value.trim() || '__KEEP__',
        sitePasskey: $('cfgSitePasskey').value.trim() || '__KEEP__',
        siteCategories: [...appState.catDraft],
        refreshMinutes: Number($('cfgRefreshMin').value) || 10,
        qbUrl: $('cfgQbUrl').value.trim(),
        qbUsername: $('cfgQbUser').value.trim(),
        qbPassword: $('cfgQbPass').value || '__KEEP__',
        qbTags: $('cfgQbTags').value.trim(),
        qbCategory: $('cfgQbCategory').value.trim(),
        qbSavePath: $('cfgQbSavePath').value.trim(),
        accessPassword: $('cfgAccessPass').value.trim() || '__KEEP__',
      };

      // 保留已有 RSS（用 __KEEP__），同时支持新增、编辑与删除
      payload.rssFeeds = appState.rssDraft
        .map((f) => ({
          id: f.id,
          name: f.name,
          url: f.url && f.url.trim() ? f.url.trim() : (f.existing ? '__KEEP__' : ''),
          markFree: f.markFree,
        }))
        .filter((f) => f.url);

      await api('/api/config', { method: 'POST', body: JSON.stringify(payload) });
      $('settingsModal').classList.add('hidden');
      await loadConfig();
      await Promise.all([loadTorrents({ force: true }), loadQbStatus()]);
      showToast('✅ 配置已保存');
    } catch (err) {
      showToast(`保存失败：${err.message}`, 4000);
    } finally {
      btn.disabled = false;
    }
  };
  $('logoutBtn').onclick = async () => {
    await api('/api/auth/logout', { method: 'POST' });
    $('logoutBtn').classList.add('hidden');
    showAuthGate();
  };

  $('authForm').onsubmit = async (e) => {
    e.preventDefault();
    const errBox = $('authError');
    errBox.classList.add('hidden');
    $('authSubmitBtn').disabled = true;
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ password: $('authPasswordInput').value }),
      });
      $('authPasswordInput').value = '';
      $('authGate').classList.add('hidden');
      $('logoutBtn').classList.remove('hidden');
      await bootstrapApp();
    } catch (err) {
      errBox.textContent = err.message || '密码错误';
      errBox.classList.remove('hidden');
    } finally {
      $('authSubmitBtn').disabled = false;
    }
  };
}

async function bootstrapApp() {
  await loadConfig();
  $('logoutBtn').classList.toggle('hidden', !appState.config?.hasAccessPassword);
  await Promise.all([loadTorrents(), loadQbStatus()]);
}

async function init() {
  bindEvents();
  const auth = await api('/api/auth/status');
  if (auth.enabled && !auth.authenticated) {
    showAuthGate();
  } else {
    $('logoutBtn').classList.toggle('hidden', !auth.enabled);
    await bootstrapApp();
  }
  // 每 30 秒静默刷新一次 qB 速率
  setInterval(() => {
    if ($('authGate').classList.contains('hidden')) loadQbStatus();
  }, 30000);
}

init();
