// Google AI (Gemini)、OpenAI Codex、Anthropic Claude 服务端可达性与地区封锁实测
import https from "node:https";

export const PLATFORM_PROBES = [
  {
    id: "google-web",
    platform: "Google AI (Gemini)",
    kind: "网页入口",
    url: "https://gemini.google.com/",
    method: "GET",
  },
  {
    id: "google-api",
    platform: "Google AI (Gemini)",
    kind: "API 端点",
    url: "https://generativelanguage.googleapis.com/v1beta/models",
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
    id: "codex-api",
    platform: "OpenAI / Codex",
    kind: "API 端点",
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
    id: "claude-api",
    platform: "Anthropic Claude",
    kind: "API 端点",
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

function httpsFallbackProbe(probe, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      probe.url,
      {
        method: probe.method,
        timeout: timeoutMs,
        maxHeaderSize: 65536,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
          Accept: probe.id.endsWith("-api") ? "application/json" : "text/html",
        },
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on("data", (chunk) => {
          if (bytes < 1024) {
            chunks.push(chunk);
            bytes += chunk.length;
          }
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode || 0,
            location: String(res.headers.location || ""),
            snippet: Buffer.concat(chunks).toString("utf8").slice(0, 800),
          });
        });
      }
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("Timeout"), { name: "AbortError" })));
    req.on("error", reject);
    if (probe.method === "POST") req.write("{}");
    req.end();
  });
}

export async function runSingleProbe(probe, fetchImpl = globalThis.fetch, timeoutMs = 8000) {
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let status = 0;
    let location = "";
    let snippet = "";

    try {
      const res = await fetchImpl(probe.url, {
        method: probe.method,
        redirect: "manual",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
          Accept: probe.id.endsWith("-api") ? "application/json" : "text/html",
        },
        body: probe.method === "POST" ? "{}" : undefined,
        signal: controller.signal,
      });
      status = res.status;
      location = res.headers.get("location") || "";
      try {
        snippet = (await res.text()).slice(0, 800);
      } catch {}
    } catch (err) {
      if (err?.cause?.code === "UND_ERR_HEADERS_OVERFLOW" && fetchImpl === globalThis.fetch) {
        const fb = await httpsFallbackProbe(probe, timeoutMs);
        status = fb.status;
        location = fb.location;
        snippet = fb.snippet;
      } else {
        throw err;
      }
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
  } finally {
    clearTimeout(timer);
  }
}

export async function runAllProbes(fetchImpl = globalThis.fetch) {
  return Promise.all(PLATFORM_PROBES.map((probe) => runSingleProbe(probe, fetchImpl)));
}
