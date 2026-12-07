import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyProbeResponse } from "../src/endpoints.mjs";
import { checkExitIP, evaluateDualStackLeak, evaluateIPType, evaluateRegionSupport } from "../src/ip-check.mjs";
import { classifyResolvedIP, inspectEnvKeys, maskSecret } from "../src/local-env.mjs";
import { normalizeProxyUrl } from "../src/proxy-fetch.mjs";
import { computeSummary, evaluatePlatformVerdicts } from "../src/runner.mjs";

describe("IP region, dual-stack & purity evaluation", () => {
  it("classifies restricted vs supported countries accurately", () => {
    assert.equal(evaluateRegionSupport("CN").level, "fail");
    assert.equal(evaluateRegionSupport("HK").level, "fail");
    assert.equal(evaluateRegionSupport("US").level, "pass");
    assert.equal(evaluateRegionSupport("JP").level, "pass");
    assert.equal(evaluateRegionSupport("BR").level, "warn");
  });

  it("scores datacenter, VPN/Abuser high-risk, and residential ISPs accurately", () => {
    assert.equal(evaluateIPType("DigitalOcean, LLC").kind, "datacenter");
    assert.equal(evaluateIPType("Comcast Cable Communications").kind, "residential");
    assert.equal(evaluateIPType("Some ISP", { isHosting: true }).kind, "datacenter");

    const highRisk = evaluateIPType("Bad Host", { isAbuser: true, isVpn: true, isDatacenter: true });
    assert.equal(highRisk.level, "fail");
    assert.ok(highRisk.purityScore < 50);
  });

  it("detects IPv6 leak back to restricted country", () => {
    const leak = evaluateDualStackLeak(
      { ok: true, ip: "1.2.3.4", countryCode: "US", region: evaluateRegionSupport("US") },
      { ok: true, ip: "240e::1", countryCode: "CN", region: evaluateRegionSupport("CN") }
    );
    assert.equal(leak.leaked, true);
    assert.equal(leak.level, "fail");

    const clean = evaluateDualStackLeak(
      { ok: true, ip: "1.2.3.4", countryCode: "JP", region: evaluateRegionSupport("JP") },
      null
    );
    assert.equal(clean.leaked, false);
    assert.equal(clean.level, "pass");
  });

  it("falls back to secondary IP source when primary fails", async () => {
    const mockFetch = async (url) => {
      if (url.includes("ipapi.is") || url.includes("ipwho.is")) throw new Error("timeout");
      if (url.includes("ip-api.com")) {
        return {
          ok: true,
          json: async () => ({
            status: "success",
            query: "203.0.113.10",
            country: "Japan",
            countryCode: "JP",
            city: "Tokyo",
            timezone: "Asia/Tokyo",
            org: "NTT Communications",
            as: "AS2914",
            hosting: false,
            proxy: false,
          }),
        };
      }
      throw new Error("unexpected url");
    };

    const res = await checkExitIP(mockFetch);
    assert.equal(res.ok, true);
    assert.equal(res.ip, "203.0.113.10");
    assert.equal(res.region.level, "pass");
    assert.equal(res.ipType.kind, "residential");
  });
});

describe("AI platform probe & proxy helpers", () => {
  it("normalizes proxy URLs cleanly", () => {
    assert.equal(normalizeProxyUrl("127.0.0.1:10808"), "http://127.0.0.1:10808");
    assert.equal(normalizeProxyUrl("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
    assert.equal(normalizeProxyUrl(""), "");
  });

  it("treats unauthenticated 401/403 missing-key responses as reachable APIs", () => {
    assert.equal(classifyProbeResponse("codex-api", 401, '{"error":{"code":"invalid_api_key"}}').level, "pass");
    assert.equal(classifyProbeResponse("claude-api", 401, '{"error":{"type":"authentication_error"}}').level, "pass");
    assert.equal(
      classifyProbeResponse("google-api", 403, '{"error":{"message":"Method doesn\'t allow unregistered callers"}}').level,
      "pass"
    );
  });

  it("flags geo-blocked responses as fail", () => {
    assert.equal(
      classifyProbeResponse("codex-api", 403, '{"error":{"code":"unsupported_country_region_territory"}}').level,
      "fail"
    );
    assert.equal(
      classifyProbeResponse("google-api", 400, '{"error":{"message":"User location is not supported for the API use."}}').level,
      "fail"
    );
  });
});

describe("secret masking & summary scoring", () => {
  it("masks API keys without leaking plaintext", () => {
    assert.equal(maskSecret("sk-ant-api03-1234567890abcdef"), "sk-ant...cdef");
    assert.equal(maskSecret("short"), "****");

    const keys = inspectEnvKeys({ OPENAI_API_KEY: "sk-proj-9999999999zzzz" });
    const openai = keys.find((k) => k.envName === "OPENAI_API_KEY");
    assert.equal(openai.configured, true);
    assert.equal(openai.displayValue, "sk-pro...zzzz");
  });

  it("computes health score and actionable proxy advice", () => {
    const summary = computeSummary({
      ip: {
        ok: true,
        region: evaluateRegionSupport("US"),
        ipType: evaluateIPType("Comcast"),
      },
      probes: [{ level: "pass" }, { level: "pass" }, { level: "warn" }],
      local: {
        proxy: {
          system: { enabled: true, server: "127.0.0.1:7890" },
          mismatchWarning: true,
        },
      },
    });
    assert.equal(summary.score, 96);
    assert.ok(summary.advice.some((a) => a.includes("127.0.0.1:7890")));
  });

  it("classifies Fake-IP vs hijacked DNS and computes 4-platform verdicts", () => {
    assert.equal(classifyResolvedIP("198.18.0.42").mode, "fake-ip");
    assert.equal(classifyResolvedIP("127.0.0.1").mode, "hijacked");
    assert.equal(classifyResolvedIP("142.250.190.78").mode, "real-ip");

    const verdicts = evaluatePlatformVerdicts(
      { ok: true, region: evaluateRegionSupport("US"), ipType: evaluateIPType("DigitalOcean") },
      [
        { id: "google-web", level: "pass", status: 200, latencyMs: 120 },
        { id: "antigravity-web", level: "pass", status: 200, latencyMs: 140 },
        { id: "codex-web", level: "pass", status: 200, latencyMs: 150 },
        { id: "claude-web", level: "warn", status: 403, verdict: "触发 Cloudflare 盾", latencyMs: 200 },
        { id: "claude-api", level: "pass", status: 401, latencyMs: 110 },
      ]
    );
    assert.equal(verdicts.length, 4);
    assert.equal(verdicts.find((v) => v.key === "google").level, "pass");
    assert.equal(verdicts.find((v) => v.key === "claude").level, "warn");
    assert.equal(verdicts.find((v) => v.key === "codex").level, "warn"); // strict datacenter warn
  });
});
