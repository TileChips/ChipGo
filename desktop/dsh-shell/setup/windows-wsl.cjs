const fs = require('node:fs/promises');
const path = require('node:path');
const {spawn} = require('node:child_process');

function runWindowsSystemCommand(executable, args, {timeoutMs = 180000, onStderrLine} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {windowsHide:true, stdio:['ignore','pipe','pipe']});
    const read = key => child[key].on('data', bytes => {
      output[key] = Buffer.concat([output[key], bytes]).subarray(-128 * 1024);
    });
    const output = {stdout:Buffer.alloc(0), stderr:Buffer.alloc(0)};
    read('stdout'); read('stderr');
    if (onStderrLine) {
      const lines = require('node:readline').createInterface({input:child.stderr, crlfDelay:Infinity});
      lines.on('line', onStderrLine);
    }
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(executable + ' timed out'));
    }, timeoutMs);
    child.once('error', error => {clearTimeout(timer); reject(error);});
    child.once('close', code => {
      clearTimeout(timer);
      const decode = bytes => bytes.toString(bytes.includes(0) ? 'utf16le' : 'utf8').replace(/^\ufeff/, '').trim();
      resolve({code, stdout:decode(output.stdout), stderr:decode(output.stderr)});
    });
  });
}

function requireExit(result, program, allowed = [0]) {
  if (!allowed.includes(result.code)) {
    throw new Error(`${program} failed (${result.code}): ${(result.stderr || result.stdout).slice(-4000)}`);
  }
}

async function windowsRuntimeReady(run = runWindowsSystemCommand) {
  const runtime = await run('wsl.exe',['--version']).catch(() => null);
  if (runtime?.code !== 0 || typeof runtime.stdout !== 'string') return false;
  const installed = runtime.stdout.split(/\r?\n/,1)[0].match(/\b(\d+)\.(\d+)\.(\d+)\.\d+\b/);
  if (!installed) return false;
  const [major,minor,patch] = installed.slice(1).map(Number);
  if (major < 3 || (major === 3 && minor === 0 && patch < 5)) return false;
  const status = await run('wsl.exe',['--status']).catch(() => null);
  return status?.code === 0;
}

function distroName(version) {
  if (!/^\d+\.\d+\.\d+(?:-[a-z][a-z0-9.-]*)?$/.test(version)) throw new Error('Invalid setup version');
  return 'ChipGO-EDA-' + version.replaceAll('.','-');
}

// Run as the desktop user because WSL registrations are per user. Never
// replace or unregister an existing distribution, including old ChipGO ones.
async function provisionWindowsRuntime({version, rootfs, imageArchive, installDir, engineDir, lock, cacheDir, started = () => {}}, run = runWindowsSystemCommand) {
  const distro = distroName(version);
  const expected = [lock.image_id,lock.simulation_image_id];
  if (expected.some(id => !/^sha256:[a-f0-9]{64}$/.test(id ?? '')) ||
      !/^[a-z0-9][a-z0-9./_-]+:[a-z0-9][a-z0-9._-]+$/i.test(lock.simulation_image ?? '')) {
    throw new Error('Invalid managed WSL toolchain configuration');
  }
  const wsl = (args,options) => run('wsl.exe',args,options);
  requireExit(await wsl(['--version']), 'WSL');
  const listed = await wsl(['--list','--quiet']);
  // WSL returns nonzero on machines that have WSL but no distro registrations.
  const registered = listed.code === 0 && listed.stdout.split(/\r?\n/).some(line => line.trim() === distro);
  if (!registered) {
    const stat = await fs.lstat(rootfs);
    if (!stat.isFile() || !stat.size) throw new Error('Missing staged ChipGO WSL root filesystem');
    try {
      await fs.mkdir(installDir, {recursive:false});
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await fs.lstat(installDir);
      // An interrupted setup can leave an empty directory before WSL imports
      // the disk. A nonempty or redirected directory may belong to another run.
      if (!existing.isDirectory() || existing.isSymbolicLink() || (await fs.readdir(installDir)).length) {
        throw new Error('Managed WSL import location is already in use');
      }
    }
    started({step:'import',distro});
    await wsl(['--import',distro,installDir,rootfs,'--version','2'],{timeoutMs:1800000})
      .then(result => requireExit(result,'WSL import'));
  }
  const prefix = ['-d',distro,'--exec'];
  // The signed WSL rootfs predates the rename. Move only its built-in KLayout
  // directory inside the managed guest, also on retry after an interrupted import.
  const upgrade = `cd /usr/local/lib
if [ -d chipmind/klayout ] && [ ! -L chipmind ] && [ ! -L chipmind/klayout ] &&
   [ ! -L chipgo ] && [ ! -e chipgo/klayout ] && [ ! -L chipgo/klayout ]; then
  mkdir -p chipgo
  mv -T chipmind/klayout chipgo/klayout
  rmdir chipmind 2>/dev/null || :
fi`;
  requireExit(await wsl([...prefix,'sh','-ec',upgrade]),'ChipGO KLayout setup');
  const guestPath = async file => {
    const mapped = await wsl([...prefix,'wslpath','-a','-u',file.replaceAll('\\','/')]);
    requireExit(mapped,'WSL path mapping');
    if (!mapped.stdout.startsWith('/') || /[\r\n\0]/.test(mapped.stdout)) throw new Error('Invalid mapped WSL path');
    return mapped.stdout;
  };
  const docker = args => wsl([...prefix,'docker','--host','unix:///var/run/docker.sock',...args],
    {timeoutMs:20 * 60 * 1000});
  requireExit(await wsl([...prefix,'systemctl','start','docker.service']),'Managed WSL Docker service');
  const imageReady = async (reference,id) => {
    const result = await docker(['image','inspect',reference,'--format','{{.Id}} {{.Os}}/{{.Architecture}}']);
    return result.code === 0 && result.stdout === id+' '+(lock.architecture??'linux/amd64');
  };
  const imagesReady = async () => (await imageReady(lock.image_id,lock.image_id)) &&
    (await imageReady(lock.simulation_image,lock.simulation_image_id));
  if (!await imagesReady()) {
    started({step:'load-images',distro});
    if (imageArchive) {
      requireExit(await docker(['image','load','--quiet','--input',await guestPath(imageArchive)]),'Managed WSL image load');
      requireExit(await docker(['tag',lock.simulation_image_id,lock.simulation_image]),'Managed simulator tag');
    } else {
      await require('./registry.cjs').pullImages(async args => {
        const result = await docker(args);
        requireExit(result,'Managed WSL Docker');
        return result;
      },lock,{cacheDir,version,target:'windows-x64'});
    }
    if (!await imagesReady()) throw new Error('Loaded WSL images differ from the bundled lock');
  }
  const script = path.win32.join(engineDir,'desktop','eda','doctor.py').replaceAll('\\','/');
  const doctor = await guestPath(script);
  started({step:'doctor',distro});
  const {args} = require('../environment-command.cjs').environmentCommand(
    ['python3',doctor,'--managed-setup'],distro,'win32');
  const probe = await wsl(args);
  requireExit(probe,'ChipGO toolchain check');
  const report = JSON.parse(probe.stdout);
  if (report.passed !== true || report.image_id !== lock.image_id || report.simulation_image_id !== lock.simulation_image_id) {
    throw new Error('ChipGO WSL toolchain is not ready');
  }
  return {distro, report};
}

module.exports = {provisionWindowsRuntime, runWindowsSystemCommand, windowsRuntimeReady};
