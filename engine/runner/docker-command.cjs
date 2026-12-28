'use strict';
const {engineDirectory} = require('./engine-directory.cjs');

const fs = require('node:fs');
const path = require('node:path');

// Registered Linux adapters and isolated shells need Docker Desktop drive paths.
function containerPath(file, platform = process.platform) {
  if (platform !== 'win32') return path.posix.resolve(file);
  const local = path.win32.normalize(file);
  const match = /^([a-z]):[\\/](.*)$/i.exec(local);
  if (!match) throw Error('Docker needs a local drive path: '+file);
  return '/run/desktop/mnt/host/'+match[1].toLowerCase()+'/'+match[2].replaceAll('\\','/');
}

function dockerCommand(argv, platform, env, {project, isolated = false} = {}) {
  const native = platform === 'win32' ? path.win32 : path.posix;
  const executable = env.CHIPGO_DOCKER_CLI;
  const image = env.CHIPGO_EDA_IMAGE;
  if (!native.isAbsolute(executable || '') || !/^sha256:[a-f0-9]{64}$/.test(image))
    throw Error('Docker execution image is not configured');
  if (argv[0] === 'docker' && !isolated) return {executable, args:argv.slice(1)};
  if (!/^linux\/(amd64|arm64)$/.test(env.CHIPGO_EDA_PLATFORM))
    throw Error('Invalid EDA worker platform or image');
  const args = ['run','--rm','-i','--pull=never','--platform='+env.CHIPGO_EDA_PLATFORM,'--network=none',
    '--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--tmpfs','/tmp:rw,nosuid,mode=1777,size=512m'];
  const bind = (source, readonly = false) => {
    if (!native.isAbsolute(source) || /[\0\r\n]/.test(source)) throw Error('Invalid Docker bind path');
    args.push('-v',source+':'+containerPath(source,platform)+(readonly ? ':ro' : ':rw'));
  };
  if (env.CHIPGO_DOCKER_USER) {
    if (!/^\d+:\d+$/.test(env.CHIPGO_DOCKER_USER)) throw Error('Invalid Docker user');
    args.push('--user',env.CHIPGO_DOCKER_USER,'-e','CHIPGO_DOCKER_USER='+env.CHIPGO_DOCKER_USER);
  }
  if (!isolated) {
    if (!native.isAbsolute(env.EDA_WORKSPACE || '')) throw Error('Missing Docker engine workspace');
    const engine = engineDirectory(env.EDA_WORKSPACE, native);
    bind(engine,true);
    const runtime=native.join(env.EDA_WORKSPACE, 'desktop', 'eda', '.runtime');
    bind(runtime);
    // Script probes need a writable, container-local home, including for
    // numeric users with no passwd entry. Keep the image root read-only.
    args.push('-e','HOME=/tmp','-e','TMPDIR='+containerPath(runtime,platform));
  }
  if (project) {
    const directory = fs.realpathSync(project);
    if (native.parse(directory).root === directory) throw Error('Cannot mount a drive root');
    bind(directory);
  }
  if (env.EDA_BUILD_JOBS !== undefined) {
    if (!/^[1-8]$/.test(env.EDA_BUILD_JOBS)) throw Error('EDA_BUILD_JOBS must be 1–8');
    args.push('-e','EDA_BUILD_JOBS='+env.EDA_BUILD_JOBS,'-e','OMP_NUM_THREADS='+env.EDA_BUILD_JOBS);
  }
  return {executable, args:[...args,image,...argv]};
}

module.exports = {containerPath,dockerCommand};
