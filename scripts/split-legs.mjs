import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const ASSETS_DIR = 'e:/Antigravity/starlight-pet/assets';
const RIG_DIR = path.join(ASSETS_DIR, 'rig');
fs.mkdirSync(RIG_DIR, { recursive: true });

// Exclude blue/purple skirt hem corners when expanding upper thigh pixels (keep skin, white socks, leg ring, dark outline)
function isSkirtOrTailColor(r, g, b) {
  // Saturated blue/purple/cyan pixels (skirt coat tails & cat tail) have b significantly > r and > g
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const sat = max - min;
  return b > r + 18 && b > g + 6 && sat > 28 && max > 65;
}

const SPECS = {
  chibi_idle: {
    hipY: 0.788,
    kneeY: 0.875,
    legLBox: [142, 206],
    legRBox: [215, 282],
    upperLBox: [148, 204],
    upperRBox: [216, 272],
    splitLine: null,
  },
  chibi_happy: {
    hipY: 0.822,
    kneeY: 0.888,
    legLBox: [215, 290],
    legRBox: [294, 370],
    upperLBox: [218, 286],
    upperRBox: [294, 360],
    splitLine: null,
  },
  chibi_think: {
    hipY: 0.795,
    kneeY: 0.878,
    legLBox: [158, 222],
    legRBox: [228, 304],
    upperLBox: [164, 218],
    upperRBox: [230, 294],
    splitLine: null,
  },
  chibi_work: {
    hipY: 0.795,
    kneeY: 0.878,
    legLBox: [134, 200],
    legRBox: [204, 275],
    upperLBox: [140, 196],
    upperRBox: [206, 266],
    splitLine: null,
  },
  chibi_side: {
    hipY: 0.795,
    kneeY: 0.878,
    legLBox: [152, 246], // rear leg (excludes cat tail [40..72] & rear ribbon [101..134])
    legRBox: [248, 333], // front leg (excludes tiny front ribbon pendant at x=335..347!)
    upperLBox: [176, 245],
    upperRBox: [248, 308],
    splitLine: null,
  },
  original_side: {
    hipY: 0.595,
    kneeY: 0.745,
    legLBox: [108, 278], // rear leg including back shoe bow
    legRBox: [280, 476], // front leg
    upperLBox: [195, 276],
    upperRBox: [298, 382],
    splitLine: (y, h) => {
      const t = Math.max(0, Math.min(1, (y / h - 0.595) / 0.35));
      return Math.round(282 + t * 20);
    },
  },
  original: {
    hipY: 0.605,
    kneeY: 0.755,
    // Slanted divider cleanly following the real gap between her slightly crossed legs!
    legLBox: [178, 256],
    legRBox: [224, 336],
    upperLBox: [178, 226],
    upperRBox: [226, 314],
    // Returns divider x separating left leg from right leg at row y
    splitLine: (y, h) => {
      const t = Math.max(0, Math.min(1, (y / h - 0.605) / 0.35));
      return Math.round(224 + t * 44); // 224 at upper thigh -> 268 at ankles
    },
  },
};

function extractLegMask(data, w, h, hipPx, box, upperBox, side, splitLine) {
  const mask = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let qh = 0, qt = 0;

  const sockStartY = Math.floor(h * 0.855);
  const upperBandEnd = hipPx + Math.floor((sockStartY - hipPx) * 0.68);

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

  // Seed from lower shoes/socks
  for (let y = sockStartY; y < h; y++) {
    for (let x = box[0]; x <= box[1]; x++) {
      if (!inAllowedBounds(x, y)) continue;
      const idx = y * w + x;
      if (data[idx * 4 + 3] > 30) {
        mask[idx] = 1;
        queue[qt++] = idx;
      }
    }
  }

  // BFS upward to hipPx, avoiding blue/purple skirt & tail colors in upper thigh zone
  while (qh < qt) {
    const idx = queue[qh++];
    const x = idx % w;
    const y = (idx - x) / w;
    const nbs = [];
    if (x > 0) nbs.push(idx - 1);
    if (x < w - 1) nbs.push(idx + 1);
    if (y > hipPx) nbs.push(idx - w);
    if (y < h - 1) nbs.push(idx + w);

    for (const nb of nbs) {
      if (mask[nb]) continue;
      const nx = nb % w;
      const ny = (nb - nx) / w;
      if (!inAllowedBounds(nx, ny)) continue;
      const p = nb * 4;
      if (data[p + 3] <= 25) continue;
      // Near the top skirt hem, reject saturated blue/purple coat-tail pixels so skirt stays 100% intact
      if (ny < upperBandEnd && isSkirtOrTailColor(data[p], data[p + 1], data[p + 2])) continue;
      mask[nb] = 1;
      queue[qt++] = nb;
    }
  }

  return mask;
}

async function processSprite(name, spec) {
  const srcPath = path.join(ASSETS_DIR, `${name}.png`);
  const { data, info } = await sharp(srcPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const hipPx = Math.floor(h * spec.hipY);
  const kneePx = Math.floor(h * spec.kneeY);
  const overlapPx = Math.max(12, Math.round(h * 0.025));

  const maskL = extractLegMask(data, w, h, hipPx, spec.legLBox, spec.upperLBox, 'L', spec.splitLine);
  const maskR = extractLegMask(data, w, h, hipPx, spec.legRBox, spec.upperRBox, 'R', spec.splitLine);

  const calcHipCenter = (mask, fallbackX) => {
    let sumX = 0, cnt = 0;
    for (let y = hipPx; y < Math.min(h, hipPx + 36); y++) {
      for (let x = 0; x < w; x++) {
        if (mask[y * w + x]) { sumX += x; cnt++; }
      }
    }
    return cnt > 0 ? sumX / cnt : fallbackX;
  };

  const hipLX = calcHipCenter(maskL, (spec.upperLBox[0] + spec.upperLBox[1]) / 2);
  const hipRX = calcHipCenter(maskR, (spec.upperRBox[0] + spec.upperRBox[1]) / 2);

  const bodyBuf = Buffer.from(data);
  const legLBuf = Buffer.alloc(w * h * 4);
  const legRBuf = Buffer.alloc(w * h * 4);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const p = idx * 4;
      if (maskL[idx]) {
        legLBuf[p] = data[p];
        legLBuf[p + 1] = data[p + 1];
        legLBuf[p + 2] = data[p + 2];
        legLBuf[p + 3] = data[p + 3];
        if (y >= hipPx + 4) {
          bodyBuf[p + 3] = 0;
        } else if (y >= hipPx) {
          bodyBuf[p + 3] = Math.round(bodyBuf[p + 3] * (1 - (y - hipPx) / 4));
        }
      } else if (maskR[idx]) {
        legRBuf[p] = data[p];
        legRBuf[p + 1] = data[p + 1];
        legRBuf[p + 2] = data[p + 2];
        legRBuf[p + 3] = data[p + 3];
        if (y >= hipPx + 4) {
          bodyBuf[p + 3] = 0;
        } else if (y >= hipPx) {
          bodyBuf[p + 3] = Math.round(bodyBuf[p + 3] * (1 - (y - hipPx) / 4));
        }
      }
    }
  }

  // Upward thigh tuck so hip joint rotates seamlessly under skirt hem with zero gap
  const extendTop = (legBuf, mask) => {
    for (let x = 0; x < w; x++) {
      let topY = -1;
      for (let y = hipPx; y < Math.min(h, hipPx + 26); y++) {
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
    hipYRatio: hipPx / h,
    kneeYRatio: kneePx / h,
    hipLXRatio: hipLX / w,
    hipRXRatio: hipRX / w,
  };
}

async function main() {
  const manifest = {};
  for (const [name, spec] of Object.entries(SPECS)) {
    manifest[name] = await processSprite(name, spec);
    console.log(`Rigged ${name}:`, manifest[name]);
  }
  fs.writeFileSync(path.join(RIG_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

  for (const [label, key, rh] of [
    ['idle', 'chibi_idle', 340],
    ['original', 'original', 380],
    ['chibi_side', 'chibi_side', 340],
    ['original_side', 'original_side', 380],
  ]) {
    const b = await sharp(path.join(RIG_DIR, `${key}_body.png`)).resize({ height: rh }).toBuffer();
    const l = await sharp(path.join(RIG_DIR, `${key}_legL.png`)).resize({ height: rh }).toBuffer();
    const r = await sharp(path.join(RIG_DIR, `${key}_legR.png`)).resize({ height: rh }).toBuffer();
    const meta = await sharp(b).metadata();
    await sharp({
      create: { width: meta.width * 3, height: meta.height, channels: 4, background: { r: 28, g: 24, b: 56, alpha: 1 } }
    })
      .composite([
        { input: b, left: 0, top: 0 },
        { input: l, left: meta.width, top: 0 },
        { input: r, left: meta.width * 2, top: 0 },
      ])
      .png()
      .toFile(`C:/Users/15653/.gemini/antigravity/brain/8005a0a6-765b-475d-8062-f545a3372b0d/scratch/rig_qc_${label}.png`);
  }
  console.log('Saved refined QC sheets!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
