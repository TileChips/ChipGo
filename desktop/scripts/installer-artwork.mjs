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
  return {
    'installerHeader.bmp': await render(150, 57,
      '<path d="M0 16H49L62 29H150M0 27H42L55 40H150M0 5H56L69 18H150" fill="none" stroke="#c6dbf6"/>',
      'chipgo-app.svg', 46, 92, 5),
    'installerSidebar.bmp': await render(164, 314,
      `<defs><pattern id="dies" width="13" height="13" patternUnits="userSpaceOnUse" x="4" y="1">
        <rect x="1" y="1" width="11" height="11" rx="2" fill="#aec9f6"/></pattern></defs>
      <circle cx="82" cy="183" r="73" stroke="#afc8ed" fill="none"/>
      <circle cx="82" cy="183" r="68" fill="url(#dies)" opacity=".72"/>`,
      'chipgo-lockup.svg', 134, 15, 30),
  };
}
