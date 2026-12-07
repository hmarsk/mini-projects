# FeiYiFood · 中餐非遗 82 项打卡图鉴

依据 **2026年12月1日** 联合国教科文组织列入人类非物质文化遗产名录的 **「中餐——中国人关于食物烹饪及享用的知识和实践」** 官方 82 项国家级非遗代表性子项打造的打卡记录与国风海报分享小工具。

## 功能亮点

- **完整 82 项官方名录**：覆盖全国各省市及澳门的传统菜系、老字号名吃、手工面食、地方小吃、酿造发酵与节令食俗。
- **朱砂印章打卡体验**：一键点亮「吃过」（加盖朱砂红「已尝」印章）或加入「想吃」心愿单，实时统计解锁省市与 8 档干饭段位称号。
- **一键生成小红书/朋友圈战绩海报**：内置 `1080×1520` 原生 Canvas 2D 国潮宣纸朱砂海报，支持自定义昵称、长按/一键保存 PNG 与复制分享文案。
- **按省份分组 & 官方编号双视图**：默认按省市卷轴聚合呈现（展示各省已尝进度与「✓ 已全制霸」徽章），支持一键切回 1~82 官方顺序。
- **为后续微信小程序做好解耦**：
  - [heritage82.js](./public/data/heritage82.js) 与 [checkin.js](./public/core/checkin.js) 为纯数据/纯逻辑模块，零 DOM 依赖，可直接迁入原生微信小程序 `utils/` 目录。
  - 内置 `FY82-...` 跨端进度备份码，Web 端已打卡数据可一键导入未来的小程序。

> **微信内打开提示**：国内移动网络或微信内置浏览器常会屏蔽 Cloudflare 默认 `*.workers.dev` 域名。如需在微信里直接打开分享，请在 Cloudflare Worker 的 **Settings → Domains & Routes → Add Custom Domain** 绑定你自己的自定义域名即可秒开！

## 本地测试与 Cloudflare 一键部署

```bash
cd FeiYiFood
npm test
npx wrangler dev
```

在 Cloudflare Dashboard 导入 `hmarsk/mini-projects`，**Root directory** 填 `FeiYiFood` 即可零成本上线公网供手机直接访问。
