import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {compatibility} from '../tooling/components.mjs';
import {releaseSeries as series} from '../tooling/setup.mjs';

export const channel = series.channel === 'private' ? 'preview' : 'stable';

// Local installer approvals are long-lived. Repackaging signs the exact
// content again and does not require an update server or an online key.
export function buildComponentSet(resources, {target, channel, sequence = Date.now(), finalizing}) {
  const measured = compatibility.measureBundledSet(resources, {target, channel});
  const file = path.join(resources, 'component-set.json');
  // On the final pass only native signing (macOS) or setup data (DEB)
  // may change a component. Do not silently approve other changes.
  if (finalizing) {
    const prior = compatibility.validateComponentSet(JSON.parse(fs.readFileSync(file, 'utf8')), {
      target,
      channel,
    });
    for (const [name, component] of Object.entries(measured.components)) {
      if (name !== finalizing && !isDeepStrictEqual(component, prior.components[name]))
        throw Error('INCOMPATIBLE changed during packaging: ' + name);
    }
    sequence = prior.sequence;
  }
  const expiry = new Date(sequence);
  expiry.setUTCFullYear(expiry.getUTCFullYear() + 10);
  const record = compatibility.validateComponentSet(
    {
      schema: 1,
      sequence,
      expiresAt: expiry.toISOString(),
      ...measured,
      startupSha256: compatibility.startupDigest(resources),
    },
    {target, channel},
  );
  const temp = file + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(record, null, 2) + '\n', {flag: 'wx', mode: 0o644});
  fs.renameSync(temp, file);
  return record;
}
