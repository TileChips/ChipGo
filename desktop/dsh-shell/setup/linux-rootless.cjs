const {execFile} = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const {promisify} = require('node:util');
const {stageToolchain} = require('./stage-toolchain.cjs');

const exec = promisify(execFile);
const ORFS_ARCHIVE = 'orfs-images.tar';

async function loadUbuntuToolchain({manifest, publicKey, version, cacheDir, mode, volumeDir,
  onProgress, lock, socket, docker}, run = exec) {
  if (!path.posix.isAbsolute(socket) || !path.posix.isAbsolute(docker) ||
      !/^sha256:[a-f0-9]{64}$/.test(lock.image_id ?? '') ||
      !/^sha256:[a-f0-9]{64}$/.test(lock.simulation_image_id ?? '') ||
      !/^[a-z0-9][a-z0-9./_-]+:[a-z0-9][a-z0-9._-]+$/i.test(lock.simulation_image ?? '')) {
    throw new Error('Invalid Ubuntu managed toolchain configuration');
  }
  const stat = await fs.lstat(socket);
  if (!stat.isSocket() || stat.uid !== process.getuid?.()) {
    throw new Error('Managed Docker socket must be owned by the desktop user');
  }
  const env = {...process.env};
  delete env.DOCKER_CONTEXT;
  delete env.DOCKER_HOST;
  const cli = args => run(docker,['--host','unix://'+socket,...args],{
    env,maxBuffer:512 * 1024,timeout:20 * 60 * 1000,
  });
  const info = await cli(['info','--format','{{json .SecurityOptions}}']);
  const options = JSON.parse(info.stdout);
  if (!Array.isArray(options) || !options.includes('name=rootless')) {
    throw new Error('This installer requires the managed rootless Docker engine');
  }
  if (mode === 'online') {
    await require('./registry.cjs').pullImages(cli,lock,{cacheDir,version,target:'linux-x64'});
  } else {
    const [archive] = await stageToolchain(manifest,{publicKey,appVersion:version,target:'linux-x64',
      cacheDir,mode,volumeDir,onProgress,componentNames:[ORFS_ARCHIVE]});
    await cli(['image','load','--quiet','--input',archive.path]);
    await cli(['tag',lock.simulation_image_id,lock.simulation_image]);
  }
  const inspect = async image => {
    const {stdout} = await cli(['image','inspect',image,'--format','{{.Id}} {{.Os}}/{{.Architecture}}']);
    const [id,platform] = stdout.trim().split(' ');
    if (!/^sha256:[a-f0-9]{64}$/.test(id) || platform !== (lock.architecture??'linux/amd64')) throw new Error('Unexpected managed image identity');
    return id;
  };
  const imageId = await inspect(lock.image_id);
  if (imageId !== lock.image_id) throw new Error('ORFS image differs from the bundled lock');
  const simulationImageId = await inspect(lock.simulation_image);
  if (simulationImageId !== lock.simulation_image_id) throw new Error('Simulator image differs from the bundled lock');
  return {imageId, simulationImageId, dockerHost:'unix://'+socket};
}

module.exports = {loadUbuntuToolchain};
