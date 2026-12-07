// 纯业务逻辑层（零 DOM / localStorage 依赖，可直接复用于微信小程序）
import { HERITAGE_ITEMS } from "../data/heritage82.js";

export const RANKS = [
  { min: 0, title: "初入烟火", desc: "中华饮食博大精深，快点亮你的第一道非遗美味！" },
  { min: 1, title: "寻味萌新", desc: "舌尖刚刚启程，万千非遗风味正等你探索。" },
  { min: 6, title: "街巷老饕", desc: "懂得顺着香味找老字号，已经小有造诣！" },
  { min: 16, title: "八方食客", desc: "足迹渐广，南北名吃与地道小吃皆有涉猎。" },
  { min: 31, title: "九州味觉官", desc: "半壁江山的风物已入胃囊，朋友圈公认干饭向导！" },
  { min: 46, title: "非遗品鉴家", desc: "从街边粉面到官府名宴，阅味无数、功力深厚。" },
  { min: 61, title: "华夏食神", desc: "踏遍大江南北，堪称行走的中餐非遗活地图！" },
  { min: 76, title: "满汉大宗师", desc: "集齐华夏巅峰味觉拼图，中餐申遗因你更精彩！" },
];

export function getProvinces(items = HERITAGE_ITEMS) {
  const seen = new Set();
  const list = ["全部省份"];
  for (const item of items) {
    if (!seen.has(item.province)) {
      seen.add(item.province);
      list.push(item.province);
    }
  }
  return list;
}

export function getRank(eatenCount) {
  let current = RANKS[0];
  for (const rank of RANKS) {
    if (eatenCount >= rank.min) current = rank;
  }
  return current;
}

export function toggleItemStatus(statusMap, id, targetStatus) {
  const next = { ...statusMap };
  if (next[id] === targetStatus) {
    delete next[id];
  } else {
    next[id] = targetStatus;
  }
  return next;
}

export function computeStats(statusMap, items = HERITAGE_ITEMS) {
  const eatenItems = [];
  const wantItems = [];
  const provincesUnlocked = new Set();

  for (const item of items) {
    const st = statusMap[item.id];
    if (st === "eaten") {
      eatenItems.push(item);
      if (item.province !== "全国") {
        provincesUnlocked.add(item.province);
      }
    } else if (st === "want") {
      wantItems.push(item);
    }
  }

  const total = items.length;
  const eatenCount = eatenItems.length;
  const wantCount = wantItems.length;
  const percent = total > 0 ? Math.round((eatenCount / total) * 100) : 0;
  const rank = getRank(eatenCount);

  return {
    total,
    eatenCount,
    wantCount,
    percent,
    provincesCount: provincesUnlocked.size,
    provincesList: Array.from(provincesUnlocked),
    eatenItems,
    wantItems,
    rank,
  };
}

export function filterItems(items, statusMap, { category = "全部", province = "全部省份", filterMode = "all", query = "" } = {}) {
  const q = String(query || "").trim().toLowerCase();
  return items.filter((item) => {
    if (category !== "全部" && item.category !== category) return false;
    if (province !== "全部省份" && item.province !== province) return false;

    const st = statusMap[item.id] || "none";
    if (filterMode === "eaten" && st !== "eaten") return false;
    if (filterMode === "want" && st !== "want") return false;
    if (filterMode === "todo" && st !== "none") return false;

    if (q) {
      const hay = `${item.shortName} ${item.fullName} ${item.province} ${item.category} ${item.tag}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/**
 * 按省份分组排列：默认保持地理/名录顺序，且合并同一省份的所有非遗美食，附带该省已吃进度
 * @returns {Array<{ province: string, items: Array, eatenCount: number, totalCount: number }>}
 */
export function groupByProvince(items, statusMap) {
  const bucketMap = new Map();
  for (const item of items) {
    if (!bucketMap.has(item.province)) {
      bucketMap.set(item.province, []);
    }
    bucketMap.get(item.province).push(item);
  }

  const groups = [];
  for (const [province, list] of bucketMap.entries()) {
    const eatenCount = list.filter((it) => statusMap[it.id] === "eaten").length;
    groups.push({
      province,
      items: list,
      eatenCount,
      totalCount: list.length,
    });
  }
  return groups;
}

export function encodeShareCode(statusMap, nickname = "") {
  const eatenIds = [];
  const wantIds = [];
  for (const [k, v] of Object.entries(statusMap)) {
    const id = Number(k);
    if (!Number.isInteger(id) || id < 1) continue;
    if (v === "eaten") eatenIds.push(id);
    else if (v === "want") wantIds.push(id);
  }
  eatenIds.sort((a, b) => a - b);
  wantIds.sort((a, b) => a - b);
  const payload = JSON.stringify({ n: String(nickname || "").slice(0, 16), e: eatenIds, w: wantIds });
  if (typeof Buffer !== "undefined") {
    return "FY82-" + Buffer.from(payload, "utf8").toString("base64url");
  }
  const bytes = new TextEncoder().encode(payload);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return "FY82-" + btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeShareCode(code) {
  const raw = String(code || "").trim();
  if (!raw.startsWith("FY82-")) throw new Error("无效的备份码格式");
  const b64url = raw.slice(5);
  let jsonStr;
  if (typeof Buffer !== "undefined") {
    jsonStr = Buffer.from(b64url, "base64url").toString("utf8");
  } else {
    const padded = b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    jsonStr = new TextDecoder().decode(bytes);
  }
  const parsed = JSON.parse(jsonStr);
  const statusMap = {};
  if (Array.isArray(parsed.e)) {
    for (const id of parsed.e) statusMap[Number(id)] = "eaten";
  }
  if (Array.isArray(parsed.w)) {
    for (const id of parsed.w) {
      if (!statusMap[Number(id)]) statusMap[Number(id)] = "want";
    }
  }
  return { nickname: typeof parsed.n === "string" ? parsed.n : "", statusMap };
}

export function buildShareText(stats, nickname = "") {
  const who = nickname.trim() ? `【${nickname.trim()}】` : "我";
  const topNames = stats.eatenItems.slice(0, 8).map((i) => i.shortName).join("、");
  const more = stats.eatenCount > 8 ? ` 等 ${stats.eatenCount} 项` : "";
  return `🥢 2026中餐申遗成功！${who}在「中餐人类非遗82项图鉴」已打卡 ${stats.eatenCount}/${stats.total} 项（解锁 ${stats.provincesCount} 省市），获得称号「${stats.rank.title}」🏅\n${topNames ? `已尝过：${topNames}${more}\n` : ""}你吃过其中几项？快来一起点亮！`;
}
