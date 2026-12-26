import toolchains from './toolchain.cjs';
import {createRequire} from 'node:module';
import providers from '../chipgo_engine/flow-providers.json' with {type: 'json'};
const require = createRequire(import.meta.url);
import definition from '../chipgo_engine/flow-stages.json' with {type: 'json'};
import {DEFAULT_ORFS_PROFILE, PDK_PLATFORMS, platformId} from './platforms.mjs';

const {schema: flowSchema, stages: flowStages} = definition;
const database = {design: 'odb', constraints: 'sdc'};
const finalDesign = {
  ...database,
  layout: 'gds',
  netlist: 'verilog',
  geometry: 'def',
  parasitics: 'spef',
};
const interfaces = Object.fromEntries(
  flowStages.map((stage) => [
    stage,
    {
      inputs: stage === 'synthesis' ? {} : stage === 'signoff' ? finalDesign : database,
      outputs:
        stage === 'synthesis'
          ? {...database, netlist: 'verilog'}
          : ['signoff', 'extracted_sta'].includes(stage)
            ? finalDesign
            : database,
    },
  ]),
);
const stages = Object.fromEntries(
  flowStages.map((stage) => [
    stage,
    [stage === 'synthesis' ? 'Yosys' : stage === 'signoff' ? 'KLayout' : 'OpenROAD'],
  ]),
);
// Preserve the signed JSON shape of already-confirmed profiles at the receipt boundary.
export const builtinIds = Object.freeze(Object.values(providers.builtin));
export function builtinProfile(id, selection) {
  if (!builtinIds.includes(id)) return;
  const pdk = Object.keys(providers.builtin).find((key) => providers.builtin[key] === id);
  const technology = PDK_PLATFORMS[pdk];
  const toolchain = selection === undefined ? null : toolchains.registered(selection);
  const pins = toolchain?.lock ?? require('../chipgo_engine/orfs-lock.json');
  const hashes = pins.platformHashes?.[pdk] ?? technology.assetHashes;
  if (Object.keys(hashes).sort().join('\0') !== Object.keys(technology.assetHashes).sort().join('\0'))
    throw Error('Incomplete toolchain assets for '+pdk);
  const {library, corner, receipt} = technology;
  const files = Object.fromEntries(
    receipt.profileFiles.map((role) => [
      role,
      role === 'lvs' ? technology.lvs.deck : technology.files[role],
    ]),
  );
  const serialized = {
    pdk,
    library,
    corners: [corner],
    files,
    ...(receipt.profileHashes
      ? {
          assetHashes: Object.fromEntries(
            Object.entries(hashes).filter(
              ([name]) => !receipt.excludeHashes.includes(name),
            ),
          ),
        }
      : {}),
    ...(receipt.registryPins
      ? {
          makeVariables: technology.makeVariables,
          implementationAssets: technology.implementationAssets,
          drc: technology.drc,
          lvs: technology.lvs,
          signoffBundle: technology.signoffBundle.sha256,
        }
      : {}),
  };
  return {
    id,
    interfaces,
    schema: flowSchema,
    version: pins.image_id,
    ...(toolchain ? {toolchain} : {}),
    technology: serialized,
    stages,
  };
}
export const isBuiltinOrfs = (id) => id == null || builtinIds.includes(id);
export const orfsProfileForPdk = (pdk) => providers.builtin[platformId(pdk)];
export function orfsCommandArgs(profile, args) {
  const id = typeof profile === 'string' ? profile : profile?.id;
  return isBuiltinOrfs(id)
    ? ['env', `CHIPGO_ORFS_PROFILE=${id ?? DEFAULT_ORFS_PROFILE}`, ...toolchains.environment(profile), ...args]
    : args;
}
