import { describe, it } from "node:test";
import assert from "node:assert/strict";

import worker from "../src/worker.mjs";
import {
  computeSample,
  selectBestOffset,
  formatClock,
  formatCountdown,
  TimeSyncClient,
} from "../public/lib/time-sync.mjs";

describe("computeSample", () => {
  it("computes NTP-style RTT and clock offset accurately", () => {
    const sample = computeSample(1_000, 1_260, 1_020);
    assert.deepEqual(sample, { rttMs: 20, offsetMs: 250 });
  });

  it("handles negative server clock offset (client ahead of server)", () => {
    const sample = computeSample(5_000, 4_865, 5_030);
    assert.deepEqual(sample, { rttMs: 30, offsetMs: -150 });
  });

  it("clamps negative RTT to 0 if t3 < t0", () => {
    const sample = computeSample(2_000, 2_100, 1_990);
    assert.deepEqual(sample, { rttMs: 0, offsetMs: 110 });
  });
});

describe("selectBestOffset", () => {
  it("returns default zero offset and null RTT when samples are empty", () => {
    assert.deepEqual(selectBestOffset([]), { offsetMs: 0, rttMs: null });
    assert.deepEqual(selectBestOffset(null), { offsetMs: 0, rttMs: null });
  });

  it("returns the single sample directly when only one exists", () => {
    assert.deepEqual(selectBestOffset([{ rttMs: 18, offsetMs: -42 }]), {
      offsetMs: -42,
      rttMs: 18,
    });
  });

  it("averages the 2 lowest-RTT samples and discards high-latency spikes without mutating input", () => {
    const input = [
      { rttMs: 240, offsetMs: 600 },
      { rttMs: 16, offsetMs: -104 },
      { rttMs: 52, offsetMs: -80 },
      { rttMs: 12, offsetMs: -100 },
    ];
    const snapshot = structuredClone(input);

    const best = selectBestOffset(input);
    assert.deepEqual(best, { offsetMs: -102, rttMs: 14 });
    assert.deepEqual(input, snapshot);
  });
});

describe("formatClock", () => {
  it("formats local time as zero-padded 24-hour HH:MM:SS.mmm", () => {
    const morning = new Date(2026, 11, 3, 8, 5, 9, 7).getTime();
    assert.equal(formatClock(morning), "08:05:09.007");

    const midnight = new Date(2026, 11, 3, 0, 0, 0, 0).getTime();
    assert.equal(formatClock(midnight), "00:00:00.000");

    const endOfDay = new Date(2026, 11, 3, 23, 59, 59, 999).getTime();
    assert.equal(formatClock(endOfDay), "23:59:59.999");
  });
});

describe("formatCountdown", () => {
  it("marks zero or negative remaining time as expired with all-zero strings", () => {
    const expected = {
      hours: "00",
      minutes: "00",
      seconds: "00",
      millis: "000",
      totalMs: 0,
      expired: true,
    };
    assert.deepEqual(formatCountdown(0), expected);
    assert.deepEqual(formatCountdown(-1), expected);
    assert.deepEqual(formatCountdown(-9_999), expected);
  });

  it("floors positive milliseconds and zero-pads hours, minutes, seconds, and millis", () => {
    assert.deepEqual(formatCountdown(3_661_005.9), {
      hours: "01",
      minutes: "01",
      seconds: "01",
      millis: "005",
      totalMs: 3_661_005,
      expired: false,
    });

    assert.deepEqual(formatCountdown(4_999), {
      hours: "00",
      minutes: "00",
      seconds: "04",
      millis: "999",
      totalMs: 4_999,
      expired: false,
    });
  });
});

describe("TimeSyncClient", () => {
  it("synchronizes over multiple rounds, filters high-RTT spikes, and updates now()", async (t) => {
    let wallClock = 1_700_000_000_000;
    let monoClock = 1_000;
    const trueOffsetMs = -140;
    // Simulated RTTs across 5 rounds: two fast (10ms, 14ms) and three slower / spiked (40ms, 220ms, 35ms)
    const rtts = [40, 10, 220, 14, 35];
    const requestedUrls = [];
    const requestedOptions = [];

    t.mock.method(Date, "now", () => wallClock);
    t.mock.method(performance, "now", () => monoClock);

    let callIndex = 0;
    const fetchImpl = async (url, options) => {
      requestedUrls.push(url);
      requestedOptions.push(options);

      const rtt = rtts[callIndex];
      // Simulate asymmetric spike on the 220ms round while keeping symmetric midpoint on fast rounds
      const jitter = rtt === 220 ? 95 : 0;
      const serverTimeMs = wallClock + rtt / 2 + trueOffsetMs + jitter;

      callIndex += 1;
      monoClock += rtt;
      wallClock += rtt;

      return {
        ok: true,
        async json() {
          return { serverTimeMs };
        },
      };
    };

    const client = new TimeSyncClient({ endpoint: "/api/time", fetchImpl });
    const result = await client.sync(5);

    assert.equal(requestedUrls.length, 5);
    assert.match(requestedUrls[0], /^\/api\/time\?_=\d+-0$/);
    assert.match(requestedUrls[4], /^\/api\/time\?_=\d+-4$/);
    for (const opt of requestedOptions) {
      assert.equal(opt.cache, "no-store");
    }

    assert.equal(result.synced, true);
    assert.equal(result.rttMs, 12);
    assert.equal(result.offsetMs, -140);
    assert.equal(client.synced, true);
    assert.equal(client.rttMs, 12);
    assert.equal(client.offsetMs, -140);
    assert.equal(client.now(), wallClock - 140);
  });

  it("degrades gracefully without throwing when network fails or backend is absent", async () => {
    const client = new TimeSyncClient({
      endpoint: "/api/time",
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    client.offsetMs = -75;

    const result = await client.sync(3);
    assert.deepEqual(result, {
      synced: false,
      offsetMs: -75,
      rttMs: null,
    });
    assert.equal(client.synced, false);
    assert.equal(client.rttMs, null);
    assert.equal(client.offsetMs, -75);
  });

  it("deducts positive and negative leadMs in remainingMs()", (t) => {
    t.mock.method(Date, "now", () => 10_000);

    const client = new TimeSyncClient({ fetchImpl: async () => ({ ok: false }) });
    client.offsetMs = 200; // Calibrated now() === 10_200
    client.leadMs = 80; // Trigger 80ms early

    assert.equal(client.now(), 10_200);
    assert.equal(client.remainingMs(15_000), 4_720);

    client.leadMs = -50;
    assert.equal(client.remainingMs(15_000), 4_850);
  });
});

describe("Cloudflare Worker /api/time and static asset routing", () => {
  it("returns serverTimeMs JSON with no-store and CORS headers for GET /api/time", async () => {
    const before = Date.now();
    const request = new Request("https://ticket-pulse.workers.dev/api/time?_=1700000000-0", {
      method: "GET",
    });
    const env = {
      ASSETS: {
        fetch: async () => {
          throw new Error("ASSETS.fetch should not be called for GET /api/time");
        },
      },
    };

    const response = await worker.fetch(request, env);
    const after = Date.now();

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store, no-cache, must-revalidate");
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
    assert.match(response.headers.get("Content-Type") ?? "", /application\/json/i);

    const body = await response.json();
    assert.equal(typeof body.serverTimeMs, "number");
    assert.ok(body.serverTimeMs >= before && body.serverTimeMs <= after);
  });

  it("forwards non-/api/time requests to env.ASSETS.fetch", async () => {
    let forwardedUrl = null;
    const request = new Request("https://ticket-pulse.workers.dev/index.html", {
      method: "GET",
    });
    const env = {
      ASSETS: {
        fetch: async (req) => {
          forwardedUrl = req.url;
          return new Response("<html>TicketPulse</html>", { status: 200 });
        },
      },
    };

    const response = await worker.fetch(request, env);
    assert.equal(forwardedUrl, "https://ticket-pulse.workers.dev/index.html");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "<html>TicketPulse</html>");
  });
});
