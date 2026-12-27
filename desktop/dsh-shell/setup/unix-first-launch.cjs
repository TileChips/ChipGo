const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const {linuxSocket} = require('./managed-runtime.cjs');

async function runtimeExecutable(root,relative) {
  const resolved = await fs.realpath(path.join(root,relative));
  const confined = path.relative(await fs.realpath(root),resolved);
  if (!confined || confined.startsWith('..'+path.sep) || path.isAbsolute(confined) ||
      !(await fs.stat(resolved)).isFile()) throw new Error('Invalid packaged program: '+relative);
  await fs.access(resolved,constants.X_OK);
  return resolved;
}

async function extractTools({root,archive,sha256,programs},run) {
  const tools = path.join(root,'tools');
  try {
    const recorded = (await fs.readFile(path.join(tools,'.image-sha256'),'utf8')).trim();
    if (recorded !== sha256) throw new Error('Installed toolchain differs from the signed archive');
    for (const file of programs) await runtimeExecutable(tools,file);
    return tools;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try {await fs.lstat(tools); throw new Error('Managed tools directory is incomplete');}
    catch (state) {if (state.code !== 'ENOENT') throw state;}
  }
  const temporary = await fs.mkdtemp(path.join(root,'.tools-'));
  try {
    // The installer has already authenticated this archive. Allow only
    // unprivileged extraction into a new owned directory.
    await run('/usr/bin/tar',['-xf',archive,'-C',temporary,'--no-same-owner'],{timeout:600000,maxBuffer:256 * 1024});
    for (const file of programs) await runtimeExecutable(temporary,file);
    await fs.writeFile(path.join(temporary,'.image-sha256'),sha256+'\n',{flag:'wx'});
    await fs.rename(temporary,tools);
  } finally {
    await fs.rm(temporary,{recursive:true,force:true});
  }
  return tools;
}

function unitArgument(value, command = true) {
  if (/[\u0000-\u001f]/.test(value)) throw new Error('Invalid rootless service path');
  const quoted = value.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%');
  return '"' + (command ? quoted.replaceAll('$','$$$$') : quoted) + '"';
}

async function checkUserService(run) {
  // The managed rootless engine needs a user manager. Check it before
  // downloading dependencies or displaying an authorization prompt.
  try {
    await run('/usr/bin/systemctl',['--user','show','--property=Version'],{timeout:10000});
  } catch {
    throw Error('Rootless Docker needs a systemd user session. Sign in to Ubuntu Desktop or start a local Docker engine, then reopen ChipGO.');
  }
}

async function installUbuntuDependencies(component,mode,run) {
  // Python cannot read ASAR paths. The helper ships beside this unpacked
  // module. Passing its path also keeps program text out of PolicyKit dialogs.
  const helper = path.join(__dirname,'ubuntu-system-deps.py').replace('/app.asar/dsh-shell/','/app.asar.unpacked/dsh-shell/');
  const args = ['-I',helper,component.file,String(component.size),component.sha256,mode];
  const options = {timeout:900000,maxBuffer:1024 * 1024};
  // A new application version gets its own runtime directory. Query dpkg
  // before requesting authorization again for dependencies already present.
  try {
    await run('/usr/bin/python3',[...args,'--check'],options);
    return;
  } catch (error) {
    if (error.code !== 10) throw Error('Dependency check failed. Verify the Ubuntu 26.04 installation and the signed system packages.');
  }
  try {
    await run('/usr/bin/pkexec',['/usr/bin/python3',...args],options);
  } catch (error) {
    if (error.code === 126) throw Error('Ubuntu setup was cancelled. Reopen ChipGO and approve the Docker dependencies.');
    if (error.code === 127 || error.code === 'ENOENT' || /polkit|authority|authentication agent|system bus/i.test(error.stderr || '')) {
      throw Error('Ubuntu authorization is unavailable. Sign in to Ubuntu Desktop with PolicyKit running or start a local Docker engine, then reopen ChipGO.');
    }
    throw Error('Ubuntu could not install the Docker dependencies. Check the system package manager and retry.');
  }
}

async function startUbuntuEngine({root,tools,userData,version},run) {
  const socket = linuxSocket(userData,version);
  const env = {
    PATH:[path.join(tools,'bin'),process.env.PATH].filter(Boolean).join(path.delimiter),
    DOCKER_HOST:'unix://'+socket,
    DOCKER_CONTEXT:'',
  };
  const config = path.join(root,'docker-daemon.json');
  const state = path.join(root,'rootless-state');
  const unitName = path.basename(socket,'.sock')+'.service';
  const units = path.join(process.env.XDG_CONFIG_HOME || path.join(require('node:os').homedir(),'.config'),'systemd','user');
  await fs.mkdir(units,{recursive:true,mode:0o700});
  await fs.mkdir(state,{recursive:true,mode:0o700});
  await fs.writeFile(config,JSON.stringify({features:{'containerd-snapshotter':true}})+'\n',{mode:0o600});
  const argv = [path.join(tools,'bin','dockerd-rootless.sh'),'--host','unix://'+socket,
    '--data-root',path.join(root,'container-data'),'--exec-root',socket.slice(0,-5),
    '--pidfile',socket+'.pid','--config-file',config];
  const unit = [
    '[Unit]','Description=ChipGO rootless container engine',
    '[Service]','Environment='+unitArgument('PATH='+env.PATH,false),
    'Environment='+unitArgument('DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR='+state,false),
    'ExecStart='+argv.map(unitArgument).join(' '),
    'Restart=on-failure','[Install]','WantedBy=default.target','',
  ].join('\n');
  const unitPath = path.join(units,unitName);
  try {await fs.writeFile(unitPath,unit,{flag:'wx',mode:0o644});}
  catch (error) {
    if (error.code !== 'EEXIST' || await fs.readFile(unitPath,'utf8') !== unit) throw error;
  }
  const options = {env:{...process.env,...env},timeout:90000,maxBuffer:256 * 1024};
  await run('/usr/bin/systemctl',['--user','daemon-reload'],options);
  await run('/usr/bin/systemctl',['--user','enable','--now',unitName],options);
  const docker = path.join(tools,'bin','docker');
  for (let attempt = 0; attempt < 30; attempt++) {
    // A user service must never redirect bootstrap to another Docker context.
    const stat = await fs.lstat(socket).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (stat && (!stat.isSocket() || stat.uid !== process.getuid())) {
      throw new Error('Managed Docker socket must be owned by the desktop user');
    }
    let info;
    try {
      if (!stat) throw new Error('Managed Docker socket is not ready');
      info = await run(docker,['--host','unix://'+socket,'info','--format','{{json .SecurityOptions}}'],{...options,timeout:4000});
    } catch (error) {
      if (attempt === 29) throw error;
      await delay(600);
      continue;
    }
    const security = JSON.parse(info.stdout);
    if (!Array.isArray(security) || !security.includes('name=rootless')) {
      throw new Error('Expected the managed rootless Docker engine');
    }
    return {socket,docker};
  }
}

module.exports = {extractTools,checkUserService,installUbuntuDependencies,startUbuntuEngine};
