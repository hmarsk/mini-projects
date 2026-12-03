/**
 * TicketPulse 跨端置顶悬浮倒计时小窗控制器
 * - 桌面 Chrome / Edge 优先采用 Document Picture-in-Picture (320x168 置顶 DOM 浮窗)
 * - Safari / iOS / 移动端浏览器自动回退至 Canvas (480x260) + Video Picture-in-Picture 画中画流
 */

const PHASE_THEMES = {
  idle: {
    bgStart: "#0f172a",
    bgEnd: "#1e293b",
    border: "#334155",
    badgeBg: "rgba(148, 163, 184, 0.18)",
    badgeText: "#cbd5e1",
    mainText: "#f8fafc",
    millisText: "#94a3b8",
    subText: "#94a3b8",
  },
  ready: {
    bgStart: "#090d16",
    bgEnd: "#111827",
    border: "#0284c7",
    badgeBg: "rgba(56, 189, 248, 0.16)",
    badgeText: "#38bdf8",
    mainText: "#f8fafc",
    millisText: "#38bdf8",
    subText: "#94a3b8",
  },
  final5: {
    bgStart: "#7c2d12",
    bgEnd: "#dc2626",
    border: "#fb923c",
    badgeBg: "rgba(254, 215, 170, 0.22)",
    badgeText: "#ffedd5",
    mainText: "#ffffff",
    millisText: "#fde047",
    subText: "#fed7aa",
  },
  go: {
    bgStart: "#064e3b",
    bgEnd: "#059669",
    border: "#34d399",
    badgeBg: "rgba(209, 250, 229, 0.24)",
    badgeText: "#ecfdf5",
    mainText: "#ffffff",
    millisText: "#a7f3d0",
    subText: "#d1fae5",
  },
};

function normalizeState(state = {}) {
  const phase = state.phase && PHASE_THEMES[state.phase] ? state.phase : "ready";
  const countdownText = String(state.countdownText ?? "00:00:00");
  const rawMillis = String(state.millisText ?? "000");
  const millisFormatted = countdownText.includes(".")
    ? ""
    : rawMillis.startsWith(".")
      ? rawMillis
      : `.${rawMillis}`;
  const statusLabel = String(
    state.statusLabel ??
      (phase === "go"
        ? "立即点击！"
        : phase === "final5"
          ? "最后冲刺读秒"
          : phase === "idle"
            ? "等待设定目标"
            : "标准授时锁定")
  );
  const clockText = String(state.clockText ?? "--:--:--.---");

  return {
    countdownText,
    millisFormatted,
    statusLabel,
    phase,
    clockText,
  };
}

export class FloatingWindowController {
  constructor() {
    /** @type {boolean} */
    this.isActive = false;
    /** @type {"none" | "doc-pip" | "video-pip"} */
    this.mode = "none";

    this._onClose = null;
    this._pipWindow = null;
    this._docRefs = null;
    this._canvas = null;
    this._ctx2d = null;
    this._video = null;
    this._stream = null;
    this._closing = false;
    this._lastState = normalizeState();
    this._boundPageHide = () => this.close();
  }

  /**
   * 检测当前浏览器是否支持 Document PiP 或 Canvas+Video PiP（含 Safari WebKit PiP）
   * @returns {boolean}
   */
  isSupported() {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return false;
    }

    if (
      "documentPictureInPicture" in window &&
      typeof window.documentPictureInPicture?.requestWindow === "function"
    ) {
      return true;
    }

    const canvasProto = globalThis.HTMLCanvasElement?.prototype;
    const hasCaptureStream = Boolean(
      canvasProto &&
        (typeof canvasProto.captureStream === "function" ||
          typeof canvasProto.mozCaptureStream === "function")
    );

    const standardVideoPiP = Boolean(document.pictureInPictureEnabled);
    const webkitVideoPiP = Boolean(
      typeof globalThis.HTMLVideoElement !== "undefined" &&
        typeof globalThis.HTMLVideoElement.prototype?.webkitSetPresentationMode === "function"
    );

    return hasCaptureStream && (standardVideoPiP || webkitVideoPiP);
  }

  /**
   * 切换置顶悬浮窗开关状态
   * @param {{ onClose?: (() => void) | null }} [options]
   * @returns {Promise<boolean>} 当前是否处于激活态
   */
  async toggle({ onClose = null } = {}) {
    if (this.isActive) {
      this.close();
      return false;
    }

    if (!this.isSupported()) {
      return false;
    }

    this._onClose = typeof onClose === "function" ? onClose : null;

    if (
      "documentPictureInPicture" in window &&
      typeof window.documentPictureInPicture?.requestWindow === "function"
    ) {
      try {
        await this._openDocumentPiP();
        return this.isActive;
      } catch {
        // 若 Document PiP 请求失败，继续尝试 Video PiP 回退
      }
    }

    await this._openVideoPiP();
    return this.isActive;
  }

  /**
   * 桌面 Chrome / Edge Document Picture-in-Picture 模式
   */
  async _openDocumentPiP() {
    const pipWin = await window.documentPictureInPicture.requestWindow({
      width: 320,
      height: 168,
    });

    const doc = pipWin.document;
    doc.head.innerHTML = "";
    doc.body.innerHTML = "";

    const titleEl = doc.createElement("title");
    titleEl.textContent = "TicketPulse 毫秒浮窗";
    doc.head.appendChild(titleEl);

    const styleEl = doc.createElement("style");
    styleEl.textContent = `
      * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
      html, body {
        width: 100%;
        height: 100%;
        overflow: hidden;
        font-family: ui-monospace, "Cascadia Mono", "SF Mono", "JetBrains Mono", Consolas, system-ui, sans-serif;
      }
      .pip-root {
        width: 100%;
        height: 100%;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        padding: 12px 14px;
        border: 2px solid #0284c7;
        color: #f8fafc;
        transition: background 120ms ease, border-color 120ms ease;
      }
      .pip-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 11px;
        font-family: system-ui, -apple-system, sans-serif;
      }
      .pip-badge {
        padding: 2px 8px;
        border-radius: 999px;
        font-weight: 700;
        letter-spacing: 0.02em;
        white-space: nowrap;
      }
      .pip-clock {
        font-family: ui-monospace, "SF Mono", Consolas, monospace;
        font-variant-numeric: tabular-nums;
        font-size: 11px;
        opacity: 0.92;
      }
      .pip-main {
        display: flex;
         flex-direction: column;
        align-items: center;
        justify-content: center;
        flex: 1;
        text-align: center;
      }
      .pip-countdown-row {
        display: flex;
        align-items: baseline;
        justify-content: center;
        font-variant-numeric: tabular-nums;
        letter-spacing: -0.02em;
        line-height: 1;
      }
      .pip-hms {
        font-size: 36px;
        font-weight: 800;
      }
      .pip-ms {
        font-size: 22px;
        font-weight: 700;
        margin-left: 2px;
      }
      .pip-go-banner {
        display: none;
        margin-top: 6px;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 20px;
        font-weight: 900;
        letter-spacing: 0.04em;
        color: #ffffff;
      }
      .pip-root[data-phase="go"] .pip-hms {
        font-size: 28px;
      }
      .pip-root[data-phase="go"] .pip-ms {
        font-size: 18px;
      }
      .pip-root[data-phase="go"] .pip-go-banner {
        display: block;
      }
    `;
    doc.head.appendChild(styleEl);

    const root = doc.createElement("div");
    root.className = "pip-root";

    const top = doc.createElement("div");
    top.className = "pip-top";

    const badge = doc.createElement("span");
    badge.className = "pip-badge";

    const clock = doc.createElement("span");
    clock.className = "pip-clock";

    top.append(badge, clock);

    const main = doc.createElement("div");
    main.className = "pip-main";

    const row = doc.createElement("div");
    row.className = "pip-countdown-row";

    const hms = doc.createElement("span");
    hms.className = "pip-hms";

    const ms = doc.createElement("span");
    ms.className = "pip-ms";

    row.append(hms, ms);

    const goBanner = doc.createElement("div");
    goBanner.className = "pip-go-banner";
    goBanner.textContent = "立即点击！";

    main.append(row, goBanner);
    root.append(top, main);
    doc.body.appendChild(root);

    this._pipWindow = pipWin;
    this._docRefs = { root, badge, clock, hms, ms, goBanner };
    this.isActive = true;
    this.mode = "doc-pip";

    pipWin.addEventListener("pagehide", () => this._cleanupAndNotify());
    window.addEventListener("pagehide", this._boundPageHide, { once: true });

    this.renderFrame(this._lastState);
  }

  /**
   * Safari / iOS / 移动端浏览器离屏 Canvas + Video Picture-in-Picture 回退模式
   */
  async _openVideoPiP() {
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 260;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) {
      throw new Error("Canvas 2D context unavailable");
    }

    this._canvas = canvas;
    this._ctx2d = ctx2d;
    this._drawCanvasFrame(this._lastState);

    const stream =
      typeof canvas.captureStream === "function"
        ? canvas.captureStream(30)
        : canvas.mozCaptureStream(30);

    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.setAttribute("muted", "");
    video.setAttribute("playsinline", "");
    video.setAttribute("webkit-playsinline", "");
    video.style.cssText =
      "position:fixed;right:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1;";

    document.body.appendChild(video);
    video.srcObject = stream;

    await video.play();
    if (video.readyState < 1) {
      await new Promise((resolve) => {
        video.addEventListener("loadedmetadata", resolve, { once: true });
      });
    }

    if (typeof video.requestPictureInPicture === "function") {
      await video.requestPictureInPicture();
    } else if (
      typeof video.webkitSupportsPresentationMode === "function" &&
      video.webkitSupportsPresentationMode("picture-in-picture")
    ) {
      video.webkitSetPresentationMode("picture-in-picture");
    } else {
      video.remove();
      stream.getTracks().forEach((t) => t.stop());
      throw new Error("Video Picture-in-Picture not supported");
    }

    this._video = video;
    this._stream = stream;
    this.isActive = true;
    this.mode = "video-pip";

    video.addEventListener("leavepictureinpicture", () => this._cleanupAndNotify());
    video.addEventListener("webkitpresentationmodechanged", () => {
      if (video.webkitPresentationMode !== "picture-in-picture") {
        this._cleanupAndNotify();
      }
    });
    window.addEventListener("pagehide", this._boundPageHide, { once: true });

    this.renderFrame(this._lastState);
  }

  /**
   * 同步更新 Document PiP DOM 或重绘 Canvas 视频帧
   * @param {{
   *   countdownText?: string,
   *   millisText?: string,
   *   statusLabel?: string,
   *   phase?: "idle" | "ready" | "final5" | "go",
   *   clockText?: string
   * }} state
   */
  renderFrame(state = {}) {
    const norm = normalizeState(state);
    this._lastState = norm;

    if (!this.isActive) return;

    if (this.mode === "doc-pip" && this._docRefs) {
      const theme = PHASE_THEMES[norm.phase];
      const { root, badge, clock, hms, ms, goBanner } = this._docRefs;

      root.dataset.phase = norm.phase;
      root.style.background = `linear-gradient(145deg, ${theme.bgStart}, ${theme.bgEnd})`;
      root.style.borderColor = theme.border;

      badge.style.background = theme.badgeBg;
      badge.style.color = theme.badgeText;
      badge.textContent = norm.statusLabel;

      clock.style.color = theme.subText;
      clock.textContent = norm.clockText;

      hms.style.color = theme.mainText;
      ms.style.color = theme.millisText;

      if (norm.phase === "go") {
        hms.textContent = "00:00:00";
        ms.textContent = ".000";
        goBanner.textContent = "立即点击！";
      } else {
        hms.textContent = norm.countdownText;
        ms.textContent = norm.millisFormatted;
      }
    } else if (this.mode === "video-pip" && this._ctx2d) {
      this._drawCanvasFrame(norm);
      const track = this._stream?.getVideoTracks?.()[0];
      if (track && typeof track.requestFrame === "function") {
        track.requestFrame();
      }
    }
  }

  /**
   * 在 480x260 画布上绘制高对比度毫秒倒计时帧
   * @param {ReturnType<typeof normalizeState>} norm
   */
  _drawCanvasFrame(norm) {
    const ctx = this._ctx2d;
    if (!ctx || !this._canvas) return;

    const w = this._canvas.width;
    const h = this._canvas.height;
    const theme = PHASE_THEMES[norm.phase];

    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, theme.bgStart);
    grad.addColorStop(1, theme.bgEnd);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 6;
    ctx.strokeRect(3, 3, w - 6, h - 6);

    // 顶部状态标签与标准时钟
    ctx.fillStyle = theme.badgeText;
    ctx.font = 'bold 20px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    ctx.fillText(norm.statusLabel, 22, 20);

    ctx.fillStyle = theme.subText;
    ctx.font = '18px ui-monospace, "SF Mono", Consolas, monospace';
    ctx.textAlign = "right";
    ctx.fillText(norm.clockText, w - 22, 22);

    // 核心倒计时区域
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    if (norm.phase === "go") {
      ctx.fillStyle = theme.mainText;
      ctx.font = 'bold 46px ui-monospace, "SF Mono", Consolas, monospace';
      ctx.fillText("00:00:00.000", w / 2, h / 2 - 14);

      ctx.fillStyle = "#ffffff";
      ctx.font = '900 38px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText("立即点击！", w / 2, h / 2 + 44);
    } else {
      const fullText = `${norm.countdownText}${norm.millisFormatted}`;
      ctx.fillStyle = theme.mainText;
      ctx.font = 'bold 56px ui-monospace, "SF Mono", Consolas, monospace';
      ctx.fillText(fullText, w / 2, h / 2 + 12);
    }
  }

  /**
   * 安全关闭置顶悬浮窗并释放媒体资源
   */
  close() {
    if (this._closing) return;
    this._closing = true;

    try {
      if (this._pipWindow && !this._pipWindow.closed) {
        this._pipWindow.close();
      }
    } catch {
      // 忽略关闭异常
    }

    try {
      if (
        typeof document !== "undefined" &&
        this._video &&
        document.pictureInPictureElement === this._video &&
        typeof document.exitPictureInPicture === "function"
      ) {
        const p = document.exitPictureInPicture();
        if (p && typeof p.catch === "function") p.catch(() => {});
      } else if (
        this._video &&
        typeof this._video.webkitSetPresentationMode === "function" &&
        this._video.webkitPresentationMode === "picture-in-picture"
      ) {
        this._video.webkitSetPresentationMode("inline");
      }
    } catch {
      // 忽略退出异常
    }

    this._cleanupAndNotify();
    this._closing = false;
  }

  _cleanupAndNotify() {
    const wasActive = this.isActive;
    const cb = this._onClose;

    this.isActive = false;
    this.mode = "none";
    this._onClose = null;
    this._pipWindow = null;
    this._docRefs = null;

    if (this._stream) {
      try {
        this._stream.getTracks().forEach((track) => track.stop());
      } catch {
        // ignore
      }
      this._stream = null;
    }

    if (this._video) {
      try {
        this._video.pause();
        this._video.srcObject = null;
        this._video.remove();
      } catch {
        // ignore
      }
      this._video = null;
    }

    this._canvas = null;
    this._ctx2d = null;

    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this._boundPageHide);
    }

    if (wasActive && typeof cb === "function") {
      try {
        cb();
      } catch {
        // ignore callback error
      }
    }
  }
}
