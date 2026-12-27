const {EDA_RUNTIME_RELATIVE} = require('./runtime-paths.cjs');
const {engineDirectory} = require('./engine-directory.cjs');
const path = require('node:path');
const fs = require('node:fs');

// Host model credentials must never reach design tools, probes or their children.
function toolEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([name]) =>
    !/(?:^|_)(?:API_?KEY|AUTH_TOKEN|ACCESS_TOKEN)$|^(?:EDA_HARNESS_KEY|EDA_HARNESS_SPEC|DSH_SYSTEM_PROMPT|GH_TOKEN|GITHUB_TOKEN)$/i.test(name)));
}

// Probe the host only for native engine scripts. Containers own their Python.
let selected;
function nativePython(platform = process.platform) {
  const search = process.env.PATH;
  if (selected && selected.platform === platform && selected.search === search) return selected.name;
  const names = platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const name of names) {
    const probe = require('node:child_process').spawnSync(name, [
      '-I', '-S', '-c', 'import sys; sys.exit(sys.version_info < (3, 11))',
    ], {env: toolEnvironment(), windowsHide: true, timeout: 3000, stdio: 'ignore'});
    if (probe.status === 0) {
      selected = {platform, search, name};
      return name;
    }
  }
  throw Error('Native ChipGO requires Python 3.11 or later. Check python3 and python on PATH.');
}

function executionPath(file, platform = process.platform, env = process.env) {
  return env.CHIPGO_DOCKER_CONTROLLER ? require('./docker-command.cjs').containerPath(file, platform) : file;
}

function environmentCommand(argv, _distro, platform = process.platform, env = process.env, options) {
  if (!Array.isArray(argv) || !argv.length || argv.some(x => typeof x !== 'string' || x.includes('\0')))
    throw Error('Invalid environment command');
  if (env.CHIPGO_DOCKER_CONTROLLER) return require('./docker-command.cjs').dockerCommand(argv,platform,env,options);
  return {executable: argv[0], args: argv.slice(1)};
}

function previewCommand(workspace, evidenceDir, attempt, distro, platform = process.platform, env = process.env, interactive = false, stage, engineWorkspace = workspace) {
  // A legacy workspace is evidence only. Never render it with another engine.
  if (path.relative(workspace, engineWorkspace))
    throw Error('LEGACY_SESSION_READ_ONLY: only existing layout previews are available for this historical run');
  if (stage !== undefined && (!interactive || !['floorplan','placement','cts','route'].includes(stage)))
    throw Error('Unknown layout checkpoint');
  if (typeof evidenceDir !== 'string' || !evidenceDir || !/^attempt-\d+$/.test(attempt))
    throw Error('Invalid preview run or attempt');
  const root = fs.realpathSync(path.join(workspace, `${EDA_RUNTIME_RELATIVE}/runs`));
  const run = fs.realpathSync(path.resolve(workspace, evidenceDir));
  const work = fs.realpathSync(path.join(run, attempt));
  const inside = (parent, child) => {const relative = path.relative(parent, child); return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);};
  if (!inside(root, run) || !inside(run, work)) throw Error('Preview path escapes the run directory');
  // Native Python must receive host paths, even on Docker Desktop platforms.
  const convert = value => executionPath(value, platform, env);
  const python = env.CHIPGO_DOCKER_CONTROLLER ? 'python3' : nativePython(platform);
  const script = interactive ? 'layout_view.py' : 'render_preview_one.py';
  const manifest=path.join(run,'manifest.json');
  const flow=fs.existsSync(manifest)?JSON.parse(fs.readFileSync(manifest,'utf8')).flowProfile:null;
  const prefix=flow?.toolchain?['env','CHIPGO_ORFS_PROFILE='+flow.id,...require('./toolchain.cjs').environment(flow)]:[];
  return environmentCommand([...prefix, python, convert(path.join(engineDirectory(engineWorkspace), script)), convert(run), attempt, ...(stage ? [stage,'full'] : [])], distro, platform, {...env,EDA_WORKSPACE:engineWorkspace});
}
function withController(command, invoke, env = toolEnvironment()) {
  return require('./docker-controller.cjs').withController(command, invoke, env);
}

module.exports = {nativePython, executionPath, toolEnvironment, environmentCommand, previewCommand, withController};
