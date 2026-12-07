// Google AI (Gemini)、OpenAI Codex、Anthropic Claude 服务端可达性与地区封锁实测
import { requestURL } from "./proxy-fetch.mjs";

export const PLATFORM_PROBES = [
  {
    id: "google-web",
    platform: "Google AI (Gemini)",
    kind: "Gemini 网页版",
    url: "https://gemini.google.com/",
    method: "GET",
  },
  {
    id: "google-studio",
    platform: "Google AI (Gemini)",
    kind: "AI Studio 控制台",
    url: "https://aistudio.google.com/",
    method: "GET",
  },
  {
    id: "google-api",
    platform: "Google AI (Gemini)",
    kind: "Gemini API 端点",
    url: "https://generativelanguage.googleapis.com/v1beta/models",
    method: "GET",
  },
  {
    id: "antigravity-web",
    platform: "Antigravity (反重力)",
    kind: "官方服务入口",
    url: "https://antigravity.google/",
    method: "GET",
  },
  {
    id: "antigravity-api",
    platform: "Antigravity (反重力)",
    kind: "Google OAuth 授权链路",
    url: "https://oauth2.googleapis.com/tokeninfo",
    method: "GET",
  },
  {
    id: "codex-web",
    platform: "OpenAI / Codex",
    kind: "ChatGPT / Codex 登录",
    url: "https://chatgpt.com/",
    method: "GET",
  },
  {
    id: "codex-platform",
    platform: "OpenAI / Codex",
    kind: "Platform 开发者后台",
    url: "https://platform.openai.com/",
    method: "GET",
  },
  {
    id: "codex-api",
    platform: "OpenAI / Codex",
    kind: "OpenAI API 端点",
    url: "https://api.openai.com/v1/models",
    method: "GET",
  },
  {
    id: "claude-web",
    platform: "Anthropic Claude",
    kind: "Claude 网页登录",
    url: "https://claude.ai/login",
    method: "GET",
  },
  {
    id: "claude-console",
    platform: "Anthropic Claude",
    kind: "Anthropic Console",
    url: "https://console.anthropic.com/",
    method: "GET",
  },
  {
    id: "claude-api",
    platform: "Anthropic Claude",
    kind: "Anthropic API 端点",
    url: "https://api.anthropic.com/v1/messages",
    method: "POST",
  },
];

const GEO_BLOCK_PATTERNS = [
  /unsupported_country/i,
  /user location is not supported/i,
  /not available in your country/i,
  /region.*not.*supported/i,
  /country.*not.*supported/i,
  /access denied/i,
  /request_not_allowed/i,
];

export function classifyProbeResponse(probeId, status, bodySnippet = "", locationHeader = "") {
  const combined = `${bodySnippet} ${locationHeader}`;

  if (GEO_BLOCK_PATTERNS.some((re) => re.test(combined))) {
    return {
      level: "fail",
      verdict: "地区受限 / 拦截",
      detail: `HTTP ${status}（响应包含地区不支持特征）`,
    };
  }

  // API endpoints without auth key are expected to return 401/400/403(invalid key) when reachable!
  if (probeId.endsWith("-api")) {
    if (status === 401 || status === 400 || status === 405) {
      return {
        level: "pass",
        verdict: "API 畅通可达",
        detail: `HTTP ${status}（未带 Key 的正常鉴权拦截，说明网络直达）`,
      };
    }
    if (status === 403) {
      if (/api key|unregistered callers|permission|x-api-key|missing/i.test(bodySnippet)) {
        return {
          level: "pass",
          verdict: "API 畅通可达",
          detail: "HTTP 403（缺少 API Key，未被地区屏蔽）",
        };
      }
      return {
        level: "fail",
        verdict: "可能受地区/WAF 拦截",
        detail: "HTTP 403（请确认出口地区与 IP 纯净度）",
      };
    }
    if (status >= 200 && status < 300) {
      return { level: "pass", verdict: "API 畅通可达", detail: `HTTP ${status}` };
    }
  }

  // Web endpoints
  if (status >= 200 && status < 400) {
    if (/unavailable|unsupported|not-available/i.test(locationHeader)) {
      return {
        level: "fail",
        verdict: "跳转至地区不可用页",
        detail: `HTTP ${status} -> ${locationHeader.slice(0, 60)}`,
      };
    }
    return { level: "pass", verdict: "可正常访问", detail: `HTTP ${status}` };
  }

  if (status === 403) {
    if (/cf-mitigated|just a moment|cloudflare/i.test(bodySnippet)) {
      return {
        level: "warn",
        verdict: "触发 Cloudflare 盾",
        detail: "HTTP 403（IP 权重偏低或机房 IP，浏览器需过盾）",
      };
    }
    return {
      level: "fail",
      verdict: "被拒 (HTTP 403)",
      detail: "IP 或地区可能受限",
    };
  }

  return {
    level: "warn",
    verdict: `异常状态 (${status})`,
    detail: `HTTP ${status}`,
  };
}

export async function runSingleProbe(probe, optsOrFetch = {}, timeoutMs = 8000) {
  const opts = typeof optsOrFetch === "function" ? { fetchImpl: optsOrFetch } : optsOrFetch;
  const start = performance.now();

  try {
    let status = 0;
    let location = "";
    let snippet = "";

    const reqHeaders = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      Accept: probe.id.endsWith("-api") ? "application/json" : "text/html",
    };

    if (opts.fetchImpl) {
      const res = await opts.fetchImpl(probe.url, {
        method: probe.method,
        redirect: "manual",
        headers: reqHeaders,
        body: probe.method === "POST" ? "{}" : undefined,
      });
      status = res.status;
      location = res.headers.get("location") || "";
      try {
        snippet = (await res.text()).slice(0, 800);
      } catch {}
    } else {
      const res = await requestURL(probe.url, {
        proxyUrl: opts.proxyUrl,
        method: probe.method,
        headers: reqHeaders,
        body: probe.method === "POST" ? "{}" : null,
        timeoutMs,
      });
      status = res.status;
      location = String(res.headers.location || "");
      snippet = (res.text || "").slice(0, 800);
    }

    const latencyMs = Math.max(1, Math.round(performance.now() - start));
    const classified = classifyProbeResponse(probe.id, status, snippet, location);
    return {
      ...probe,
      status,
      latencyMs,
      ...classified,
    };
  } catch (err) {
    const latencyMs = Math.max(1, Math.round(performance.now() - start));
    const isTimeout = err?.name === "AbortError";
    return {
      ...probe,
      status: 0,
      latencyMs,
      level: "fail",
      verdict: isTimeout ? "连接超时" : "无法连接",
      detail: isTimeout ? `超过 ${timeoutMs}ms 无响应` : String(err?.cause?.code || err?.message || "网络错误"),
    };
  }
}

export async function runAllProbes(optsOrFetch = {}) {
  return Promise.all(PLATFORM_PROBES.map((probe) => runSingleProbe(probe, optsOrFetch)));
}
