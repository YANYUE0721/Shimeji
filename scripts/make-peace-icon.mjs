import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const OUT_DIR = 'e:/Antigravity/starlight-pet/assets';
const CHIBI_SRC = path.join(OUT_DIR, 'chibi_idle.png'); // clean arms-down squishy face!

function buildIco(pngBuffers, sizes) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;
  for (let i = 0; i < count; i++) {
    const buf = pngBuffers[i];
    const sz = sizes[i];
    const entry = Buffer.alloc(16);
    entry.writeUInt8(sz >= 256 ? 0 : sz, 0);
    entry.writeUInt8(sz >= 256 ? 0 : sz, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += buf.length;
  }
  return Buffer.concat([header, ...dirEntries, ...pngBuffers]);
}

async function main() {
  const meta = await sharp(CHIBI_SRC).metadata();
  const w = meta.width;
  const h = meta.height;

  // Crop upper-body / squishy face tightly for a crisp icon
  const cropH = Math.round(h * 0.68);
  const cropSize = Math.min(w, cropH);
  const left = Math.max(0, Math.round((w - cropSize) / 2));

  const basePortrait = await sharp(CHIBI_SRC)
    .extract({ left, top: 0, width: cropSize, height: cropSize })
    .resize(256, 256, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  // Cute bold-dark-purple-outlined anime chibi Peace / Victory (V / scissors "Yes!") hand badge
  // Placed nicely near her lower-right cheek so it blends seamlessly with the chibi sticker style
  const peaceHandSvg = Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
      <defs>
        <filter id="ds" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="3" stdDeviation="3" flood-color="#2b1b54" flood-opacity="0.38"/>
        </filter>
        <linearGradient id="skin" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#fff4ee"/>
          <stop offset="100%" stop-color="#ffd9cc"/>
        </linearGradient>
        <linearGradient id="starGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#f472b6"/>
          <stop offset="50%" stop-color="#a78bfa"/>
          <stop offset="100%" stop-color="#38bdf8"/>
        </linearGradient>
      </defs>

      <!-- Cute peace sign hand (V gesture) in matching bold purple sticker outline -->
      <g transform="translate(174, 152) scale(0.84) rotate(14)" filter="url(#ds)">
        <!-- Back cuff ruffle hint -->
        <path d="M 16 74 Q 34 86 52 74 L 56 88 Q 34 98 12 88 Z"
              fill="#f5f3ff" stroke="#3b2667" stroke-width="4.5" stroke-linejoin="round"/>
        <!-- Index finger (V left) -->
        <path d="M 24 44 L 11 10 C 9 3 19 -1 23 7 L 35 38 Z"
              fill="url(#skin)" stroke="#3b2667" stroke-width="4.5" stroke-linejoin="round" stroke-linecap="round"/>
        <!-- Middle finger (V right) -->
        <path d="M 38 40 L 49 6 C 52 -1 62 3 60 11 L 49 44 Z"
              fill="url(#skin)" stroke="#3b2667" stroke-width="4.5" stroke-linejoin="round" stroke-linecap="round"/>
        <!-- Chubby palm -->
        <path d="M 16 42 C 13 58 20 76 36 76 C 52 76 60 62 56 44 C 54 36 44 35 36 36 C 26 36 18 35 16 42 Z"
              fill="url(#skin)" stroke="#3b2667" stroke-width="4.5" stroke-linejoin="round"/>
        <!-- Curled ring & pinky fingers -->
        <ellipse cx="48" cy="52" rx="7.5" ry="6.5" fill="url(#skin)" stroke="#3b2667" stroke-width="4"/>
        <ellipse cx="52" cy="60" rx="6.5" ry="5.8" fill="url(#skin)" stroke="#3b2667" stroke-width="4"/>
        <!-- Curled thumb across palm -->
        <path d="M 19 49 C 24 44 37 45 41 51 C 43 56 37 61 28 60 C 21 59 16 54 19 49 Z"
              fill="url(#skin)" stroke="#3b2667" stroke-width="4.2" stroke-linejoin="round"/>
      </g>

      <!-- Tiny sparkle accent next to the V gesture -->
      <path d="M 232 138 L 236 147 L 245 151 L 236 155 L 232 164 L 228 155 L 219 151 L 228 147 Z"
            fill="url(#starGrad)" stroke="#3b2667" stroke-width="2.2" stroke-linejoin="round"/>
    </svg>
  `);

  const finalIconBuf = await sharp(basePortrait)
    .composite([{ input: peaceHandSvg, top: 0, left: 0 }])
    .png()
    .toBuffer();

  await sharp(finalIconBuf).toFile(path.join(OUT_DIR, 'icon.png'));
  await sharp(finalIconBuf).resize(64, 64).png().toFile(path.join(OUT_DIR, 'tray-icon.png'));

  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const frames = [];
  for (const sz of sizes) {
    frames.push(await sharp(finalIconBuf).resize(sz, sz).png().toBuffer());
  }
  const icoBuf = buildIco(frames, sizes);
  fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), icoBuf);
  console.log(`Updated peace-sign icon.ico (${icoBuf.length} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
