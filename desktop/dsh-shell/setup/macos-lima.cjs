const {execFile} = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {promisify} = require('node:util');
const {environmentCommand} = require('../environment-command.cjs');

const exec = promisify(execFile);
const TOOLCHAIN_MOUNT = '/mnt/chipgo-toolchain';

function limaSetupConfig({arch, engineDir, guestImage, guestSha256, imageArchive}) {
  const guestArch = {x64:'x86_64', arm64:'aarch64'}[arch];
  if (!guestArch || !path.posix.isAbsolute(engineDir) || !path.posix.isAbsolute(guestImage) ||
      !path.posix.isAbsolute(imageArchive) || path.posix.dirname(imageArchive) === '/' ||
      !/^[a-f0-9]{64}$/.test(guestSha256)) throw new Error('Invalid managed Lima image configuration');
  return {
    vmType:'vz',
    arch:guestArch,
    images:[{location:pathToFileURL(guestImage,{windows:false}).href, arch:guestArch, digest:'sha256:' + guestSha256}],
    mountType:'virtiofs',
    mounts:[{location:engineDir,writable:true},
      {location:path.posix.dirname(imageArchive),mountPoint:TOOLCHAIN_MOUNT,writable:false}],
    containerd:{system:false,user:false},
    provision:[
      {mode:'yq',path:'/etc/systemd/system/docker.socket.d/override.conf',format:'ini',
        expression:'.Socket.SocketUser="{{.User}}"'},
      {mode:'system',script:'#!/bin/sh\nset -eu\nsystemctl daemon-reload\nsystemctl start docker.socket\n'},
    ],
  };
}

// Call with the verified image and bundled Lima distribution unpacked by the
// platform installer. The guest image supplies Docker, KLayout and emulation.
async function provisionMacRuntime({arch, engineDir, guestImage, guestSha256, imageArchive, lock, limactl, home, instance, onStage = () => {}}, run = exec) {
  if (!/^chipgo-[a-z0-9-]{1,64}$/.test(instance) ||
      !path.posix.isAbsolute(limactl) || !path.posix.isAbsolute(home)) throw new Error('Invalid managed Lima setup');
  const env = {CHIPGO_LIMA_HOME:home,CHIPGO_LIMACTL:limactl,CHIPGO_LIMA_INSTANCE:instance};
  const config = limaSetupConfig({arch,engineDir,guestImage,guestSha256,imageArchive});
  const images = [[lock.image_id,lock.image_id],[lock.simulation_image,lock.simulation_image_id]];
  if (images.some(([,id]) => !/^sha256:[a-f0-9]{64}$/.test(id ?? '')) ||
      !/^[a-z0-9][a-z0-9./_-]+:[a-z0-9][a-z0-9._-]+$/i.test(lock.simulation_image ?? '')) {
    throw new Error('Invalid managed Lima toolchain configuration');
  }
  await fs.mkdir(home,{recursive:true,mode:0o700});
  const options = {maxBuffer:512 * 1024, timeout:20 * 60 * 1000};
  try {
    const installed = await fs.lstat(path.join(home,instance,'lima.yaml'));
    if (!installed.isFile()) throw new Error('Managed Lima instance metadata is invalid');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const scratch = await fs.mkdtemp(path.join(home,'.install-'));
    const template = path.join(scratch,'chipgo.yaml');
    try {
      // JSON is a valid YAML document and preserves paths containing spaces.
      await fs.writeFile(template,JSON.stringify(config),{flag:'wx',mode:0o600});
      await run('/usr/bin/env',[`LIMA_HOME=${home}`,limactl,'start','--tty=false','--name='+instance,template],options);
    } finally {
      await fs.rm(template,{force:true});
      await fs.rmdir(scratch);
    }
  }
  const guest = argv => {
    const command = environmentCommand(argv,'Ubuntu','darwin',env);
    return run(command.executable,command.args,options);
  };
  const docker = args => guest(['docker','--host','unix:///var/run/docker.sock',...args]);
  const imagesReady = async () => {
    for (const [ref,id] of images) {
      const image = await docker(['image','inspect',ref,'--format','{{.Id}} {{.Os}}/{{.Architecture}}']).catch(() => null);
      if (image?.stdout.trim() !== id+' '+(lock.architecture??'linux/amd64')) return false;
    }
    return true;
  };
  if (!await imagesReady()) {
    onStage('images');
    await docker(['image','load','--quiet','--input',path.posix.join(TOOLCHAIN_MOUNT,path.posix.basename(imageArchive))]);
    await docker(['tag',lock.simulation_image_id,lock.simulation_image]);
    if (!await imagesReady()) throw new Error('Loaded Lima images differ from the bundled lock');
  }
  const doctor = path.posix.join(engineDir,'desktop','eda','doctor.py');
  onStage('verify');
  const result = await guest(['python3',doctor,'--managed-setup']);
  const report = JSON.parse(result.stdout);
  if (report.passed !== true || report.image_id !== lock.image_id || report.simulation_image_id !== lock.simulation_image_id) {
    throw new Error('ChipGO Lima toolchain is not ready');
  }
  return {env,report};
}

module.exports = {limaSetupConfig,provisionMacRuntime};
