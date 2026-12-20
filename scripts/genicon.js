// genicon.js — clio 应用图标生成（纯 Node，零依赖）
// 设计：深蓝紫渐变底 + 靛蓝渐变 "C" 环 + 蓝色圆点（缺口处）
// 渲染：4x 母版 + 每像素 4x4 超采样后盒式降采样 → 高质量抗锯齿
// 输出：src-tauri/icons/{32x32.png,128x128.png,256x256.png,icon.ico}
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const mix = (a, b, t) => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];

// ── 母版渲染（在 size*4 分辨率上逐样本着色，含渐变）──────────────────────────
function renderMaster(size) {
  const px = Buffer.alloc(size * size * 4);
  const SS = 4;
  const cx = (size - 1) / 2, cy = (size - 1) / 2;
  const half = size / 2 - 0.5;
  const corner = size * 0.225;               // macOS 风格圆角比例
  const ringR = size * 0.30;
  const stroke = size * 0.115;
  const gapRad = (50 * Math.PI) / 180;
  const dotCx = cx + ringR * 0.92, dotCy = cy + ringR * 0.10;
  const dotR = size * 0.085;

  const BG_TOP = [43, 43, 86], BG_BOT = [15, 15, 30];      // #2b2b56 → #0f0f1e
  const RING_TOP = [173, 181, 254], RING_BOT = [99, 91, 240]; // #adb3fe → #635bf0
  const DOT_CORE = [147, 197, 255], DOT_EDGE = [59, 130, 246]; // #93c5ff → #3b82f6

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rS = 0, gS = 0, bS = 0, inC = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const pxp = x + (sx + 0.5) / SS - 0.5;
          const pyp = y + (sy + 0.5) / SS - 0.5;
          const dx = pxp - cx, dy = pyp - cy;
          const qx = Math.max(Math.abs(dx) - (half - corner), 0);
          const qy = Math.max(Math.abs(dy) - (half - corner), 0);
          if (Math.hypot(qx, qy) > corner) continue;          // 圆角外
          if (Math.abs(dx) > half || Math.abs(dy) > half) continue;
          inC++;
          // 垂直位置 → 用于所有渐变
          const vt = Math.min(1, Math.max(0, (pyp + half) / (size - 1)));
          let c;
          const d = Math.hypot(dx, dy);
          const ang = Math.atan2(dy, dx);
          const dd = Math.hypot(pxp - dotCx, pyp - dotCy);
          if (dd <= dotR) {
            c = mix(DOT_CORE, DOT_EDGE, Math.min(1, dd / dotR)); // 圆点径向渐变
          } else if (Math.abs(d - ringR) <= stroke / 2 && Math.abs(ang) > gapRad) {
            const rt = Math.min(1, Math.max(0, (dy + ringR) / (2 * ringR)));
            c = mix(RING_TOP, RING_BOT, rt);                  // 环: 按纵向位置渐变
            // 内侧稍暗，做立体感
            if (d > ringR) c = mix(c, [40, 36, 120], 0.18);
          } else {
            c = mix(BG_TOP, BG_BOT, vt);                      // 背景纵向渐变
            // 顶缘高光：最上 3% 亮度提升
            if (pyp < -half + size * 0.035) c = mix(c, [255, 255, 255], 0.10);
            // 环下方柔光：距环外缘 12% 内的背景微微提亮
            const glow = Math.max(0, 1 - Math.abs(d - ringR) / (size * 0.12));
            if (glow > 0 && Math.abs(ang) > gapRad) c = mix(c, [99, 102, 241], 0.10 * glow);
          }
          rS += c[0]; gS += c[1]; bS += c[2];
        }
      }
      const tot = SS * SS;
      const i = (y * size + x) * 4;
      if (inC === 0) continue;
      px[i] = Math.round(rS / inC);
      px[i + 1] = Math.round(gS / inC);
      px[i + 2] = Math.round(bS / inC);
      px[i + 3] = Math.round((255 * inC) / tot);
    }
  }
  return px;
}

// ── 降采样（整数倍盒式滤波）──────────────────────────────────────────────────
function downsample(src, srcSize, dstSize) {
  const f = srcSize / dstSize;
  const out = Buffer.alloc(dstSize * dstSize * 4);
  for (let y = 0; y < dstSize; y++) {
    for (let x = 0; x < dstSize; x++) {
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      const y0 = Math.floor(y * f), y1 = Math.floor((y + 1) * f);
      const x0 = Math.floor(x * f), x1 = Math.floor((x + 1) * f);
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const si = (sy * srcSize + sx) * 4;
          const av = src[si + 3] / 255;
          r += src[si] * av; g += src[si + 1] * av; b += src[si + 2] * av;
          a += src[si + 3]; n++;
        }
      }
      const di = (y * dstSize + x) * 4;
      const alpha = a / n;
      if (alpha <= 0) continue;
      const inv = alpha === 0 ? 0 : 255 / alpha; // 直除 premultiplied 平均
      out[di] = Math.min(255, Math.round((r / n) * inv));
      out[di + 1] = Math.min(255, Math.round((g / n) * inv));
      out[di + 2] = Math.min(255, Math.round((b / n) * inv));
      out[di + 3] = Math.round(alpha);
    }
  }
  return out;
}

// ── 对外渲染入口：母版(4x) + 降采样 ─────────────────────────────────────────
const masterCache = new Map();
function render(size) {
  const MS = size * 4;
  if (!masterCache.has(MS)) masterCache.set(MS, renderMaster(MS));
  return downsample(masterCache.get(MS), MS, size);
}

// ── PNG 编码（RGBA8 + filter 0）──────────────────────────────────────────────
function encodePng(size, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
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
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// ── ICO 编码（32bpp DIB + 掩码，含 16/32/48/256）──────────────────────────
function encodeIco(sizes) {
  const entries = [], datas = [];
  let offset = 6 + 16 * sizes.length;
  for (const s of sizes) {
    const rgba = render(s);
    const header = Buffer.alloc(40);
    header.writeUInt32LE(40, 0);
    header.writeInt32LE(s, 4);
    header.writeInt32LE(s * 2, 8);
    header.writeUInt16LE(1, 12);
    header.writeUInt16LE(32, 14);
    header.writeUInt32LE(s * s * 4, 20);
    const pix = Buffer.alloc(s * s * 4);
    for (let y = 0; y < s; y++) {
      const srcY = s - 1 - y;
      for (let x = 0; x < s; x++) {
        const si = (srcY * s + x) * 4, di = (y * s + x) * 4;
        pix[di] = rgba[si + 2]; pix[di + 1] = rgba[si + 1]; pix[di + 2] = rgba[si]; pix[di + 3] = rgba[si + 3];
      }
    }
    const maskRowBytes = Math.ceil(s / 32) * 4;
    const data = Buffer.concat([header, pix, Buffer.alloc(maskRowBytes * s)]);
    entries.push({ len: data.length, offset });
    datas.push(data);
    offset += data.length;
  }
  const dir = Buffer.alloc(6);
  dir.writeUInt16LE(0, 0); dir.writeUInt16LE(1, 2); dir.writeUInt16LE(sizes.length, 4);
  const table = Buffer.alloc(16 * sizes.length);
  sizes.forEach((s, i) => {
    const b = i * 16;
    table[b] = s >= 256 ? 0 : s;
    table[b + 1] = s >= 256 ? 0 : s;
    table.writeUInt16LE(1, b + 4);
    table.writeUInt16LE(32, b + 6);
    table.writeUInt32LE(entries[i].len, b + 8);
    table.writeUInt32LE(entries[i].offset, b + 12);
  });
  return Buffer.concat([dir, table, ...datas]);
}

// ── 主流程 ─────────────────────────────────────────────────────────────────
const outDir = path.join(__dirname, '..', 'src-tauri', 'icons');
fs.mkdirSync(outDir, { recursive: true });
for (const s of [32, 128, 256]) {
  const png = encodePng(s, render(s));
  fs.writeFileSync(path.join(outDir, `${s}x${s}.png`), png);
  console.log(`wrote ${s}x${s}.png (${png.length} bytes)`);
}
const ico = encodeIco([16, 32, 48, 256]);
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico);
console.log(`wrote icon.ico (${ico.length} bytes)`);
