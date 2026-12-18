async function post(url, title, detail) {
  try {
    const text = title + '\n' + detail;
    const payload = { title, detail, text };
    if (url.hostname === 'qyapi.weixin.qq.com') {
      Object.assign(payload, { msgtype: 'text', text: { content: text } });
    } else if (['open.feishu.cn', 'open.larksuite.com'].includes(url.hostname)) {
      Object.assign(payload, { msg_type: 'text', content: { text } });
    }
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    await res.body?.cancel();
  } catch {
    // Delivery is best-effort and independent of run state.
  }
}

export function attachNotifier(bus, allowLocalUrl) {
  let completed = false;
  bus.on('bus:event', ({ type, payload }) => {
    try {
      if (type === 'run.created') {
        completed = false;
        return;
      }
      if (type !== 'decision.created' && !(type === 'run.updated' && payload.status === 'Settled')) return;
      const raw = process.env.AEC_WEBHOOK_URL || (allowLocalUrl && bus.getSwitches().webhook_url?.value);
      if (!raw || !/^https?:\/\//i.test(raw)) return;
      const url = new URL(raw);
      if (type === 'decision.created') {
        if (['interrupt', 'timeout', 'conflict', 'waiting_input'].includes(payload.kind) ||
            (payload.kind === 'merge' && bus.getRun(payload.run_id)?.status === 'Conflict')) {
          void post(url, payload.title, payload.detail);
        }
      } else if (!completed && bus.getNode(payload.node_id)?.meta?.autopilot) {
        const tasks = bus.listNodes().filter((n) => n.meta?.autopilot && n.type !== 'capsule');
        if (tasks.length && tasks.every((n) => n.status === 'Settled')) {
          completed = true;
          void post(url, 'Autopilot 全部完成', tasks.length + ' 个节点已完成');
        }
      }
    } catch {
      // Invalid configuration must never interrupt a bus event.
    }
  });
}
