import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const RIG_DIR = 'e:/Antigravity/starlight-pet/assets/rig';
const SCRATCH_DIR = 'C:/Users/15653/.gemini/antigravity/brain/8005a0a6-765b-475d-8062-f545a3372b0d/scratch';
fs.mkdirSync(SCRATCH_DIR, { recursive: true });

function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

// Detect pastel lavender-blue / cotton-candy-pink HAIR pixels so arm extraction doesn't eat adjacent loose hair locks!
function isLavenderPinkHair(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const sat = max - min;
  // Pastel lavender-blue hair: bright (max > 145), strong blue (b > g + 16), moderate-high r
  const isLavender = b > 170 && b > g + 22 && r > 115 && sat > 32 && !(r > 235 && g > 225 && b > 225);
  // Pastel cotton-candy pink hair tips: high r & b, lower g (magenta/pink cast), NOT warm peach skin (skin has g > b - 6 and r > b + 20)
  const isPinkHair = r > 175 && b > 165 && (r - g) > 25 && (b - g) > 18 && b >= g + 14;
  return isLavender || isPinkHair;
}

// Detect fluffy blue-cyan-pink cat tail pixels (exclude dark navy dress/ribbon!)
function isCatTailPixel(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  // Dark outline around tail is allowed via dilation, core tail is bright cyan/blue/lavender/pink
  return lum > 95 && (b > r - 10 || (r > 160 && b > 150)) && (max - min) > 16;
}

const SPECS = {
  orig_sit: {
    armL: {
      pivot: [0.32, 0.34],
      poly: [[0.35,0.29],[0.26,0.34],[0.15,0.46],[0.04,0.52],[0.05,0.58],[0.17,0.56],[0.27,0.48],[0.35,0.40]],
      excludeHair: true,
      inpaint: true,
    },
    armR: {
      pivot: [0.60, 0.34],
      poly: [[0.58,0.29],[0.67,0.34],[0.77,0.46],[0.86,0.52],[0.85,0.58],[0.74,0.56],[0.64,0.48],[0.57,0.40]],
      excludeHair: true,
      inpaint: true,
    },
    tail: {
      pivot: [0.83, 0.56],
      poly: [[0.82,0.52],[0.99,0.52],[0.99,0.68],[0.84,0.68],[0.82,0.58]],
      bfsTail: true,
    },
    ahoge: {
      pivot: [0.468, 0.078],
      poly: [[0.42,0.005],[0.53,0.005],[0.52,0.078],[0.43,0.078]],
    },
  },
  orig_happy: {
    armL: {
      pivot: [0.36, 0.38],
      poly: [[0.24,0.24],[0.39,0.24],[0.41,0.36],[0.36,0.47],[0.21,0.47],[0.22,0.33]],
      excludeHair: true,
      inpaint: true,
    },
    armR: {
      pivot: [0.65, 0.37],
      poly: [[0.69,0.17],[0.84,0.17],[0.82,0.33],[0.84,0.44],[0.64,0.44],[0.61,0.33],[0.68,0.25]],
      excludeHair: true,
      inpaint: true,
    },
    tail: {
      pivot: [0.83, 0.40],
      poly: [[0.78,0.405],[0.81,0.22],[0.97,0.22],[0.94,0.405]],
      bfsTail: true,
    },
    ahoge: {
      pivot: [0.476, 0.078],
      poly: [[0.42,0.005],[0.54,0.005],[0.53,0.078],[0.43,0.078]],
    },
  },
  orig_think: {
    armL: {
      pivot: [0.35, 0.39],
      poly: [[0.36,0.21],[0.49,0.22],[0.47,0.31],[0.41,0.44],[0.27,0.44],[0.29,0.31]],
      excludeHair: true,
      inpaint: true,
    },
    armR: null, // resting gracefully on her lap notebook
    tail: null, // passes directly over star ribbon; keep ribbon 100% razor-sharp!
    ahoge: {
      pivot: [0.462, 0.078],
      poly: [[0.41,0.005],[0.53,0.005],[0.52,0.078],[0.42,0.078]],
    },
  },
  orig_drag: {
    armL: {
      pivot: [0.32, 0.35],
      poly: [[0.29,0.27],[0.46,0.27],[0.46,0.34],[0.38,0.42],[0.27,0.42],[0.27,0.33]],
      excludeHair: true,
      inpaint: true,
    },
    armR: {
      pivot: [0.63, 0.35],
      poly: [[0.50,0.27],[0.66,0.27],[0.69,0.33],[0.67,0.42],[0.57,0.42],[0.50,0.34]],
      excludeHair: true,
      inpaint: true,
    },
    tail: {
      pivot: [0.40, 0.67],
      poly: [[0.20,0.64],[0.42,0.64],[0.41,0.86],[0.20,0.85]],
      bfsTail: true,
    },
    ahoge: {
      pivot: [0.475, 0.068],
      poly: [[0.43,0.005],[0.56,0.005],[0.55,0.068],[0.44,0.068]],
    },
  },
  original_side: {
    armL: {
      pivot: [0.51, 0.32],
      poly: [[0.45,0.28],[0.56,0.32],[0.49,0.52],[0.38,0.57],[0.28,0.54],[0.32,0.43],[0.40,0.34]],
      excludeHair: true,
      inpaint: true,
    },
    armR: {
      pivot: [0.65, 0.36],
      poly: [[0.62,0.32],[0.74,0.35],[0.95,0.48],[0.93,0.57],[0.79,0.53],[0.65,0.46]],
      excludeHair: false,
      inpaint: true,
    },
    tail: {
      pivot: [0.22, 0.69],
      poly: [[0.01,0.58],[0.22,0.61],[0.22,0.75],[0.01,0.75]],
      bfsTail: true,
    },
    ahoge: {
      pivot: [0.635, 0.060],
      poly: [[0.58,0.005],[0.70,0.005],[0.69,0.060],[0.59,0.060]],
    },
  },
  chibi_idle: {
    armL: {
      pivot: [0.32, 0.59],
      poly: [[0.29,0.55],[0.35,0.60],[0.27,0.75],[0.13,0.75],[0.11,0.67],[0.21,0.59]],
      excludeHair: true,
      inpaint: true,
    },
    armR: {
      pivot: [0.58, 0.59],
      poly: [[0.56,0.55],[0.65,0.58],[0.77,0.68],[0.75,0.75],[0.62,0.75],[0.55,0.63]],
      excludeHair: true,
      inpaint: true,
    },
    tail: {
      pivot: [0.31, 0.81],
      poly: [[0.18,0.79],[0.31,0.79],[0.30,0.92],[0.18,0.91]],
      bfsTail: true,
    },
    ahoge: {
      pivot: [0.422, 0.125],
      poly: [[0.33,0.005],[0.54,0.005],[0.53,0.125],[0.35,0.125]],
    },
  },
  chibi_happy: {
    armL: {
      pivot: [0.38, 0.61],
      poly: [[0.16,0.50],[0.30,0.50],[0.41,0.58],[0.38,0.71],[0.20,0.71],[0.14,0.58]],
      excludeHair: true,
      inpaint: true,
    },
    armR: {
      pivot: [0.62, 0.61],
      poly: [[0.69,0.50],[0.84,0.50],[0.85,0.60],[0.76,0.71],[0.59,0.71],[0.58,0.58]],
      excludeHair: true,
      inpaint: true,
    },
    tail: null, // nestled inside flowing pink hair curls — keep hair 100% spotless!
    ahoge: {
      pivot: [0.472, 0.132],
      poly: [[0.39,0.005],[0.59,0.005],[0.58,0.132],[0.41,0.132]],
    },
  },
  chibi_think: {
    armL: {
      pivot: [0.34, 0.58],
      poly: [[0.24,0.45],[0.37,0.46],[0.38,0.63],[0.21,0.68],[0.18,0.56]],
      excludeHair: true,
      inpaint: true,
    },
    armR: {
      pivot: [0.58, 0.60],
      poly: [[0.55,0.56],[0.68,0.60],[0.76,0.72],[0.72,0.77],[0.58,0.74],[0.53,0.65]],
      excludeHair: true,
      inpaint: true,
    },
    tail: null, // nestled inside flowing pink hair curls — keep hair 100% spotless!
    ahoge: {
      pivot: [0.455, 0.125],
      poly: [[0.37,0.005],[0.58,0.005],[0.57,0.125],[0.39,0.125]],
    },
  },
  chibi_work: {
    armL: null, // both hands hold tablet cleanly
    armR: null,
    tail: {
      pivot: [0.76, 0.83],
      poly: [[0.75,0.73],[0.92,0.73],[0.91,0.87],[0.75,0.87]],
      bfsTail: true,
    },
    ahoge: {
      pivot: [0.435, 0.125],
      poly: [[0.34,0.005],[0.56,0.005],[0.55,0.125],[0.36,0.125]],
    },
  },
  chibi_side: {
    armL: {
      pivot: [0.51, 0.57],
      poly: [[0.45,0.53],[0.56,0.57],[0.47,0.74],[0.27,0.74],[0.25,0.65],[0.37,0.58]],
      excludeHair: true,
      inpaint: true,
    },
    armR: {
      pivot: [0.74, 0.58],
      poly: [[0.71,0.55],[0.85,0.59],[0.97,0.69],[0.93,0.75],[0.76,0.71],[0.70,0.63]],
      excludeHair: false,
      inpaint: true,
    },
    tail: {
      pivot: [0.24, 0.82],
      poly: [[0.05,0.77],[0.24,0.78],[0.24,0.89],[0.05,0.89]],
      bfsTail: true,
    },
    ahoge: {
      pivot: [0.690, 0.118],
      poly: [[0.57,0.005],[0.78,0.005],[0.77,0.118],[0.59,0.118]],
    },
  },
};

function buildPartMask(data, w, h, cfg, kind) {
  const mask = new Uint8Array(w * h);
  if (!cfg) return mask;
  const polyPx = cfg.poly.map(([rx, ry]) => [rx * w, ry * h]);
  let minX = w, maxX = 0, minY = h, maxY = 0;
  for (const [px, py] of polyPx) {
    if (px < minX) minX = Math.max(0, Math.floor(px));
    if (px > maxX) maxX = Math.min(w - 1, Math.ceil(px));
    if (py < minY) minY = Math.max(0, Math.floor(py));
    if (py > maxY) maxY = Math.min(h - 1, Math.ceil(py));
  }

  if (kind === 'tail' && cfg.bfsTail) {
    // Seed strictly on cyan/sky-blue fluffy tail fur pixels, expand inside fur without crossing dark purple outlines!
    const q = new Int32Array(w * h);
    let qh = 0, qt = 0;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = y * w + x;
        const p = idx * 4;
        if (data[p + 3] <= 40 || !pointInPoly(x, y, polyPx)) continue;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        // Sky-blue / cyan tail fur signature: bright blue-cyan (b > 170, g > 135, b > r + 15)
        if (b > 165 && g > 130 && b > r + 14) {
          mask[idx] = 1;
          q[qt++] = idx;
        }
      }
    }
    while (qh < qt) {
      const idx = q[qh++];
      const cx = idx % w, cy = (idx - cx) / w;
      const nbs = [];
      if (cx > minX) nbs.push(idx - 1);
      if (cx < maxX) nbs.push(idx + 1);
      if (cy > minY) nbs.push(idx - w);
      if (cy < maxY) nbs.push(idx + w);
      for (const nb of nbs) {
        if (mask[nb]) continue;
        const nx = nb % w, ny = (nb - nx) / w;
        if (!pointInPoly(nx, ny, polyPx)) continue;
        const p = nb * 4;
        if (data[p + 3] <= 25) continue;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        // Stop cleanly at dark purple outlines (< 118) so BFS NEVER leaks into adjacent pink hair or navy ribbon!
        if (lum < 118) continue;
        mask[nb] = 1;
        q[qt++] = nb;
      }
    }
    // 2px dilation to capture the tail's own crisp dark outline without touching hair/ribbon interiors
    let cur = mask;
    for (let pass = 0; pass < 2; pass++) {
      const next = Uint8Array.from(cur);
      for (let y = Math.max(1, minY); y <= Math.min(h - 2, maxY); y++) {
        for (let x = Math.max(1, minX); x <= Math.min(w - 2, maxX); x++) {
          const idx = y * w + x;
          if (cur[idx] || data[idx * 4 + 3] <= 20) continue;
          if (!pointInPoly(x, y, polyPx)) continue;
          if (cur[idx - 1] || cur[idx + 1] || cur[idx - w] || cur[idx + w]) {
            const p = idx * 4;
            const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
            if (lum < 155) next[idx] = 1;
          }
        }
      }
      cur = next;
    }
    return cur;
  }

  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const idx = y * w + x;
      const p = idx * 4;
      if (data[p + 3] <= 20) continue;
      if (!pointInPoly(x, y, polyPx)) continue;
      const r = data[p], g = data[p + 1], b = data[p + 2];
      if (kind === 'arm' && cfg.excludeHair && isLavenderPinkHair(r, g, b)) continue;
      if (kind === 'tail' && cfg.excludeDarkRibbon) {
        // Dark navy star ribbon has low luminance (< 92) and dark blue/gold tone; skip core dark ribbon pixels
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (lum < 85 && b > r + 10) continue;
        // Also skip metallic gold ribbon trim (warm yellow r > 150, g > 125, b < 115)
        if (r > 140 && g > 115 && b < 115) continue;
      }
      mask[idx] = 1;
    }
  }

  // Keep largest connected component(s) >= 80px to avoid grabbing stray background specks
  const visited = new Uint8Array(w * h);
  const q = new Int32Array(w * h);
  const kept = new Uint8Array(w * h);
  if (kind === 'tail' && cfg.bfsTail) {
    // Seed strictly on cyan/sky-blue fluffy tail fur pixels, expand inside fur without crossing dark purple outlines!
    const q = new Int32Array(w * h);
    let qh = 0, qt = 0;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = y * w + x;
        const p = idx * 4;
        if (data[p + 3] <= 40 || !pointInPoly(x, y, polyPx)) continue;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        // Sky-blue / cyan tail fur signature: bright blue-cyan (b > 170, g > 135, b > r + 15)
        if (b > 165 && g > 130 && b > r + 14) {
          mask[idx] = 1;
          q[qt++] = idx;
        }
      }
    }
    while (qh < qt) {
      const idx = q[qh++];
      const cx = idx % w, cy = (idx - cx) / w;
      const nbs = [];
      if (cx > minX) nbs.push(idx - 1);
      if (cx < maxX) nbs.push(idx + 1);
      if (cy > minY) nbs.push(idx - w);
      if (cy < maxY) nbs.push(idx + w);
      for (const nb of nbs) {
        if (mask[nb]) continue;
        const nx = nb % w, ny = (nb - nx) / w;
        if (!pointInPoly(nx, ny, polyPx)) continue;
        const p = nb * 4;
        if (data[p + 3] <= 25) continue;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        // Stop cleanly at dark purple outlines (< 118) so BFS NEVER leaks into adjacent pink hair or navy ribbon!
        if (lum < 118) continue;
        mask[nb] = 1;
        q[qt++] = nb;
      }
    }
    // 2px dilation to capture the tail's own crisp dark outline without touching hair/ribbon interiors
    let cur = mask;
    for (let pass = 0; pass < 2; pass++) {
      const next = Uint8Array.from(cur);
      for (let y = Math.max(1, minY); y <= Math.min(h - 2, maxY); y++) {
        for (let x = Math.max(1, minX); x <= Math.min(w - 2, maxX); x++) {
          const idx = y * w + x;
          if (cur[idx] || data[idx * 4 + 3] <= 20) continue;
          if (!pointInPoly(x, y, polyPx)) continue;
          if (cur[idx - 1] || cur[idx + 1] || cur[idx - w] || cur[idx + w]) {
            const p = idx * 4;
            const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
            if (lum < 155) next[idx] = 1;
          }
        }
      }
      cur = next;
    }
    return cur;
  }

  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const start = y * w + x;
      if (!mask[start] || visited[start]) continue;
      let qh = 0, qt = 0;
      visited[start] = 1;
      q[qt++] = start;
      while (qh < qt) {
        const idx = q[qh++];
        const cx = idx % w, cy = (idx - cx) / w;
        const nbs = [];
        if (cx > 0) nbs.push(idx - 1);
        if (cx < w - 1) nbs.push(idx + 1);
        if (cy > 0) nbs.push(idx - w);
        if (cy < h - 1) nbs.push(idx + w);
        for (const nb of nbs) {
          if (mask[nb] && !visited[nb]) {
            visited[nb] = 1;
            q[qt++] = nb;
          }
        }
      }
      if (qt >= (kind === 'ahoge' ? 60 : 120)) {
        for (let k = 0; k < qt; k++) kept[q[k]] = 1;
      }
    }
  }

  // Slight 1px dilation for outline capture on tail/arm
  if (kind === 'tail' || kind === 'arm') {
    const out = Uint8Array.from(kept);
    for (let y = Math.max(1, minY); y <= Math.min(h - 2, maxY); y++) {
      for (let x = Math.max(1, minX); x <= Math.min(w - 2, maxX); x++) {
        const idx = y * w + x;
        if (kept[idx] || data[idx * 4 + 3] <= 20) continue;
        if (!pointInPoly(x, y, polyPx)) continue;
        if (kept[idx - 1] || kept[idx + 1] || kept[idx - w] || kept[idx + w]) {
          // Include dark outline pixels adjacent to arm/tail
          const p = idx * 4;
          const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
          if (lum < 130) out[idx] = 1;
        }
      }
    }
    return out;
  }

  return kept;
}

// Smooth boundary-diffusion inpainting: fills erased arm footprint on torso with seamless neighboring hair/outfit color!
function inpaintMaskedRegion(buf, mask, w, h) {
  // First clear masked pixels in buf
  const hole = new Uint8Array(w * h);
  let holeCount = 0;
  for (let i = 0; i < w * h; i++) {
    if (mask[i]) {
      hole[i] = 1;
      holeCount++;
      buf[i * 4 + 3] = 0;
    }
  }
  if (holeCount === 0) return;

  // Iteratively peel boundary of hole inward:
  // If a boundary hole pixel borders >= 2 opaque non-hole neighbors, fill with average RGB & alpha;
  // If it mostly borders transparent exterior, keep it transparent!
  const nextBuf = Buffer.from(buf);
  const nextHole = Uint8Array.from(hole);
  for (let iter = 0; iter < 42; iter++) {
    let filledAny = false;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        if (!hole[idx]) continue;
        let sumR = 0, sumG = 0, sumB = 0, opaqueN = 0, transN = 0, knownN = 0;
        const nbs = [idx - 1, idx + 1, idx - w, idx + w, idx - w - 1, idx - w + 1, idx + w - 1, idx + w + 1];
        for (const nb of nbs) {
          if (hole[nb]) continue;
          knownN++;
          const a = buf[nb * 4 + 3];
          if (a > 120) {
            sumR += buf[nb * 4];
            sumG += buf[nb * 4 + 1];
            sumB += buf[nb * 4 + 2];
            opaqueN++;
          } else {
            transN++;
          }
        }
        if (knownN >= 2) {
          nextHole[idx] = 0;
          filledAny = true;
          if (opaqueN >= transN && opaqueN > 0) {
            nextBuf[idx * 4] = Math.round(sumR / opaqueN);
            nextBuf[idx * 4 + 1] = Math.round(sumG / opaqueN);
            nextBuf[idx * 4 + 2] = Math.round(sumB / opaqueN);
            nextBuf[idx * 4 + 3] = 255;
          } else {
            nextBuf[idx * 4 + 3] = 0;
          }
        }
      }
    }
    nextBuf.copy(buf);
    hole.set(nextHole);
    if (!filledAny) break;
  }
}

async function processSprite(name, spec) {
  const srcPath = path.join(RIG_DIR, `${name}_body.png`);
  const { data, info } = await sharp(srcPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height;

  const torsoBuf = Buffer.from(data);
  const outInfo = {};

  const parts = [
    ['armL', spec.armL, 'arm'],
    ['armR', spec.armR, 'arm'],
    ['tail', spec.tail, 'tail'],
    ['ahoge', spec.ahoge, 'ahoge'],
  ];

  for (const [partName, cfg, kind] of parts) {
    if (!cfg) continue;
    const mask = buildPartMask(data, w, h, cfg, kind);
    let count = 0;
    const partBuf = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      if (mask[i]) {
        count++;
        const p = i * 4;
        partBuf[p] = data[p];
        partBuf[p + 1] = data[p + 1];
        partBuf[p + 2] = data[p + 2];
        partBuf[p + 3] = data[p + 3];
      }
    }
    if (count < 40) {
      console.warn(`  [WARN] ${name}_${partName} only ${count}px, skipping`);
      continue;
    }

    await sharp(partBuf, { raw: { width: w, height: h, channels: 4 } })
      .png({ compressionLevel: 9 })
      .toFile(path.join(RIG_DIR, `${name}_${partName}.png`));

    if (kind === 'arm' && cfg.inpaint) {
      inpaintMaskedRegion(torsoBuf, mask, w, h);
    } else {
      // Cleanly erase tail/ahoge from torso (keeping tiny 2px feather near root so zero gap!)
      const pivX = cfg.pivot[0] * w;
      const pivY = cfg.pivot[1] * h;
      for (let i = 0; i < w * h; i++) {
        if (!mask[i]) continue;
        const x = i % w, y = (i - x) / w;
        const d = Math.hypot(x - pivX, y - pivY);
        if (d > 8) {
          torsoBuf[i * 4 + 3] = 0;
        }
      }
    }

    outInfo[partName] = { px: cfg.pivot[0], py: cfg.pivot[1], pixels: count };
  }

  await sharp(torsoBuf, { raw: { width: w, height: h, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toFile(path.join(RIG_DIR, `${name}_torso.png`));

  console.log(`Rigged parts for ${name}:`, JSON.stringify(outInfo));
  return outInfo;
}

async function makeQC(names, outFile) {
  const cellW = 190, cellH = 240;
  const cols = ['torso', 'armL', 'armR', 'tail', 'ahoge'];
  const comps = [];
  for (let r = 0; r < names.length; r++) {
    for (let c = 0; c < cols.length; c++) {
      const f = path.join(RIG_DIR, `${names[r]}_${cols[c]}.png`);
      if (!fs.existsSync(f)) continue;
      const buf = await sharp(f).resize({ width: cellW - 8, height: cellH - 8, fit: 'inside' }).toBuffer();
      const m = await sharp(buf).metadata();
      comps.push({
        input: buf,
        left: c * cellW + Math.round((cellW - m.width) / 2),
        top: r * cellH + Math.round((cellH - m.height) / 2),
      });
    }
  }
  await sharp({
    create: { width: cellW * cols.length, height: cellH * names.length, channels: 4, background: { r: 24, g: 20, b: 46, alpha: 1 } },
  })
    .composite(comps)
    .png()
    .toFile(path.join(SCRATCH_DIR, outFile));
  console.log('Saved QC:', outFile);
}

async function main() {
  for (const [name, spec] of Object.entries(SPECS)) {
    await processSprite(name, spec);
  }
  await makeQC(['orig_sit', 'orig_happy', 'orig_think', 'orig_drag', 'original_side'], 'parts_qc_orig.png');
  await makeQC(['chibi_idle', 'chibi_happy', 'chibi_think', 'chibi_work', 'chibi_side'], 'parts_qc_chibi.png');
}

main().catch((e) => { console.error(e); process.exit(1); });
