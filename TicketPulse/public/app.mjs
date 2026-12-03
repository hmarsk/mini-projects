import { TimeSyncClient, formatClock, formatCountdown } from "./lib/time-sync.mjs";
import { Metronome } from "./lib/metronome.mjs";
import { FloatingWindowController } from "./lib/pip-float.mjs";

const STORAGE_KEYS = {
  leadMs: "ticketpulse.leadMs",
  metronomeEnabled: "ticketpulse.metronomeEnabled",
  volumePct: "ticketpulse.volumePct",
};

function readStorage(key, fallback) {
  try {
    const val = localStorage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // 忽略无痕/受限环境下的存储异常
  }
}

function clamp(num, min, max) {
  return Math.min(max, Math.max(min, num));
}

/**
 * 将毫秒时间戳格式化为 datetime-local 所需的本地 "YYYY-MM-DDTHH:mm:ss"
 */
function toDatetimeLocalValue(epochMs) {
  const d = new Date(epochMs);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}`;
}

/**
 * 计算默认目标时间：下一个整点或半点（若不足 90 秒则顺延下一个半小时）
 */
function computeNextHalfHourEpoch(nowMs) {
  const halfHourMs = 30 * 60 * 1000;
  let next = Math.ceil((nowMs + 1000) / halfHourMs) * halfHourMs;
  if (next - nowMs < 90_000) {
    next += halfHourMs;
  }
  return next;
}

function formatSignedMs(val) {
  const rounded = Math.round(val);
  return rounded > 0 ? `+${rounded}ms` : `${rounded}ms`;
}

// 实例化核心模块（严格遵循导入契约）
const syncClient = new TimeSyncClient({ endpoint: "/api/time" });
const metronome = new Metronome();
const pipCtrl = new FloatingWindowController();

// 绑定 DOM 引用
const els = {
  body: document.body,
  standardClock: document.getElementById("standard-clock"),
  syncBadge: document.getElementById("sync-badge"),
  btnResync: document.getElementById("btn-resync"),

  stagePhasePill: document.getElementById("stage-phase-pill"),
  targetSummary: document.getElementById("target-summary"),
  cdHms: document.getElementById("cd-hms"),
  cdMs: document.getElementById("cd-ms"),
  goBanner: document.getElementById("go-banner"),
  beatNodes: Array.from(document.querySelectorAll("#beat-strip .beat-node")),

  presetHint: document.getElementById("preset-hint"),
  targetDatetime: document.getElementById("target-datetime"),
  btnDrill8s: document.getElementById("btn-drill-8s"),
  btnPlus1m: document.getElementById("btn-plus-1m"),
  presetClockBtns: Array.from(document.querySelectorAll(".preset-clock-btn")),

  leadValueBadge: document.getElementById("lead-value-badge"),
  leadCapsules: Array.from(document.querySelectorAll(".capsule-btn[data-lead]")),
  leadSlider: document.getElementById("lead-slider"),

  pipStatusTag: document.getElementById("pip-status-tag"),
  btnPipToggle: document.getElementById("btn-pip-toggle"),
  pipHelperText: document.getElementById("pip-helper-text"),

  toggleMetronome: document.getElementById("toggle-metronome"),
  metronomeStateText: document.getElementById("metronome-state-text"),
  volumeSlider: document.getElementById("volume-slider"),
  volumeValue: document.getElementById("volume-value"),
  btnPreviewAudio: document.getElementById("btn-preview-audio"),
};

// 应用运行状态
let targetEpochMs = computeNextHalfHourEpoch(Date.now());
let lastPhase = "";
let lastActiveBeat = -2;
let lastPillText = "";
let lastBannerText = "";
let bgTimerId = null;

/**
 * 更新顶部授时状态徽章
 */
async function performTimeSync() {
  els.btnResync.disabled = true;
  els.syncBadge.className = "sync-badge syncing";
  els.syncBadge.textContent = "正在采样校准...";

  try {
    const result = await syncClient.sync(5);
    if (result.synced) {
      const rtt = Math.max(1, Math.round(result.rttMs ?? 0));
      const offsetStr = formatSignedMs(result.offsetMs);
      els.syncBadge.className = "sync-badge synced";
      els.syncBadge.textContent = `已校准 · RTT ${rtt}ms · 偏差 ${offsetStr}`;
    } else {
      els.syncBadge.className = "sync-badge fallback";
      els.syncBadge.textContent = "本地时钟回退 · 未连接授时服务";
    }
  } finally {
    els.btnResync.disabled = false;
    updateTargetSummaryText();
  }
}

/**
 * 更新目标时间与触发点摘要文案
 */
function updateTargetSummaryText() {
  const targetClock = formatClock(targetEpochMs);
  const lead = syncClient.leadMs;
  if (lead === 0) {
    els.targetSummary.textContent = `目标开票 ${targetClock}`;
  } else {
    const triggerClock = formatClock(targetEpochMs - lead);
    els.targetSummary.textContent = `目标 ${targetClock} · 提前量 ${formatSignedMs(lead)} (${triggerClock} 触发)`;
  }
}

/**
 * 设置新的目标开票时间戳并重置节拍器
 */
function setTargetEpoch(newEpochMs, { syncInput = true, hintText = "" } = {}) {
  if (!Number.isFinite(newEpochMs)) return;
  targetEpochMs = newEpochMs;
  metronome.reset();

  if (syncInput) {
    els.targetDatetime.value = toDatetimeLocalValue(targetEpochMs);
  }
  if (hintText) {
    els.presetHint.textContent = hintText;
  }
  updateTargetSummaryText();
}

/**
 * 应用提前量设置并持久化到 localStorage
 */
function applyLeadMs(rawLeadMs, { persist = true } = {}) {
  const lead = clamp(Math.round(Number(rawLeadMs) || 0), -200, 300);
  syncClient.leadMs = lead;
  metronome.reset();

  els.leadSlider.value = String(lead);
  els.leadValueBadge.textContent = lead > 0 ? `+${lead} ms` : `${lead} ms`;

  for (const btn of els.leadCapsules) {
    const btnVal = Number(btn.dataset.lead);
    btn.classList.toggle("active", btnVal === lead);
  }

  if (persist) {
    writeStorage(STORAGE_KEYS.leadMs, lead);
  }
  updateTargetSummaryText();
}

/**
 * 应用音频开关与音量设置
 */
function applyMetronomeSettings({ enabled, volumePct, persist = true }) {
  if (typeof enabled === "boolean") {
    metronome.enabled = enabled;
    els.toggleMetronome.checked = enabled;
    els.metronomeStateText.textContent = enabled ? "已开启" : "已静音";
    if (persist) {
      writeStorage(STORAGE_KEYS.metronomeEnabled, enabled);
    }
  }

  if (typeof volumePct === "number" && Number.isFinite(volumePct)) {
    const pct = clamp(Math.round(volumePct), 0, 100);
    metronome.volume = pct / 100;
    els.volumeSlider.value = String(pct);
    els.volumeValue.textContent = `${pct}%`;
    if (persist) {
      writeStorage(STORAGE_KEYS.volumePct, pct);
    }
  }
}

/**
 * 同步置顶悬浮窗按钮外观
 */
function syncPipButtonUI() {
  if (!pipCtrl.isSupported()) {
    els.btnPipToggle.disabled = true;
    els.btnPipToggle.textContent = "当前浏览器暂不支持画中画浮窗";
    els.pipStatusTag.textContent = "不可用";
    return;
  }

  if (pipCtrl.isActive) {
    els.btnPipToggle.classList.add("active-pip");
    els.btnPipToggle.textContent = "📌 关闭置顶悬浮窗（运行中）";
    els.pipStatusTag.textContent = "置顶激活中";
  } else {
    els.btnPipToggle.classList.remove("active-pip");
    els.btnPipToggle.textContent = "📌 开启置顶悬浮窗（画中画）";
    els.pipStatusTag.textContent = "画中画置顶";
  }
}

/**
 * 更新 5 秒节拍脉冲节点状态
 */
function updateBeatStrip(phase, activeBeat) {
  if (phase === lastPhase && activeBeat === lastActiveBeat) {
    return;
  }
  lastActiveBeat = activeBeat;

  for (const node of els.beatNodes) {
    const beat = Number(node.dataset.beat);
    const isActive =
      (phase === "final5" && beat === activeBeat) ||
      (phase === "go" && beat === 0);
    const isPassed =
      (phase === "final5" && beat > activeBeat && beat <= 5) ||
      (phase === "go" && beat >= 1);

    node.classList.toggle("active", isActive);
    node.classList.toggle("passed", !isActive && isPassed);
  }
}

/**
 * 单帧刷新逻辑：标准时钟、毫秒倒计时、阶段切换、音频节拍、画中画同步
 */
function renderTick() {
  const nowMs = syncClient.now();
  const clockText = formatClock(nowMs);
  els.standardClock.textContent = clockText;

  const remainMs = syncClient.remainingMs(targetEpochMs);
  metronome.update(remainMs);

  const cd = formatCountdown(remainMs);
  const countdownText = `${cd.hours}:${cd.minutes}:${cd.seconds}`;
  const millisText = `.${cd.millis}`;

  els.cdHms.textContent = countdownText;
  els.cdMs.textContent = millisText;

  let phase = "ready";
  let activeBeat = -1;
  let pillText = "🎯 备战待命";
  let bannerText = "等待进入最后 5 秒音频读秒区";
  let pipStatusLabel = "标准授时锁定";

  if (remainMs <= -3000) {
    phase = "idle";
    activeBeat = -1;
    pillText = "⏹ 目标时刻已过";
    bannerText = "点击下方「⚡ 8秒后实战演练」立即体验卡点手感";
    pipStatusLabel = "目标时刻已过";
  } else if (remainMs <= 0) {
    phase = "go";
    activeBeat = 0;
    pillText = "🚀 触发时刻已到";
    bannerText = "立即点击购买！";
    pipStatusLabel = "立即点击购买！";
  } else if (remainMs <= 5000) {
    phase = "final5";
    activeBeat = Math.ceil(remainMs / 1000);
    pillText =
      activeBeat === 1
        ? "🔥 最后 1 秒 · 双拍加密预警！"
        : `🔥 最后 ${activeBeat} 秒 · 跟随节拍准备点击`;
    bannerText = `⚡ 倒数 ${activeBeat} 秒 · 手指悬停购买按钮！`;
    pipStatusLabel = `倒数 ${activeBeat} 秒 · 准备点`;
  }

  if (phase !== lastPhase) {
    els.body.dataset.phase = phase;
  }
  updateBeatStrip(phase, activeBeat);
  lastPhase = phase;

  if (pillText !== lastPillText) {
    els.stagePhasePill.textContent = pillText;
    lastPillText = pillText;
  }

  if (bannerText !== lastBannerText) {
    els.goBanner.textContent = phase === "go" ? `🚀 ${bannerText}` : bannerText;
    lastBannerText = bannerText;
  }

  if (pipCtrl.isActive) {
    pipCtrl.renderFrame({
      countdownText,
      millisText,
      statusLabel: pipStatusLabel,
      phase,
      clockText,
    });
  }
}

/**
 * 启动前台 rAF 循环，并在页面后台化或开启浮窗时补充高频定时器防节流
 */
function startLoops() {
  function frame() {
    renderTick();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  function syncBackgroundTimer() {
    const needBgTick = document.hidden || pipCtrl.isActive;
    if (needBgTick && bgTimerId === null) {
      bgTimerId = setInterval(renderTick, 33);
    } else if (!needBgTick && bgTimerId !== null) {
      clearInterval(bgTimerId);
      bgTimerId = null;
    }
  }

  document.addEventListener("visibilitychange", syncBackgroundTimer);
  return syncBackgroundTimer;
}

/**
 * 初始化读取持久化配置与绑定全部交互事件
 */
function initApp() {
  const savedLead = Number(readStorage(STORAGE_KEYS.leadMs, "0"));
  const savedEnabled = readStorage(STORAGE_KEYS.metronomeEnabled, "true") !== "false";
  const savedVolPct = Number(readStorage(STORAGE_KEYS.volumePct, "85"));

  applyLeadMs(Number.isFinite(savedLead) ? savedLead : 0, { persist: false });
  applyMetronomeSettings({
    enabled: savedEnabled,
    volumePct: Number.isFinite(savedVolPct) ? savedVolPct : 85,
    persist: false,
  });

  setTargetEpoch(computeNextHalfHourEpoch(syncClient.now()), {
    syncInput: true,
    hintText: "已默认设为最近半点/整点",
  });

  syncPipButtonUI();
  const refreshBgTimer = startLoops();

  // 重新校准网络时间
  els.btnResync.addEventListener("click", () => {
    metronome.unlock();
    performTimeSync();
  });

  // 手动编辑日期时间输入框
  els.targetDatetime.addEventListener("change", () => {
    metronome.unlock();
    const parsed = new Date(els.targetDatetime.value).getTime();
    if (Number.isFinite(parsed)) {
      setTargetEpoch(parsed, { syncInput: false, hintText: "自定义开票时刻已锁定" });
    }
  });

  // ⚡ 8秒后实战演练：设为 syncClient.now() + 8000 并自动解锁开启节拍器
  els.btnDrill8s.addEventListener("click", () => {
    metronome.unlock();
    if (!metronome.enabled) {
      applyMetronomeSettings({ enabled: true });
    }
    const drillTarget = syncClient.now() + 8000;
    setTargetEpoch(drillTarget, {
      syncInput: true,
      hintText: "⚡ 8秒实战演练中 · 请听最后5秒节拍",
    });
  });

  // +1分钟快捷预设
  els.btnPlus1m.addEventListener("click", () => {
    metronome.unlock();
    const nextMin = Math.floor(syncClient.now() / 1000) * 1000 + 60_000;
    setTargetEpoch(nextMin, {
      syncInput: true,
      hintText: "已设为 1 分钟后开票",
    });
  });

  // 常用抢票整点预设（10:00:00 / 12:00:00 / 20:00:00）
  for (const btn of els.presetClockBtns) {
    btn.addEventListener("click", () => {
      metronome.unlock();
      const clockStr = btn.dataset.clock || "20:00:00";
      const [hh, mm, ss] = clockStr.split(":").map((n) => Number(n) || 0);
      const now = syncClient.now();
      const candidate = new Date(now);
      candidate.setHours(hh, mm, ss, 0);

      let labelPrefix = "今日";
      if (candidate.getTime() <= now) {
        candidate.setDate(candidate.getDate() + 1);
        labelPrefix = "明日";
      }

      setTargetEpoch(candidate.getTime(), {
        syncInput: true,
        hintText: `已锁定${labelPrefix} ${clockStr}`,
      });
    });
  }

  // 提前量快捷胶囊与滑块
  for (const btn of els.leadCapsules) {
    btn.addEventListener("click", () => {
      metronome.unlock();
      applyLeadMs(Number(btn.dataset.lead));
    });
  }

  els.leadSlider.addEventListener("input", () => {
    applyLeadMs(Number(els.leadSlider.value));
  });

  // 置顶悬浮窗开关
  els.btnPipToggle.addEventListener("click", async () => {
    metronome.unlock();
    try {
      await pipCtrl.toggle({
        onClose: () => {
          syncPipButtonUI();
          refreshBgTimer();
        },
      });
      syncPipButtonUI();
      refreshBgTimer();
      renderTick();
    } catch {
      els.pipHelperText.textContent =
        "开启悬浮窗失败：请确认浏览器允许画中画权限，并在页面点击后重试。";
      syncPipButtonUI();
    }
  });

  // 音频节拍器开关、音量与试听
  els.toggleMetronome.addEventListener("change", () => {
    if (els.toggleMetronome.checked) {
      metronome.unlock();
    }
    applyMetronomeSettings({ enabled: els.toggleMetronome.checked });
  });

  els.volumeSlider.addEventListener("input", () => {
    applyMetronomeSettings({ volumePct: Number(els.volumeSlider.value) });
  });

  els.btnPreviewAudio.addEventListener("click", () => {
    if (!metronome.enabled) {
      applyMetronomeSettings({ enabled: true });
    }
    metronome.playPreview();
  });

  // 启动首次多轮网络授时校准
  performTimeSync();
}

initApp();
