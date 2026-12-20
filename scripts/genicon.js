// genicon.js — clio 应用图标生成（纯 Node，零依赖）
// 设计：深底(#1a1a24)圆角方块 + 靛蓝(#818cf8) "C" 环 + 右侧蓝点(#4493f8)
// 输出：src-tauri/icons/{32x32.png,128x128.png,256x256.png,icon.ico}
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ── 像素渲染（3x3 超采样抗锯齿）────────────────────────────────────────────
function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const SS = 3;
  const cx = (size - 1) / 2, cy = (size - 1) / 2;
  const half = size / 2 - 0.5;
  const corner = Math.max(2, size * 0.19);
  const ringR = size * 0.30;
  const stroke = Math.max(1.5, size * 0.105);
  const gapRad = (48 * Math.PI) / 180;
  const dotCx = cx + ringR, dotR = Math.max(1.2, size * 0.075);
  const BG = [26, 26, 36], BORDER = [70, 70, 92], RING = [129, 140, 248], DOT = [68, 147, 248];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bgC = 0, ringC = 0, dotC = 0, edgeC = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const sxp = x + (sx + 0.5) / SS - 0.5;
          const syp = y + (sy + 0.5) / SS - 0.5;
          const dx = sxp - cx, dy = syp - cy;
          const qx = Math.max(Math.abs(dx) - (half - corner), 0);
          const qy = Math.max(Math.abs(dy) - (half - corner), 0);
          const distRect = Math.hypot(qx, qy);
          const insideRect = Math.abs(dx) <= half && Math.abs(dy) <= half && distRect <= corner;
          if (insideRect) bgC++;
          else continue;
          // 边框：靠近矩形边界 0.8px
          const nearEdge =
            Math.abs(distRect - corner) < 0.8 ||
            (Math.abs(dx) > half - 0.8 && Math.abs(dy) <= half - corner) ||
            (Math.abs(dy) > half - 0.8 && Math.abs(dx) <= half - corner);
          if (nearEdge) edgeC++;
          // C 环（右侧留缺口）
          const d = Math.hypot(dx, dy);
          const inRing = Math.abs(d - ringR) <= stroke / 2;
          const ang = Math.atan2(dy, dx);
          if (inRing && Math.abs(ang) > gapRad) ringC++;
          // 蓝点（缺口中）
          if (Math.hypot(sxp - dotCx, syp - cy) <= dotR) dotC++;
        }
      }
      const tot = SS * SS;
      const i = (y * size + x) * 4;
      let c, a;
      if (dotC > 0) { c = DOT; a = Math.round((255 * dotC) / tot); }
      else if (ringC > 0) { c = RING; a = Math.round((255 * ringC) / tot); }
      else if (edgeC > tot * 0.25) { c = BORDER; a = 255; }
      else if (bgC > 0) { c = BG; a = Math.round((255 * bgC) / tot); }
      else continue;
      px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = a;
    }
  }
  return px;
}

// ── PNG 编码（RGBA8 + filter 0）──────────────────────────────────────────────
function encodePng(size, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // bit depth 8, color type RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crcInput = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(crcInput) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  }
  return Buffer.concat([
    sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ── ICO 编码（32bpp DIB + 掩码，含 16/32/48/256）──────────────────────────
function encodeIco(sizes, renderFn) {
  const entries = [];
  const datas = [];
  let offset = 6 + 16 * sizes.length;
  for (const s of sizes) {
    const rgba = renderFn(s);
    const header = Buffer.alloc(40);
    header.writeUInt32LE(40, 0);
    header.writeInt32LE(s, 4);
    header.writeInt32LE(s * 2, 8); // 高度翻倍：下半为 AND mask
    header.writeUInt16LE(1, 12);
    header.writeUInt16LE(32, 14);
    header.writeUInt32LE(s * s * 4, 20);
    const pix = Buffer.alloc(s * s * 4);
    for (let y = 0; y < s; y++) {
      const srcY = s - 1 - y; // 自底向上
      for (let x = 0; x < s; x++) {
        const si = (srcY * s + x) * 4, di = (y * s + x) * 4;
        pix[di] = rgba[si + 2]; pix[di + 1] = rgba[si + 1]; pix[di + 2] = rgba[si]; pix[di + 3] = rgba[si + 3];
      }
    }
    const maskRowBytes = Math.ceil(s / 32) * 4;
    const mask = Buffer.alloc(maskRowBytes * s);
    const data = Buffer.concat([header, pix, mask]);
    entries.push({ s, len: data.length, offset });
    datas.push(data);
    offset += data.length;
  }
  const dir = Buffer.alloc(6);
  dir.writeUInt16LE(0, 0); dir.writeUInt16LE(1, 2); dir.writeUInt16LE(sizes.length, 4);
  const table = Buffer.alloc(16 * sizes.length);
  sizes.forEach((s, i) => {
    const b = i * 16;
    table[b] = s >= 256 ? 0 : s;              // width
    table[b + 1] = s >= 256 ? 0 : s;          // height
    table[b + 2] = 0;                        // colors
    table[b + 3] = 0;                        // reserved
    table.writeUInt16LE(1, b + 4);            // planes
    table.writeUInt16LE(32, b + 6);            // bitcount
    table.writeUInt32LE(entries[i].len, b + 8);     // bytes
    table.writeUInt32LE(entries[i].offset, b + 12); // offset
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
const ico = encodeIco([16, 32, 48, 256], render);
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico);
console.log(`wrote icon.ico (${ico.length} bytes)`);
