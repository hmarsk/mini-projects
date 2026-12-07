#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { base64ToBytes, bytesToBase64, filterResponseHeaders } from "../src/protocol.mjs";

export function normalizeTargetOrigin(raw) {
  let str = String(raw || "").trim();
  if (!str) throw new Error("Missing --target (e.g. --target http://192.168.1.50)");
  if (!/^https?:\/\//i.test(str)) {
    str = `http://${str}`;
  }
  const url = new URL(str);
  return url.origin;
}

export function buildRelayWebSocketURL(rawRelay, token = "", targetOrigin = "") {
  let str = String(rawRelay || "").trim();
  if (!str) throw new Error("Missing --relay (e.g. --relay https://esp-bridge.xxx.workers.dev)");
  if (/^https:\/\//i.test(str)) {
    str = str.replace(/^https:\/\//i, "wss://");
  } else if (/^http:\/\//i.test(str)) {
    str = str.replace(/^http:\/\//i, "ws://");
  } else if (!/^wss?:\/\//i.test(str)) {
    str = `wss://${str}`;
  }

  const url = new URL(str);
  if (!url.pathname || url.pathname === "/") {
    url.pathname = "/_bridge/connect";
  }
  if (token) url.searchParams.set("token", token);
  if (targetOrigin) url.searchParams.set("target", targetOrigin);
  return url.toString();
}

export function parseCLIArgs(argv) {
  const args = {
    target: process.env.ESP_TARGET || "",
    relay: process.env.ESP_RELAY || "",
    token: process.env.ESP_TOKEN || "",
  };

  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === "--target" || cur === "-t") args.target = argv[++i] || "";
    else if (cur === "--relay" || cur === "-r") args.relay = argv[++i] || "";
    else if (cur === "--token" || cur === "-k") args.token = argv[++i] || "";
    else if (cur === "--help" || cur === "-h") args.help = true;
  }
  return args;
}

export async function forwardToLocalTarget(frame, targetOrigin, fetchImpl = globalThis.fetch) {
  const reqPath = frame.path?.startsWith("/") ? frame.path : `/${frame.path || ""}`;
  const targetUrl = `${targetOrigin}${reqPath}`;
  const method = frame.method || "GET";
  const hasBody = method !== "GET" && method !== "HEAD" && frame.bodyB64;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);

  try {
    const res = await fetchImpl(targetUrl, {
      method,
      headers: frame.headers || {},
      body: hasBody ? base64ToBytes(frame.bodyB64) : undefined,
      redirect: "manual",
      signal: controller.signal,
    });

    const buf = new Uint8Array(await res.arrayBuffer());
    return {
      type: "http-response",
      id: frame.id,
      status: res.status,
      headers: filterResponseHeaders(res.headers, targetOrigin),
      bodyB64: bytesToBase64(buf),
    };
  } catch (err) {
    const reason = err?.name === "AbortError" ? "请求本地 ESP32 超时 (12s)" : `无法连接本地 ESP32 (${err?.message || err})`;
    return {
      type: "http-response",
      id: frame.id,
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
      bodyB64: bytesToBase64(new TextEncoder().encode(`ESPBridge Error: ${reason}`)),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function startBridge({ target, relay, token = "", WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch, logger = console }) {
  const targetOrigin = normalizeTargetOrigin(target);
  const wsUrl = buildRelayWebSocketURL(relay, token, targetOrigin);
  const publicBaseUrl = wsUrl
    .replace(/^wss:\/\//, "https://")
    .replace(/^ws:\/\//, "http://")
    .split("/_bridge/connect")[0];

  let stopped = false;
  let ws = null;
  let pingTimer = null;
  let reconnectTimer = null;
  let backoffMs = 1000;

  function clearTimers() {
    if (pingTimer) clearInterval(pingTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    pingTimer = null;
    reconnectTimer = null;
  }

  function scheduleReconnect() {
    if (stopped) return;
    logger.log(`[ESPBridge] ${backoffMs / 1000}s 后自动重连...`);
    reconnectTimer = setTimeout(connect, backoffMs);
    backoffMs = Math.min(backoffMs * 2, 10_000);
  }

  function connect() {
    if (stopped) return;
    clearTimers();
    logger.log(`[ESPBridge] 正在连接云端中继 -> ${publicBaseUrl}`);

    ws = new WebSocketImpl(wsUrl);

    ws.addEventListener("open", () => {
      backoffMs = 1000;
      logger.log(`[ESPBridge] 隧道已建立！本地目标: ${targetOrigin}`);
      logger.log(`[ESPBridge] 外网访问地址: ${publicBaseUrl}/`);
      if (token) {
        logger.log(`[ESPBridge] 免输口令直达: ${publicBaseUrl}/?_token=${encodeURIComponent(token)}`);
      }

      pingTimer = setInterval(() => {
        if (ws && ws.readyState === 1) {
          try {
            ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          } catch {}
        }
      }, 25_000);
    });

    ws.addEventListener("message", async (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
      } catch {
        return;
      }

      if (msg.type === "pong") return;
      if (msg.type === "http-request" && msg.id) {
        const start = Date.now();
        const respFrame = await forwardToLocalTarget(msg, targetOrigin, fetchImpl);
        const ms = Date.now() - start;
        logger.log(`[${new Date().toLocaleTimeString()}] ${msg.method} ${msg.path} -> ${respFrame.status} (${ms}ms)`);
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify(respFrame));
        }
      }
    });

    ws.addEventListener("close", (ev) => {
      clearTimers();
      logger.log(`[ESPBridge] 连接已断开 (code=${ev.code || 0})`);
      scheduleReconnect();
    });

    ws.addEventListener("error", (err) => {
      logger.error(`[ESPBridge] WebSocket 异常: ${err?.message || "连接失败"}`);
    });
  }

  connect();

  return {
    stop() {
      stopped = true;
      clearTimers();
      if (ws) {
        try {
          ws.close(1000, "Agent stopped");
        } catch {}
      }
    },
  };
}

function printHelp() {
  console.log(`ESPBridge 本地代理客户端（零依赖，无需改动 ESP32 固件）

用法:
  node agent/bridge.mjs --target <ESP32局域网地址> --relay <Cloudflare中继地址> [--token <访问口令>]

示例:
  node agent/bridge.mjs --target http://192.168.1.50 --relay https://esp-bridge.xxx.workers.dev --token mypass

也支持通过环境变量传入: ESP_TARGET / ESP_RELAY / ESP_TOKEN`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const opts = parseCLIArgs(process.argv.slice(2));
  if (opts.help || !opts.target || !opts.relay) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }
  const handle = startBridge(opts);
  process.on("SIGINT", () => {
    handle.stop();
    process.exit(0);
  });
}
