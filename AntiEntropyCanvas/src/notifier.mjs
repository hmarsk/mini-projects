import { BlockList, isIP } from 'node:net';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12],
  ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10],
]) blocked.addSubnet(address, prefix);
blocked.addSubnet('::', 96, 'ipv6');
blocked.addSubnet('fc00::', 7, 'ipv6');
blocked.addSubnet('fe80::', 10, 'ipv6');

function isBlockedWebhookHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal') return true;
  // BlockList also checks IPv4-mapped IPv6 against the IPv4 subnets.
  return blocked.check(host, isIP(host) === 6 ? 'ipv6' : 'ipv4');
}

export function isSafeWebhookUrl(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw) || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$|\.+$/g, '');
  return Boolean(host && !url.username && !url.password &&
    (process.env.AEC_ALLOW_PRIVATE_WEBHOOK === '1' || !isBlockedWebhookHost(host)));
}

async function post(url, title, detail) {
  try {
    const text = title + '\n' + detail;
    const payload = { title, detail, text };
    if (url.hostname === 'qyapi.weixin.qq.com') {
      Object.assign(payload, { msgtype: 'text', text: { content: text } });
    } else if (['open.feishu.cn', 'open.larksuite.com'].includes(url.hostname)) {
      Object.assign(payload, { msg_type: 'text', content: { text } });
    }
    const options = {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000), redirect: 'error',
    };
    const body = JSON.stringify(payload);
    if (process.env.AEC_ALLOW_PRIVATE_WEBHOOK === '1' || isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
      const res = await fetch(url, { ...options, body });
      await res.body?.cancel();
      return;
    }

    // Pin the checked addresses while preserving Host and TLS SNI. Native requests never follow redirects.
    const addresses = await dns.lookup(url.hostname, { all: true });
    if (!addresses.length || addresses.some(({ address }) => isBlockedWebhookHost(address))) return;
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(url, {
      ...options, agent: false,
      lookup(host, opts, done) {
        if (opts.all) done(null, addresses);
        else done(null, addresses[0].address, addresses[0].family);
      },
    }, (res) => res.destroy());
    req.on('error', () => {});
    req.end(body);
  } catch {
    // Delivery is best-effort and independent of run state.
  }
}

export function attachNotifier(bus, allowLocalUrl) {
  const completedWorkflows = new Set();
  bus.on('bus:event', ({ type, payload }) => {
    try {
      if (type === 'run.created') {
        const id = bus.getNode(payload.node_id)?.meta?.workflow_id;
        completedWorkflows.delete(id);
        completedWorkflows.delete(undefined);
        return;
      }
      if (type !== 'decision.created' && !(type === 'run.updated' && payload.status === 'Settled')) return;
      const raw = process.env.AEC_WEBHOOK_URL || (allowLocalUrl && bus.getSwitches().webhook_url?.value);
      if (!isSafeWebhookUrl(raw)) return;
      const url = new URL(raw);
      if (type === 'decision.created') {
        if (['interrupt', 'timeout', 'conflict', 'waiting_input'].includes(payload.kind) ||
            (payload.kind === 'merge' && bus.getRun(payload.run_id)?.status === 'Conflict')) {
          void post(url, payload.title, payload.detail);
        }
      } else {
        const meta = bus.getNode(payload.node_id)?.meta;
        const id = meta?.workflow_id;
        if ((!id && !meta?.autopilot) || completedWorkflows.has(id)) return;
        const tasks = bus.listNodes().filter((n) =>
          n.type !== 'capsule' && (id ? n.meta?.workflow_id === id : n.meta?.autopilot));
        if (tasks.length && tasks.every((n) => n.status === 'Settled')) {
          completedWorkflows.add(id);
          void post(url, 'Autopilot 全部完成', tasks.length + ' 个节点已完成');
        }
      }
    } catch {
      // Invalid configuration must never interrupt a bus event.
    }
  });
}
