#!/usr/bin/env node
/**
 * Generate assets/icon-256.png — a flat gold bell on a transparent background.
 * Square 256×256 (market tiles render at ~96px), pure Node: manual PNG chunks
 * + zlib, 2× supersampled for smooth edges. No dependencies.
 *
 * Run: node scripts/make-icon.mjs
 */
import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, '..', 'assets', 'icon-256.png')
const SIZE = 256
const SS = 2 // supersample factor
const YOFF = 10 // shift the bell down so its bounding box is centered

function lerp(a, b, t) { return a + (b - a) * t }

/** Is point (x, y) inside the bell? Coordinates in unshifted 256-space. */
function insideBell(x, y) {
  // handle: annulus centered (128, 44), outer r 15, inner r 7.5
  const dh = Math.hypot(x - 128, y - 44)
  if (dh <= 15 && dh >= 7.5) return true
  // dome + flare + rim body
  if (y >= 47 && y <= 186) {
    let hw
    if (y <= 112) {
      const dy = y - 112 // dome: circle centered (128, 112), R 65 → top at y=47
      hw = Math.sqrt(Math.max(0, 65 * 65 - dy * dy))
    } else if (y <= 172) {
      const t = (y - 112) / 60 // flare: widen 65 → 95 with easing
      hw = 65 + 30 * Math.pow(t, 1.5)
    } else {
      hw = 95 // rim
    }
    if (Math.abs(x - 128) <= hw) return true
  }
  // clapper: circle centered (128, 197), r 11
  if (Math.hypot(x - 128, y - 197) <= 11) return true
  return false
}

/** Gold vertical gradient: #FFD65E (top) → #E39A2E (bottom). */
function bellColor(y) {
  const t = Math.min(1, Math.max(0, (y - 30) / 180))
  return [
    Math.round(lerp(0xff, 0xe3, t)),
    Math.round(lerp(0xd6, 0x9a, t)),
    Math.round(lerp(0x5e, 0x2e, t)),
  ]
}

// --- render with supersampling ------------------------------------------------
const px = Buffer.alloc(SIZE * SIZE * 4) // RGBA, alpha 0 = transparent
for (let sy = 0; sy < SIZE; sy++) {
  for (let sx = 0; sx < SIZE; sx++) {
    let c = 0, sr = 0, sg = 0, sb = 0
    for (let oy = 0; oy < SS; oy++) {
      for (let ox = 0; ox < SS; ox++) {
        const x = sx * SS + ox + 0.5
        const y = sy * SS + oy + 0.5
        if (insideBell(x, y - YOFF)) {
          const [cr, cg, cb] = bellColor(y)
          c++; sr += cr; sg += cg; sb += cb
        }
      }
    }
    if (c > 0) {
      const i = (sy * SIZE + sx) * 4
      px[i] = Math.round(sr / c)
      px[i + 1] = Math.round(sg / c)
      px[i + 2] = Math.round(sb / c)
      px[i + 3] = Math.round((255 * c) / (SS * SS))
    }
  }
}

// --- minimal PNG encoder -------------------------------------------------------
const crcTable = []
for (let n = 0; n < 256; n++) {
  let cc = n
  for (let k = 0; k < 8; k++) cc = cc & 1 ? 0xedb88320 ^ (cc >>> 1) : cc >>> 1
  crcTable[n] = cc >>> 0
}
function crc32(buf) {
  let cc = 0xffffffff
  for (const b of buf) cc = crcTable[(cc ^ b) & 0xff] ^ (cc >>> 8)
  return (cc ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8 // bit depth
ihdr[9] = 6 // color type: RGBA
// compression/filter/interlace stay 0

const stride = SIZE * 4 + 1
const raw = Buffer.alloc(SIZE * stride)
for (let y = 0; y < SIZE; y++) {
  raw[y * stride] = 0 // filter: None
  px.copy(raw, y * stride + 1, y * SIZE * 4, (y + 1) * SIZE * 4)
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
])
writeFileSync(OUT, png)
console.log(`wrote ${OUT} (${png.length} bytes, ${SIZE}×${SIZE})`)