const path = require('node:path');
const fs = require('node:fs');

// Host model credentials must never reach design tools, probes or their children.
function toolEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([name]) =>
    !/(?:^|_)(?:API_?KEY|AUTH_TOKEN|ACCESS_TOKEN)$|^(?:EDA_HARNESS_KEY|EDA_HARNESS_SPEC|DSH_SYSTEM_PROMPT|GH_TOKEN|GITHUB_TOKEN)$/i.test(name)));
}

function environmentCommand(argv, distro = 'Ubuntu', platform = process.platform, env = process.env) {
  if (!Array.isArray(argv) || !argv.length || argv.some(x => typeof x !== 'string' || x.includes('\0')))
    throw Error('Invalid environment command');
  if (platform === 'win32') {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(distro)) throw Error('Invalid WSL distribution');
    const cap=env.EDA_BUILD_JOBS;
    if(cap!==undefined&&!/^[1-8]$/.test(cap))throw Error('EDA_BUILD_JOBS must be 1–8');
    const variables = [];
    if (cap !== undefined) variables.push('EDA_BUILD_JOBS='+cap,'OMP_NUM_THREADS='+cap);
    if (/^ChipGO-EDA-[0-9]/.test(distro)) variables.push('CHIPGO_KLAYOUT_ROOT=/usr/local/lib/chipmind/klayout');
    const command=variables.length?['env',...variables,...argv]:argv;
    return {executable: 'wsl.exe', args: ['-d', distro, '--exec', ...command]};
  }
  if (platform === 'darwin' && env.CHIPGO_LIMA_HOME) {
    const {CHIPGO_LIMA_HOME:home, CHIPGO_LIMACTL:limactl, CHIPGO_LIMA_INSTANCE:instance} = env;
    if (!path.posix.isAbsolute(home) || typeof limactl !== 'string' || !path.posix.isAbsolute(limactl) ||
        typeof instance !== 'string' || !/^chipgo-[a-z0-9-]{1,64}$/.test(instance)) {
      throw Error('Invalid managed Lima runtime configuration');
    }
    return {executable:'/usr/bin/env', args:[
      `LIMA_HOME=${home}`,limactl,'shell','--tty=false','--workdir=/','--start',instance,'--',
      'env','CHIPGO_KLAYOUT_ROOT=/usr/local/lib/chipmind/klayout',...argv,
    ]};
  }
  return {executable: argv[0], args: argv.slice(1)};
}

function previewCommand(workspace, evidenceDir, attempt, distro, platform = process.platform, env = process.env, interactive = false, stage, engineWorkspace = workspace) {
  if (stage !== undefined && (!interactive || !['floorplan','placement','cts','route'].includes(stage)))
    throw Error('Unknown layout checkpoint');
  if (typeof evidenceDir !== 'string' || !evidenceDir || !/^attempt-\d+$/.test(attempt))
    throw Error('Invalid preview run or attempt');
  const root = fs.realpathSync(path.join(workspace, 'desktop/eda/.runtime/runs'));
  const run = fs.realpathSync(path.resolve(workspace, evidenceDir));
  const work = fs.realpathSync(path.join(run, attempt));
  const inside = (parent, child) => {const relative = path.relative(parent, child); return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);};
  if (!inside(root, run) || !inside(run, work)) throw Error('Preview path escapes the run directory');
  const convert = value => {
    if (platform !== 'win32') return value;
    const match = /^([A-Za-z]):[\\/](.*)$/.exec(value);
    if (!match) throw Error('Cannot convert preview path to WSL');
    return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`;
  };
  const script = interactive ? 'layout_view.py' : 'render_preview_one.py';
  const manifest=path.join(run,'manifest.json');
  const flow=fs.existsSync(manifest)?JSON.parse(fs.readFileSync(manifest,'utf8')).flowProfile:null;
  const prefix=flow?.toolchain?['env','CHIPGO_ORFS_PROFILE='+flow.id,...require('../harness/toolchain.cjs').environment(flow)]:[];
  return environmentCommand([...prefix,'python3', convert(path.join(engineWorkspace, 'desktop/eda', script)), convert(run), attempt, ...(stage ? [stage,'full'] : [])], distro, platform, env);
}
module.exports = {toolEnvironment, environmentCommand, previewCommand};
