// 生成应用图标与托盘图标（纯 Node，无第三方依赖）。
// 运行：node scripts/make-icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, '../assets');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy)));
  const dx = px - (ax + vx * t);
  const dy = py - (ay + vy * t);
  return Math.hypot(dx, dy);
}

const lerp = (a, b, t) => a + (b - a) * t;

function drawIcon(size, { paused = false } = {}) {
  const rgba = new Uint8Array(size * size * 4);
  const SS = 4; // 4x4 超采样抗锯齿
  const radius = 0.23;
  const c1 = paused ? [124, 133, 148] : [47, 111, 246];
  const c2 = paused ? [154, 163, 178] : [106, 90, 249];
  const check = [
    [0.29, 0.53],
    [0.44, 0.68],
    [0.73, 0.34],
  ];
  const thickness = paused ? 0.1 : 0.085;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const px = (x + (sx + 0.5) / SS) / size;
          const py = (y + (sy + 0.5) / SS) / size;
          const qx = Math.abs(px - 0.5) - (0.5 - radius - 0.02);
          const qy = Math.abs(py - 0.5) - (0.5 - radius - 0.02);
          const insideRect = qx <= 0 && qy <= 0
            ? true
            : Math.hypot(Math.max(qx, 0.03), Math.max(qy, 0.03)) <= radius - 0.02 + 0.03;
          if (!insideRect) continue;

          let cr;
          let cg;
          let cb;
          let d = Infinity;
          if (paused) {
            // 暂停图标：两条竖杠
            const bar1 = Math.abs(px - 0.38) <= 0.07 && py >= 0.3 && py <= 0.7;
            const bar2 = Math.abs(px - 0.62) <= 0.07 && py >= 0.3 && py <= 0.7;
            const isBar = bar1 || bar2;
            const t = (px + py) / 2;
            cr = isBar ? 255 : lerp(c1[0], c2[0], t);
            cg = isBar ? 255 : lerp(c1[1], c2[1], t);
            cb = isBar ? 255 : lerp(c1[2], c2[2], t);
          } else {
            d = Math.min(
              distToSegment(px, py, check[0][0], check[0][1], check[1][0], check[1][1]),
              distToSegment(px, py, check[1][0], check[1][1], check[2][0], check[2][1]),
            );
            const isCheck = d <= thickness / 2;
            const t = (px + py) / 2;
            cr = isCheck ? 255 : lerp(c1[0], c2[0], t);
            cg = isCheck ? 255 : lerp(c1[1], c2[1], t);
            cb = isCheck ? 255 : lerp(c1[2], c2[2], t);
          }
          r += cr;
          g += cg;
          b += cb;
          a += 255;
        }
      }
      const n = SS * SS;
      const idx = (y * size + x) * 4;
      if (a > 0) {
        rgba[idx] = Math.round(r / (a / 255));
        rgba[idx + 1] = Math.round(g / (a / 255));
        rgba[idx + 2] = Math.round(b / (a / 255));
        rgba[idx + 3] = Math.round(a / n);
      }
    }
  }
  return encodePng(size, size, rgba);
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'icon.png'), drawIcon(256));
fs.writeFileSync(path.join(outDir, 'tray.png'), drawIcon(32));
fs.writeFileSync(path.join(outDir, 'tray-paused.png'), drawIcon(32, { paused: true }));
console.log('icons written to', outDir);
