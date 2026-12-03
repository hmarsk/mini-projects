/**
 * TicketPulse 最后 5 秒音频节拍器模块
 * 使用原生 Web Audio API 合成高精度零延迟提示音，辅助盲听卡点抢票。
 */

/**
 * 根据剩余整数秒返回对应的节拍合成参数（纯函数）
 * @param {number} secLeft
 * @returns {{ type: "tick" | "urgent" | "go", freq: number, durationSec: number, subBeats: number } | null}
 */
export function getCueForSecond(secLeft) {
  if (secLeft === 5 || secLeft === 4 || secLeft === 3 || secLeft === 2) {
    return { type: "tick", freq: 880, durationSec: 0.06, subBeats: 1 };
  }
  if (secLeft === 1) {
    return { type: "urgent", freq: 1174.66, durationSec: 0.06, subBeats: 2 };
  }
  if (secLeft === 0) {
    return { type: "go", freq: 1760, durationSec: 0.22, subBeats: 1 };
  }
  return null;
}

export class Metronome {
  /**
   * @param {{
   *   onTrigger?: ((event: { sec: number, cue: { type: string, freq: number, durationSec: number, subBeats: number }, remainMs: number }) => void) | null,
   *   audioContextFactory?: (() => AudioContext) | null
   * }} [options]
   */
  constructor({ onTrigger = null, audioContextFactory = null } = {}) {
    this.enabled = true;
    this.volume = 0.85;
    this._triggeredSeconds = new Set();
    this._audioCtx = null;
    this._onTrigger = onTrigger;
    this._audioContextFactory = audioContextFactory;
  }

  /**
   * 获取或惰性创建 AudioContext（兼容 webkitAudioContext）
   * @returns {AudioContext | null}
   */
  _ensureContext() {
    if (this._audioCtx) {
      return this._audioCtx;
    }
    if (typeof this._audioContextFactory === "function") {
      this._audioCtx = this._audioContextFactory();
      return this._audioCtx;
    }
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (typeof Ctor === "function") {
      try {
        this._audioCtx = new Ctor();
      } catch {
        this._audioCtx = null;
      }
    }
    return this._audioCtx;
  }

  /**
   * 在用户手势回调中解锁移动端 Safari / iOS / Chrome 音频上下文权限
   * @returns {AudioContext | null}
   */
  unlock() {
    const ctx = this._ensureContext();
    if (!ctx) return null;

    try {
      if (ctx.state === "suspended" && typeof ctx.resume === "function") {
        const res = ctx.resume();
        if (res && typeof res.catch === "function") {
          res.catch(() => {});
        }
      }

      // 播放一帧极短静音缓冲以彻底解锁 iOS / 移动端 Safari Web Audio
      if (typeof ctx.createBuffer === "function" && typeof ctx.createBufferSource === "function") {
        const buffer = ctx.createBuffer(1, 1, 22050);
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        source.start(0);
      }
    } catch {
      // 忽略受限环境下的解锁异常
    }

    return ctx;
  }

  /**
   * 清空已触发的整数秒记录（更改目标开票时间或重新演练时调用）
   */
  reset() {
    this._triggeredSeconds.clear();
  }

  /**
   * 主循环每帧调用，判定跨入最后 5~0 秒并精确触发一次合成音
   * @param {number} remainMs
   * @returns {{ sec: number, cue: { type: string, freq: number, durationSec: number, subBeats: number } } | null}
   */
  update(remainMs) {
    if (!this.enabled || typeof remainMs !== "number" || Number.isNaN(remainMs)) {
      return null;
    }
    if (remainMs > 5050 || remainMs < -300) {
      return null;
    }

    const sec = remainMs <= 15 ? 0 : Math.ceil(remainMs / 1000);
    if (this._triggeredSeconds.has(sec)) {
      return null;
    }

    const cue = getCueForSecond(sec);
    if (!cue) {
      return null;
    }

    this._triggeredSeconds.add(sec);

    if (typeof this._onTrigger === "function") {
      this._onTrigger({ sec, cue, remainMs });
    }

    const ctx = this._ensureContext();
    if (ctx) {
      this._scheduleCue(ctx, cue, ctx.currentTime, 0.5);
    }

    return { sec, cue };
  }

  /**
   * 自动解锁并调度紧凑试听序列：
   * 0s -> tick, 0.45s -> tick, 0.9s -> urgent 双拍, 1.5s -> go 高音叮
   */
  playPreview() {
    const ctx = this.unlock();
    if (!ctx) return false;

    const baseTime = ctx.currentTime;
    const sequence = [
      { offsetSec: 0, cue: getCueForSecond(5), subBeatGapSec: 0.5 },
      { offsetSec: 0.45, cue: getCueForSecond(4), subBeatGapSec: 0.5 },
      { offsetSec: 0.9, cue: getCueForSecond(1), subBeatGapSec: 0.3 },
      { offsetSec: 1.5, cue: getCueForSecond(0), subBeatGapSec: 0.5 },
    ];

    for (const item of sequence) {
      if (item.cue) {
        this._scheduleCue(ctx, item.cue, baseTime + item.offsetSec, item.subBeatGapSec);
      }
    }
    return true;
  }

  /**
   * 使用 OscillatorNode + GainNode 指数衰减包络调度单拍或双拍
   * @param {AudioContext} ctx
   * @param {{ type: string, freq: number, durationSec: number, subBeats: number }} cue
   * @param {number} startTime
   * @param {number} [subBeatGapSec=0.5]
   */
  _scheduleCue(ctx, cue, startTime, subBeatGapSec = 0.5) {
    const clampedVol = Math.max(0, Math.min(1, Number(this.volume) || 0));
    if (clampedVol <= 0.0001) return;

    try {
      if (ctx.state === "suspended" && typeof ctx.resume === "function") {
        const res = ctx.resume();
        if (res && typeof res.catch === "function") {
          res.catch(() => {});
        }
      }

      const peakGain = Math.max(0.0002, clampedVol);
      const beats = Math.max(1, cue.subBeats || 1);

      for (let i = 0; i < beats; i += 1) {
        const beatStart = startTime + i * subBeatGapSec;
        const attackEnd = beatStart + 0.004;
        const releaseEnd = beatStart + cue.durationSec;

        const osc = ctx.createOscillator();
        const gain = ctx.createGain();

        osc.type = cue.type === "go" ? "triangle" : "sine";
        osc.frequency.setValueAtTime(cue.freq, beatStart);

        // 极短线性起音 + 指数衰减防爆音包络（终点保持正数避免 Web Audio RangeError）
        gain.gain.setValueAtTime(0.0001, beatStart);
        gain.gain.linearRampToValueAtTime(peakGain, attackEnd);
        gain.gain.exponentialRampToValueAtTime(0.0001, releaseEnd);

        osc.connect(gain);
        gain.connect(ctx.destination);

        osc.start(beatStart);
        osc.stop(releaseEnd + 0.01);
      }
    } catch {
      // 忽略部分浏览器未激活状态下的调度错误
    }
  }
}
