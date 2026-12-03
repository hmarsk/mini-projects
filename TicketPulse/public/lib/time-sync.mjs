/**
 * Compute a single NTP-style round-trip clock sample.
 * @param {number} t0 Client send timestamp (epoch ms)
 * @param {number} serverTimeMs Server timestamp (epoch ms)
 * @param {number} t3 Client receive timestamp (epoch ms)
 * @returns {{ rttMs: number, offsetMs: number }}
 */
export function computeSample(t0, serverTimeMs, t3) {
  const rttMs = Math.max(0, t3 - t0);
  const offsetMs = serverTimeMs + rttMs / 2 - t3;
  return { rttMs, offsetMs };
}

/**
 * Select the best clock offset by averaging the 1~2 lowest-RTT samples.
 * @param {Array<{ rttMs: number, offsetMs: number }>} samples
 * @returns {{ offsetMs: number, rttMs: number | null }}
 */
export function selectBestOffset(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return { offsetMs: 0, rttMs: null };
  }

  const sorted = [...samples].sort((a, b) => a.rttMs - b.rttMs);
  const best = sorted.slice(0, Math.min(2, sorted.length));
  const count = best.length;
  const offsetMs = best.reduce((sum, item) => sum + item.offsetMs, 0) / count;
  const rttMs = best.reduce((sum, item) => sum + item.rttMs, 0) / count;

  return { offsetMs, rttMs };
}

/**
 * Format an epoch millisecond timestamp as local 24-hour "HH:MM:SS.mmm".
 * @param {number} epochMs
 * @returns {string}
 */
export function formatClock(epochMs) {
  const date = new Date(epochMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const mmm = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${mmm}`;
}

/**
 * Split remaining milliseconds into zero-padded countdown fields.
 * @param {number} remainMs
 * @returns {{
 *   hours: string,
 *   minutes: string,
 *   seconds: string,
 *   millis: string,
 *   totalMs: number,
 *   expired: boolean
 * }}
 */
export function formatCountdown(remainMs) {
  if (!Number.isFinite(remainMs) || remainMs <= 0) {
    return {
      hours: "00",
      minutes: "00",
      seconds: "00",
      millis: "000",
      totalMs: 0,
      expired: true,
    };
  }

  const totalMs = Math.floor(remainMs);
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1_000);
  const millis = totalMs % 1_000;

  return {
    hours: String(hours).padStart(2, "0"),
    minutes: String(minutes).padStart(2, "0"),
    seconds: String(seconds).padStart(2, "0"),
    millis: String(millis).padStart(3, "0"),
    totalMs,
    expired: false,
  };
}

/**
 * Client-side multi-round HTTP time synchronizer with graceful local fallback.
 */
export class TimeSyncClient {
  constructor({ endpoint = "/api/time", fetchImpl = globalThis.fetch } = {}) {
    this.endpoint = endpoint;
    this.fetchImpl = fetchImpl;
    this.offsetMs = 0;
    this.rttMs = null;
    this.synced = false;
    this.leadMs = 0;
  }

  async sync(rounds = 5) {
    const fetchFn = this.fetchImpl;
    if (typeof fetchFn !== "function" || rounds <= 0) {
      this.synced = false;
      this.rttMs = null;
      return { synced: false, offsetMs: this.offsetMs, rttMs: null };
    }

    const samples = [];
    const separator = this.endpoint.includes("?") ? "&" : "?";

    for (let i = 0; i < rounds; i += 1) {
      try {
        const wallT0 = Date.now();
        const monoT0 = performance.now();
        const url = `${this.endpoint}${separator}_=${wallT0}-${i}`;
        const response = await fetchFn(url, { cache: "no-store" });
        if (!response || !response.ok) {
          continue;
        }
        const data = await response.json();
        const monoT1 = performance.now();
        if (
          !data ||
          typeof data.serverTimeMs !== "number" ||
          !Number.isFinite(data.serverTimeMs)
        ) {
          continue;
        }
        const elapsedMs = Math.max(0, monoT1 - monoT0);
        samples.push(computeSample(wallT0, data.serverTimeMs, wallT0 + elapsedMs));
      } catch {
        // Ignore network errors so offline / static file usage degrades cleanly.
      }
    }

    if (samples.length === 0) {
      this.synced = false;
      this.rttMs = null;
      return { synced: false, offsetMs: this.offsetMs, rttMs: null };
    }

    const best = selectBestOffset(samples);
    this.offsetMs = best.offsetMs;
    this.rttMs = best.rttMs;
    this.synced = true;
    return { synced: true, offsetMs: this.offsetMs, rttMs: this.rttMs };
  }

  now() {
    return Date.now() + this.offsetMs;
  }

  remainingMs(targetEpochMs) {
    return targetEpochMs - this.leadMs - this.now();
  }
}
