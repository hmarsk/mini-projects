// 零依赖轻量 HTTP/HTTPS 请求器，原生支持自定义 HTTP CONNECT 代理与 64KB 大响应头（适配 Google）
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

function readResponseBody(res, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    res.on("data", (chunk) => {
      if (total < maxBytes) {
        chunks.push(chunk);
        total += chunk.length;
      }
    });
    res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    res.on("error", reject);
  });
}

function directRequest(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 8000, family = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const isHttps = target.protocol === "https:";
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        timeout: timeoutMs,
        maxHeaderSize: 65536,
        family: family || undefined,
      },
      async (res) => {
        try {
          const text = await readResponseBody(res);
          resolve({ status: res.statusCode || 0, headers: res.headers, text });
        } catch (err) {
          reject(err);
        }
      }
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("Timeout"), { name: "AbortError" })));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function openConnectTunnel(proxyUrlStr, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrlStr);
    const proxyPort = Number(proxy.port) || 80;
    const socket = net.connect({ host: proxy.hostname, port: proxyPort });
    let settled = false;
    let headerBuf = "";

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(Object.assign(new Error("Proxy CONNECT timeout"), { name: "AbortError" }));
      }
    }, timeoutMs);

    const cleanup = () => clearTimeout(timer);

    socket.once("connect", () => {
      let authLine = "";
      if (proxy.username || proxy.password) {
        const cred = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64");
        authLine = `Proxy-Authorization: Basic ${cred}\r\n`;
      }
      socket.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${authLine}Connection: keep-alive\r\n\r\n`
      );
    });

    socket.on("data", (chunk) => {
      if (settled) return;
      headerBuf += chunk.toString("latin1");
      const endIdx = headerBuf.indexOf("\r\n\r\n");
      if (endIdx === -1) return;
      settled = true;
      cleanup();
      const firstLine = headerBuf.slice(0, headerBuf.indexOf("\r\n"));
      if (/^HTTP\/1\.[01]\s+200\b/.test(firstLine)) {
        resolve(socket);
      } else {
        socket.destroy();
        reject(new Error(`Proxy CONNECT rejected: ${firstLine}`));
      }
    });

    socket.once("error", (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });
  });
}

async function proxiedRequest(urlStr, proxyUrlStr, { method = "GET", headers = {}, body = null, timeoutMs = 8000 } = {}) {
  const target = new URL(urlStr);
  const isHttps = target.protocol === "https:";
  const targetPort = Number(target.port) || (isHttps ? 443 : 80);

  if (!isHttps) {
    // Plain HTTP via HTTP proxy
    const proxy = new URL(proxyUrlStr);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: proxy.hostname,
          port: Number(proxy.port) || 80,
          path: urlStr,
          method,
          headers: { ...headers, Host: target.host },
          timeout: timeoutMs,
          maxHeaderSize: 65536,
        },
        async (res) => {
          try {
            const text = await readResponseBody(res);
            resolve({ status: res.statusCode || 0, headers: res.headers, text });
          } catch (err) {
            reject(err);
          }
        }
      );
      req.on("timeout", () => req.destroy(Object.assign(new Error("Timeout"), { name: "AbortError" })));
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  }

  const tunnelSocket = await openConnectTunnel(proxyUrlStr, target.hostname, targetPort, timeoutMs);
  const tlsSocket = tls.connect({ socket: tunnelSocket, servername: target.hostname });

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: target.hostname,
        port: targetPort,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        createConnection: () => tlsSocket,
        timeout: timeoutMs,
        maxHeaderSize: 65536,
      },
      async (res) => {
        try {
          const text = await readResponseBody(res);
          resolve({ status: res.statusCode || 0, headers: res.headers, text });
        } catch (err) {
          reject(err);
        }
      }
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("Timeout"), { name: "AbortError" })));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

export function normalizeProxyUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  return `http://${s}`;
}

export async function requestURL(urlStr, opts = {}) {
  const proxyUrl = normalizeProxyUrl(opts.proxyUrl || "");
  if (proxyUrl) {
    return proxiedRequest(urlStr, proxyUrl, opts);
  }
  return directRequest(urlStr, opts);
}
