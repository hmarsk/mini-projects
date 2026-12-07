import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  base64ToBytes,
  bytesToBase64,
  filterRequestHeaders,
  filterResponseHeaders,
  parseCookies,
} from "../src/protocol.mjs";
import {
  buildRelayWebSocketURL,
  forwardToLocalTarget,
  normalizeTargetOrigin,
  parseCLIArgs,
} from "../agent/bridge.mjs";

describe("protocol helpers", () => {
  it("round-trips binary bytes through base64 losslessly", () => {
    const raw = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x20]);
    const b64 = bytesToBase64(raw);
    const decoded = base64ToBytes(b64);
    assert.deepEqual(decoded, raw);
  });

  it("filters hop-by-hop headers and rewrites local Location redirects", () => {
    const reqHeaders = new Headers({
      Host: "esp-bridge.example.workers.dev",
      "CF-Connecting-IP": "1.2.3.4",
      "Content-Type": "application/json",
      Cookie: "esp_bridge_token=secret",
    });
    const filteredReq = filterRequestHeaders(reqHeaders);
    assert.equal(filteredReq["content-type"], "application/json");
    assert.equal(filteredReq["host"], undefined);
    assert.equal(filteredReq["cf-connecting-ip"], undefined);
    assert.equal(filteredReq["cookie"], undefined);

    const respHeaders = new Headers({
      "Content-Type": "text/html",
      "Transfer-Encoding": "chunked",
      Location: "http://192.168.1.50/dashboard?tab=1",
    });
    const filteredResp = filterResponseHeaders(respHeaders, "http://192.168.1.50");
    assert.equal(filteredResp["transfer-encoding"], undefined);
    assert.equal(filteredResp["location"], "/dashboard?tab=1");
  });

  it("parses cookie header accurately", () => {
    const map = parseCookies("a=1; esp_bridge_token=hello%20world; b=2");
    assert.equal(map.esp_bridge_token, "hello world");
    assert.equal(map.a, "1");
  });
});

describe("bridge CLI & URL normalization", () => {
  it("normalizes target origin and builds relay WebSocket URL", () => {
    assert.equal(normalizeTargetOrigin("192.168.1.50"), "http://192.168.1.50");
    assert.equal(normalizeTargetOrigin("http://192.168.1.50:8080/status"), "http://192.168.1.50:8080");

    const wsUrl = buildRelayWebSocketURL(
      "https://esp-bridge.hmarsk.workers.dev",
      "s3cr3t",
      "http://192.168.1.50"
    );
    assert.equal(
      wsUrl,
      "wss://esp-bridge.hmarsk.workers.dev/_bridge/connect?token=s3cr3t&target=http%3A%2F%2F192.168.1.50"
    );
  });

  it("parses CLI arguments", () => {
    const parsed = parseCLIArgs(["--target", "192.168.1.88", "-r", "https://demo.workers.dev", "-k", "pw"]);
    assert.equal(parsed.target, "192.168.1.88");
    assert.equal(parsed.relay, "https://demo.workers.dev");
    assert.equal(parsed.token, "pw");
  });
});

describe("end-to-end local ESP32 forwarding", () => {
  it("forwards GET HTML, POST JSON, binary PNG, and rewrites redirects from a mock ESP32 server", async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x99]);

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h1>ESP32 温湿度面板</h1>");
        return;
      }
      if (req.method === "POST" && req.url === "/api/led") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          const data = JSON.parse(body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, state: data.on ? "ON" : "OFF" }));
        });
        return;
      }
      if (req.method === "GET" && req.url === "/icon.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(fakePng);
        return;
      }
      if (req.method === "GET" && req.url === "/old") {
        const addr = server.address();
        res.writeHead(302, { Location: `http://127.0.0.1:${addr.port}/new-home` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const targetOrigin = `http://127.0.0.1:${port}`;

    try {
      // 1. GET HTML
      const htmlResp = await forwardToLocalTarget({ id: "1", method: "GET", path: "/" }, targetOrigin);
      assert.equal(htmlResp.status, 200);
      assert.equal(Buffer.from(htmlResp.bodyB64, "base64").toString("utf8"), "<h1>ESP32 温湿度面板</h1>");

      // 2. POST JSON
      const postBody = bytesToBase64(new TextEncoder().encode(JSON.stringify({ on: true })));
      const jsonResp = await forwardToLocalTarget(
        {
          id: "2",
          method: "POST",
          path: "/api/led",
          headers: { "content-type": "application/json" },
          bodyB64: postBody,
        },
        targetOrigin
      );
      assert.equal(jsonResp.status, 200);
      assert.deepEqual(JSON.parse(Buffer.from(jsonResp.bodyB64, "base64").toString("utf8")), {
        ok: true,
        state: "ON",
      });

      // 3. Binary PNG
      const pngResp = await forwardToLocalTarget({ id: "3", method: "GET", path: "/icon.png" }, targetOrigin);
      assert.equal(pngResp.status, 200);
      assert.deepEqual(Buffer.from(pngResp.bodyB64, "base64"), fakePng);

      // 4. Redirect Location rewrite
      const redirResp = await forwardToLocalTarget({ id: "4", method: "GET", path: "/old" }, targetOrigin);
      assert.equal(redirResp.status, 302);
      assert.equal(redirResp.headers.location, "/new-home");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // 5. Unreachable local target returns friendly 502
    const offlineResp = await forwardToLocalTarget({ id: "5", method: "GET", path: "/" }, targetOrigin);
    assert.equal(offlineResp.status, 502);
  });
});
