// Use the same Linux execution path as the Host (native, WSL or managed Lima).
const {execFileSync,spawnSync} = require('node:child_process');
const {environmentCommand,toolEnvironment} = require('../dsh-shell/environment-command.cjs');
const pins = require('../eda/orfs-lock.json');
const command = args => environmentCommand(args,'Ubuntu');
function containerReason() {
  if (process.platform === 'darwin' && !process.env.CHIPGO_LIMA_HOME) return 'Requires a managed Lima guest with the checkout mounted';
  const {executable,args} = command(['docker','image','inspect','--format','{{.Id}}',pins.simulation_image]);
  const probe = spawnSync(executable,args,{env:toolEnvironment(),timeout:15000,encoding:'utf8'});
  if (probe.status !== 0) return 'Requires the pinned Docker simulation image in Linux, Lima or Ubuntu WSL';
  if (probe.stdout.trim() !== pins.simulation_image_id) throw Error('Simulation image identity differs from the lock');
  return false;
}
exports.container = () => {
  const reason = containerReason();
  if (reason && process.env.EDA_STUDIO_REQUIRE_DOCKER_TESTS === '1') throw Error(reason);
  return {skip:reason};
};
exports.verifier = {skip:process.env.EDA_STUDIO_RUN_WSL_TESTS === '1' || process.env.EDA_STUDIO_REQUIRE_DOCKER_TESTS === '1'
  ? false : 'Requires the Linux verification toolchain (EDA_STUDIO_REQUIRE_DOCKER_TESTS=1)'};
exports.run = (argv,options) => {
  const {executable,args} = command(argv);
  return execFileSync(executable,args,{env:toolEnvironment(),...options});
};
exports.linuxPath = file => process.platform === 'win32'
  ? exports.run(['wslpath','-a','-u',file.replaceAll('\\','/')],{encoding:'utf8'}).trim() : file;
