import providers from '../chipgo_engine/flow-providers.json' with {type:'json'};
import platforms from './platform-registry.cjs';

export const PDK_PLATFORMS = Object.freeze(platforms);
export const DEFAULT_PDK = providers.default;
export const DEFAULT_ORFS_PROFILE = providers.builtin[DEFAULT_PDK];
export const isOrfsPdk = value => typeof value==='string' && Object.hasOwn(platforms,value);
export const recordedOrfsPdk = value => value == null || value === '' ? DEFAULT_PDK : isOrfsPdk(value) ? value : null;

export function platformId(value) {
  if (value == null || value === '') return DEFAULT_PDK;
  if (typeof value !== 'string') throw Error('Invalid PDK');
  const key = value.trim().toLowerCase();
  if (!isOrfsPdk(key)) throw Error('Unsupported PDK for ORFS: '+value);
  return key;
}

// Compatibility for existing @chipgo/runner/platforms imports.
export {recordedOrfsPdk as evidenceOrfsPdk};
