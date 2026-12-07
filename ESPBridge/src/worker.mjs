import { DurableObject } from "cloudflare:workers";
import { base64ToBytes, bytesToBase64, filterRequestHeaders, parseCookies } from "./protocol.mjs";

const COOKIE_NAME = "esp_bridge_token";
const REQUEST_TIMEOUT_MS = 15_000;

export function checkAccess(request, env) {
  const expected = (env?.BRIDGE_TOKEN || "").trim();
  if (!expected) return { ok: true, needsCookieSet: false };

  const url = new URL(request.url);
  const queryToken = url.searchParams.get("_token");
  if (queryToken && queryToken === expected) {
    return { ok: true, needsCookieSet: true };
  }

  const headerToken = request.headers.get("x-bridge-token");
  if (headerToken && headerToken === expected) {
    return { ok: true, needsCookieSet: false };
  }

  const cookies = parseCookies(request.headers.get("cookie"));
  if (cookies[COOKIE_NAME] === expected) {
    return { ok: true, needsCookieSet: false };
  }

  return { ok: false, needsCookieSet: false };
}

function renderLoginPage(errorMsg = "") {
  const errHtml = errorMsg
    ? `<p style="color:#fb7185;font-size:13px;margin:0 0 12px">${errorMsg}</p>`
    : "";
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ESPBridge · 访问验证</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1120;color:#f1f5f9;font-family:system-ui,-apple-system,sans-serif}
.card{width:min(90vw,360px);padding:24px;border-radius:14px;background:#111827;border:1px solid #1f2937;box-shadow:0 16px 40px rgba(0,0,0,.4)}
h1{font-size:18px;margin:0 0 8px}p{color:#94a3b8;font-size:13px;margin:0 0 16px;line-height:1.5}
input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;font-size:14px;margin-bottom:12px}
button{width:100%;padding:10px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-weight:600;font-size:14px;cursor:pointer}</style></head>
<body><form class="card" method="POST" action="/_bridge/auth">
<h1>ESPBridge 安全验证</h1>
<p>请输入访问口令以查看局域网内的 ESP32 网页。</p>${errHtml}
<input type="password" name="token" placeholder="输入口令 (BRIDGE_TOKEN)" autofocus required>
<button type="submit">进入设备页面</button></form></body></html>`,
    { status: 401, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
  );
}

function renderOfflinePage(targetHint = "") {
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ESPBridge · 设备离线</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1120;color:#f1f5f9;font-family:system-ui,-apple-system,sans-serif}
.card{width:min(92vw,420px);padding:24px;border-radius:14px;background:#111827;border:1px solid #1f2937}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#f59e0b;margin-right:8px}
h1{font-size:18px;margin:0 0 10px;display:flex;align-items:center}p{color:#94a3b8;font-size:13px;line-height:1.6}
code{display:block;padding:10px 12px;border-radius:8px;background:#0f172a;color:#38bdf8;font-size:12px;overflow-x:auto;margin:12px 0}
button{padding:8px 14px;border:0;border-radius:8px;background:#1e293b;color:#f8fafc;cursor:pointer;font-size:13px}</style></head>
<body><div class="card"><h1><span class="dot"></span>本地桥接客户端未在线</h1>
<p>请在与 ESP32 处于同一局域网的电脑上启动 ESPBridge 客户端${targetHint ? `（目标：${targetHint}）` : ""}：</p>
<code>node agent/bridge.mjs --target http://192.168.x.x --relay wss://&lt;你的域名&gt; --token &lt;口令&gt;</code>
<button onclick="location.reload()">刷新重试</button></div></body></html>`,
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
  );
}

export class TunnelHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.agentSocket = null;
    this.agentInfo = { connectedAt: null, target: "" };
    this.pending = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);

    // 1. Agent WebSocket tunnel handshake
    if (url.pathname === "/_bridge/connect") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();

      if (this.agentSocket) {
        try {
          this.agentSocket.close(1000, "Replaced by new agent");
        } catch {}
      }

      this.agentSocket = server;
      this.agentInfo = {
        connectedAt: new Date().toISOString(),
        target: url.searchParams.get("target") || "",
      };

      server.addEventListener("message", (event) => this.handleAgentMessage(event.data));
      server.addEventListener("close", () => this.handleAgentDisconnect(server));
      server.addEventListener("error", () => this.handleAgentDisconnect(server));

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Bridge status endpoint
    if (url.pathname === "/_bridge/status") {
      return Response.json(
        {
          online: Boolean(this.agentSocket),
          connectedAt: this.agentInfo.connectedAt,
          target: this.agentInfo.target,
          pendingRequests: this.pending.size,
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    // 3. Proxy external HTTP request through active WebSocket tunnel
    if (!this.agentSocket) {
      return renderOfflinePage(this.agentInfo.target);
    }

    const reqId = crypto.randomUUID();
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const bodyBytes = hasBody ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);

    const frame = {
      type: "http-request",
      id: reqId,
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers: filterRequestHeaders(request.headers),
      bodyB64: bytesToBase64(bodyBytes),
    };

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        resolve(new Response("ESP32 响应超时（15s），请检查设备是否在线", { status: 504 }));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(reqId, { resolve, timer });

      try {
        this.agentSocket.send(JSON.stringify(frame));
      } catch {
        clearTimeout(timer);
        this.pending.delete(reqId);
        this.handleAgentDisconnect(this.agentSocket);
        resolve(renderOfflinePage(this.agentInfo.target));
      }
    });
  }

  handleAgentMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }

    if (msg.type === "ping") {
      try {
        this.agentSocket?.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      } catch {}
      return;
    }

    if (msg.type === "http-response" && msg.id) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);

      const status = Number.isInteger(msg.status) ? msg.status : 502;
      const headers = new Headers(msg.headers || {});
      const body = status === 204 || status === 304 ? null : base64ToBytes(msg.bodyB64 || "");
      entry.resolve(new Response(body, { status, headers }));
    }
  }

  handleAgentDisconnect(sock) {
    if (this.agentSocket !== sock) return;
    this.agentSocket = null;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve(renderOfflinePage(this.agentInfo.target));
      this.pending.delete(id);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const expectedToken = (env?.BRIDGE_TOKEN || "").trim();

    // Agent tunnel connection auth
    if (url.pathname === "/_bridge/connect") {
      const token = url.searchParams.get("token") || request.headers.get("x-bridge-token") || "";
      if (expectedToken && token !== expectedToken) {
        return new Response("Invalid bridge token", { status: 401 });
      }
      const stub = env.TUNNEL_HUB.getByName("default");
      return stub.fetch(request);
    }

    // Browser login form submission
    if (url.pathname === "/_bridge/auth" && request.method === "POST") {
      const form = await request.formData();
      const submitted = String(form.get("token") || "").trim();
      if (!expectedToken || submitted === expectedToken) {
        const cookie = `${COOKIE_NAME}=${encodeURIComponent(submitted)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${url.protocol === "https:" ? "; Secure" : ""}`;
        return new Response(null, {
          status: 302,
          headers: { Location: "/", "Set-Cookie": cookie },
        });
      }
      return renderLoginPage("口令不正确，请重试");
    }

    // Public viewer access check
    const auth = checkAccess(request, env);
    if (!auth.ok) {
      return renderLoginPage();
    }

    // Strip _token from URL after setting cookie
    if (auth.needsCookieSet) {
      const cleanUrl = new URL(request.url);
      cleanUrl.searchParams.delete("_token");
      const cookie = `${COOKIE_NAME}=${encodeURIComponent(expectedToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${url.protocol === "https:" ? "; Secure" : ""}`;
      return new Response(null, {
        status: 302,
        headers: { Location: cleanUrl.pathname + cleanUrl.search, "Set-Cookie": cookie },
      });
    }

    const stub = env.TUNNEL_HUB.getByName("default");
    return stub.fetch(request);
  },
};
