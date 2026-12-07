import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyProbeResponse } from "../src/endpoints.mjs";
import { checkExitIP, evaluateIPType, evaluateRegionSupport } from "../src/ip-check.mjs";
import { inspectEnvKeys, maskSecret } from "../src/local-env.mjs";
import { computeSummary } from "../src/runner.mjs";

describe("IP region & purity evaluation", () => {
  it("classifies restricted vs supported countries accurately", () => {
    assert.equal(evaluateRegionSupport("CN").level, "fail");
    assert.equal(evaluateRegionSupport("HK").level, "fail");
    assert.equal(evaluateRegionSupport("US").level, "pass");
    assert.equal(evaluateRegionSupport("JP").level, "pass");
    assert.equal(evaluateRegionSupport("BR").level, "warn");
  });

  it("detects datacenter vs residential ISPs", () => {
    assert.equal(evaluateIPType("DigitalOcean, LLC").kind, "datacenter");
    assert.equal(evaluateIPType("Amazon.com, Inc.").kind, "datacenter");
    assert.equal(evaluateIPType("Comcast Cable Communications").kind, "residential");
    assert.equal(evaluateIPType("Some ISP", true).kind, "datacenter");
  });

  it("falls back to secondary IP source when primary fails", async () => {
    const mockFetch = async (url) => {
      if (url.includes("ipwho.is")) throw new Error("timeout");
      if (url.includes("ip-api.com")) {
        return {
          ok: true,
          json: async () => ({
            status: "success",
            query: "203.0.113.10",
            country: "Japan",
            countryCode: "JP",
            city: "Tokyo",
            org: "NTT Communications",
            as: "AS2914",
            hosting: false,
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

describe("AI platform probe classification", () => {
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
    assert.equal(
      classifyProbeResponse("claude-web", 403, "Just a moment... Cloudflare").level,
      "warn"
    );
  });
});

describe("secret masking & summary scoring", () => {
  it("masks API keys without leaking plaintext", () => {
    assert.equal(maskSecret("sk-ant-api03-1234567890abcdef"), "sk-ant...cdef");
    assert.equal(maskSecret("short"), "****");

    const keys = inspectEnvKeys({ OPENAI_API_KEY: "sk-proj-9999999999zzzz", ANTHROPIC_BASE_URL: "https://api.anthropic.com" });
    const openai = keys.find((k) => k.envName === "OPENAI_API_KEY");
    assert.equal(openai.configured, true);
    assert.equal(openai.displayValue, "sk-pro...zzzz");
    assert.ok(!openai.displayValue.includes("9999999999"));
  });

  it("computes health score and actionable proxy advice", () => {
    const summary = computeSummary({
      ip: {
        ok: true,
        region: evaluateRegionSupport("US"),
        ipType: evaluateIPType("Comcast"),
      },
      probes: [
        { level: "pass" },
        { level: "pass" },
        { level: "warn" },
      ],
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
});
