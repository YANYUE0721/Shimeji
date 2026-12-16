import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const BRAIN_DIR = 'C:/Users/15653/.gemini/antigravity/brain/8005a0a6-765b-475d-8062-f545a3372b0d';
const OUT_DIR = 'e:/Antigravity/starlight-pet/assets';
const SCRATCH_DIR = path.join(BRAIN_DIR, 'scratch');
fs.mkdirSync(SCRATCH_DIR, { recursive: true });

const SOURCES = [
  {
    name: 'orig_sit',
    src: path.join(BRAIN_DIR, 'starlight_pet_seated_v3_1797394536349.jpg'),
    maxH: 780,
    // Allow exterior flood-fill to eat the faint neutral-gray ledge shadow without crossing dark outlines
    bgThresh: 202,
    bgSatMax: 18,
    printSegs: true,
  },
  {
    name: 'orig_happy',
    src: path.join(BRAIN_DIR, 'starlight_pet_happy_seated_v3_1797394521562.jpg'),
    maxH: 780,
    bgThresh: 234,
    bgSatMax: 26,
    printSegs: true,
  },
  {
    name: 'orig_think',
    src: path.join(BRAIN_DIR, 'starlight_pet_studying_seated_v2_1797394486918.jpg'),
    maxH: 780,
    bgThresh: 234,
    bgSatMax: 26,
    printSegs: true,
  },
  {
    name: 'orig_drag',
    src: path.join(BRAIN_DIR, 'catgirl_dangled_sprite_v2_1797394496179.jpg'),
    maxH: 780,
    bgThresh: 234,
    bgSatMax: 26,
    printSegs: true,
  },
  {
    name: 'orig_sleep',
    src: path.join(BRAIN_DIR, 'starlight_sleeping_pose_1797394429653.jpg'),
    maxW: 780,
    bgThresh: 234,
    bgSatMax: 26,
    printSegs: false,
  },
];

function isBgCandidate(r, g, b, thresh, satMax) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  // Always match pure near-white, plus optional neutral light-gray ledge shadow
  if (min >= 234 && (max - min) <= 26) return true;
  return min >= thresh && (max - min) <= satMax;
}

async function processCutout(item) {
  const outPath = path.join(OUT_DIR, `${item.name}.png`);
  const { data, info } = await sharp(item.src).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, n = w * h;
  const bg = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qHead = 0, qTail = 0;

  const tryPush = (idx) => {
    if (bg[idx]) return;
    const p = idx * 4;
    if (isBgCandidate(data[p], data[p + 1], data[p + 2], item.bgThresh, item.bgSatMax)) {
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

  // Enclosed pure-white gaps (between arms, ribbons, hair loops, legs)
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
          if (lum < 195) borderDark++;
        }
      }
    }
    if (ct >= 120 && borderTotal > 0 && borderDark / borderTotal > 0.62) {
      for (let k = 0; k < ct; k++) bg[compQueue[k]] = 1;
    }
  }

  for (let i = 0; i < n; i++) if (bg[i]) data[i * 4 + 3] = 0;

  // Clean anti-alias & white-fringe removal along silhouette
  const distToBg = new Uint8Array(n);
  distToBg.fill(255);
  for (let i = 0; i < n; i++) if (bg[i]) distToBg[i] = 0;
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

  let pipe = sharp(data, { raw: { width: w, height: h, channels: 4 } })
    .trim({ threshold: 10 })
    .extend({ top: 18, bottom: 18, left: 18, right: 18, background: { r: 0, g: 0, b: 0, alpha: 0 } });

  if (item.maxH) {
    pipe = pipe.resize({ height: item.maxH, withoutEnlargement: true });
  } else if (item.maxW) {
    pipe = pipe.resize({ width: item.maxW, withoutEnlargement: true });
  }

  // Slight subtle sharpening for ultra-crisp desktop lineart!
  const res = await pipe
    .sharpen({ sigma: 0.55, m1: 0.4, m2: 0.7 })
    .png({ compressionLevel: 9 })
    .toFile(outPath);

  console.log(`Processed ${item.name}.png: ${res.width}x${res.height}`);

  if (item.printSegs) {
    const { data: d2, info: i2 } = await sharp(outPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    for (const pct of [0.56, 0.60, 0.64, 0.68, 0.72, 0.76, 0.80, 0.85, 0.90, 0.94]) {
      const y = Math.floor(i2.height * pct);
      const segs = [];
      let inSeg = false, s = 0;
      for (let x = 0; x < i2.width; x++) {
        const a = d2[(y * i2.width + x) * 4 + 3];
        if (a > 40 && !inSeg) { inSeg = true; s = x; }
        else if (a <= 40 && inSeg) { inSeg = false; if (x - s >= 6) segs.push([s, x - 1]); }
      }
      if (inSeg && i2.width - s >= 6) segs.push([s, i2.width - 1]);
      console.log(`  y=${Math.round(pct * 100)}% (${y}): ${segs.map(g => `[${g[0]}..${g[1]}]`).join('  ')}`);
    }
  }
}

async function main() {
  for (const item of SOURCES) {
    await processCutout(item);
  }
  // Compose 5-in-1 dark-background QC preview sheet
  const cellW = 300, cellH = 340;
  const composites = [];
  for (let idx = 0; idx < SOURCES.length; idx++) {
    const buf = await sharp(path.join(OUT_DIR, `${SOURCES[idx].name}.png`))
      .resize({ width: cellW - 20, height: cellH - 20, fit: 'inside' })
      .toBuffer();
    const m = await sharp(buf).metadata();
    composites.push({
      input: buf,
      left: idx * cellW + Math.round((cellW - m.width) / 2),
      top: Math.round((cellH - m.height) / 2),
    });
  }
  await sharp({
    create: { width: cellW * SOURCES.length, height: cellH, channels: 4, background: { r: 28, g: 24, b: 56, alpha: 1 } },
  })
    .composite(composites)
    .png()
    .toFile(path.join(SCRATCH_DIR, 'orig_companion_cutout_qc.png'));
  console.log('Saved orig_companion_cutout_qc.png!');
}

main().catch((err) => { console.error(err); process.exit(1); });
