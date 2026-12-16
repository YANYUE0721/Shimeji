import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const BRAIN_DIR = 'C:/Users/15653/.gemini/antigravity/brain/8005a0a6-765b-475d-8062-f545a3372b0d';
const OUT_DIR = 'e:/Antigravity/starlight-pet/assets/frames';
const SCRATCH_DIR = path.join(BRAIN_DIR, 'scratch');
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(SCRATCH_DIR, { recursive: true });

const SHEETS = [
  {
    name: 'orig_sit',
    src: path.join(BRAIN_DIR, 'starlight_catgirl_sit_idle_sheet_1797396260364.jpg'),
    cols: 3,
    rows: 2,
    targetH: 540,
    alignMode: 'head_top', // keep head & seated hips rock-solid while legs kick & hands wave!
  },
  {
    name: 'orig_walk',
    src: path.join(BRAIN_DIR, 'starlight_walk_cycle_sheet_1797396256235.jpg'),
    cols: 3,
    rows: 2,
    targetH: 540,
    alignMode: 'feet_bottom', // keep feet planted cleanly on taskbar ground line!
  },
  {
    name: 'drag',
    src: path.join(BRAIN_DIR, 'drag_sprite_sheet_1797396259264.jpg'),
    cols: 2,
    rows: 2,
    targetH: 520,
    alignMode: 'head_top', // suspended from top/scruff while legs kick & arms wave!
  },
];

function isNearWhite(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return min >= 234 && (max - min) <= 26;
}

async function cleanCutoutBuffer(rawBuf, w, h, isWalkSheet = false) {
  const data = Buffer.from(rawBuf);
  const n = w * h;
  const bg = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qHead = 0, qTail = 0;

  const tryPush = (idx) => {
    if (bg[idx]) return;
    const p = idx * 4;
    if (isNearWhite(data[p], data[p + 1], data[p + 2])) {
      bg[idx] = 1;
      queue[qTail++] = idx;
    }
  };

  for (let x = 0; x < w; x++) { tryPush(x); tryPush((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { tryPush(y * w); tryPush(y * w + (w - 1)); }

  while (qHead < qTail) {
    const idx = queue[qHead++];
    const x = idx % w, y = (idx - x) / w;
    if (x > 0) tryPush(idx - 1);
    if (x < w - 1) tryPush(idx + 1);
    if (y > 0) tryPush(idx - w);
    if (y < h - 1) tryPush(idx + w);
  }

  // Enclosed pure-white gaps (between hair strands, arms, ribbons, legs)
  const visited = new Uint8Array(n);
  const compQueue = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (bg[i] || visited[i]) continue;
    const p = i * 4;
    if (data[p] < 248 || data[p + 1] < 248 || data[p + 2] < 248) continue;
    let ch = 0, ct = 0, borderDark = 0, borderTotal = 0;
    visited[i] = 1;
    compQueue[ct++] = i;
    while (ch < ct) {
      const idx = compQueue[ch++];
      const x = idx % w, y = (idx - x) / w;
      const nbs = [];
      if (x > 0) nbs.push(idx - 1);
      if (x < w - 1) nbs.push(idx + 1);
      if (y > 0) nbs.push(idx - w);
      if (y < h - 1) nbs.push(idx + w);
      for (const nb of nbs) {
        if (bg[nb] || visited[nb]) continue;
        const np = nb * 4;
        if (data[np] >= 244 && data[np + 1] >= 244 && data[np + 2] >= 244) {
          visited[nb] = 1;
          compQueue[ct++] = nb;
        } else {
          borderTotal++;
          const lum = 0.299 * data[np] + 0.587 * data[np + 1] + 0.114 * data[np + 2];
          if (lum < 215) borderDark++;
        }
      }
    }
    let avgX = 0, avgY = 0;
    for (let k = 0; k < ct; k++) {
      avgX += compQueue[k] % w;
      avgY += Math.floor(compQueue[k] / w);
    }
    avgX /= Math.max(1, ct);
    avgY /= Math.max(1, ct);
    // Keep white skirt ruffles & socks strictly intact; only relax threshold in rear gap of side-walk sprites
    const isWalkRearGap = isWalkSheet && avgX < w * 0.45 && avgY > h * 0.50 && avgY < h * 0.72;
    const minDarkRatio = isWalkRearGap ? 0.34 : 0.65;
    if (ct >= (isWalkRearGap ? 16 : 45) && borderTotal > 0 && borderDark / borderTotal > minDarkRatio) {
      for (let k = 0; k < ct; k++) bg[compQueue[k]] = 1;
    }
  }

  for (let i = 0; i < n; i++) if (bg[i]) data[i * 4 + 3] = 0;

  // Anti-alias & de-fringe silhouette
  const distToBg = new Uint8Array(n);
  distToBg.fill(255);
  for (let i = 0; i < n; i++) if (bg[i]) distToBg[i] = 0;
  for (let pass = 1; pass <= 2; pass++) {
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        if (distToBg[idx] !== 255) continue;
        if (distToBg[idx - 1] === pass - 1 || distToBg[idx + 1] === pass - 1 || distToBg[idx - w] === pass - 1 || distToBg[idx + w] === pass - 1) {
          distToBg[idx] = pass;
        }
      }
    }
  }
  for (let i = 0; i < n; i++) {
    const d = distToBg[i];
    if (d === 1 || d === 2) {
      const p = i * 4;
      const r = data[p], g = data[p + 1], b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (d === 1 && lum > 175 && sat < 45) {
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

  // Tight bounding box + core torso horizontal center (y = 12%..42% avoids tail/hand sway bias!)
  let minX = w, maxX = 0, minY = h, maxY = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > 40) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const cropW = Math.max(1, maxX - minX + 1);
  const cropH = Math.max(1, maxY - minY + 1);

  // Compute head+chest horizontal center strictly from top 10%..38% of character height
  let sumX = 0, cnt = 0;
  const bandTop = minY + Math.floor(cropH * 0.08);
  const bandBot = minY + Math.floor(cropH * 0.36);
  for (let y = bandTop; y <= bandBot; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (data[(y * w + x) * 4 + 3] > 80) {
        sumX += (x - minX);
        cnt++;
      }
    }
  }
  const headCenterX = cnt > 0 ? sumX / cnt : cropW / 2;

  const trimmed = await sharp(data, { raw: { width: w, height: h, channels: 4 } })
    .extract({ left: minX, top: minY, width: cropW, height: cropH })
    .png()
    .toBuffer();

  return { buf: trimmed, w: cropW, h: cropH, headCenterX };
}

async function processSheet(sheet) {
  const meta = await sharp(sheet.src).metadata();
  const cellW = Math.floor(meta.width / sheet.cols);
  const cellH = Math.floor(meta.height / sheet.rows);

  const frames = [];
  for (let r = 0; r < sheet.rows; r++) {
    for (let c = 0; c < sheet.cols; c++) {
      const left = c * cellW;
      const top = r * cellH;
      const w = c === sheet.cols - 1 ? meta.width - left : cellW;
      const h = r === sheet.rows - 1 ? meta.height - top : cellH;
      const { data, info } = await sharp(sheet.src)
        .extract({ left, top, width: w, height: h })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      frames.push(await cleanCutoutBuffer(data, info.width, info.height, sheet.name === 'orig_walk'));
    }
  }

  // Scale all frames by a UNIFORM scale factor (using median raw height) so genuine squash/bounce is preserved while sizes stay locked!
  const sortedH = [...frames].map((f) => f.h).sort((a, b) => a - b);
  const refH = sortedH[Math.floor(sortedH.length / 2)];
  const scale = sheet.targetH / refH;

  const scaled = [];
  let maxLeftExtent = 0, maxRightExtent = 0, maxScaledH = 0;
  for (const f of frames) {
    const sw = Math.max(1, Math.round(f.w * scale));
    const sh = Math.max(1, Math.round(f.h * scale));
    const cx = f.headCenterX * scale;
    const buf = await sharp(f.buf)
      .resize(sw, sh, { kernel: 'lanczos3' })
      .sharpen({ sigma: 0.45, m1: 0.35, m2: 0.6 })
      .png()
      .toBuffer();
    scaled.push({ buf, w: sw, h: sh, cx });
    maxLeftExtent = Math.max(maxLeftExtent, Math.ceil(cx));
    maxRightExtent = Math.max(maxRightExtent, Math.ceil(sw - cx));
    maxScaledH = Math.max(maxScaledH, sh);
  }

  // Unified aligned canvas for this animation set (ZERO jitter!)
  const pad = 12;
  const halfW = Math.max(maxLeftExtent, maxRightExtent) + pad;
  const outW = halfW * 2;
  const outH = maxScaledH + pad * 2;

  const outPaths = [];
  for (let i = 0; i < scaled.length; i++) {
    const f = scaled[i];
    const left = Math.max(0, Math.min(outW - f.w, Math.round(halfW - f.cx)));
    const top = sheet.alignMode === 'feet_bottom'
      ? Math.max(0, outH - pad - f.h)
      : pad;
    const outPath = path.join(OUT_DIR, `${sheet.name}_${i}.png`);
    await sharp({
      create: { width: outW, height: outH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite([{ input: f.buf, left, top }])
      .png({ compressionLevel: 9 })
      .toFile(outPath);
    outPaths.push(outPath);
  }

  console.log(`Sliced & aligned ${sheet.name}: ${scaled.length} frames @ ${outW}x${outH}px`);

  // Build QC contact strip + onion-skin alignment preview
  const thumbH = 240;
  const thumbW = Math.round((outW / outH) * thumbH);
  const comps = [];
  for (let i = 0; i < outPaths.length; i++) {
    const tb = await sharp(outPaths[i]).resize(thumbW, thumbH).toBuffer();
    comps.push({ input: tb, left: i * (thumbW + 6), top: 0 });
  }
  // Onion-skin ghost overlay of all frames stacked in the last slot!
  const onionSlotX = outPaths.length * (thumbW + 6);
  for (let i = 0; i < outPaths.length; i++) {
    const { data, info } = await sharp(outPaths[i]).resize(thumbW, thumbH).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    for (let k = 3; k < data.length; k += 4) data[k] = Math.round(data[k] * 0.32);
    const ghost = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
    comps.push({ input: ghost, left: onionSlotX, top: 0 });
  }
  await sharp({
    create: { width: (outPaths.length + 1) * (thumbW + 6), height: thumbH, channels: 4, background: { r: 24, g: 20, b: 46, alpha: 1 } },
  })
    .composite(comps)
    .png()
    .toFile(path.join(SCRATCH_DIR, `frames_qc_${sheet.name}.png`));
}

async function main() {
  for (const s of SHEETS) {
    await processSheet(s);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
