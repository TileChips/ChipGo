const legacy = new Set(['plugin','session-server','adapter','questions','access-review'].map(name => 'harness/' + name + '.mjs'));
for (const module of ['install-windows','macos-lima','windows-first-launch','windows-wsl'])
  legacy.add('dsh-shell/setup/'+module+'.cjs');
const shared = new Set(['run-comparison.mjs','update-core.mjs','format.mjs','analysis-basis.mjs','i18n.js','flow-stages.mjs']);
function included(name) {
  const src = 'dsh-shell/eda-client/src/';
  return !legacy.has(name) && name !== 'skills.js' && !name.startsWith('compat/') &&
    (!name.startsWith(src) || shared.has(name.slice(src.length)));
}
module.exports = {included};
