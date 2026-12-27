'use strict';
const {engineDirectory} = require('./engine-directory.cjs');

const fs = require('node:fs');
const path = require('node:path');

// Sibling tool containers resolve bind sources on the Docker host. Keep the
// same paths in the controller, including Docker Desktop's Windows drive root.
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
  const image = env.CHIPGO_DOCKER_CONTROLLER;
  if (!native.isAbsolute(executable || '') || !/^sha256:[a-f0-9]{64}$/.test(image))
    throw Error('Docker controller is not configured');
  if (argv[0] === 'docker' && !isolated) return {executable, args:argv.slice(1)};
  const args = ['run','--rm','-i','--pull=never','--platform=linux/amd64','--network=none',
    '--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--tmpfs','/tmp:rw,nosuid,size=512m'];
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
    // Temporary inputs mounted into sibling containers must exist on the host.
    args.push('-e','TMPDIR='+containerPath(runtime,platform));
    if (env.CHIPGO_DOCKER_IMAGE_IDS) args.push('-e','CHIPGO_DOCKER_IMAGE_IDS='+env.CHIPGO_DOCKER_IMAGE_IDS);
    // Only the trusted engine orchestrates sibling containers. Project shell
    // commands and design tool containers never receive the Docker socket.
    const socket = env.CHIPGO_DOCKER_SOCKET || '/var/run/docker.sock';
    if (!socket.startsWith('/') || /[:\0\r\n]/.test(socket)) throw Error('Invalid Docker socket');
    args.push('-v',socket+':/var/run/docker.sock');
    if (env.CHIPGO_DOCKER_GID) {
      if (!/^\d+$/.test(env.CHIPGO_DOCKER_GID)) throw Error('Invalid Docker group');
      args.push('--group-add',env.CHIPGO_DOCKER_GID);
    }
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
  const command = {executable, args:[...args,image,...argv]};
  if (isolated || project) return command;
  return require('./docker-controller.cjs').reusable(command, args.length);
}

module.exports = {containerPath,dockerCommand};
