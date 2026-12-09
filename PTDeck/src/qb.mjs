/**
 * qBittorrent WebUI API v2 轻量客户端（零依赖）
 */

export class QBClient {
  constructor() {
    this.cookie = '';
    this.lastUrl = '';
  }

  async login(cfg) {
    if (!cfg.qbUrl) throw new Error('尚未配置 qBittorrent 地址');
    const base = cfg.qbUrl.replace(/\/+$/, '');
    const body = new URLSearchParams({
      username: cfg.qbUsername || '',
      password: cfg.qbPassword || '',
    });

    const res = await fetch(`${base}/api/v2/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: base,
      },
      body,
      signal: AbortSignal.timeout(8000),
    });

    const text = (await res.text()).trim();
    if (!res.ok || text !== 'Ok.') {
      throw new Error(`qB 登录失败 (${res.status}): ${text || '请检查账号密码'}`);
    }

    const setCookie = res.headers.get('set-cookie') || '';
    const sidMatch = setCookie.match(/SID=[^;]+/);
    if (sidMatch) {
      this.cookie = sidMatch[0];
      this.lastUrl = base;
    }
    return true;
  }

  async authedFetch(cfg, apiPath, options = {}, retried = false) {
    const base = cfg.qbUrl.replace(/\/+$/, '');
    if (!this.cookie || this.lastUrl !== base) {
      await this.login(cfg);
    }

    const headers = {
      Referer: base,
      ...(options.headers || {}),
    };
    if (this.cookie) headers.Cookie = this.cookie;

    const res = await fetch(`${base}${apiPath}`, {
      ...options,
      headers,
      signal: AbortSignal.timeout(12000),
    });

    if (res.status === 403 && !retried) {
      this.cookie = '';
      await this.login(cfg);
      return this.authedFetch(cfg, apiPath, options, true);
    }
    return res;
  }

  async getStatus(cfg) {
    if (!cfg.qbUrl || !cfg.qbUsername) {
      return { configured: false, online: false };
    }
    try {
      const [verRes, transferRes, activeRes] = await Promise.all([
        this.authedFetch(cfg, '/api/v2/app/version'),
        this.authedFetch(cfg, '/api/v2/transfer/info'),
        this.authedFetch(cfg, '/api/v2/torrents/info?filter=downloading&limit=5'),
      ]);
      if (!transferRes.ok) throw new Error(`HTTP ${transferRes.status}`);
      const version = (await verRes.text()).trim();
      const transfer = await transferRes.json();
      const downloading = activeRes.ok ? await activeRes.json() : [];
      return {
        configured: true,
        online: true,
        version,
        connectionStatus: transfer.connection_status,
        dlSpeed: transfer.dl_info_speed || 0,
        upSpeed: transfer.up_info_speed || 0,
        downloadingCount: downloading.length,
        downloading: downloading.map((t) => ({
          name: t.name,
          progress: Math.round((t.progress || 0) * 100),
          dlspeed: t.dlspeed || 0,
          size: t.size || 0,
          state: t.state,
        })),
      };
    } catch (err) {
      return {
        configured: true,
        online: false,
        error: err.message || '连接 qB 失败',
      };
    }
  }

  /**
   * 推送种子到 qBittorrent：
   * - 如果传入 torrentBuffer，则以文件方式上传（最稳，无需 NAS 访问 PT 站）
   * - 否则以 urls 方式推送（适合带 passkey 的 RSS 链接）
   */
  async addTorrent(cfg, { url, torrentBuffer, filename = 'ptdeck.torrent', savepath, category, tags }) {
    const form = new FormData();
    if (torrentBuffer) {
      const blob = new Blob([torrentBuffer], { type: 'application/x-bittorrent' });
      form.append('torrents', blob, filename);
    } else if (url) {
      form.append('urls', url);
    } else {
      throw new Error('缺少种子链接或文件');
    }

    const finalSavePath = savepath || cfg.qbSavePath;
    const finalCategory = category || cfg.qbCategory;
    const finalTags = tags || cfg.qbTags;

    if (finalSavePath) form.append('savepath', finalSavePath);
    if (finalCategory) form.append('category', finalCategory);
    if (finalTags) form.append('tags', finalTags);

    const res = await this.authedFetch(cfg, '/api/v2/torrents/add', {
      method: 'POST',
      body: form,
    });

    const text = (await res.text()).trim();
    if (!res.ok || (text && text !== 'Ok.')) {
      throw new Error(`qB 添加失败 (${res.status}): ${text || '未知错误'}`);
    }
    return { ok: true, message: '已推送到 NAS qBittorrent' };
  }
}
