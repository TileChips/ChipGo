const shared = new Set(['run-comparison.mjs','update-core.mjs','format.mjs','analysis-basis.mjs','i18n.js','flow-stages.mjs']);
function included(name) {
  const src = 'plugins/dsh/workbench/src/';
  return !name.toLowerCase().endsWith('.log') && !name.startsWith('desktop/compat/') &&
    !name.startsWith('plugins/dsh/workbench/lib/') && name !== 'core/package-lock.json' &&
    (!name.startsWith(src) || shared.has(name.slice(src.length)));
}
module.exports = {included};
