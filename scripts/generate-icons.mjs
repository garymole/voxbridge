import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const rCorner = size * 0.24;

  // Super-sample 3x3 for smooth anti-aliased edges
  const samples = 3;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0, accG = 0, accB = 0, accA = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = x + (sx + 0.5) / samples;
          const py = y + (sy + 0.5) / samples;
          const nx = px / size;
          const ny = py / size;

          // Rounded-rect SDF
          const cx = Math.abs(px - size / 2) - (size / 2 - rCorner);
          const cy = Math.abs(py - size / 2) - (size / 2 - rCorner);
          const distOutside = Math.hypot(Math.max(cx, 0), Math.max(cy, 0)) + Math.min(Math.max(cx, cy), 0) - rCorner;
          if (distOutside > 0) continue;

          // Deep indigo -> electric cyan gradient background
          const grad = clamp(nx * 0.65 + ny * 0.55, 0, 1);
          let r = mix(18, 12, grad);
          let g = mix(24, 96, grad);
          let b = mix(64, 152, grad);

          // Subtle luminous radial highlight at top-left
          const glowDist = Math.hypot(nx - 0.25, ny - 0.22);
          const glow = Math.exp(-glowDist * glowDist * 5.0);
          r = clamp(r + glow * 52, 0, 255);
          g = clamp(g + glow * 110, 0, 255);
          b = clamp(b + glow * 160, 0, 255);

          // 5 stylized soundwave equalizer bars forming a "V / bridge" voice emblem
          const bars = [
            { x: 0.24, h: 0.26 },
            { x: 0.37, h: 0.44 },
            { x: 0.50, h: 0.62 },
            { x: 0.63, h: 0.44 },
            { x: 0.76, h: 0.26 },
          ];
          const halfW = 0.045;
          let inBar = false;
          for (const bar of bars) {
            const dx = Math.abs(nx - bar.x);
            const dy = Math.abs(ny - 0.5);
            const halfH = bar.h / 2;
            // Capsule shape
            const capDy = Math.max(dy - Math.max(halfH - halfW, 0), 0);
            if (Math.hypot(dx, capDy) <= halfW) {
              inBar = true;
              break;
            }
          }

          if (inBar) {
            const tBar = clamp((ny - 0.2) / 0.6, 0, 1);
            r = mix(248, 126, tBar);
            g = mix(252, 240, tBar);
            b = mix(255, 255, tBar);
          }

          accR += r;
          accG += g;
          accB += b;
          accA += 255;
        }
      }

      const n = samples * samples;
      const idx = (y * size + x) * 4;
      rgba[idx] = Math.round(accR / n);
      rgba[idx + 1] = Math.round(accG / n);
      rgba[idx + 2] = Math.round(accB / n);
      rgba[idx + 3] = Math.round(accA / n);
    }
  }

  return encodePng(size, size, rgba);
}

const outDir = path.resolve('public/icons');
fs.mkdirSync(outDir, { recursive: true });
for (const size of [16, 48, 128]) {
  fs.writeFileSync(path.join(outDir, `icon${size}.png`), renderIcon(size));
}
console.log('Generated icons in public/icons/');
