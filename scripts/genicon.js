// genicon.js — clio 正式图标生成（设计 C：双气泡）
//
// 用法：node scripts/genicon.js
// 产物：src-tauri/icons/{32x32,128x128,256x256}.png + icon.ico(16/32/48/256)
//
// 设计：深色圆角方块底板 + 顶缘高光，主体是两段叠放的对话气泡
//   后气泡（暗靛蓝，左上）+ 前气泡（靛蓝→蓝渐变，右下，带两行「文本」）
// 寓意：clio = Claude 会话浏览器 —— 读一段对话、看它如何流转。
// 配色与 UI 一致：accent #6366f1 靛蓝 / sel #4493f8 蓝。
// 渲染：4x 母版 + 盒式降采样，纯 Node 无依赖。

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ── PNG / ICO 编码 ──────────────────────────────────────────────────────────

// CRC32（zlib.crc32 需要 Node 22+，这里自带一份兼容实现）
function crc32(buf) {
  let table = crc32._t;
  if (!table) {
    table = crc32._t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function encodePng(size, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8bit RGBA
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filter: none
    rgba.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function encodeIco(sizes, render) {
  const entries = [], datas = [];
  let offset = 6 + 16 * sizes.length;
  for (const s of sizes) {
    const rgba = render(s);
    const header = Buffer.alloc(40); // BITMAPINFOHEADER
    header.writeUInt32LE(40, 0); header.writeInt32LE(s, 4); header.writeInt32LE(s * 2, 8);
    header.writeUInt16LE(1, 12); header.writeUInt16LE(32, 14); header.writeUInt32LE(s * s * 4, 20);
    const pix = Buffer.alloc(s * s * 4);
    // ICO 的像素是自下而上的 BGRA
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const si = ((s - 1 - y) * s + x) * 4, di = (y * s + x) * 4;
      pix[di] = rgba[si + 2]; pix[di + 1] = rgba[si + 1]; pix[di + 2] = rgba[si]; pix[di + 3] = rgba[si + 3];
    }
    const maskRowBytes = Math.ceil(s / 32) * 4; // AND 掩码，全 0（用 alpha）
    const data = Buffer.concat([header, pix, Buffer.alloc(maskRowBytes * s)]);
    entries.push({ len: data.length, offset }); datas.push(data); offset += data.length;
  }
  const dir = Buffer.alloc(6);
  dir.writeUInt16LE(0, 0); dir.writeUInt16LE(1, 2); dir.writeUInt16LE(sizes.length, 4);
  const table = Buffer.alloc(16 * sizes.length);
  sizes.forEach((s, i) => {
    const b = i * 16;
    table[b] = s >= 256 ? 0 : s; table[b + 1] = s >= 256 ? 0 : s; // 256 记为 0
    table.writeUInt16LE(1, b + 4); table.writeUInt16LE(32, b + 6);
    table.writeUInt32LE(entries[i].len, b + 8); table.writeUInt32LE(entries[i].offset, b + 12);
  });
  return Buffer.concat([dir, table, ...datas]);
}

// ── SDF 基元 ────────────────────────────────────────────────────────────────

const mix = (a, b, t) => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];
const lerpC = (a, b, t) => mix(a, b, Math.max(0, Math.min(1, t)));
const aa = (d, fw) => Math.max(0, Math.min(1, 0.5 - d / fw));

function sdRoundRect(dx, dy, hw, hh, r) {
  const qx = Math.abs(dx) - hw + r;
  const qy = Math.abs(dy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
function sdCapsule(px, py, ax, ay, bx, by, hw) {
  const pax = px - ax, pay = py - ay;
  const bax = bx - ax, bay = by - ay;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay || 1)));
  return Math.hypot(pax - bax * h, pay - bay * h) - hw;
}

// ── 配色 ────────────────────────────────────────────────────────────────────

const BG1 = [24, 24, 48];          // 底板顶部
const BG2 = [9, 9, 22];            // 底板底部
const INDIGO = [129, 140, 248];    // #818CF8
const INDIGO_DIM = [76, 88, 200];  // 后气泡
const BLUE = [96, 165, 250];       // #60A5FA

const FW = 1.2; // 抗锯齿宽度（母版像素）

function blend(col, color, d) {
  const a = aa(d, FW);
  return a > 0 ? lerpC(col, color, a) : col;
}

// ── 主体：双气泡 ────────────────────────────────────────────────────────────

function designBubbles(x, y, s, col) {
  // 后气泡（暗，左上）
  const bx = s * 0.43, by = s * 0.41;
  const bhw = s * 0.235, bhh = s * 0.165;
  col = blend(col, INDIGO_DIM, sdRoundRect(x - bx, y - by, bhw, bhh, s * 0.075));
  col = blend(col, INDIGO_DIM, sdCapsule(x, y, bx - bhw * 0.45, by + bhh * 0.6, bx - bhw * 0.62, by + bhh * 1.35, s * 0.03));

  // 前气泡（亮，靛蓝→蓝渐变，右下）
  const fx = s * 0.57, fy = s * 0.60;
  const fhw = s * 0.235, fhh = s * 0.165;
  const dFront = sdRoundRect(x - fx, y - fy, fhw, fhh, s * 0.075);
  const fA = aa(dFront, FW);
  if (fA > 0) {
    const t = (y - (fy - fhh)) / (2 * fhh);
    col = lerpC(col, lerpC(INDIGO, BLUE, t), fA);
  }
  col = blend(col, INDIGO, sdCapsule(x, y, fx + fhw * 0.45, fy + fhh * 0.6, fx + fhw * 0.62, fy + fhh * 1.35, s * 0.03));

  // 前气泡里的两行「文本」
  const lineW = s * 0.022;
  col = blend(col, BG2, sdCapsule(x, y, fx - fhw * 0.55, fy - fhh * 0.32, fx + fhw * 0.55, fy - fhh * 0.32, lineW));
  col = blend(col, BG2, sdCapsule(x, y, fx - fhw * 0.55, fy + fhh * 0.22, fx + fhw * 0.12, fy + fhh * 0.22, lineW));
  return col;
}

// ── 渲染 ────────────────────────────────────────────────────────────────────

function renderMaster(size) {
  const px = Buffer.alloc(size * size * 4);
  const s = size;
  const cx = s / 2, cy = s / 2;
  const pad = s * 0.06;
  const hw = s / 2 - pad, hh = s / 2 - pad;
  const r = s * 0.225;

  for (let py = 0; py < s; py++) {
    for (let pxx = 0; pxx < s; pxx++) {
      const rectA = aa(sdRoundRect(pxx - cx, py - cy, hw, hh, r), FW);
      if (rectA <= 0) continue;
      let col = lerpC(BG1, BG2, py / (s - 1));
      // 顶缘高光
      const edge = cy - hh + s * 0.045;
      if (py < edge) {
        const hlt = 1 - (py - (cy - hh)) / (s * 0.045);
        col = lerpC(col, [255, 255, 255], hlt * 0.09);
      }
      col = designBubbles(pxx, py, s, col);
      const i = (py * s + pxx) * 4;
      px[i] = col[0]; px[i + 1] = col[1]; px[i + 2] = col[2];
      px[i + 3] = Math.round(rectA * 255);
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
      const alpha = a / n;
      if (alpha <= 0) continue;
      const di = (y * dstSize + x) * 4;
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

// ── 输出 ────────────────────────────────────────────────────────────────────

const outDir = path.join(__dirname, '..', 'src-tauri', 'icons');
fs.mkdirSync(outDir, { recursive: true });

for (const s of [32, 128, 256]) {
  const png = encodePng(s, render(s));
  fs.writeFileSync(path.join(outDir, `${s}x${s}.png`), png);
  console.log(`wrote ${s}x${s}.png  ${png.length} bytes`);
}

const ico = encodeIco([16, 32, 48, 256], render);
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico);
console.log(`wrote icon.ico  ${ico.length} bytes`);
