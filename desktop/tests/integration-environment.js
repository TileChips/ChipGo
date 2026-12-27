// Use the same Linux execution path as the Host (native or Docker).
const {execFileSync,spawnSync} = require('node:child_process');
const {environmentCommand,toolEnvironment} = require('../../engine/runner/environment-command.cjs');
const pins = require('../../engine/chipgo_engine/orfs-lock.json');
const command = args => environmentCommand(args,'Ubuntu');
function containerReason() {
  const id = require('../../engine/runner/image-identity.cjs').localImageId(pins.simulation_image_id);
  if (process.platform === 'darwin' && !process.env.CHIPGO_DOCKER_CONTROLLER) return 'Requires a Docker controller';
  const {executable,args} = command(['docker','image','inspect','--format','{{.Id}}',id]);
  const probe = spawnSync(executable,args,{env:toolEnvironment(),timeout:15000,encoding:'utf8'});
  if (probe.status !== 0) return 'Requires the pinned Docker simulation image in Docker';
  if (probe.stdout.trim() !== id) throw Error('Simulation image identity differs from the lock');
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
  const path=require('node:path');
  const prefix=exports.linuxPath(path.resolve(__dirname,'../.runtime'))+'/';
  const dir=argv.find(item=>item.startsWith(prefix))?.slice(prefix.length).split('/')[0];
  const project=dir && /^[a-z0-9-]+-[a-z0-9]{6}$/i.test(dir) ? path.resolve(__dirname,'../.runtime',dir) : undefined;
  const {executable,args} = environmentCommand(argv,null,process.platform,process.env,{project});
  return execFileSync(executable,args,{env:toolEnvironment(),...options});
};
exports.linuxPath = file => require('../../engine/runner/docker-command.cjs').containerPath(file);
