// genicon-candidates.js — clio 图标候选（代码绘制，输出 PNG 供挑选）
//
// 用法：node scripts/genicon-candidates.js
// 产物：docs/icon-candidates/{a-timeline,b-ring,c-bubbles}.png + preview.png
//
// 三个候选共用同一套底板（深色圆角方块 + 顶部高光），只换主体图形：
//   A 时间线分叉 —— 主链三个节点，中间节点分出工具子树（对应「调用树」）
//   B C 形环     —— 字母 C 的开口环 + 节点（clio 首字母 + 会话流转）
//   C 双气泡     —— 两段对话气泡叠放（会话浏览）
//
// 选定后用 genicon.js 的管线出正式多尺寸图标；本脚本只负责出候选图。

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

// ── PNG 编码 ────────────────────────────────────────────────────────────────

function crc32(buf) {
  let table = crc32._t
  if (!table) {
    table = crc32._t = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
      table[n] = c >>> 0
    }
  }
  let c = -1
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function encodePng(w, h, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = w * 4 + 1
  const raw = Buffer.alloc(stride * h)
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0
    rgba.copy(raw, y * stride + 1, y * w * 4, (y + 1) * w * 4)
  }
  const idat = zlib.deflateSync(raw, { level: 9 })
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const t = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
    return Buffer.concat([len, t, data, crc])
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
}

// ── SDF 基元 ────────────────────────────────────────────────────────────────

const mix = (a, b, t) => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
]
const lerpC = (a, b, t) => mix(a, b, Math.max(0, Math.min(1, t)))
const aa = (d, fw) => Math.max(0, Math.min(1, 0.5 - d / fw))

function sdRoundRect(dx, dy, hw, hh, r) {
  const qx = Math.abs(dx) - hw + r
  const qy = Math.abs(dy) - hh + r
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}
const sdCircle = (px, py, cx, cy, r) => Math.hypot(px - cx, py - cy) - r
function sdCapsule(px, py, ax, ay, bx, by, hw) {
  const pax = px - ax
  const pay = py - ay
  const bax = bx - ax
  const bay = by - ay
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay || 1)))
  return Math.hypot(pax - bax * h, pay - bay * h) - hw
}
/** 圆环扇段：从角度 a0 到 a1（弧度，屏幕坐标系，y 向下）*/
function sdArc(px, py, cx, cy, r, hw, a0, a1) {
  const dx = px - cx
  const dy = py - cy
  const twoPi = Math.PI * 2
  let rel = (Math.atan2(dy, dx) - a0) % twoPi
  if (rel < 0) rel += twoPi
  if (rel <= a1 - a0) return Math.abs(Math.hypot(dx, dy) - r) - hw
  const e0x = cx + r * Math.cos(a0)
  const e0y = cy + r * Math.sin(a0)
  const e1x = cx + r * Math.cos(a1)
  const e1y = cy + r * Math.sin(a1)
  return Math.min(Math.hypot(px - e0x, py - e0y), Math.hypot(px - e1x, py - e1y)) - hw
}

// ── 配色 ────────────────────────────────────────────────────────────────────

const BG1 = [24, 24, 48]      // 顶部
const BG2 = [9, 9, 22]        // 底部
const INDIGO_HI = [165, 180, 255]
const INDIGO = [129, 140, 248]   // #818CF8
const INDIGO_DIM = [76, 88, 200]
const BLUE = [96, 165, 250]      // #60A5FA
const WHITE = [240, 243, 255]

const FW = 1.2

function blend(col, color, d) {
  const a = aa(d, FW)
  return a > 0 ? lerpC(col, color, a) : col
}

// ── 候选 A：时间线分叉 ──────────────────────────────────────────────────────

function designTimeline(x, y, s, col) {
  const spineX = s * 0.30
  const yTop = s * 0.25
  const yMid = s * 0.50
  const yBot = s * 0.75
  const lw = s * 0.022

  // 主链
  col = blend(col, INDIGO_DIM, sdCapsule(x, y, spineX, yTop, spineX, yBot, lw))
  // 分支：中间节点 → 右侧子树
  const branchX = s * 0.54
  col = blend(col, BLUE, sdCapsule(x, y, spineX, yMid, branchX, yMid, lw))
  col = blend(col, BLUE, sdCapsule(x, y, branchX, s * 0.35, branchX, s * 0.65, lw))
  col = blend(col, BLUE, sdCapsule(x, y, branchX, yMid, s * 0.72, yMid, lw))

  // 节点
  col = blend(col, INDIGO, sdCircle(x, y, spineX, yTop, s * 0.062))
  col = blend(col, INDIGO, sdCircle(x, y, spineX, yBot, s * 0.062))
  col = blend(col, WHITE, sdCircle(x, y, spineX, yMid, s * 0.082))
  col = blend(col, INDIGO_HI, sdCircle(x, y, branchX, s * 0.35, s * 0.05))
  col = blend(col, INDIGO_HI, sdCircle(x, y, branchX, s * 0.65, s * 0.05))
  col = blend(col, BLUE, sdCircle(x, y, s * 0.72, yMid, s * 0.045))
  return col
}

// ── 候选 B：C 形环 + 节点 ───────────────────────────────────────────────────

function designRing(x, y, s, col) {
  const cx = s * 0.5
  const cy = s * 0.5
  const r = s * 0.27
  const hw = s * 0.058
  const a0 = Math.PI * 0.24
  const a1 = Math.PI * 1.76

  // 环：左上亮、右下略暗
  const d = sdArc(x, y, cx, cy, r, hw, a0, a1)
  const ringA = aa(d, FW)
  if (ringA > 0) {
    const t = Math.max(0, Math.min(1, (y - (cy - r - hw)) / (2 * (r + hw))))
    col = lerpC(col, lerpC(INDIGO, INDIGO_DIM, t * 0.75), ringA)
  }

  // 环端点 + 缺口处的浮动节点
  const e0x = cx + r * Math.cos(a0)
  const e0y = cy + r * Math.sin(a0)
  const e1x = cx + r * Math.cos(a1)
  const e1y = cy + r * Math.sin(a1)
  col = blend(col, BLUE, sdCircle(x, y, e0x, e0y, s * 0.066))
  col = blend(col, BLUE, sdCircle(x, y, e1x, e1y, s * 0.066))
  col = blend(col, WHITE, sdCircle(x, y, cx + r * 0.98, cy, s * 0.074))
  return col
}

// ── 候选 C：双气泡 ──────────────────────────────────────────────────────────

function designBubbles(x, y, s, col) {
  // 后气泡（暗）
  const bx = s * 0.43
  const by = s * 0.41
  const bhw = s * 0.235
  const bhh = s * 0.165
  col = blend(col, INDIGO_DIM, sdRoundRect(x - bx, y - by, bhw, bhh, s * 0.075))
  col = blend(col, INDIGO_DIM, sdCapsule(x, y, bx - bhw * 0.45, by + bhh * 0.6, bx - bhw * 0.62, by + bhh * 1.35, s * 0.03))

  // 前气泡（亮，带渐变）
  const fx = s * 0.57
  const fy = s * 0.60
  const fhw = s * 0.235
  const fhh = s * 0.165
  const dFront = sdRoundRect(x - fx, y - fy, fhw, fhh, s * 0.075)
  const fA = aa(dFront, FW)
  if (fA > 0) {
    const t = Math.max(0, Math.min(1, (y - (fy - fhh)) / (2 * fhh)))
    col = lerpC(col, lerpC(INDIGO, BLUE, t), fA)
  }
  col = blend(col, INDIGO, sdCapsule(x, y, fx + fhw * 0.45, fy + fhh * 0.6, fx + fhw * 0.62, fy + fhh * 1.35, s * 0.03))

  // 前气泡里的两行「文本」
  const lineW = s * 0.022
  col = blend(col, BG2, sdCapsule(x, y, fx - fhw * 0.55, fy - fhh * 0.32, fx + fhw * 0.55, fy - fhh * 0.32, lineW))
  col = blend(col, BG2, sdCapsule(x, y, fx - fhw * 0.55, fy + fhh * 0.22, fx + fhw * 0.12, fy + fhh * 0.22, lineW))
  return col
}

const DESIGNS = {
  'a-timeline': designTimeline,
  'b-ring': designRing,
  'c-bubbles': designBubbles,
}

// ── 渲染 ────────────────────────────────────────────────────────────────────

function renderMaster(size, design) {
  const px = Buffer.alloc(size * size * 4)
  const s = size
  const cx = s / 2
  const cy = s / 2
  const pad = s * 0.06
  const hw = s / 2 - pad
  const hh = s / 2 - pad
  const r = s * 0.225

  for (let py = 0; py < s; py++) {
    for (let pxx = 0; pxx < s; pxx++) {
      const rectA = aa(sdRoundRect(pxx - cx, py - cy, hw, hh, r), FW)
      if (rectA <= 0) continue
      const vt = py / (s - 1)
      let col = lerpC(BG1, BG2, vt)
      // 顶缘高光
      const edge = cy - hh + s * 0.045
      if (py < edge) {
        const hlt = 1 - (py - (cy - hh)) / (s * 0.045)
        col = lerpC(col, [255, 255, 255], hlt * 0.09)
      }
      col = design(pxx, py, s, col)
      const i = (py * s + pxx) * 4
      px[i] = col[0]
      px[i + 1] = col[1]
      px[i + 2] = col[2]
      px[i + 3] = Math.round(rectA * 255)
    }
  }
  return px
}

function downsample(src, srcSize, dstSize) {
  const f = srcSize / dstSize
  const out = Buffer.alloc(dstSize * dstSize * 4)
  for (let y = 0; y < dstSize; y++) {
    for (let x = 0; x < dstSize; x++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let n = 0
      const y0 = Math.floor(y * f)
      const y1 = Math.min(srcSize, Math.floor((y + 1) * f))
      const x0 = Math.floor(x * f)
      const x1 = Math.min(srcSize, Math.floor((x + 1) * f))
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const si = (sy * srcSize + sx) * 4
          const av = src[si + 3] / 255
          r += src[si] * av
          g += src[si + 1] * av
          b += src[si + 2] * av
          a += src[si + 3]
          n++
        }
      }
      const alpha = a / n
      if (alpha <= 0) continue
      const di = (y * dstSize + x) * 4
      out[di] = Math.min(255, Math.round(r / n / (alpha / 255)))
      out[di + 1] = Math.min(255, Math.round(g / n / (alpha / 255)))
      out[di + 2] = Math.min(255, Math.round(b / n / (alpha / 255)))
      out[di + 3] = Math.round(alpha)
    }
  }
  return out
}

const cache = new Map()
function render(name, size) {
  const MS = size * 4
  const key = `${name}@${MS}`
  if (!cache.has(key)) cache.set(key, renderMaster(MS, DESIGNS[name]))
  return downsample(cache.get(key), MS, size)
}

/** 把若干图标贴到一张画布上（用于并排预览）*/
function blit(dst, dstW, src, srcSize, ox, oy) {
  for (let y = 0; y < srcSize; y++) {
    for (let x = 0; x < srcSize; x++) {
      const si = (y * srcSize + x) * 4
      const sa = src[si + 3] / 255
      if (sa <= 0) continue
      const di = ((oy + y) * dstW + ox + x) * 4
      const da = dst[di + 3] / 255
      const outA = sa + da * (1 - sa)
      for (let c = 0; c < 3; c++) {
        dst[di + c] = Math.round((src[si + c] * sa + dst[di + c] * da * (1 - sa)) / outA)
      }
      dst[di + 3] = Math.round(outA * 255)
    }
  }
}

const outDir = path.join(__dirname, '..', 'docs', 'icon-candidates')
fs.mkdirSync(outDir, { recursive: true })

const names = Object.keys(DESIGNS)
for (const name of names) {
  const png = encodePng(256, 256, render(name, 256))
  fs.writeFileSync(path.join(outDir, `${name}.png`), png)
  console.log(`wrote ${name}.png  ${png.length} bytes`)
}

// 预览拼图：每列一个候选（256 + 64 + 32）
const colW = 256 + 48
const W = colW * names.length + 48
const H = 48 + 256 + 32 + 64 + 48
const sheet = Buffer.alloc(W * H * 4)
for (let i = 0; i < W * H; i++) {
  sheet[i * 4] = 26
  sheet[i * 4 + 1] = 26
  sheet[i * 4 + 2] = 38
  sheet[i * 4 + 3] = 255
}
names.forEach((name, i) => {
  const ox = 48 + i * colW
  blit(sheet, W, render(name, 256), 256, ox, 48)
  blit(sheet, W, render(name, 64), 64, ox, 48 + 256 + 32)
  blit(sheet, W, render(name, 32), 32, ox + 80, 48 + 256 + 32 + 16)
})
const sheetPng = encodePng(W, H, sheet)
fs.writeFileSync(path.join(outDir, 'preview.png'), sheetPng)
console.log(`wrote preview.png  ${sheetPng.length} bytes  (${W}x${H})`)
