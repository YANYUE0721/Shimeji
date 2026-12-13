import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const BRAIN_DIR = 'C:/Users/15653/.gemini/antigravity/brain/8005a0a6-765b-475d-8062-f545a3372b0d';
const OUT_DIR = 'e:/Antigravity/starlight-pet/assets';

const SOURCES = [
  { name: 'original', src: path.join(BRAIN_DIR, '.user_uploaded/media_1797117894671_b033fb5f.webp'), maxH: 760 },
  { name: 'chibi_idle', src: path.join(BRAIN_DIR, 'chibi_idle_sprite_1797119141165.jpg'), maxH: 640 },
  { name: 'chibi_happy', src: path.join(BRAIN_DIR, 'chibi_happy_sprite_v2_1797119167930.jpg'), maxH: 640 },
  { name: 'chibi_think', src: path.join(BRAIN_DIR, 'chibi_thinking_sprite_1797119141979.jpg'), maxH: 640 },
  { name: 'chibi_work', src: path.join(BRAIN_DIR, 'chibi_assistant_sprite_1797119141413.jpg'), maxH: 640 },
];

fs.mkdirSync(OUT_DIR, { recursive: true });

function isNearWhite(r, g, b, thresh = 236, satMax = 24) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return min >= thresh && (max - min) <= satMax;
}

async function removeWhiteBg(inputPath, outPath, maxH) {
  const { data, info } = await sharp(inputPath)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const w = info.width;
  const h = info.height;
  const n = w * h;
  const bg = new Uint8Array(n); // 1 = background
  const queue = new Int32Array(n);
  let qHead = 0;
  let qTail = 0;

  const tryPush = (idx) => {
    if (bg[idx]) return;
    const p = idx * 4;
    if (isNearWhite(data[p], data[p + 1], data[p + 2], 234, 26)) {
      bg[idx] = 1;
      queue[qTail++] = idx;
    }
  };

  // Seed from borders
  for (let x = 0; x < w; x++) {
    tryPush(x);
    tryPush((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    tryPush(y * w);
    tryPush(y * w + (w - 1));
  }

  // BFS exterior flood fill
  while (qHead < qTail) {
    const idx = queue[qHead++];
    const x = idx % w;
    const y = (idx - x) / w;
    if (x > 0) tryPush(idx - 1);
    if (x < w - 1) tryPush(idx + 1);
    if (y > 0) tryPush(idx - w);
    if (y < h - 1) tryPush(idx + w);
  }

  // Also detect large pure-white enclosed holes (e.g., between hair loops / legs / ribbons)
  // Conservative threshold >= 250 & area >= 180px so eye highlights & shaded white socks stay intact
  const visited = new Uint8Array(n);
  const compQueue = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (bg[i] || visited[i]) continue;
    const p = i * 4;
    if (data[p] < 250 || data[p + 1] < 250 || data[p + 2] < 250) continue;

    let ch = 0;
    let ct = 0;
    visited[i] = 1;
    compQueue[ct++] = i;
    let borderDarkCount = 0;
    let borderTotal = 0;
    let minY = h;
    let maxY = 0;

    while (ch < ct) {
      const idx = compQueue[ch++];
      const x = idx % w;
      const y = (idx - x) / w;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      const neighbors = [];
      if (x > 0) neighbors.push(idx - 1);
      if (x < w - 1) neighbors.push(idx + 1);
      if (y > 0) neighbors.push(idx - w);
      if (y < h - 1) neighbors.push(idx + w);

      for (const nb of neighbors) {
        if (bg[nb] || visited[nb]) continue;
        const np = nb * 4;
        if (data[np] >= 246 && data[np + 1] >= 246 && data[np + 2] >= 246) {
          visited[nb] = 1;
          compQueue[ct++] = nb;
        } else {
          borderTotal++;
          const lum = 0.299 * data[np] + 0.587 * data[np + 1] + 0.114 * data[np + 2];
          if (lum < 195) borderDarkCount++;
        }
      }
    }

    // Remove enclosed pure-white background gaps (surrounded mostly by outlines/hair/clothes)
    if (ct >= 160 && borderTotal > 0 && borderDarkCount / borderTotal > 0.65) {
      for (let k = 0; k < ct; k++) {
        bg[compQueue[k]] = 1;
      }
    }
  }

  // Zero alpha for background pixels
  for (let i = 0; i < n; i++) {
    if (bg[i]) {
      data[i * 4 + 3] = 0;
    }
  }

  // Anti-alias & de-fringe 1px-2px border around transparent background
  const distToBg = new Uint8Array(n);
  distToBg.fill(255);
  for (let i = 0; i < n; i++) {
    if (bg[i]) {
      distToBg[i] = 0;
    }
  }
  for (let pass = 1; pass <= 2; pass++) {
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        if (distToBg[idx] !== 255) continue;
        if (
          distToBg[idx - 1] === pass - 1 ||
          distToBg[idx + 1] === pass - 1 ||
          distToBg[idx - w] === pass - 1 ||
          distToBg[idx + w] === pass - 1
        ) {
          distToBg[idx] = pass;
        }
      }
    }
  }

  for (let i = 0; i < n; i++) {
    const d = distToBg[i];
    if (d === 1 || d === 2) {
      const p = i * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (d === 1 && lum > 175 && sat < 45) {
        // Smoothly feather bright edge pixel & un-premultiply white matte
        const a = Math.max(0, Math.min(1, (245 - lum) / 70));
        data[p + 3] = Math.round(a * 255);
        if (a > 0.08) {
          data[p] = Math.max(0, Math.min(255, Math.round((r - (1 - a) * 255) / a)));
          data[p + 1] = Math.max(0, Math.min(255, Math.round((g - (1 - a) * 255) / a)));
          data[p + 2] = Math.max(0, Math.min(255, Math.round((b - (1 - a) * 255) / a)));
        }
      } else if (d === 2 && lum > 225 && sat < 24) {
        const a = Math.max(0.25, Math.min(1, (252 - lum) / 28));
        data[p + 3] = Math.round(a * 255);
      }
    }
  }

  // Trim transparent edges and add clean padding, then resize to target height
  const trimmed = await sharp(data, { raw: { width: w, height: h, channels: 4 } })
    .trim({ threshold: 10 })
    .extend({ top: 18, bottom: 18, left: 18, right: 18, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .resize({ height: maxH, withoutEnlargement: true })
    .png({ compressionLevel: 9 })
    .toFile(outPath);

  console.log(`Processed ${path.basename(outPath)}: ${trimmed.width}x${trimmed.height}`);
  return outPath;
}

function buildIco(pngBuffers, sizes) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;

  for (let i = 0; i < count; i++) {
    const buf = pngBuffers[i];
    const sz = sizes[i];
    const entry = Buffer.alloc(16);
    entry.writeUInt8(sz >= 256 ? 0 : sz, 0); // width (0 = 256)
    entry.writeUInt8(sz >= 256 ? 0 : sz, 1); // height
    entry.writeUInt8(0, 2); // color palette
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(buf.length, 8); // image size
    entry.writeUInt32LE(offset, 12); // image offset
    dirEntries.push(entry);
    offset += buf.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngBuffers]);
}

async function generateIcons(chibiIdlePath) {
  const meta = await sharp(chibiIdlePath).metadata();
  const w = meta.width;
  const h = meta.height;

  // Focus on cute Q-version upper body & cat ears (top 68% of chibi) in a square canvas
  const cropH = Math.round(h * 0.66);
  const cropSize = Math.min(w, cropH);
  const left = Math.max(0, Math.round((w - cropSize) / 2));
  const top = 0;

  const baseIconBuf = await sharp(chibiIdlePath)
    .extract({ left, top, width: cropSize, height: cropSize })
    .resize(256, 256, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  // Save 256px PNG icon & 64px tray icon
  await sharp(baseIconBuf).toFile(path.join(OUT_DIR, 'icon.png'));
  await sharp(baseIconBuf).resize(64, 64).png().toFile(path.join(OUT_DIR, 'tray-icon.png'));

  // Build multi-resolution Windows .ico
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const pngFrames = [];
  for (const sz of sizes) {
    const frame = await sharp(baseIconBuf).resize(sz, sz).png().toBuffer();
    pngFrames.push(frame);
  }
  const icoBuf = buildIco(pngFrames, sizes);
  fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), icoBuf);
  console.log(`Generated icon.ico (${icoBuf.length} bytes), icon.png, tray-icon.png`);
}

async function main() {
  let idlePath = '';
  for (const item of SOURCES) {
    const outPath = path.join(OUT_DIR, `${item.name}.png`);
    await removeWhiteBg(item.src, outPath, item.maxH);
    if (item.name === 'chibi_idle') idlePath = outPath;
  }
  await generateIcons(idlePath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
