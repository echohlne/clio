// genicon.js — clio icon v3
// 设计思路：clio = Claude 会话浏览器，核心是「消息流 + 调用树」
// 图形：三条横向消息流（像 chat bubble 里的文字行）+ 右侧树形分叉
// 颜色：深底 #0f0f1e + 靛蓝行 #818cf8 + 蓝色分叉线 #60a5fa
// 渲染：4x 母版 + 盒式降采样

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// CRC32 table (zlib.crc32 is Node 22+, polyfill for compat)
function crc32(buf) {
  let table = crc32._t;
  if (!table) {
    table = crc32._t = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const mix = (a, b, t) => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];
const lerpC = (a, b, t) => mix(a, b, Math.max(0, Math.min(1, t)));

function sdfRoundRect(dx, dy, hw, hh, r) {
  const qx = Math.abs(dx) - hw + r;
  const qy = Math.abs(dy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function aa(d, fw) { return Math.max(0, Math.min(1, 0.5 - d / fw)); }

function renderMaster(size) {
  const px = Buffer.alloc(size * size * 4);
  const s = size;
  const cx = s / 2, cy = s / 2;
  const pad = s * 0.09;
  const r = s * 0.22;    // 圆角半径（整体）
  const fw = 1.2;         // 抗锯齿宽度

  // 配色
  const BG1 = [18, 18, 36];     // #121224 顶
  const BG2 = [8, 8, 20];       // #080814 底
  const LINE1 = [139, 148, 255]; // #8B94FF 最亮行（主消息）
  const LINE2 = [100, 116, 240]; // #6474F0 次行
  const LINE3 = [70, 85, 200];   // #4655C8 最淡行
  const FORK = [96, 165, 250];   // #60A5FA 蓝色分叉
  const DOT = [165, 180, 255];   // 高亮点

  // 整体圆角方块 (带内边距)
  const hw = s / 2 - pad, hh = s / 2 - pad;

  // 三条消息行的参数 (相对于中心)
  // 行高 y、宽度从左开始、长度（相对于可用宽度）
  const avail = hw * 2 * 0.78;  // 左右各留 11% 内边距
  const lx0 = cx - avail / 2;   // 行起点 x
  const lh = s * 0.055;         // 行的半高
  const rr = lh;                 // 行端头圆角 = 半高 → 完全圆头

  const rows = [
    { dy: -s * 0.195, w: avail * 0.82, color: LINE1 },  // 顶行，最长
    { dy: -s * 0.062, w: avail * 0.63, color: LINE2 },  // 中行
    { dy:  s * 0.075, w: avail * 0.72, color: LINE1 },  // 下行
  ];

  // 分叉树：从最下行的末端分出两条小线
  // 主干：竖线，从第 3 行右端延伸下来
  // 分叉：左斜 + 右斜，末端各一个小圆点
  const forkStartX = lx0 + rows[2].w + s * 0.015;
  const forkStartY = cy + rows[2].dy;
  const stemLen = s * 0.11;
  const forkSpread = s * 0.095;
  const forkEndY = forkStartY + stemLen + s * 0.08;
  const dotR = s * 0.045;

  for (let py = 0; py < s; py++) {
    for (let px2 = 0; px2 < s; px2++) {
      const dx = px2 - cx, dy2 = py - cy;

      // 整体圆角方块 coverage
      const dRect = sdfRoundRect(dx, dy2, hw, hh, r);
      const rectA = aa(dRect, fw);
      if (rectA <= 0) continue;

      // 垂直渐变背景
      const vt = Math.max(0, Math.min(1, (py) / (s - 1)));
      let col = lerpC(BG1, BG2, vt);
      let alpha = rectA;

      // 顶缘高光（玻璃感）
      if (py < cy - hh + s * 0.04) {
        const hlt = 1 - (py - (cy - hh)) / (s * 0.04);
        col = lerpC(col, [255, 255, 255], hlt * 0.08);
      }

      // ── 三条消息行 ──
      for (const row of rows) {
        const ryCx = cy + row.dy;
        const rxCx = lx0 + row.w / 2;
        const dR = sdfRoundRect(px2 - rxCx, py - ryCx, row.w / 2, lh, rr);
        const rA = aa(dR, fw);
        if (rA > 0) {
          // 行内纵向高光
          const rt = Math.max(0, Math.min(1, (py - (ryCx - lh)) / (lh * 2)));
          const rCol = lerpC(lerpC(row.color, [255, 255, 255], 0.18), row.color, rt);
          col = lerpC(col, rCol, rA);
        }
      }

      // ── 分叉树 ──
      // 主干（细竖线）
      const stemW = s * 0.025;
      if (px2 >= forkStartX - stemW && px2 <= forkStartX + stemW
        && py >= forkStartY && py <= forkStartY + stemLen) {
        const dStem = Math.abs(px2 - forkStartX) - stemW;
        const sA = aa(dStem, fw);
        if (sA > 0) col = lerpC(col, FORK, sA * 0.9);
      }
      // 左分叉线
      {
        const ex = forkStartX - forkSpread, ey = forkEndY;
        const sx2 = forkStartX, sy = forkStartY + stemLen;
        const len = Math.hypot(ex - sx2, ey - sy);
        const tx = (ex - sx2) / len, ty2 = (ey - sy) / len;
        const proj = (px2 - sx2) * tx + (py - sy) * ty2;
        const perp = Math.abs((px2 - sx2) * ty2 - (py - sy) * tx);
        if (proj >= 0 && proj <= len) {
          const lA = aa(perp - stemW, fw);
          if (lA > 0) col = lerpC(col, FORK, lA * 0.85);
        }
        // 末端点
        const dDot = Math.hypot(px2 - ex, py - ey) - dotR;
        const dA = aa(dDot, fw);
        if (dA > 0) {
          const dc = lerpC(DOT, FORK, Math.max(0, (Math.hypot(px2 - ex, py - ey)) / dotR));
          col = lerpC(col, dc, dA);
        }
      }
      // 右分叉线
      {
        const ex = forkStartX + forkSpread, ey = forkEndY;
        const sx2 = forkStartX, sy = forkStartY + stemLen;
        const len = Math.hypot(ex - sx2, ey - sy);
        const tx = (ex - sx2) / len, ty2 = (ey - sy) / len;
        const proj = (px2 - sx2) * tx + (py - sy) * ty2;
        const perp = Math.abs((px2 - sx2) * ty2 - (py - sy) * tx);
        if (proj >= 0 && proj <= len) {
          const lA = aa(perp - stemW, fw);
          if (lA > 0) col = lerpC(col, FORK, lA * 0.85);
        }
        // 末端点
        const dDot = Math.hypot(px2 - ex, py - ey) - dotR;
        const dA = aa(dDot, fw);
        if (dA > 0) {
          const dc = lerpC(DOT, FORK, Math.max(0, (Math.hypot(px2 - ex, py - ey)) / dotR));
          col = lerpC(col, dc, dA);
        }
      }

      const i = (py * s + px2) * 4;
      px[i] = col[0]; px[i + 1] = col[1]; px[i + 2] = col[2];
      px[i + 3] = Math.round(alpha * 255);
    }
  }
  return px;
}

function downsample(src, srcSize, dstSize) {
  const f = srcSize / dstSize;
  const out = Buffer.alloc(dstSize * dstSize * 4);
  for (let y = 0; y < dstSize; y++) {
    for (let x = 0; x < dstSize; x++) {
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      const y0 = Math.floor(y * f), y1 = Math.min(srcSize, Math.floor((y + 1) * f));
      const x0 = Math.floor(x * f), x1 = Math.min(srcSize, Math.floor((x + 1) * f));
      for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) {
        const si = (sy * srcSize + sx) * 4;
        const av = src[si + 3] / 255;
        r += src[si] * av; g += src[si + 1] * av; b += src[si + 2] * av; a += src[si + 3]; n++;
      }
      const di = (y * dstSize + x) * 4;
      const alpha = a / n;
      if (alpha <= 0) continue;
      out[di] = Math.min(255, Math.round(r / n / (alpha / 255)));
      out[di + 1] = Math.min(255, Math.round(g / n / (alpha / 255)));
      out[di + 2] = Math.min(255, Math.round(b / n / (alpha / 255)));
      out[di + 3] = Math.round(alpha);
    }
  }
  return out;
}

const cache = new Map();
function render(size) {
  const MS = size * 4;
  if (!cache.has(MS)) cache.set(MS, renderMaster(MS));
  return downsample(cache.get(MS), MS, size);
}

function encodePng(size, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crcVal = Buffer.alloc(4); crcVal.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcVal]);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function encodeIco(sizes) {
  const entries = [], datas = [];
  let offset = 6 + 16 * sizes.length;
  for (const s of sizes) {
    const rgba = render(s);
    const header = Buffer.alloc(40);
    header.writeUInt32LE(40, 0); header.writeInt32LE(s, 4); header.writeInt32LE(s * 2, 8);
    header.writeUInt16LE(1, 12); header.writeUInt16LE(32, 14); header.writeUInt32LE(s * s * 4, 20);
    const pix = Buffer.alloc(s * s * 4);
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const si = ((s - 1 - y) * s + x) * 4, di = (y * s + x) * 4;
      pix[di] = rgba[si + 2]; pix[di + 1] = rgba[si + 1]; pix[di + 2] = rgba[si]; pix[di + 3] = rgba[si + 3];
    }
    const maskRowBytes = Math.ceil(s / 32) * 4;
    const data = Buffer.concat([header, pix, Buffer.alloc(maskRowBytes * s)]);
    entries.push({ len: data.length, offset }); datas.push(data); offset += data.length;
  }
  const dir = Buffer.alloc(6);
  dir.writeUInt16LE(0, 0); dir.writeUInt16LE(1, 2); dir.writeUInt16LE(sizes.length, 4);
  const table = Buffer.alloc(16 * sizes.length);
  sizes.forEach((s, i) => {
    const b = i * 16;
    table[b] = s >= 256 ? 0 : s; table[b + 1] = s >= 256 ? 0 : s;
    table.writeUInt16LE(1, b + 4); table.writeUInt16LE(32, b + 6);
    table.writeUInt32LE(entries[i].len, b + 8); table.writeUInt32LE(entries[i].offset, b + 12);
  });
  return Buffer.concat([dir, table, ...datas]);
}

const outDir = path.join(__dirname, '..', 'src-tauri', 'icons');
fs.mkdirSync(outDir, { recursive: true });
for (const s of [32, 128, 256]) {
  const png = encodePng(s, render(s));
  fs.writeFileSync(path.join(outDir, `${s}x${s}.png`), png);
  console.log(`wrote ${s}x${s}.png  ${png.length} bytes`);
}
const ico = encodeIco([16, 32, 48, 256]);
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico);
console.log(`wrote icon.ico  ${ico.length} bytes`);
