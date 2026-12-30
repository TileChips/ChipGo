'use strict';

// When the anonymous REST quota is exhausted, GitHub's public release page
// still carries the signed inventory in the verification link. Treat the page
// as presentation text only. The main process verifies the inventory before
// offering an installer, just as it does for REST metadata.
async function readBounded(response, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > limit) throw Error('Release metadata exceeds the size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function releasePageText(html) {
  const body = /<div\b[^>]*\bdata-test-selector="body-content"[^>]*>([\s\S]*?)<\/div>/i.exec(
    html,
  )?.[1];
  if (!body) return '';
  return body
    .replace(/<h([1-6])\b[^>]*>/gi, (_, level) => '\n' + '#'.repeat(Number(level)) + ' ')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(?:li|p|h[1-6])>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(
      /&(amp|lt|gt|quot|apos|#39|#x27|nbsp);/gi,
      (_, name) =>
        ({amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#x27': "'", nbsp: ' '})[
          name.toLowerCase()
        ],
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function publicReleasePage(repository, fetchImpl) {
  const root = 'https://github.com/' + repository + '/releases';
  const response = await fetchImpl(root + '/latest', {signal: AbortSignal.timeout(12000)});
  if (!response.ok) throw Error('Release page unavailable (HTTP ' + response.status + ')');
  const prefix = root + '/tag/v';
  const version = response.url.slice(prefix.length);
  if (
    !response.url.toLowerCase().startsWith(prefix.toLowerCase()) ||
    !/^\d+\.\d+\.\d+$/.test(version)
  ) {
    await response.body?.cancel();
    throw Error('Unexpected stable release page');
  }
  const html = await readBounded(response, 4 * 1024 * 1024);
  const receipt = /[?]chipgo-receipt=([A-Za-z0-9_-]+)#verify-downloads/.exec(html)?.[1];
  if (!receipt || receipt.length > 1024 * 1024) throw Error('Missing or oversized release receipt');
  const bytes = Buffer.from(receipt, 'base64url');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (
    manifest.version !== version ||
    !Array.isArray(manifest.assets) ||
    manifest.schemaVersion !== require('./runtime/release-series.json').schemaVersion
  ) {
    throw Error('Release page does not match its inventory');
  }
  return {
    tag_name: 'v' + version,
    html_url: prefix + version,
    body:
      releasePageText(html) +
      '\n<!-- chipgo-release-schema:' +
      manifest.schemaVersion +
      ' -->\n<!-- chipgo-integrity:' +
      bytes.toString('base64') +
      ' -->',
    assets: manifest.assets.map(({name, size, sha256}) => ({
      name,
      size,
      sha256,
      browser_download_url: root + '/download/v' + version + '/' + name,
    })),
  };
}

async function latestRelease(api, repository, channel, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(api, {
      headers: {Accept: 'application/vnd.github+json'},
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('Update check failed (HTTP ' + response.status + ')');
    }
    return JSON.parse(await readBounded(response, 4 * 1024 * 1024));
  } catch (error) {
    // Never redirect a private channel, test or mirror to the public release.
    if (
      channel !== 'public' ||
      api !== 'https://api.github.com/repos/' + repository + '/releases/latest'
    )
      throw error;
    return publicReleasePage(repository, fetchImpl);
  }
}

module.exports = {latestRelease};
