import { CATEGORIES, HERITAGE_ITEMS } from "./data/heritage82.mjs";
import {
  buildShareText,
  computeStats,
  decodeShareCode,
  encodeShareCode,
  filterItems,
  getProvinces,
  toggleItemStatus,
} from "./core/checkin.mjs";
import { renderSharePoster } from "./lib/poster.mjs";

const STORAGE_STATUS_KEY = "feiyifood.statusMap.v1";
const STORAGE_NICK_KEY = "feiyifood.nickname.v1";

const state = {
  statusMap: loadStatusMap(),
  nickname: loadNickname(),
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
  resultMeta: document.getElementById("result-meta"),
  cardsGrid: document.getElementById("cards-grid"),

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

function loadStatusMap() {
  try {
    const raw = localStorage.getItem(STORAGE_STATUS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveStatusMap() {
  try {
    localStorage.setItem(STORAGE_STATUS_KEY, JSON.stringify(state.statusMap));
  } catch {}
}

function loadNickname() {
  try {
    return localStorage.getItem(STORAGE_NICK_KEY) || "";
  } catch {
    return "";
  }
}

function saveNickname() {
  try {
    localStorage.setItem(STORAGE_NICK_KEY, state.nickname);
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

  // 更新状态 Tab 计数
  els.statusTabs.forEach((btn) => {
    const m = btn.dataset.mode;
    if (m === "all") btn.textContent = `全部 (${stats.total})`;
    else if (m === "eaten") btn.textContent = `已吃过 (${stats.eatenCount})`;
    else if (m === "want") btn.textContent = `想吃 (${stats.wantCount})`;
    else if (m === "todo") btn.textContent = `未打卡 (${stats.total - stats.eatenCount - stats.wantCount})`;
  });
}

function renderList() {
  const matched = filterItems(HERITAGE_ITEMS, state.statusMap, {
    category: state.category,
    province: state.province,
    filterMode: state.filterMode,
    query: state.query,
  });

  els.resultMeta.textContent = `当前筛选共 ${matched.length} 项非遗美食`;
  els.cardsGrid.innerHTML = "";

  if (matched.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "没有找到符合条件的非遗美食，试试切换筛选条件吧～";
    els.cardsGrid.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of matched) {
    const st = state.statusMap[item.id] || "none";
    const card = document.createElement("article");
    card.className = `food-card${st === "eaten" ? " is-eaten" : st === "want" ? " is-want" : ""}`;

    const stampHtml = st === "eaten" ? `<div class="card-stamp" aria-hidden="true">已尝</div>` : "";
    card.innerHTML = `
      ${stampHtml}
      <div>
        <div class="card-meta-row">
          <span class="badge-num">#${String(item.id).padStart(2, "0")}</span>
          <span class="badge-prov">${item.province}</span>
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
    frag.appendChild(card);
  }
  els.cardsGrid.appendChild(frag);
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
    await navigator.clipboard.writeText(text);
    showToast(okMsg);
  } catch {
    showToast("复制失败，请手动选中复制");
  }
}

function bindEvents() {
  els.cardsGrid.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const act = btn.dataset.act;
    state.statusMap = toggleItemStatus(state.statusMap, id, act);
    saveStatusMap();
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

  // 海报弹窗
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
    saveNickname();
    updatePosterPreview();
    showToast("海报已更新");
  });

  els.btnDownloadPoster.addEventListener("click", () => {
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

  // 备份/迁移码弹窗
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
        saveNickname();
      }
      saveStatusMap();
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
