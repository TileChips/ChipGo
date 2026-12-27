import {toolPolicies} from '../../../../engine/runner/tool-policies.mjs';
import modeConfig from './agent-modes.cjs';
import {currentRun} from './runs.mjs';

const {canonicalPreset} = modeConfig;

// Historical records resolve through Standard without loading retired definitions.
export function installPresetCompatibility(registry) {
  const {resolve, acquireScope, remoteExportList} = registry;
  registry.resolve = function(id) {
    return resolve.call(this, canonicalPreset(id ?? this.defaultId));
  };
  registry.acquireScope = function(id) {
    return acquireScope.call(this, canonicalPreset(id ?? this.defaultId));
  };
  registry.remoteExportList = async function() {
    const result = await remoteExportList.call(this);
    const defaultPreset = canonicalPreset(this.defaultId);
    if (defaultPreset === this.defaultId) return result;
    return {...result, presets:result.presets.map(row => ({...row,isDefault:row.id === defaultPreset}))};
  };
  return () => { Object.assign(registry, {resolve, acquireScope, remoteExportList}); };
}


export function modeToolDenial(mode, name, args, hasBaseline) {
  if (mode === 'chipgo-backend' && name === 'eda_functional' && !args?.mapped_run)
    return 'Backend implementation prepares the workload before synthesis and simulates the final gate netlist after routing.';
  if (mode === 'chipgo-frontend' &&
      (toolPolicies[name]?.physical === true || name === 'eda_recover' && args?.resume === true)) {
    return 'CHIPGO_MODE_FRONTEND: Use scoped project and functional verification tools in Front-end Design. Use Back-end Implementation for the physical flow.';
  }
  if (mode === 'chipgo-closure' &&
      (name === 'eda_restart' && args?.design !== undefined || toolPolicies[name]?.baseline === true && hasBaseline())) {
    return 'CHIPGO_MODE_FROZEN_BASELINE: Optimization & Closure preserves the admitted baseline and constraints. Use implementation changes and a compatible checkpoint.';
  }
}

export function captureModeState(store, exec) {
  const mode = canonicalPreset(store.agentModeOf?.(exec.agent));
  let baseline;
  return {mode, hasBaseline:() => baseline ??= Boolean(currentRun(store.forExec(exec)))};
}
