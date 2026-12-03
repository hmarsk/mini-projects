import test from "node:test";
import assert from "node:assert/strict";
import { getCueForSecond, Metronome } from "../public/lib/metronome.mjs";
import { FloatingWindowController } from "../public/lib/pip-float.mjs";

function createMockAudioContext(initialTime = 10) {
  const scheduledOscillators = [];
  let resumeCalls = 0;
  let bufferStarts = 0;

  const ctx = {
    state: "suspended",
    currentTime: initialTime,
    destination: {},
    resume() {
      resumeCalls += 1;
      this.state = "running";
      return Promise.resolve();
    },
    createBuffer(channels, length, sampleRate) {
      return { channels, length, sampleRate };
    },
    createBufferSource() {
      return {
        buffer: null,
        connect() {},
        start() {
          bufferStarts += 1;
        },
      };
    },
    createGain() {
      const ops = [];
      return {
        gain: {
          setValueAtTime(val, t) {
            ops.push({ op: "set", val, t });
          },
          linearRampToValueAtTime(val, t) {
            ops.push({ op: "linear", val, t });
          },
          exponentialRampToValueAtTime(val, t) {
            assert.ok(val > 0, "exponentialRampToValueAtTime target must be strictly positive");
            ops.push({ op: "exp", val, t });
          },
        },
        connect() {},
        ops,
      };
    },
    createOscillator() {
      const record = {
        type: "sine",
        freqAt: null,
        startTime: null,
        stopTime: null,
      };
      scheduledOscillators.push(record);
      return {
        set type(v) {
          record.type = v;
        },
        get type() {
          return record.type;
        },
        frequency: {
          setValueAtTime(freq, time) {
            record.freqAt = { freq, time };
          },
        },
        connect() {},
        start(when) {
          record.startTime = when;
        },
        stop(when) {
          record.stopTime = when;
        },
      };
    },
    getStats() {
      return {
        resumeCalls,
        bufferStarts,
        scheduledOscillators,
      };
    },
  };

  return ctx;
}

test("getCueForSecond: 精确返回 5~0 秒提示音参数并处理非法/越界输入", () => {
  for (const sec of [5, 4, 3, 2]) {
    assert.deepEqual(getCueForSecond(sec), {
      type: "tick",
      freq: 880,
      durationSec: 0.06,
      subBeats: 1,
    });
  }

  assert.deepEqual(getCueForSecond(1), {
    type: "urgent",
    freq: 1174.66,
    durationSec: 0.06,
    subBeats: 2,
  });

  assert.deepEqual(getCueForSecond(0), {
    type: "go",
    freq: 1760,
    durationSec: 0.22,
    subBeats: 1,
  });

  for (const invalid of [6, 7, 100, -1, -5, 1.5, 0.5, NaN, Infinity, null, undefined, "5"]) {
    assert.equal(getCueForSecond(invalid), null, `expected null for ${String(invalid)}`);
  }
});

test("Metronome: 5 -> 4 -> 3 -> 2 -> 1 -> 0 每秒只精确触发一次，且 1 秒时预调度 +0.5s 双拍", () => {
  const triggered = [];
  const mockCtx = createMockAudioContext(20);
  const metronome = new Metronome({
    onTrigger: (ev) => triggered.push(ev),
    audioContextFactory: () => mockCtx,
  });

  assert.equal(metronome.enabled, true);
  assert.equal(metronome.volume, 0.85);

  // 模拟多帧高频调用（含边界外、同一秒内重复帧、跨秒帧、0秒容差窗口与过期窗口）
  const frames = [
    8000, 5200, 5050, // > 5000ms 尚未进入第 5 秒
    5000, 4820, 4100, // 第 5 秒（只应触发 1 次）
    3998, 3500, 3001, // 第 4 秒（只应触发 1 次）
    2999, 2400,       // 第 3 秒
    1995, 1200,       // 第 2 秒
    998, 500, 20,     // 第 1 秒（urgent 双拍）
    15, 0, -120, -299,// 第 0 秒（立即点击）
    -350, -1000,      // 超出 -300ms 窗口忽略
  ];

  for (const ms of frames) {
    metronome.update(ms);
  }

  assert.deepEqual(
    triggered.map((item) => item.sec),
    [5, 4, 3, 2, 1, 0]
  );
  assert.deepEqual(
    triggered.map((item) => item.cue.type),
    ["tick", "tick", "tick", "tick", "urgent", "go"]
  );

  // 5,4,3,2 各 1 拍 + 1秒双拍(2拍) + 0秒 1 拍 = 共 7 个 Oscillator 调度
  const { scheduledOscillators } = mockCtx.getStats();
  assert.equal(scheduledOscillators.length, 7);

  // 验证第 1 秒双拍（索引 4 和 5）使用硬件时钟精准间隔 0.5 秒
  const urgentBeat1 = scheduledOscillators[4];
  const urgentBeat2 = scheduledOscillators[5];
  assert.equal(urgentBeat1.freqAt.freq, 1174.66);
  assert.equal(urgentBeat2.freqAt.freq, 1174.66);
  assert.ok(Math.abs(urgentBeat2.startTime - (urgentBeat1.startTime + 0.5)) < 1e-9);
});

test("Metronome: reset() 清空记录后可重新完整触发，enabled = false 时保持静音", () => {
  const triggered = [];
  const mockCtx = createMockAudioContext(5);
  const metronome = new Metronome({
    onTrigger: ({ sec }) => triggered.push(sec),
    audioContextFactory: () => mockCtx,
  });

  // 第一次演练触发 5, 4, 0
  metronome.update(4990);
  metronome.update(3990);
  metronome.update(10);
  assert.deepEqual(triggered, [5, 4, 0]);

  // 未 reset 前再次传入不会重复触发
  metronome.update(4900);
  metronome.update(5);
  assert.deepEqual(triggered, [5, 4, 0]);

  // 关闭开关后即使 reset 也不应触发任何声音
  metronome.reset();
  metronome.enabled = false;
  for (const ms of [4990, 3990, 2990, 1990, 990, 0]) {
    assert.equal(metronome.update(ms), null);
  }
  assert.deepEqual(triggered, [5, 4, 0]);
  assert.equal(mockCtx.getStats().scheduledOscillators.length, 3);

  // 重新开启后可再次完整触发 5 -> 4 -> 3 -> 2 -> 1 -> 0
  metronome.enabled = true;
  for (const ms of [4990, 3990, 2990, 1990, 990, 0]) {
    metronome.update(ms);
  }
  assert.deepEqual(triggered, [5, 4, 0, 5, 4, 3, 2, 1, 0]);
});

test("Metronome: unlock() 与 playPreview() 自动解锁并按序调度试听节拍", () => {
  const mockCtx = createMockAudioContext(100);
  const metronome = new Metronome({
    audioContextFactory: () => mockCtx,
  });

  const ok = metronome.playPreview();
  assert.equal(ok, true);

  const stats = mockCtx.getStats();
  assert.ok(stats.resumeCalls >= 1);
  assert.equal(stats.bufferStarts, 1);
  // tick(1) + tick(1) + urgent(2) + go(1) = 5 声振荡器
  assert.equal(stats.scheduledOscillators.length, 5);

  const starts = stats.scheduledOscillators.map((o) => Number((o.startTime - 100).toFixed(2)));
  assert.equal(starts[0], 0);
  assert.equal(starts[1], 0.45);
  assert.equal(starts[2], 0.9);
  assert.ok(starts[3] > 0.9 && starts[3] < 1.5);
  assert.equal(starts[4], 1.5);
});

test("FloatingWindowController: 默认状态与非浏览器环境安全降级", async () => {
  const ctrl = new FloatingWindowController();
  assert.equal(ctrl.isActive, false);
  assert.equal(ctrl.mode, "none");
  assert.equal(ctrl.isSupported(), false);
  assert.equal(await ctrl.toggle(), false);

  // 未激活时调用 renderFrame 与 close 不抛错
  ctrl.renderFrame({
    countdownText: "00:00:04",
    millisText: "820",
    statusLabel: "最后冲刺",
    phase: "final5",
    clockText: "19:59:55.180",
  });
  ctrl.close();
  assert.equal(ctrl.isActive, false);
});
