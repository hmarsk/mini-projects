// 1080×1560 高清故宫朱砂红 + 宣纸鎏金国潮打卡战绩海报生成器（纯原生 Canvas 2D）

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function renderSharePoster(canvas, { stats, nickname = "" }) {
  const W = 1080;
  const H = 1560;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  // 1. 宣纸暖底
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, "#FBF6EC");
  bg.addColorStop(0.5, "#F6EFE2");
  bg.addColorStop(1, "#EEE1CB");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // 2. 顶部故宫朱砂宫墙红匾额头图
  const headerGrad = ctx.createLinearGradient(0, 0, W, 380);
  headerGrad.addColorStop(0, "#7C1816");
  headerGrad.addColorStop(0.55, "#A92521");
  headerGrad.addColorStop(1, "#691210");
  ctx.fillStyle = headerGrad;
  ctx.fillRect(0, 0, W, 370);

  // 顶部鎏金装饰线
  ctx.strokeStyle = "rgba(232, 196, 122, 0.55)";
  ctx.lineWidth = 2;
  ctx.strokeRect(32, 32, W - 64, 306);

  // 文化标签胶囊
  drawRoundedRect(ctx, 310, 66, 460, 44, 22);
  ctx.fillStyle = "rgba(232, 196, 122, 0.16)";
  ctx.fill();
  ctx.strokeStyle = "rgba(232, 196, 122, 0.48)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.fillStyle = "#F5D99B";
  ctx.font = '600 22px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("2026.12.1 联合国教科文组织人类非遗", W / 2, 88);

  // 典雅大标题
  ctx.fillStyle = "#FFF8EC";
  ctx.font = '800 62px "Songti SC", "STSong", "Noto Serif SC", "PingFang SC", serif';
  ctx.fillText("中餐非遗 · 味觉图鉴", W / 2, 180);

  const userLabel = nickname.trim() ? `${nickname.trim()} 的中华非遗打卡战绩` : "我的中华非遗 82 项美食打卡战绩";
  ctx.fillStyle = "rgba(255, 240, 214, 0.85)";
  ctx.font = '500 26px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(userLabel, W / 2, 248);

  // 3. 悬浮白玉战绩卡片（跨接红底与宣纸底）
  ctx.save();
  ctx.shadowColor = "rgba(92, 52, 28, 0.16)";
  ctx.shadowBlur = 32;
  ctx.shadowOffsetY = 12;
  drawRoundedRect(ctx, 72, 304, W - 144, 286, 24);
  ctx.fillStyle = "#FFFDF9";
  ctx.fill();
  ctx.restore();

  drawRoundedRect(ctx, 72, 304, W - 144, 286, 24);
  ctx.strokeStyle = "rgba(185, 43, 39, 0.22)";
  ctx.lineWidth = 2;
  ctx.stroke();

  // 左侧大号数字进度
  ctx.textAlign = "left";
  ctx.fillStyle = "#A92521";
  ctx.font = '900 114px "DIN Alternate", "Helvetica Neue", "PingFang SC", sans-serif';
  ctx.fillText(String(stats.eatenCount), 120, 418);

  const numW = ctx.measureText(String(stats.eatenCount)).width;
  ctx.fillStyle = "#8C7A68";
  ctx.font = '600 38px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(`/ ${stats.total} 项`, 134 + numW, 438);

  ctx.fillStyle = "#4A4036";
  ctx.font = '500 25px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(
    `点亮 ${stats.provincesCount} 个省市  ·  完成度 ${stats.percent}%  ·  想吃 ${stats.wantCount} 项`,
    120,
    508
  );

  // 鎏金朱砂进度条
  drawRoundedRect(ctx, 120, 542, 530, 14, 7);
  ctx.fillStyle = "rgba(169, 37, 33, 0.12)";
  ctx.fill();
  if (stats.percent > 0) {
    const barGrad = ctx.createLinearGradient(120, 0, 650, 0);
    barGrad.addColorStop(0, "#D4483B");
    barGrad.addColorStop(1, "#A92521");
    drawRoundedRect(ctx, 120, 542, Math.max(18, (530 * stats.percent) / 100), 14, 7);
    ctx.fillStyle = barGrad;
    ctx.fill();
  }

  // 右侧朱砂圆形大印章
  ctx.save();
  ctx.translate(832, 446);
  ctx.rotate((-9 * Math.PI) / 180);
  ctx.beginPath();
  ctx.arc(0, 0, 102, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(169, 37, 33, 0.07)";
  ctx.fill();
  ctx.lineWidth = 6;
  ctx.strokeStyle = "#A92521";
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(0, 0, 88, 0, Math.PI * 2);
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(169, 37, 33, 0.65)";
  ctx.stroke();

  ctx.fillStyle = "#A92521";
  ctx.textAlign = "center";
  ctx.font = '600 20px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText("认证段位", 0, -40);

  ctx.font = '800 34px "Songti SC", "STSong", "PingFang SC", serif';
  ctx.fillText(stats.rank.title, 0, 8);

  ctx.font = '500 18px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText("中华味觉印记", 0, 48);
  ctx.restore();

  // 4. 段位评语
  ctx.textAlign = "center";
  ctx.fillStyle = "#5C4F43";
  ctx.font = '500 26px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(`“ ${stats.rank.desc} ”`, W / 2, 650);

  // 5. 已尝非遗美食朱砂印章墙
  ctx.textAlign = "left";
  ctx.fillStyle = "#1F2421";
  ctx.font = '700 30px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText("已点亮的非遗风味", 76, 722);

  if (stats.provincesList.length > 0) {
    ctx.textAlign = "right";
    ctx.fillStyle = "#9C8975";
    ctx.font = '500 22px "PingFang SC", "Microsoft YaHei", sans-serif';
    const provText = stats.provincesList.slice(0, 6).join(" · ") + (stats.provincesList.length > 6 ? " 等" : "");
    ctx.fillText(provText, W - 76, 722);
  }

  const list = stats.eatenItems;
  if (list.length === 0) {
    drawRoundedRect(ctx, 76, 766, W - 152, 220, 20);
    ctx.fillStyle = "rgba(255, 255, 255, 0.72)";
    ctx.fill();
    ctx.textAlign = "center";
    ctx.fillStyle = "#8C7B6B";
    ctx.font = '500 28px "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillText("还没有点亮任何非遗美食，快去打卡第一道吧！", W / 2, 876);
  } else {
    const maxDisplay = 24;
    const displayList = list.slice(0, maxDisplay);
    const cols = 3;
    const gapX = 18;
    const gapY = 16;
    const startX = 76;
    const startY = 762;
    const cardW = (W - 152 - gapX * (cols - 1)) / cols;
    const cardH = 68;

    displayList.forEach((item, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const x = startX + col * (cardW + gapX);
      const y = startY + row * (cardH + gapY);

      drawRoundedRect(ctx, x, y, cardW, cardH, 12);
      ctx.fillStyle = "#FFFDF9";
      ctx.fill();
      ctx.strokeStyle = "rgba(169, 37, 33, 0.25)";
      ctx.lineWidth = 1.5;
      ctx.stroke();

      drawRoundedRect(ctx, x + 10, y + 14, 6, cardH - 28, 3);
      ctx.fillStyle = "#A92521";
      ctx.fill();

      ctx.textAlign = "left";
      ctx.fillStyle = "#1F2421";
      ctx.font = '700 24px "PingFang SC", "Microsoft YaHei", sans-serif';
      const label = item.shortName.length > 7 ? item.shortName.slice(0, 7) + "…" : item.shortName;
      ctx.fillText(label, x + 26, y + 35);

      ctx.textAlign = "right";
      ctx.fillStyle = "#9C8A78";
      ctx.font = '500 20px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText(item.province, x + cardW - 14, y + 35);
    });

    if (list.length > maxDisplay) {
      const moreY = startY + Math.ceil(displayList.length / cols) * (cardH + gapY) + 22;
      ctx.textAlign = "center";
      ctx.fillStyle = "#A92521";
      ctx.font = '600 24px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText(`…… 以及其余 ${list.length - maxDisplay} 项中华非遗风味`, W / 2, moreY);
    }
  }

  // 6. 底部精致落款
  ctx.strokeStyle = "rgba(169, 37, 33, 0.22)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(76, H - 152);
  ctx.lineTo(W - 76, H - 152);
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.fillStyle = "#3D352E";
  ctx.font = '700 28px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText("FeiYiFood · 中餐非遗 82 项打卡图鉴", W / 2, H - 104);

  ctx.fillStyle = "#8C7B6B";
  ctx.font = '500 22px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText("2026 中餐申遗成功纪念 · 测测你吃过几道", W / 2, H - 66);

  return canvas.toDataURL("image/png");
}
