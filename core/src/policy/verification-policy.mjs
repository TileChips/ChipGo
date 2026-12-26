import {isDeepStrictEqual} from 'node:util';

export const PHYSICAL_POLICY = 'physical-signoff';

export function acceptancePolicy(definition) {
  const value = definition?.acceptance;
  if (value === undefined || value === PHYSICAL_POLICY) return PHYSICAL_POLICY;
  if (value === 'functional-and-physical') return FINAL_POLICY;
  throw Error('definition.acceptance: physical-signoff | functional-and-physical');
}

export function runVerificationPolicy(task, requested, recovery = false) {
  const frozen = task?.verificationPolicy ?? (task?.requirements ? 'rtl-simulation-before-synthesis' : null);
  if (frozen && frozen !== PHYSICAL_POLICY && !recovery && task?.definition?.acceptance !== 'functional-and-physical')
    throw Error('Start a new task for physical-only acceptance');
  return verificationPolicy(requested, frozen ?? acceptancePolicy(task?.definition));
}

export function normalizeBeginArguments(args) {
  const {expected_config: nested, ...design} = args.design ?? {};
  if (nested === undefined) return args;
  if (args.expected_config !== undefined) {
    const top = args.expected_config;
    const object = value => value && typeof value === 'object' && !Array.isArray(value);
    if (!object(top) || !object(nested)) throw Error('INVALID_ARGUMENTS: expected_config and design.expected_config must be objects');
    const keys = new Set([...Object.keys(top), ...Object.keys(nested)]);
    const conflict = [...keys].find(key => !isDeepStrictEqual(top[key],nested[key]));
    if (conflict !== undefined)
      throw Error(`INVALID_ARGUMENTS: design.expected_config.${conflict} conflicts with expected_config.${conflict}`);
  }
  return {...args, design, expected_config: args.expected_config ?? nested};
}

export const FINAL_POLICY = 'progress-adaptive-post-route';
export const PROGRESS_POLICY = 'progress-adaptive-pre-pnr';
export const PROGRESS_SETTINGS = Object.freeze({mode:'progress', minimumObservationSeconds:120,
  cellsPerStep:10000, secondsPerCellStep:60, historicalMultiplier:2, samples:12, percentile:0.9, intervalMultiplier:4});
export const isRenewable = policy => [FINAL_POLICY,PROGRESS_POLICY].includes(policy);
export const isAdaptive = policy => isRenewable(policy) || policy==='adaptive-pre-pnr';

export function verificationPolicy(value, frozen) {
  const policy = value ?? frozen ?? FINAL_POLICY;
  if (frozen && policy !== frozen) throw Error('VERIFICATION_POLICY_FROZEN: retain the original verification policy');
  if (policy === PHYSICAL_POLICY || (policy === 'pre-pnr' || isAdaptive(policy)) || (frozen && ['rtl-simulation-before-synthesis','post-route'].includes(policy))) return policy;
  throw Error('Invalid verification_policy');
}
