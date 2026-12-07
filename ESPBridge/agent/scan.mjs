#!/usr/bin/env node
import net from "node:net";
import os from "node:os";

function getLocalSubnets() {
  const ifaces = os.networkInterfaces();
  const subnets = new Set();

  for (const entries of Object.values(ifaces)) {
    for (const info of entries || []) {
      if (info.family !== "IPv4" || info.internal) continue;
      const parts = info.address.split(".");
      if (parts.length === 4) {
        subnets.add(`${parts[0]}.${parts[1]}.${parts[2]}`);
      }
    }
  }
  return Array.from(subnets);
}

function probePort(host, port, timeoutMs = 420) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, host);
  });
}

async function inspectHttp(host, port) {
  const url = `http://${host}${port === 80 ? "" : `:${port}`}/`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const text = (await res.text()).slice(0, 2048);
    const titleMatch = text.match(/<title[^>]*>([^<]{1,60})<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim().replace(/\s+/g, " ") : "(无标题)";
    const server = res.headers.get("server") || "";
    return { url, status: res.status, title, server };
  } catch {
    return { url, status: "?", title: "(端口开放但非标准 HTTP)", server: "" };
  } finally {
    clearTimeout(timer);
  }
}

async function runPool(items, concurrency, worker) {
  const results = [];
  let index = 0;
  const runners = Array.from({ length: concurrency }, async () => {
    while (index < items.length) {
      const item = items[index++];
      const res = await worker(item);
      if (res) results.push(res);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const subnets = getLocalSubnets();
  if (subnets.length === 0) {
    console.error("未检测到活跃的局域网 IPv4 网卡。");
    process.exit(1);
  }

  console.log(`正在扫描局域网 Web 设备（网段: ${subnets.map((s) => `${s}.*`).join(", ")}，端口: 80 / 8080）...\n`);
  const targets = [];
  for (const subnet of subnets) {
    for (let hostId = 1; hostId <= 254; hostId++) {
      targets.push({ host: `${subnet}.${hostId}`, port: 80 });
      targets.push({ host: `${subnet}.${hostId}`, port: 8080 });
    }
  }

  const found = await runPool(targets, 48, async ({ host, port }) => {
    const open = await probePort(host, port);
    if (!open) return null;
    return inspectHttp(host, port);
  });

  if (found.length === 0) {
    console.log("未发现开放 80/8080 端口的局域网设备，请确认 ESP32 已通电并连入同一 Wi-Fi。");
    return;
  }

  console.log(`共发现 ${found.length} 个带网页服务的局域网设备：`);
  for (const dev of found) {
    const srv = dev.server ? ` [${dev.server}]` : "";
    console.log(`  • ${dev.url.padEnd(26)} HTTP ${dev.status}  ${dev.title}${srv}`);
  }
  console.log("\n找到你的 ESP32 地址后，直接作为 --target 参数传给 node agent/bridge.mjs 即可！");
}

main();
