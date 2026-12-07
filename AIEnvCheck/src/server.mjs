#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lookupIPDetails } from "./ip-check.mjs";
import { probeAPIKey } from "./key-probe.mjs";
import { compareNodes, runFullCheck } from "./runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");
const PORT = Number(process.env.PORT || 8790);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);

  if (req.method === "GET" && url.pathname === "/api/check") {
    try {
      const proxyUrl = url.searchParams.get("proxy") || "";
      const report = await runFullCheck({ proxyUrl });
      sendJson(res, 200, report);
    } catch (err) {
      sendJson(res, 500, { error: String(err?.message || err) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/lookup-ip") {
    try {
      const ip = (url.searchParams.get("ip") || "").trim();
      const proxyUrl = url.searchParams.get("proxy") || "";
      const info = await lookupIPDetails(ip, { proxyUrl });
      sendJson(res, 200, info);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String(err?.message || err) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/compare") {
    try {
      const body = await readJsonBody(req);
      const list = Array.isArray(body.nodes) ? body.nodes : [];
      const results = await compareNodes(list);
      sendJson(res, 200, { results });
    } catch (err) {
      sendJson(res, 400, { error: String(err?.message || err) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/check-key") {
    try {
      const body = await readJsonBody(req);
      const result = await probeAPIKey({
        provider: body.provider,
        apiKey: body.apiKey,
        baseUrl: body.baseUrl || "",
        proxyUrl: body.proxyUrl || "",
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: String(err?.message || err) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/shutdown") {
    sendJson(res, 200, { ok: true, message: "服务正在关闭..." });
    setTimeout(() => process.exit(0), 150);
    return;
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`\nAIEnvCheck v0.2 本地可视化体检仪表盘已启动！`);
  console.log(`请在浏览器打开: http://127.0.0.1:${PORT}\n`);
});
