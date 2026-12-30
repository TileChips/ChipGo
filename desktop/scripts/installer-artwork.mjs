import fs from 'node:fs/promises';
import sharp from 'sharp';

// NSIS Modern UI expects uncompressed, bottom-up BGR rows aligned to 4 bytes.
function bitmap(rgb, width, height) {
  const stride = (width * 3 + 3) & ~3;
  const bmp = Buffer.alloc(54 + height * stride);
  bmp.write('BM');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeUInt32LE(width, 18);
  bmp.writeUInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(height * stride, 34);
  for (let y = 0; y < height; y++) {
    let out = 54 + (height - y - 1) * stride;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      bmp[out++] = rgb[i + 2];
      bmp[out++] = rgb[i + 1];
      bmp[out++] = rgb[i];
    }
  }
  return bmp;
}

export async function installerArtwork() {
  const masters = new URL('../../docs/brand/chipgo/', import.meta.url);
  async function render(width, height, decoration, asset, size, left, top) {
    const background = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
      <defs><linearGradient id="sky" x2="1" y2="1">
        <stop stop-color="#edf4fb"/><stop offset=".55" stop-color="#dbedff"/><stop offset="1" stop-color="#e8e3ff"/>
      </linearGradient></defs>
      <rect width="100%" height="100%" fill="url(#sky)"/>${decoration}</svg>`);
    const input = await sharp(await fs.readFile(new URL(asset, masters))).resize(size).png().toBuffer();
    const png = await sharp(background).composite([{input, left, top}]).png().toBuffer();
    return bitmap(await sharp(png).removeAlpha().raw().toBuffer(), width, height);
  }
  // Repeat the application's wafer motif at native MUI resolution. Keep the
  // controls and all localised text in Windows so they scale independently.
  const sites = [];
  for (let row = -9; row <= 9; row++) {
    for (let col = -9; col <= 9; col++) {
      if (row ** 2 + col ** 2 > 78) continue;
      const tint = (row * 17 + col * 13 + 999) % 5;
      sites.push(`<rect x="${col * 10 - 4}" y="${row * 10 - 4}" width="8" height="8" rx="1.4"
        fill="${['#338df3', '#6356e8', '#5399f5', '#63d6f0', '#776ced'][tint]}" opacity="${0.35 + tint * 0.105}"/>`);
    }
  }
  return {
    'installerHeader.bmp': await render(150, 57,
      `<g fill="none" stroke="#b4d4fa">
        <path d="M0 28h45l13-13h44M18 42h36l13-13h34M44 48h18l9-9h31"/>
        <g fill="#598bea" stroke="none"><circle cx="45" cy="28" r="2.2"/><circle cx="18" cy="42" r="2.2"/>
        <circle cx="44" cy="48" r="2.2"/></g></g>`, 'chipgo-app.svg', 46, 92, 5),
    'installerSidebar.bmp': await render(164, 314,
      `<defs>
        <linearGradient id="wafer" x2=".9" y2=".65">
          <stop stop-color="#c2f6ff"/><stop offset=".45" stop-color="#8abdfa"/><stop offset="1" stop-color="#af9eff"/>
        </linearGradient>
      </defs>
      <g stroke="#fff" fill="none">
        <circle cx="82" cy="61" r="32"/><circle cx="82" cy="61" r="38" opacity=".55"/>
        <path d="M82 99v21l-28 28v28M89 98v25l-25 25v20M96 96v29l-24 24v24"/>
      </g>
      <g transform="translate(83 208) rotate(-26) scale(1 .7)">
        <circle cy="6" r="96" fill="#766de8" opacity=".45"/>
        <circle cy="3" r="96" fill="#408cde" opacity=".6"/>
        <circle r="96" fill="url(#wafer)" stroke="#fff" stroke-width="2"/>
        <circle r="92" fill="none" stroke="#fff" opacity=".7"/>
        ${sites.join('')}
      </g>`, 'chipgo-app.svg', 46, 59, 38),
  };
}
