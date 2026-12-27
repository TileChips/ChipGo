// Source-only helpers. Client builds must not initialize DSH or load the EDA probe.
export {default as modeConfig} from './src/agent-modes.cjs';

export async function collectPreflight(options) {
  const probe = await import('./src/preflight.mjs');
  return probe.collectPreflight(options);
}
