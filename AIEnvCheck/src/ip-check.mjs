// 出口 IP 归属地、三大 AI 平台地区支持度及 ASN 机房/家宽风险研判（零外部依赖）

export const RESTRICTED_COUNTRIES = new Set([
  "CN", "HK", "MO", "RU", "BY", "KP", "IR", "SY", "CU", "VE",
]);

export const TIER1_RECOMMENDED = new Set([
  "US", "JP", "SG", "GB", "CA", "DE", "AU", "KR", "NL", "FR",
]);

const DATACENTER_KEYWORDS = [
  "amazon", "aws", "google cloud", "google llc", "microsoft", "azure",
  "digitalocean", "vultr", "linode", "akamai", "hetzner", "ovh",
  "oracle", "alibaba", "aliyun", "tencent", "cloudflare", "choopa",
  "datacenter", "data center", "hosting", "server", "vps", "cloud",
  "contabo", "leaseweb", "m247", "zenlayer", "bandwagon", "it7",
];

export function evaluateRegionSupport(countryCode) {
  const code = String(countryCode || "").trim().toUpperCase();
  if (!code || code === "XX") {
    return {
      level: "warn",
      label: "地区未知",
      google: "unknown",
      codex: "unknown",
      claude: "unknown",
      advice: "未能识别出口国家代码，建议检查代理分流规则。",
    };
  }

  if (RESTRICTED_COUNTRIES.has(code)) {
    return {
      level: "fail",
      label: `受限地区 (${code})`,
      google: "blocked",
      codex: "blocked",
      claude: "blocked",
      advice: `当前出口位于 ${code}，属于 Google AI / OpenAI Codex / Claude 限制区，极易触发 403 或账号风控，请切换至美/日/新等支持节点。`,
    };
  }

  if (TIER1_RECOMMENDED.has(code)) {
    return {
      level: "pass",
      label: `推荐支持区 (${code})`,
      google: "supported",
      codex: "supported",
      claude: "supported",
      advice: `当前出口位于 ${code}，三大 AI 平台均官方支持。`,
    };
  }

  return {
    level: "warn",
    label: `一般支持区 (${code})`,
    google: "supported",
    codex: "supported",
    claude: "check",
    advice: `出口位于 ${code}，多数服务可用；如遇 Claude 提示地区限制，建议切至 US / JP / SG 节点。`,
  };
}

export function evaluateIPType(orgOrIsp, isHostingFlag = false) {
  const text = String(orgOrIsp || "").trim();
  const lower = text.toLowerCase();
  const matchedKeyword = DATACENTER_KEYWORDS.find((kw) => lower.includes(kw));

  if (isHostingFlag || matchedKeyword) {
    return {
      kind: "datacenter",
      level: "warn",
      label: "机房 / 云服务器 IP",
      reason: matchedKeyword ? `ASN/ISP 含机房特征「${matchedKeyword}」` : "被标记为 Hosting/IDC 网段",
      advice: "API 调用通常不受影响；但 Claude / Codex 网页注册与防封号场景建议优先使用住宅/原生家宽 IP。",
    };
  }

  if (!text) {
    return {
      kind: "unknown",
      level: "warn",
      label: "类型未知",
      reason: "未返回 ISP/ASN 组织信息",
      advice: "可结合下方三大平台实测结果判断是否纯净。",
    };
  }

  return {
    kind: "residential",
    level: "pass",
    label: "常规 / 住宅倾向 ISP",
    reason: `运营商：${text}`,
    advice: "IP 归属常规电信运营商，账号风控风险相对较低。",
  };
}

async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: "application/json", "User-Agent": "AIEnvCheck/0.1" },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCloudflareTrace(fetchImpl, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl("https://www.cloudflare.com/cdn-cgi/trace", { signal: controller.signal });
    const text = await res.text();
    const kv = {};
    for (const line of text.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) kv[line.slice(0, idx)] = line.slice(idx + 1);
    }
    if (!kv.ip) throw new Error("No IP in trace");
    return {
      ip: kv.ip,
      countryCode: kv.loc || "",
      country: kv.loc || "",
      city: "",
      org: "",
      asn: "",
      isHosting: false,
      source: "cloudflare-trace",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkExitIP(fetchImpl = globalThis.fetch) {
  let info = null;
  const errors = [];

  // Source 1: ipwho.is (HTTPS, free, includes ASN/ISP & country code)
  try {
    const data = await fetchJsonWithTimeout("https://ipwho.is/", fetchImpl, 6000);
    if (data && data.success !== false && data.ip) {
      info = {
        ip: data.ip,
        countryCode: data.country_code || "",
        country: data.country || "",
        city: data.city || "",
        org: data.connection?.org || data.connection?.isp || "",
        asn: data.connection?.asn ? `AS${data.connection.asn}` : "",
        isHosting: data.type === "hosting",
        source: "ipwho.is",
      };
    }
  } catch (err) {
    errors.push(`ipwho.is: ${err?.message || err}`);
  }

  // Source 2: ip-api.com fallback
  if (!info) {
    try {
      const data = await fetchJsonWithTimeout(
        "http://ip-api.com/json/?fields=status,country,countryCode,city,isp,org,as,hosting,query",
        fetchImpl,
        6000
      );
      if (data && data.status === "success" && data.query) {
        info = {
          ip: data.query,
          countryCode: data.countryCode || "",
          country: data.country || "",
          city: data.city || "",
          org: data.org || data.isp || "",
          asn: data.as || "",
          isHosting: Boolean(data.hosting),
          source: "ip-api.com",
        };
      }
    } catch (err) {
      errors.push(`ip-api.com: ${err?.message || err}`);
    }
  }

  // Source 3: Cloudflare trace fallback
  if (!info) {
    try {
      info = await fetchCloudflareTrace(fetchImpl, 5000);
    } catch (err) {
      errors.push(`cloudflare-trace: ${err?.message || err}`);
    }
  }

  if (!info) {
    return {
      ok: false,
      error: `无法获取公网出口 IP（${errors.join("; ")}）`,
      region: evaluateRegionSupport(""),
      ipType: evaluateIPType(""),
    };
  }

  return {
    ok: true,
    ...info,
    region: evaluateRegionSupport(info.countryCode),
    ipType: evaluateIPType(info.org, info.isHosting),
  };
}
