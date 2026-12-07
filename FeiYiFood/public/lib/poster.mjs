// 1080×1520 高清国潮宣纸朱砂印章风打卡战绩海报生成器（纯原生 Canvas 2D，兼容小红书/朋友圈竖屏分享）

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
  const H = 1520;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  // 1. 宣纸暖底 + 淡雅顶部渐变光晕
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, "#FAF5EB");
  bg.addColorStop(0.55, "#F5EDE0");
  bg.addColorStop(1, "#EFE3D0");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // 2. 传统中式双线朱砂边框
  ctx.strokeStyle = "#B92B27";
  ctx.lineWidth = 4;
  ctx.strokeRect(36, 36, W - 72, H - 72);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = "rgba(185, 43, 39, 0.45)";
  ctx.strokeRect(48, 48, W - 96, H - 96);

  // 3. 顶部文化徽章与大标题
  drawRoundedRect(ctx, 320, 88, 440, 44, 22);
  ctx.fillStyle = "rgba(185, 43, 39, 0.12)";
  ctx.fill();
  ctx.fillStyle = "#B92B27";
  ctx.font = '600 22px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("2026.12.1 联合国教科文组织人类非遗", W / 2, 110);

  ctx.fillStyle = "#1F2421";
  ctx.font = '800 58px "Songti SC", "STSong", "Noto Serif SC", "PingFang SC", serif';
  ctx.fillText("中餐非遗 · 味觉图鉴", W / 2, 198);

  const userLabel = nickname.trim() ? `${nickname.trim()} 的中华非遗打卡战绩` : "我的中华非遗美食打卡战绩";
  ctx.fillStyle = "#6B5E52";
  ctx.font = '500 28px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(userLabel, W / 2, 256);

  // 4. 核心战绩白玉卡片
  drawRoundedRect(ctx, 84, 304, W - 168, 286, 24);
  ctx.fillStyle = "rgba(255, 252, 246, 0.92)";
  ctx.fill();
  ctx.strokeStyle = "rgba(185, 43, 39, 0.22)";
  ctx.lineWidth = 2;
  ctx.stroke();

  // 左侧大号数字进度
  ctx.textAlign = "left";
  ctx.fillStyle = "#B92B27";
  ctx.font = '900 112px "DIN Alternate", "Helvetica Neue", "PingFang SC", sans-serif';
  ctx.fillText(String(stats.eatenCount), 130, 418);

  const numW = ctx.measureText(String(stats.eatenCount)).width;
  ctx.fillStyle = "#8C7B6B";
  ctx.font = '600 40px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(`/ ${stats.total} 项`, 144 + numW, 438);

  ctx.fillStyle = "#4A4138";
  ctx.font = '500 26px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(
    `已点亮 ${stats.provincesCount} 个省市  ·  完成度 ${stats.percent}%  ·  心愿单 ${stats.wantCount} 项`,
    130,
    512
  );

  // 进度条
  drawRoundedRect(ctx, 130, 544, 520, 14, 7);
  ctx.fillStyle = "rgba(185, 43, 39, 0.14)";
  ctx.fill();
  if (stats.percent > 0) {
    drawRoundedRect(ctx, 130, 544, Math.max(18, (520 * stats.percent) / 100), 14, 7);
    ctx.fillStyle = "#B92B27";
    ctx.fill();
  }

  // 右侧朱砂圆形印章（段位称号）
  ctx.save();
  ctx.translate(826, 446);
  ctx.rotate((-10 * Math.PI) / 180);
  ctx.beginPath();
  ctx.arc(0, 0, 102, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(185, 43, 39, 0.08)";
  ctx.fill();
  ctx.lineWidth = 6;
  ctx.strokeStyle = "#B92B27";
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(0, 0, 88, 0, Math.PI * 2);
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(185, 43, 39, 0.65)";
  ctx.stroke();

  ctx.fillStyle = "#B92B27";
  ctx.textAlign = "center";
  ctx.font = '600 20px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText("认证段位", 0, -40);

  ctx.font = '800 34px "Songti SC", "STSong", "PingFang SC", serif';
  ctx.fillText(stats.rank.title, 0, 8);

  ctx.font = '500 18px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText("中华味觉印记", 0, 48);
  ctx.restore();

  // 5. 段位评语
  ctx.textAlign = "center";
  ctx.fillStyle = "#5C4F43";
  ctx.font = '500 26px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(`“ ${stats.rank.desc} ”`, W / 2, 646);

  // 6. 已尝非遗美食朱砂印章墙（最多展示 24 枚精选，超出显示 +N）
  ctx.textAlign = "left";
  ctx.fillStyle = "#1F2421";
  ctx.font = '700 30px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText("已点亮的非遗风味", 88, 718);

  const list = stats.eatenItems;
  if (list.length === 0) {
    drawRoundedRect(ctx, 88, 760, W - 176, 220, 20);
    ctx.fillStyle = "rgba(255, 255, 255, 0.65)";
    ctx.fill();
    ctx.textAlign = "center";
    ctx.fillStyle = "#8C7B6B";
    ctx.font = '500 28px "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillText("还没有点亮任何非遗美食，快去打卡第一道吧！", W / 2, 870);
  } else {
    const maxDisplay = 24;
    const displayList = list.slice(0, maxDisplay);
    const cols = 3;
    const gapX = 18;
    const gapY = 16;
    const startX = 88;
    const startY = 758;
    const cardW = (W - 176 - gapX * (cols - 1)) / cols;
    const cardH = 66;

    displayList.forEach((item, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const x = startX + col * (cardW + gapX);
      const y = startY + row * (cardH + gapY);

      drawRoundedRect(ctx, x, y, cardW, cardH, 12);
      ctx.fillStyle = "#FFFDF9";
      ctx.fill();
      ctx.strokeStyle = "rgba(185, 43, 39, 0.28)";
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // 左侧朱砂竖条
      drawRoundedRect(ctx, x + 10, y + 14, 6, cardH - 28, 3);
      ctx.fillStyle = "#B92B27";
      ctx.fill();

      ctx.textAlign = "left";
      ctx.fillStyle = "#1F2421";
      ctx.font = '700 24px "PingFang SC", "Microsoft YaHei", sans-serif';
      const label = item.shortName.length > 8 ? item.shortName.slice(0, 8) + "…" : item.shortName;
      ctx.fillText(label, x + 28, y + 34);

      ctx.textAlign = "right";
      ctx.fillStyle = "#9C8A78";
      ctx.font = '500 20px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText(item.province, x + cardW - 14, y + 34);
    });

    if (list.length > maxDisplay) {
      const moreY = startY + Math.ceil(displayList.length / cols) * (cardH + gapY) + 18;
      ctx.textAlign = "center";
      ctx.fillStyle = "#B92B27";
      ctx.font = '600 24px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText(`…… 以及其余 ${list.length - maxDisplay} 项中华非遗风味`, W / 2, moreY);
    }
  }

  // 7. 底部落款引导条
  ctx.strokeStyle = "rgba(185, 43, 39, 0.25)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(88, H - 150);
  ctx.lineTo(W - 88, H - 150);
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.fillStyle = "#3D352E";
  ctx.font = '700 28px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText("FeiYiFood · 中餐非遗 82 项打卡图鉴", W / 2, H - 104);

  ctx.fillStyle = "#8C7B6B";
  ctx.font = '500 22px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText("82 项国家级非遗代表性子项 · 测测你吃过几道", W / 2, H - 68);

  return canvas.toDataURL("image/png");
}
