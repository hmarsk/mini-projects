// 三大平台 API Key 真实探活与可用模型列表检测（密钥仅在内存临时使用，绝不落盘）
import { requestURL } from "./proxy-fetch.mjs";

function trimBase(raw, fallback) {
  const s = String(raw || "").trim() || fallback;
  return s.replace(/\/+$/, "");
}

export async function probeAPIKey({ provider, apiKey, baseUrl = "", proxyUrl = "" }) {
  const key = String(apiKey || "").trim();
  if (!key) {
    return { ok: false, level: "fail", verdict: "未提供 API Key", models: [], latencyMs: 0 };
  }

  const start = performance.now();
  try {
    let url = "";
    let headers = { Accept: "application/json" };

    if (provider === "google") {
      const base = trimBase(baseUrl, "https://generativelanguage.googleapis.com");
      url = `${base}/v1beta/models?key=${encodeURIComponent(key)}`;
    } else if (provider === "openai") {
      const base = trimBase(baseUrl, "https://api.openai.com");
      url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
      headers.Authorization = `Bearer ${key}`;
    } else if (provider === "claude") {
      const base = trimBase(baseUrl, "https://api.anthropic.com");
      url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
      headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
    } else {
      return { ok: false, level: "fail", verdict: "不支持的平台类型", models: [], latencyMs: 0 };
    }

    const res = await requestURL(url, { proxyUrl, method: "GET", headers, timeoutMs: 10_000 });
    const latencyMs = Math.max(1, Math.round(performance.now() - start));

    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch {}

    if (res.status >= 200 && res.status < 300) {
      let modelIds = [];
      if (provider === "google" && Array.isArray(json?.models)) {
        modelIds = json.models.map((m) => String(m.name || "").replace(/^models\//, ""));
      } else if (Array.isArray(json?.data)) {
        modelIds = json.data.map((m) => String(m.id || ""));
      }
      const highlights = modelIds
        .filter((id) => /gemini-2|gemini-3|gpt-5|gpt-4o|codex|o3|o4|claude-4|claude-sonnet|claude-opus/i.test(id))
        .slice(0, 8);
      return {
        ok: true,
        level: "pass",
        status: res.status,
        latencyMs,
        verdict: `Key 有效 · 共 ${modelIds.length} 个可用模型`,
        models: highlights.length > 0 ? highlights : modelIds.slice(0, 8),
        totalModels: modelIds.length,
      };
    }

    const errMsg = json?.error?.message || json?.message || `HTTP ${res.status}`;
    return {
      ok: false,
      level: "fail",
      status: res.status,
      latencyMs,
      verdict: res.status === 401 ? "Key 无效或已失效 (401)" : `鉴权/请求失败 (HTTP ${res.status})`,
      detail: String(errMsg).slice(0, 120),
      models: [],
    };
  } catch (err) {
    const latencyMs = Math.max(1, Math.round(performance.now() - start));
    return {
      ok: false,
      level: "fail",
      status: 0,
      latencyMs,
      verdict: "请求失败",
      detail: String(err?.message || err),
      models: [],
    };
  }
}
