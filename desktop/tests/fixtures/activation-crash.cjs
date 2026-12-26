// Kill this disposable process at a real file-system boundary, without
// installing crash switches in code shipped to users.
const fs = require('node:fs');
const path = require('node:path');
const {openActivation} = require('../../dsh-shell/runtime/activation.cjs');
const root = fs.realpathSync(process.argv[2]);
const stop = process.argv[3];
const settings = path.join(root, 'settings.json');
const store = openActivation(root, {initialActive:'A', verify:id => id === 'B'});
store.stage('B');
function abort() {
  fs.writeSync(1, 'aborting ' + stop);
  process.kill(process.pid, 'SIGKILL');
}
const rename = fs.renameSync;
fs.renameSync = function (from, to) {
  const journal = to === path.join(root, 'activation.journal');
  const commit = journal && JSON.parse(fs.readFileSync(from)).active === 'B';
  if (stop === 'before-commit' && commit) abort();
  if (stop === 'restore' && to === settings) abort();
  const result = rename(from, to);
  if (stop === 'partial-restore' && to === settings) abort();
  if (stop === 'journal' && commit) abort();
  return result;
};
if (stop === 'snapshot') {
  const sync = fs.fsyncSync;
  fs.fsyncSync = function (fd) {
    sync(fd);
    if (fs.fstatSync(fd).isFile() && fs.fstatSync(fd).size === 3) abort();
  };
}
store.begin();
fs.writeFileSync(settings, '"B"');
fs.writeFileSync(path.join(root,'dsh-home/cordis.patch.yml'), 'B');
if (stop === 'trial') abort();
if (stop.endsWith('restore')) store.recover('test');
else store.healthy();
