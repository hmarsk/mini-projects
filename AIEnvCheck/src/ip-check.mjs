// 出口 IPv4 / IPv6 双栈检测、三大 AI 平台地区支持度及深度 IP 纯净度/欺诈风险评分（零外部依赖）
import { requestURL } from "./proxy-fetch.mjs";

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
      advice: "未能识别出口国家代码，建议检查代理分流规则。",
    };
  }
  if (RESTRICTED_COUNTRIES.has(code)) {
    return {
      level: "fail",
      label: `受限地区 (${code})`,
      advice: `当前出口位于 ${code}，属于 Google AI / OpenAI Codex / Claude 限制区，极易触发 403 或账号风控，请切换至美/日/新等支持节点。`,
    };
  }
  if (TIER1_RECOMMENDED.has(code)) {
    return {
      level: "pass",
      label: `推荐支持区 (${code})`,
      advice: `当前出口位于 ${code}，三大 AI 平台均官方支持。`,
    };
  }
  return {
    level: "warn",
    label: `一般支持区 (${code})`,
    advice: `出口位于 ${code}，多数服务可用；如遇 Claude 提示地区限制，建议切至 US / JP / SG 节点。`,
  };
}

export function evaluateIPType(orgOrIsp, flags = {}) {
  const text = String(orgOrIsp || "").trim();
  const lower = text.toLowerCase();
  const matchedKeyword = DATACENTER_KEYWORDS.find((kw) => lower.includes(kw));

  const isHosting = Boolean(flags.isHosting || flags.isDatacenter || matchedKeyword);
  const isVpn = Boolean(flags.isVpn);
  const isProxy = Boolean(flags.isProxy);
  const isTor = Boolean(flags.isTor);
  const isAbuser = Boolean(flags.isAbuser);

  let purityScore = 96;
  const riskTags = [];

  if (isTor) {
    purityScore -= 55;
    riskTags.push("Tor 出口");
  }
  if (isAbuser) {
    purityScore -= 30;
    riskTags.push("高滥用记录 (Abuser)");
  }
  if (isVpn) {
    purityScore -= 20;
    riskTags.push("已知 VPN 网段");
  }
  if (isProxy) {
    purityScore -= 20;
    riskTags.push("已知代理网段");
  }
  if (isHosting) {
    purityScore -= 22;
    riskTags.push(matchedKeyword ? `机房/云商 (${matchedKeyword})` : "机房 Hosting 网段");
  }

  purityScore = Math.max(5, Math.min(100, purityScore));

  if (purityScore < 50 || isTor || isAbuser) {
    return {
      kind: "high-risk",
      level: "fail",
      purityScore,
      riskTags,
      label: `高风控 IP (纯净度 ${purityScore})`,
      reason: riskTags.join(" · ") || "高风险网段",
      advice: "该 IP 被标记为高风险/滥用或 Tor 节点，极易触发 Claude/OpenAI 封号或无限验证，强烈建议更换住宅/原生节点。",
    };
  }

  if (isHosting || isVpn || isProxy) {
    return {
      kind: "datacenter",
      level: "warn",
      purityScore,
      riskTags,
      label: `机房 / 代理 IP (纯净度 ${purityScore})`,
      reason: riskTags.join(" · "),
      advice: "API 调用通常无碍；但 Claude / Codex 账号注册与长期养号建议优先使用住宅/原生家宽 IP。",
    };
  }

  if (!text) {
    return {
      kind: "unknown",
      level: "warn",
      purityScore: 70,
      riskTags: [],
      label: "类型未知",
      reason: "未返回 ISP/ASN 组织信息",
      advice: "可结合下方三大平台实测结果判断是否纯净。",
    };
  }

  return {
    kind: "residential",
    level: "pass",
    purityScore,
    riskTags: ["家宽/常规 ISP"],
    label: `住宅 / 常规 ISP (纯净度 ${purityScore})`,
    reason: `运营商：${text}`,
    advice: "IP 归属常规电信运营商且未命中代理/滥用库，账号风控极低。",
  };
}

export function evaluateDualStackLeak(ipv4, ipv6) {
  if (!ipv4?.ok && !ipv6?.ok) {
    return { level: "fail", leaked: false, label: "双栈均不可达", detail: "无法探测 IPv4 与 IPv6 出口" };
  }
  if (ipv4?.ok && !ipv6?.ok) {
    return {
      level: "pass",
      leaked: false,
      label: "纯 IPv4 出口（无 IPv6 泄露）",
      detail: `当前仅通过 IPv4 (${ipv4.countryCode || "?"}) 出口，不存在 IPv6 偷跑直连风险。`,
    };
  }
  if (!ipv4?.ok && ipv6?.ok) {
    return {
      level: ipv6.region.level === "fail" ? "fail" : "pass",
      leaked: false,
      label: `纯 IPv6 出口 (${ipv6.countryCode || "?"})`,
      detail: `当前通过 IPv6 出口 (${ipv6.ip})。`,
    };
  }

  const c4 = (ipv4.countryCode || "").toUpperCase();
  const c6 = (ipv6.countryCode || "").toUpperCase();
  if (c4 && c6 && c4 !== c6) {
    const v6Restricted = RESTRICTED_COUNTRIES.has(c6);
    return {
      level: v6Restricted ? "fail" : "warn",
      leaked: true,
      label: v6Restricted ? `严重：IPv6 泄露至受限区 (${c6})！` : `IPv4 (${c4}) 与 IPv6 (${c6}) 出口不一致`,
      detail: `IPv4 出口为 ${c4} (${ipv4.ip})，但 IPv6 出口为 ${c6} (${ipv6.ip})。双栈不一致极易触发账号风控，建议在代理软件中接管或关闭 IPv6。`,
    };
  }

  return {
    level: "pass",
    leaked: false,
    label: `双栈出口一致 (${c4 || c6})`,
    detail: `IPv4 与 IPv6 均出口于 ${c4 || c6}，无分流泄露。`,
  };
}

async function fetchJson(url, opts = {}) {
  if (opts.fetchImpl) {
    const res = await opts.fetchImpl(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  }
  const res = await requestURL(url, {
    proxyUrl: opts.proxyUrl,
    family: opts.family || 0,
    timeoutMs: opts.timeoutMs || 6000,
    headers: { Accept: "application/json", "User-Agent": "AIEnvCheck/0.2" },
  });
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(res.text);
}

export async function lookupIPDetails(ip, opts = {}) {
  const q = ip ? `?q=${encodeURIComponent(ip)}` : "";
  // Source 1: ipapi.is (richest free threat/purity intelligence: vpn/proxy/datacenter/abuser/tor/timezone)
  try {
    const d = await fetchJson(`https://api.ipapi.is/${q}`, opts);
    if (d && d.ip && d.location?.country_code) {
      const org = d.company?.name || d.asn?.org || "";
      const flags = {
        isDatacenter: Boolean(d.is_datacenter || d.company?.type === "hosting" || d.asn?.type === "hosting"),
        isVpn: Boolean(d.is_vpn),
        isProxy: Boolean(d.is_proxy),
        isTor: Boolean(d.is_tor),
        isAbuser: Boolean(d.is_abuser),
      };
      return {
        ok: true,
        ip: d.ip,
        countryCode: d.location.country_code,
        country: d.location?.country || "",
        city: d.location?.city || "",
        timezone: d.location?.timezone || "",
        org,
        asn: d.asn?.asn ? `AS${d.asn.asn}` : "",
        flags,
        source: "ipapi.is",
        region: evaluateRegionSupport(d.location.country_code),
        ipType: evaluateIPType(org, flags),
      };
    }
  } catch {}

  // Source 2: ipwho.is fallback
  try {
    const pathIp = ip ? encodeURIComponent(ip) : "";
    const d = await fetchJson(`https://ipwho.is/${pathIp}`, opts);
    if (d && d.success !== false && d.ip) {
      const org = d.connection?.org || d.connection?.isp || "";
      const flags = { isHosting: d.type === "hosting" };
      return {
        ok: true,
        ip: d.ip,
        countryCode: d.country_code || "",
        country: d.country || "",
        city: d.city || "",
        timezone: d.timezone?.id || "",
        org,
        asn: d.connection?.asn ? `AS${d.connection.asn}` : "",
        flags,
        source: "ipwho.is",
        region: evaluateRegionSupport(d.country_code),
        ipType: evaluateIPType(org, flags),
      };
    }
  } catch {}

  // Source 3: ip-api.com fallback
  try {
    const pathIp = ip ? encodeURIComponent(ip) : "";
    const d = await fetchJson(
      `http://ip-api.com/json/${pathIp}?fields=status,country,countryCode,city,timezone,isp,org,as,hosting,proxy,query`,
      opts
    );
    if (d && d.status === "success" && d.query) {
      const org = d.org || d.isp || "";
      const flags = { isHosting: Boolean(d.hosting), isProxy: Boolean(d.proxy) };
      return {
        ok: true,
        ip: d.query,
        countryCode: d.countryCode || "",
        country: d.country || "",
        city: d.city || "",
        timezone: d.timezone || "",
        org,
        asn: d.as || "",
        flags,
        source: "ip-api.com",
        region: evaluateRegionSupport(d.countryCode),
        ipType: evaluateIPType(org, flags),
      };
    }
  } catch {}

  return {
    ok: false,
    ip: ip || "",
    error: "无法查询该 IP 归属与纯净度详情",
    region: evaluateRegionSupport(""),
    ipType: evaluateIPType(""),
  };
}

async function detectRawIP(version, opts = {}) {
  const url = version === 4 ? "https://api4.ipify.org?format=json" : "https://api6.ipify.org?format=json";
  try {
    const d = await fetchJson(url, { ...opts, family: version, timeoutMs: 4500 });
    return d?.ip || "";
  } catch {
    return "";
  }
}

export async function checkExitIP(optsOrFetch = {}) {
  const opts = typeof optsOrFetch === "function" ? { fetchImpl: optsOrFetch } : optsOrFetch;

  // For mocked unit tests with custom fetchImpl, do direct lookup
  if (opts.fetchImpl) {
    const primary = await lookupIPDetails("", opts);
    return {
      ...primary,
      dualStack: { ipv4: primary.ok ? primary : null, ipv6: null, assessment: evaluateDualStackLeak(primary, null) },
    };
  }

  // Real dual-stack probe (IPv4 + IPv6 in parallel)
  const [rawV4, rawV6] = await Promise.all([detectRawIP(4, opts), detectRawIP(6, opts)]);

  const [v4Info, v6Info] = await Promise.all([
    rawV4 ? lookupIPDetails(rawV4, opts) : Promise.resolve({ ok: false, error: "无 IPv4 出口" }),
    rawV6 && rawV6 !== rawV4 ? lookupIPDetails(rawV6, opts) : Promise.resolve({ ok: false, error: "无独立 IPv6 出口" }),
  ]);

  let primary = v4Info.ok ? v4Info : v6Info.ok ? v6Info : await lookupIPDetails("", opts);
  const assessment = evaluateDualStackLeak(v4Info.ok ? v4Info : null, v6Info.ok ? v6Info : null);

  return {
    ...primary,
    dualStack: {
      ipv4: v4Info.ok ? { ip: v4Info.ip, countryCode: v4Info.countryCode, country: v4Info.country, org: v4Info.org } : null,
      ipv6: v6Info.ok ? { ip: v6Info.ip, countryCode: v6Info.countryCode, country: v6Info.country, org: v6Info.org } : null,
      assessment,
    },
  };
}
