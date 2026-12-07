import { CATEGORIES, HERITAGE_ITEMS } from "./data/heritage82.js";
import {
  buildShareText,
  computeStats,
  decodeShareCode,
  encodeShareCode,
  filterItems,
  getProvinces,
  groupByProvince,
  toggleItemStatus,
} from "./core/checkin.js";
import { renderSharePoster } from "./lib/poster.js";

const STORAGE_STATUS_KEY = "feiyifood.statusMap.v1";
const STORAGE_NICK_KEY = "feiyifood.nickname.v1";
const STORAGE_VIEW_KEY = "feiyifood.viewMode.v1";

const isWeChat = /MicroMessenger/i.test(navigator.userAgent || "");

const state = {
  statusMap: loadJSON(STORAGE_STATUS_KEY, {}),
  nickname: loadStr(STORAGE_NICK_KEY, ""),
  viewMode: loadStr(STORAGE_VIEW_KEY, "province"), // 默认按省份分组排列
  category: "全部",
  province: "全部省份",
  filterMode: "all",
  query: "",
  latestPosterDataUrl: "",
};

const els = {
  statEaten: document.getElementById("stat-eaten"),
  statWant: document.getElementById("stat-want"),
  statProvinces: document.getElementById("stat-provinces"),
  statPercent: document.getElementById("stat-percent"),
  progressFill: document.getElementById("progress-fill"),
  rankTitle: document.getElementById("rank-title"),
  rankDesc: document.getElementById("rank-desc"),
  searchInput: document.getElementById("search-input"),
  provinceSelect: document.getElementById("province-select"),
  categoryChips: document.getElementById("category-chips"),
  statusTabs: Array.from(document.querySelectorAll(".tab-btn")),
  btnViewProvince: document.getElementById("btn-view-province"),
  btnViewId: document.getElementById("btn-view-id"),
  resultMeta: document.getElementById("result-meta"),
  cardsContainer: document.getElementById("cards-container"),

  btnPoster: document.getElementById("btn-poster"),
  btnCopyText: document.getElementById("btn-copy-text"),
  btnBackup: document.getElementById("btn-backup"),

  posterModal: document.getElementById("poster-modal"),
  btnClosePoster: document.getElementById("btn-close-poster"),
  nicknameInput: document.getElementById("nickname-input"),
  btnRefreshPoster: document.getElementById("btn-refresh-poster"),
  posterImg: document.getElementById("poster-img"),
  posterCanvas: document.getElementById("poster-canvas"),
  btnDownloadPoster: document.getElementById("btn-download-poster"),
  btnCopyModalText: document.getElementById("btn-copy-modal-text"),
  posterTip: document.getElementById("poster-tip"),

  backupModal: document.getElementById("backup-modal"),
  btnCloseBackup: document.getElementById("btn-close-backup"),
  backupTextarea: document.getElementById("backup-textarea"),
  btnCopyCode: document.getElementById("btn-copy-code"),
  btnImportCode: document.getElementById("btn-import-code"),

  toast: document.getElementById("toast"),
};

let toastTimer = null;

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add("hidden"), 2000);
}

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function loadStr(key, fallback) {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function saveStr(key, val) {
  try {
    localStorage.setItem(key, val);
  } catch {}
}

function initFilters() {
  for (const prov of getProvinces(HERITAGE_ITEMS)) {
    const opt = document.createElement("option");
    opt.value = prov;
    opt.textContent = prov;
    els.provinceSelect.appendChild(opt);
  }

  for (const cat of CATEGORIES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `chip${cat === state.category ? " active" : ""}`;
    btn.textContent = cat;
    btn.dataset.category = cat;
    btn.addEventListener("click", () => {
      state.category = cat;
      for (const node of els.categoryChips.children) {
        node.classList.toggle("active", node.dataset.category === cat);
      }
      renderList();
    });
    els.categoryChips.appendChild(btn);
  }

  syncViewSwitchUI();

  if (isWeChat) {
    els.btnDownloadPoster.textContent = "长按上方图片保存";
    els.posterTip.textContent = "微信内不支持直接触发下载，请长按上方高清海报即可保存相册或转发好友！";
  }
}

function syncViewSwitchUI() {
  els.btnViewProvince.classList.toggle("active", state.viewMode === "province");
  els.btnViewId.classList.toggle("active", state.viewMode === "id");
}

function renderSummary() {
  const stats = computeStats(state.statusMap, HERITAGE_ITEMS);
  els.statEaten.textContent = String(stats.eatenCount);
  els.statWant.textContent = String(stats.wantCount);
  els.statProvinces.textContent = String(stats.provincesCount);
  els.statPercent.textContent = `${stats.percent}%`;
  els.progressFill.style.width = `${stats.percent}%`;
  els.rankTitle.textContent = stats.rank.title;
  els.rankDesc.textContent = stats.rank.desc;

  els.statusTabs.forEach((btn) => {
    const m = btn.dataset.mode;
    if (m === "all") btn.textContent = `全部 (${stats.total})`;
    else if (m === "eaten") btn.textContent = `已吃 (${stats.eatenCount})`;
    else if (m === "want") btn.textContent = `想吃 (${stats.wantCount})`;
    else if (m === "todo") btn.textContent = `未打 (${stats.total - stats.eatenCount - stats.wantCount})`;
  });
}

function createFoodCard(item, hideProvinceBadge = false) {
  const st = state.statusMap[item.id] || "none";
  const card = document.createElement("article");
  card.className = `food-card${st === "eaten" ? " is-eaten" : st === "want" ? " is-want" : ""}`;

  const stampHtml = st === "eaten" ? `<div class="card-stamp" aria-hidden="true">已尝</div>` : "";
  const provHtml = hideProvinceBadge ? "" : `<span class="badge-prov">${item.province}</span>`;
  card.innerHTML = `
    ${stampHtml}
    <div>
      <div class="card-meta-row">
        <span class="badge-num">#${String(item.id).padStart(2, "0")}</span>
        ${provHtml}
        <span class="badge-tag">${item.tag}</span>
      </div>
      <h3 class="card-name">${item.shortName}</h3>
      <p class="card-full">${item.fullName}</p>
    </div>
    <div class="card-actions">
      <button type="button" class="act-btn${st === "eaten" ? " active-eaten" : ""}" data-act="eaten" data-id="${item.id}">
        ${st === "eaten" ? "✓ 已吃过" : "吃过"}
      </button>
      <button type="button" class="act-btn${st === "want" ? " active-want" : ""}" data-act="want" data-id="${item.id}">
        ${st === "want" ? "★ 已加心愿" : "想吃"}
      </button>
    </div>
  `;
  return card;
}

function renderList() {
  const matched = filterItems(HERITAGE_ITEMS, state.statusMap, {
    category: state.category,
    province: state.province,
    filterMode: state.filterMode,
    query: state.query,
  });

  els.cardsContainer.innerHTML = "";

  if (matched.length === 0) {
    els.resultMeta.textContent = "共 0 项匹配结果";
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "没有找到符合条件的非遗美食，试试切换筛选条件吧～";
    els.cardsContainer.appendChild(empty);
    return;
  }

  if (state.viewMode === "province") {
    const groups = groupByProvince(matched, state.statusMap);
    els.resultMeta.textContent = `按省份分组 · 共 ${groups.length} 个地区，${matched.length} 项非遗美食`;
    const frag = document.createDocumentFragment();

    for (const group of groups) {
      const section = document.createElement("section");
      section.className = "province-group";

      const allDone = group.eatenCount === group.totalCount && group.totalCount > 0;
      const header = document.createElement("div");
      header.className = "province-header";
      header.innerHTML = `
        <div class="province-title-wrap">
          <h2 class="province-name">${group.province}</h2>
          <span class="province-count">${group.totalCount} 项</span>
        </div>
        <span class="province-progress-pill${allDone ? " all-done" : ""}">
          ${allDone ? "✓ 已全制霸" : `已尝 ${group.eatenCount} / ${group.totalCount}`}
        </span>
      `;
      section.appendChild(header);

      const grid = document.createElement("div");
      grid.className = "cards-grid";
      for (const item of group.items) {
        grid.appendChild(createFoodCard(item, true));
      }
      section.appendChild(grid);
      frag.appendChild(section);
    }

    els.cardsContainer.appendChild(frag);
  } else {
    els.resultMeta.textContent = `按官方编号排序 · 共 ${matched.length} 项非遗美食`;
    const grid = document.createElement("div");
    grid.className = "cards-grid";
    for (const item of matched) {
      grid.appendChild(createFoodCard(item, false));
    }
    els.cardsContainer.appendChild(grid);
  }
}

function updatePosterPreview() {
  const stats = computeStats(state.statusMap, HERITAGE_ITEMS);
  state.latestPosterDataUrl = renderSharePoster(els.posterCanvas, {
    stats,
    nickname: state.nickname,
  });
  els.posterImg.src = state.latestPosterDataUrl;
}

async function copyText(text, okMsg) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(okMsg);
      return;
    }
  } catch {}
  // 微信/旧版移动端浏览器剪贴板兜底
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
    showToast(okMsg);
  } catch {
    showToast("复制失败，请手动选中复制");
  }
  document.body.removeChild(ta);
}

function bindEvents() {
  els.cardsContainer.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const act = btn.dataset.act;
    state.statusMap = toggleItemStatus(state.statusMap, id, act);
    saveStr(STORAGE_STATUS_KEY, JSON.stringify(state.statusMap));
    renderSummary();
    renderList();
  });

  els.searchInput.addEventListener("input", () => {
    state.query = els.searchInput.value;
    renderList();
  });

  els.provinceSelect.addEventListener("change", () => {
    state.province = els.provinceSelect.value;
    renderList();
  });

  els.statusTabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filterMode = btn.dataset.mode;
      els.statusTabs.forEach((t) => t.classList.toggle("active", t === btn));
      renderList();
    });
  });

  els.btnViewProvince.addEventListener("click", () => {
    state.viewMode = "province";
    saveStr(STORAGE_VIEW_KEY, "province");
    syncViewSwitchUI();
    renderList();
  });

  els.btnViewId.addEventListener("click", () => {
    state.viewMode = "id";
    saveStr(STORAGE_VIEW_KEY, "id");
    syncViewSwitchUI();
    renderList();
  });

  els.btnPoster.addEventListener("click", () => {
    els.nicknameInput.value = state.nickname;
    updatePosterPreview();
    els.posterModal.classList.remove("hidden");
  });

  els.btnClosePoster.addEventListener("click", () => els.posterModal.classList.add("hidden"));
  els.posterModal.addEventListener("click", (e) => {
    if (e.target === els.posterModal) els.posterModal.classList.add("hidden");
  });

  els.btnRefreshPoster.addEventListener("click", () => {
    state.nickname = els.nicknameInput.value.trim();
    saveStr(STORAGE_NICK_KEY, state.nickname);
    updatePosterPreview();
    showToast("海报已更新");
  });

  els.btnDownloadPoster.addEventListener("click", () => {
    if (isWeChat) {
      showToast("请直接长按上方海报图片保存相册！");
      return;
    }
    if (!state.latestPosterDataUrl) updatePosterPreview();
    const a = document.createElement("a");
    a.href = state.latestPosterDataUrl;
    a.download = "中餐非遗82项打卡战绩.png";
    a.click();
    showToast("已开始下载高清海报");
  });

  const handleCopyShareText = () => {
    const stats = computeStats(state.statusMap, HERITAGE_ITEMS);
    copyText(buildShareText(stats, state.nickname), "已复制打卡文案，去发朋友圈吧！");
  };
  els.btnCopyText.addEventListener("click", handleCopyShareText);
  els.btnCopyModalText.addEventListener("click", handleCopyShareText);

  els.btnBackup.addEventListener("click", () => {
    els.backupTextarea.value = encodeShareCode(state.statusMap, state.nickname);
    els.backupModal.classList.remove("hidden");
  });

  els.btnCloseBackup.addEventListener("click", () => els.backupModal.classList.add("hidden"));
  els.backupModal.addEventListener("click", (e) => {
    if (e.target === els.backupModal) els.backupModal.classList.add("hidden");
  });

  els.btnCopyCode.addEventListener("click", () => {
    copyText(encodeShareCode(state.statusMap, state.nickname), "备份码已复制");
  });

  els.btnImportCode.addEventListener("click", () => {
    try {
      const { nickname, statusMap } = decodeShareCode(els.backupTextarea.value);
      state.statusMap = statusMap;
      if (nickname) {
        state.nickname = nickname;
        saveStr(STORAGE_NICK_KEY, state.nickname);
      }
      saveStr(STORAGE_STATUS_KEY, JSON.stringify(state.statusMap));
      renderSummary();
      renderList();
      els.backupModal.classList.add("hidden");
      showToast("进度已成功导入恢复！");
    } catch {
      showToast("备份码格式不正确，请检查是否完整复制");
    }
  });
}

initFilters();
bindEvents();
renderSummary();
renderList();
