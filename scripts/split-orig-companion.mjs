import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const ASSETS_DIR = 'e:/Antigravity/starlight-pet/assets';
const RIG_DIR = path.join(ASSETS_DIR, 'rig');
const SCRATCH_DIR = 'C:/Users/15653/.gemini/antigravity/brain/8005a0a6-765b-475d-8062-f545a3372b0d/scratch';
fs.mkdirSync(RIG_DIR, { recursive: true });

function isSkirtOrTailColor(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const sat = max - min;
  // Exclude vivid cyan/lavender/blue cat tail & skirt coat-tails, while ALLOWING dark navy sock/garter bands!
  return b > r + 24 && b > g + 8 && sat > 36 && max > 110;
}

const SPECS = {
  orig_sit: {
    mode: 'seated_knee',
    cutY: 0.642,
    kneeY: 0.642,
    legLBox: [130, 236],
    legRBox: [242, 348],
    upperLBox: [168, 236],
    upperRBox: [242, 312],
    splitLine: null,
  },
  orig_happy: {
    mode: 'seated_knee',
    cutY: 0.642,
    kneeY: 0.642,
    legLBox: [134, 263],
    legRBox: [268, 412],
    upperLBox: [184, 263],
    upperRBox: [268, 350],
    splitLine: null,
  },
  orig_think: {
    mode: 'seated_knee',
    cutY: 0.642,
    kneeY: 0.642,
    legLBox: [56, 154],
    legRBox: [158, 304],
    upperLBox: [88, 154],
    upperRBox: [158, 262],
    splitLine: null,
  },
  orig_drag: {
    mode: 'full_leg',
    cutY: 0.596,
    kneeY: 0.742,
    legLBox: [152, 228],
    legRBox: [230, 326],
    upperLBox: [168, 225],
    upperRBox: [228, 298],
    splitLine: (y, h) => {
      const t = Math.max(0, Math.min(1, (y / h - 0.596) / 0.35));
      return Math.round(227 + t * 14);
    },
  },
};

function extractLegMask(data, w, h, cutPx, box, upperBox, side, splitLine, mode) {
  const mask = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let qh = 0, qt = 0;

  const sockStartY = Math.floor(h * 0.80);
  const upperBandEnd = cutPx + Math.floor((sockStartY - cutPx) * 0.68);

  const inAllowedBounds = (x, y) => {
    const b = y < upperBandEnd ? upperBox : box;
    if (x < b[0] || x > b[1]) return false;
    if (splitLine) {
      const sx = splitLine(y, h);
      if (side === 'L' && x >= sx) return false;
      if (side === 'R' && x < sx) return false;
    }
    return true;
  };

  for (let y = sockStartY; y < h; y++) {
    for (let x = box[0]; x <= box[1]; x++) {
      if (!inAllowedBounds(x, y)) continue;
      const idx = y * w + x;
      if (data[idx * 4 + 3] > 20) {
        mask[idx] = 1;
        queue[qt++] = idx;
      }
    }
  }

  while (qh < qt) {
    const idx = queue[qh++];
    const x = idx % w;
    const y = (idx - x) / w;
    const nbs = [];
    if (x > 0) nbs.push(idx - 1);
    if (x < w - 1) nbs.push(idx + 1);
    if (y > cutPx) nbs.push(idx - w);
    if (y < h - 1) nbs.push(idx + w);

    for (const nb of nbs) {
      if (mask[nb]) continue;
      const nx = nb % w;
      const ny = (nb - nx) / w;
      if (!inAllowedBounds(nx, ny)) continue;
      const p = nb * 4;
      if (data[p + 3] <= 18) continue;
      if (mode !== 'seated_knee' && ny < upperBandEnd && isSkirtOrTailColor(data[p], data[p + 1], data[p + 2])) continue;
      mask[nb] = 1;
      queue[qt++] = nb;
    }
  }

  return mask;
}

async function processRig(name, spec) {
  const srcPath = path.join(ASSETS_DIR, `${name}.png`);
  const { data, info } = await sharp(srcPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const cutPx = Math.floor(h * spec.cutY);
  const kneePx = Math.floor(h * spec.kneeY);
  const overlapPx = Math.max(16, Math.round(h * 0.026));

  const maskL = extractLegMask(data, w, h, cutPx, spec.legLBox, spec.upperLBox, 'L', spec.splitLine, spec.mode);
  const maskR = extractLegMask(data, w, h, cutPx, spec.legRBox, spec.upperRBox, 'R', spec.splitLine, spec.mode);

  // For seated_knee, also absorb any tiny detached 1-6px bow/chain outline specks strictly inside leg boxes below cutPx+30
  if (spec.mode === 'seated_knee') {
    for (let y = cutPx + 30; y < h; y++) {
      for (let x = spec.legLBox[0]; x <= spec.legLBox[1]; x++) {
        const idx = y * w + x;
        if (!maskL[idx] && data[idx * 4 + 3] > 0) maskL[idx] = 1;
      }
      for (let x = spec.legRBox[0]; x <= spec.legRBox[1]; x++) {
        const idx = y * w + x;
        if (!maskR[idx] && data[idx * 4 + 3] > 0) maskR[idx] = 1;
      }
    }
  }

  const calcPivotX = (mask, fallbackX) => {
    let sumX = 0, cnt = 0;
    for (let y = cutPx; y < Math.min(h, cutPx + 28); y++) {
      for (let x = 0; x < w; x++) {
        if (mask[y * w + x]) { sumX += x; cnt++; }
      }
    }
    return cnt > 0 ? sumX / cnt : fallbackX;
  };

  const pivLX = calcPivotX(maskL, (spec.upperLBox[0] + spec.upperLBox[1]) / 2);
  const pivRX = calcPivotX(maskR, (spec.upperRBox[0] + spec.upperRBox[1]) / 2);

  const bodyBuf = Buffer.from(data);
  const legLBuf = Buffer.alloc(w * h * 4);
  const legRBuf = Buffer.alloc(w * h * 4);

  const feather = 6;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const p = idx * 4;
      if (maskL[idx]) {
        legLBuf[p] = data[p];
        legLBuf[p + 1] = data[p + 1];
        legLBuf[p + 2] = data[p + 2];
        legLBuf[p + 3] = data[p + 3];
        if (y >= cutPx + feather) {
          bodyBuf[p + 3] = 0;
        } else if (y >= cutPx) {
          bodyBuf[p + 3] = Math.round(bodyBuf[p + 3] * (1 - (y - cutPx) / feather));
        }
      } else if (maskR[idx]) {
        legRBuf[p] = data[p];
        legRBuf[p + 1] = data[p + 1];
        legRBuf[p + 2] = data[p + 2];
        legRBuf[p + 3] = data[p + 3];
        if (y >= cutPx + feather) {
          bodyBuf[p + 3] = 0;
        } else if (y >= cutPx) {
          bodyBuf[p + 3] = Math.round(bodyBuf[p + 3] * (1 - (y - cutPx) / feather));
        }
      }
    }
  }

  // Upward tuck behind knee/skirt so joint NEVER shows a gap when swinging!
  const extendTop = (legBuf, mask) => {
    for (let x = 0; x < w; x++) {
      let topY = -1;
      for (let y = cutPx; y < Math.min(h, cutPx + 24); y++) {
        if (mask[y * w + x] && legBuf[(y * w + x) * 4 + 3] > 180) {
          topY = y;
          break;
        }
      }
      if (topY < 0) continue;
      const srcP = (topY * w + x) * 4;
      for (let dy = 1; dy <= overlapPx; dy++) {
        const ny = topY - dy;
        if (ny < 0) break;
        const dstP = (ny * w + x) * 4;
        const fade = Math.max(0, 1 - dy / (overlapPx + 2));
        legBuf[dstP] = legBuf[srcP];
        legBuf[dstP + 1] = legBuf[srcP + 1];
        legBuf[dstP + 2] = legBuf[srcP + 2];
        legBuf[dstP + 3] = Math.round(legBuf[srcP + 3] * fade);
      }
    }
  };

  extendTop(legLBuf, maskL);
  extendTop(legRBuf, maskR);

  await sharp(bodyBuf, { raw: { width: w, height: h, channels: 4 } }).png({ compressionLevel: 9 }).toFile(path.join(RIG_DIR, `${name}_body.png`));
  await sharp(legLBuf, { raw: { width: w, height: h, channels: 4 } }).png({ compressionLevel: 9 }).toFile(path.join(RIG_DIR, `${name}_legL.png`));
  await sharp(legRBuf, { raw: { width: w, height: h, channels: 4 } }).png({ compressionLevel: 9 }).toFile(path.join(RIG_DIR, `${name}_legR.png`));

  return {
    width: w,
    height: h,
    mode: spec.mode,
    hipYRatio: Number((cutPx / h).toFixed(3)),
    kneeYRatio: Number((kneePx / h).toFixed(3)),
    hipLXRatio: Number((pivLX / w).toFixed(3)),
    hipRXRatio: Number((pivRX / w).toFixed(3)),
  };
}

async function main() {
  const results = {};
  for (const [name, spec] of Object.entries(SPECS)) {
    results[name] = await processRig(name, spec);
    console.log(name, JSON.stringify(results[name]));
  }

  // Generate 4-row QC sheet (body | legL | legR)
  const rowH = 260;
  const colW = 200;
  const keys = Object.keys(SPECS);
  const composites = [];
  for (let r = 0; r < keys.length; r++) {
    const k = keys[r];
    for (let c = 0; c < 3; c++) {
      const part = ['body', 'legL', 'legR'][c];
      const buf = await sharp(path.join(RIG_DIR, `${k}_${part}.png`))
        .resize({ width: colW - 12, height: rowH - 12, fit: 'inside' })
        .toBuffer();
      const m = await sharp(buf).metadata();
      composites.push({
        input: buf,
        left: c * colW + Math.round((colW - m.width) / 2),
        top: r * rowH + Math.round((rowH - m.height) / 2),
      });
    }
  }
  await sharp({
    create: { width: colW * 3, height: rowH * keys.length, channels: 4, background: { r: 28, g: 24, b: 56, alpha: 1 } },
  })
    .composite(composites)
    .png()
    .toFile(path.join(SCRATCH_DIR, 'orig_companion_rig_qc.png'));
  console.log('Saved orig_companion_rig_qc.png!');
}

main().catch((err) => { console.error(err); process.exit(1); });
