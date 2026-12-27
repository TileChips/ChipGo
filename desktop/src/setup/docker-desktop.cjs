'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {promisify} = require('node:util');
const {execFile,spawn} = require('node:child_process');
const {setTimeout:delay} = require('node:timers/promises');
const runFile = promisify(execFile);

function locations(platform,env) {
  if (platform === 'darwin') return ['/Applications',path.join(os.homedir(),'Applications')].map(root=>{
    const app=path.join(root,'Docker.app');
    return {app,cli:path.join(app,'Contents/Resources/bin/docker')};
  });
  if (platform === 'win32') return [
    env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA,'Programs','DockerDesktop'),
    env.ProgramFiles && path.win32.join(env.ProgramFiles,'Docker','Docker'),
  ].filter(Boolean).map(root=>({app:path.win32.join(root,'Docker Desktop.exe'),
    cli:path.win32.join(root,'resources','bin','docker.exe')}));
  return [];
}

function findDocker(platform=process.platform,env=process.env,exists=fs.existsSync) {
  const p=platform==='win32'?path.win32:path.posix;
  const paths=locations(platform,env);
  const desktop=paths.find(row=>exists(row.app));
  const dirs=(env.PATH || env.Path || '').split(p.delimiter);
  if(platform!=='win32') dirs.push('/usr/local/bin','/usr/bin',path.join(os.homedir(),'.docker/bin'));
  const cli=[...paths.map(row=>row.cli),...dirs.filter(dir=>p.isAbsolute(dir)).map(dir=>p.join(dir,platform==='win32'?'docker.exe':'docker'))]
    .find(exists);
  return {cli,app:desktop?.app};
}

async function installDesktop(platform,run=runFile) {
  const scratch=await fs.promises.mkdtemp(path.join(os.tmpdir(),'chipgo-docker-'));
  const opts={timeout:1800000,windowsHide:true,maxBuffer:2**20};
  try {
    if (platform==='win32') {
      const installer=path.join(scratch,'Docker Desktop Installer.exe');
      const system=path.join(process.env.SystemRoot,'System32');
      await run(path.join(system,'curl.exe'),['-fLsS','--retry','3','--proto','=https','--proto-redir','=https',
        'https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe','-o',installer],opts);
      await run(path.join(system,'WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-NonInteractive','-Command',
        "$s=Get-AuthenticodeSignature -LiteralPath $env:CHIPGO_INSTALLER; if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '(^|, )CN=\"?Docker(,? Inc\\.?)?\"?(, |$)') { throw 'Invalid Docker publisher' }"],
        {...opts,env:{...process.env,CHIPGO_INSTALLER:installer}});
      await run(installer,['install','--user'],opts);
    } else if (platform==='darwin') {
      const dmg=path.join(scratch,'Docker.dmg'),volume=path.join(scratch,'volume');
      await run('/usr/bin/curl',['-fLsS','--retry','3','--proto','=https','--proto-redir','=https',
        'https://desktop.docker.com/mac/main/arm64/Docker.dmg','-o',dmg],opts);
      await fs.promises.mkdir(volume);
      await run('/usr/bin/hdiutil',['attach','-readonly','-quiet','-nobrowse','-mountpoint',volume,dmg],opts);
      try {
        const source=path.join(volume,'Docker.app');
        const verify=app=>run('/usr/bin/codesign',['--verify','--strict','--deep',
          '-R=anchor apple generic and identifier "com.docker.docker" and certificate leaf[subject.OU] = "9BNSXJN65R"',app],opts);
        await verify(source);
        const target='/Applications/Docker.app';
        if(fs.existsSync(target)) throw Error('Docker Desktop appeared during installation. Reopen ChipGO.');
        try {
          await fs.promises.access('/Applications',fs.constants.W_OK);
        } catch {
          await run('/usr/bin/osascript',['-e','on run argv','-e',
            'do shell script (quoted form of (item 1 of argv)) with administrator privileges','-e','end run',
            path.join(source,'Contents/MacOS/install')],opts);
          return await verify(target);
        }
        const staging=await fs.promises.mkdtemp('/Applications/.chipgo-docker-');
        try {
          const candidate=path.join(staging,'Docker.app');
          await run('/usr/bin/ditto',[source,candidate],opts);
          await verify(candidate);
          await fs.promises.rename(candidate,target);
        } finally { await fs.promises.rm(staging,{recursive:true,force:true}); }
      } finally {await run('/usr/bin/hdiutil',['detach','-quiet',volume],opts);}
    } else throw Error('Unsupported Docker Desktop platform');
  } finally {
    // Do not recursively remove a directory containing a mounted disk image.
    for (const file of ['Docker.dmg','Docker Desktop Installer.exe'])
      await fs.promises.rm(path.join(scratch,file),{force:true});
    await fs.promises.rmdir(path.join(scratch,'volume')).catch(()=>{});
    await fs.promises.rmdir(scratch).catch(()=>{});
  }
}

async function ensureDocker({platform=process.platform,env=process.env,find=findDocker,run=runFile,
  install=installDesktop,linuxFallback,inspectOnly=false,onStage=()=>{},pause=delay}={}) {
  let {app,cli}=find(platform,env);
  async function inspect() {
    if (!cli) return null;
    const result=await run(cli,['info','--format','{{.OSType}} {{.Architecture}}'],{env,windowsHide:true,timeout:8000}).catch(()=>null);
    if (!result) return null;
    const [osType,architecture]=result.stdout.trim().split(' ');
    if (osType!=='linux') throw Error('Switch Docker to Linux containers and reopen ChipGO.');
    const endpoint=env.DOCKER_HOST && !env.DOCKER_CONTEXT ? env.DOCKER_HOST :
      (await run(cli,['context','inspect','--format','{{.Endpoints.docker.Host}}'],{env,windowsHide:true,timeout:8000})).stdout.trim();
    if (!/^(unix:\/\/\/|npipe:\/\/)/.test(endpoint)) throw Error('Select a local Docker context to mount ChipGO projects.');
    return {cli,endpoint,architecture};
  }
  const active=await inspect();
  if (active || inspectOnly) return active;
  if (platform==='linux') return linuxFallback();
  if (!app) {
    onStage('docker-install');
    await install(platform,run);
    ({app,cli}=find(platform,env));
    if (!app || !cli) throw Error('Docker Desktop did not finish installing. Restart if prompted, then reopen ChipGO.');
  }
  onStage('docker-start');
  if (platform==='darwin') await run('/usr/bin/open',[app],{timeout:30000});
  else {
    const child=spawn(app,[],{detached:true,stdio:'ignore'});
    await new Promise((resolve,reject)=>{child.once('error',reject);child.once('spawn',resolve);});
    child.unref();
  }
  const until=Date.now()+600000;
  do {
    await pause(2000);
    const ready=await inspect();
    if(ready) return ready;
  } while(Date.now()<until);
  throw Error('Finish Docker Desktop setup, confirm Linux containers are running, then reopen ChipGO.');
}
module.exports={ensureDocker,findDocker,installDesktop};
