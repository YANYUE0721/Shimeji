import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const ASSETS_DIR = 'e:/Antigravity/starlight-pet/assets';
const SCRATCH_DIR = 'C:/Users/15653/.gemini/antigravity/brain/8005a0a6-765b-475d-8062-f545a3372b0d/scratch';
fs.mkdirSync(SCRATCH_DIR, { recursive: true });

async function makeGridCard(name) {
  const src = path.join(ASSETS_DIR, `${name}.png`);
  const img = sharp(src);
  const m = await img.metadata();
  const targetH = 520;
  const targetW = Math.round((m.width / m.height) * targetH);
  const resized = await img.resize(targetW, targetH).png().toBuffer();

  // SVG 5% minor grid + 10% labeled major grid
  let lines = '';
  for (let i = 1; i < 20; i++) {
    const f = i * 0.05;
    const isMajor = i % 2 === 0;
    const x = (f * targetW).toFixed(1);
    const y = (f * targetH).toFixed(1);
    const stroke = isMajor ? 'rgba(0,255,255,0.55)' : 'rgba(255,255,0,0.22)';
    const sw = isMajor ? 1 : 0.6;
    lines += `<line x1="${x}" y1="0" x2="${x}" y2="${targetH}" stroke="${stroke}" stroke-width="${sw}"/>`;
    lines += `<line x1="0" y1="${y}" x2="${targetW}" y2="${y}" stroke="${stroke}" stroke-width="${sw}"/>`;
    if (isMajor) {
      const lbl = (i * 5).toString();
      lines += `<text x="${Number(x) + 2}" y="12" fill="#00ffff" font-size="11" font-family="monospace">${lbl}</text>`;
      lines += `<text x="2" y="${Number(y) - 2}" fill="#00ffff" font-size="11" font-family="monospace">${lbl}</text>`;
    }
  }
  const svg = Buffer.from(
    `<svg width="${targetW}" height="${targetH}" xmlns="http://www.w3.org/2000/svg">
      <rect width="100%" height="100%" fill="none"/>
      ${lines}
      <rect x="0" y="${targetH - 22}" width="${targetW}" height="22" fill="rgba(0,0,0,0.65)"/>
      <text x="6" y="${targetH - 6}" fill="#ffffff" font-size="13" font-family="monospace">${name} (${m.width}x${m.height})</text>
    </svg>`
  );

  return sharp({
    create: { width: targetW, height: targetH, channels: 4, background: { r: 24, g: 20, b: 44, alpha: 1 } },
  })
    .composite([{ input: resized }, { input: svg }])
    .png()
    .toBuffer();
}

async function composeRow(names, outName) {
  const cards = [];
  let totalW = 0, maxH = 0;
  for (const n of names) {
    const buf = await makeGridCard(n);
    const m = await sharp(buf).metadata();
    cards.push({ buf, w: m.width, h: m.height });
    totalW += m.width + 8;
    maxH = Math.max(maxH, m.height);
  }
  let x = 0;
  const comps = cards.map((c) => {
    const item = { input: c.buf, left: x, top: 0 };
    x += c.w + 8;
    return item;
  });
  await sharp({
    create: { width: totalW, height: maxH, channels: 4, background: { r: 12, g: 10, b: 22, alpha: 1 } },
  })
    .composite(comps)
    .png()
    .toFile(path.join(SCRATCH_DIR, outName));
  console.log('Saved', outName);
}

async function main() {
  await composeRow(['orig_sit', 'orig_happy', 'orig_think', 'orig_drag', 'original_side'], 'grid_orig.png');
  await composeRow(['chibi_idle', 'chibi_happy', 'chibi_think', 'chibi_work', 'chibi_side'], 'grid_chibi.png');
}

main().catch((e) => { console.error(e); process.exit(1); });
