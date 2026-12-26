const legacy = new Set(['plugin','session-server','adapter','questions','access-review'].map(name => 'harness/' + name + '.mjs'));
const shared = new Set(['run-comparison.mjs','update-core.mjs','format.mjs','analysis-basis.mjs','i18n.js','flow-stages.mjs']);
function included(name) {
  if (name === 'agent-core/package-lock.json' || name === 'agent-core/node_modules') return false;
  const src = 'dsh-shell/eda-client/src/';
  if (name === 'dsh-shell/eda-client/lib' || name.startsWith('dsh-shell/eda-client/lib/')) return false;
  return !name.toLowerCase().endsWith('.log') && !legacy.has(name) && name !== 'skills.js' && !name.startsWith('compat/') &&
    (!name.startsWith(src) || shared.has(name.slice(src.length)));
}
// The standalone Node Host reads these files outside ASAR before the engine starts.
const powerHelpers = Object.freeze({
  'workload_sim.py': 'workload_sim.py',
  'window.py': 'power_window.py',
  'clock_activity.py': 'power_activity.py',
});
module.exports = {included, powerHelpers};
