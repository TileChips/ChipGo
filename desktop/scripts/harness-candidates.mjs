import fs from 'node:fs';
import semver from 'semver';
import pkg from '../runtime/dsh/package.json' with {type: 'json'};

export function candidates(current, versions, requested = '') {
  if (
    !Array.isArray(versions) ||
    !versions.length ||
    versions.some((version) => typeof version !== 'string' || semver.valid(version) !== version)
  )
    throw Error('Invalid DSH version list from registry');
  if (requested) {
    if (!versions.includes(requested)) throw Error('Select an exact published version of DSH');
    return [requested];
  }
  const newer = versions.filter((version) => semver.gt(version, current)).sort(semver.rcompare);
  return [
    newer.find((version) => !semver.prerelease(version)),
    newer.find((version) => semver.prerelease(version)),
  ].filter(Boolean);
}

if (import.meta.main) {
  const versions = JSON.parse(fs.readFileSync(0, 'utf8'));
  const selected = candidates(
    pkg.dependencies['@deepseek-ai/dsh'],
    versions,
    process.env.DSH_CANDIDATE,
  );
  console.log(JSON.stringify(selected));
}
