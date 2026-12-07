import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CATEGORIES, HERITAGE_ITEMS } from "../public/data/heritage82.mjs";
import {
  buildShareText,
  computeStats,
  decodeShareCode,
  encodeShareCode,
  filterItems,
  getProvinces,
  getRank,
  toggleItemStatus,
} from "../public/core/checkin.mjs";

describe("heritage82 official dataset integrity", () => {
  it("contains exactly 82 unique items numbered 1..82 with valid categories", () => {
    assert.equal(HERITAGE_ITEMS.length, 82);
    const ids = new Set();
    const validCategories = new Set(CATEGORIES.filter((c) => c !== "全部"));

    for (let i = 0; i < HERITAGE_ITEMS.length; i++) {
      const item = HERITAGE_ITEMS[i];
      assert.equal(item.id, i + 1);
      assert.ok(!ids.has(item.id));
      ids.add(item.id);
      assert.ok(item.shortName.length > 0);
      assert.ok(item.fullName.length > 0);
      assert.ok(item.province.length > 0);
      assert.ok(validCategories.has(item.category), `Invalid category on #${item.id}: ${item.category}`);
    }
  });

  it("extracts deduplicated provinces list", () => {
    const provinces = getProvinces(HERITAGE_ITEMS);
    assert.equal(provinces[0], "全部省份");
    assert.ok(provinces.includes("北京"));
    assert.ok(provinces.includes("四川"));
    assert.ok(provinces.includes("广东"));
    assert.ok(provinces.includes("澳门"));
  });
});

describe("checkin core logic", () => {
  it("toggles eaten/want status cleanly and computes stats + rank", () => {
    let map = {};
    map = toggleItemStatus(map, 4, "eaten"); // 北京 全聚德烤鸭
    map = toggleItemStatus(map, 54, "eaten"); // 广西 柳州螺蛳粉
    map = toggleItemStatus(map, 67, "want"); // 甘肃 兰州牛肉面

    const stats = computeStats(map, HERITAGE_ITEMS);
    assert.equal(stats.eatenCount, 2);
    assert.equal(stats.wantCount, 1);
    assert.equal(stats.provincesCount, 2);
    assert.equal(stats.rank.title, "寻味萌新");

    // Toggle same status removes it
    map = toggleItemStatus(map, 4, "eaten");
    assert.equal(map[4], undefined);
    assert.equal(getRank(0).title, "初入烟火");
    assert.equal(getRank(35).title, "九州味觉官");
    assert.equal(getRank(82).title, "满汉大宗师");
  });

  it("filters by province, category, status mode, and keyword", () => {
    const map = { 54: "eaten", 67: "want" };
    const onlyGuangxi = filterItems(HERITAGE_ITEMS, map, { province: "广西" });
    assert.equal(onlyGuangxi.length, 2);

    const onlyEaten = filterItems(HERITAGE_ITEMS, map, { filterMode: "eaten" });
    assert.deepEqual(onlyEaten.map((i) => i.id), [54]);

    const searchDuck = filterItems(HERITAGE_ITEMS, map, { query: "烤鸭" });
    assert.equal(searchDuck.length, 2);
  });

  it("encodes and decodes cross-platform migration share code", () => {
    const original = { 4: "eaten", 54: "eaten", 61: "want", 77: "eaten" };
    const code = encodeShareCode(original, "干饭王");
    assert.ok(code.startsWith("FY82-"));

    const decoded = decodeShareCode(code);
    assert.equal(decoded.nickname, "干饭王");
    assert.deepEqual(decoded.statusMap, original);

    const shareText = buildShareText(computeStats(original, HERITAGE_ITEMS), "干饭王");
    assert.ok(shareText.includes("3/82"));
    assert.ok(shareText.includes("干饭王"));
  });
});
