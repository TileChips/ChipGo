const fs = require('node:fs/promises');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {runWindowsSystemCommand,windowsRuntimeReady} = require('./windows-wsl.cjs');

const RUN_ONCE = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';

function quoteWindows(value) {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
}

function literal(value) {
  return "'" + value.replaceAll("'", "''") + "'";
}

function elevationCommand({path: source, sha256}) {
  if (!path.isAbsolute(source) || !/^[a-f0-9]{64}$/.test(sha256)) throw Error('Invalid verified WSL package');
  // The administrator process runs only Windows components. It never loads any
  // application code, profile settings or executable from the user cache.
  const install = String.raw`
$ErrorActionPreference = 'Stop'
$system = [Environment]::SystemDirectory
$env:PSModulePath = Join-Path $PSHOME 'Modules'
Set-Location -LiteralPath $system
$directory = Join-Path $system ('ChipGOWSL-' + [Guid]::NewGuid().ToString('N'))
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in 'S-1-5-18','S-1-5-32-544') {
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
}
[void][IO.Directory]::CreateDirectory($directory, $acl)
try {
  $msi = Join-Path $directory 'wsl-runtime.msi'
  [IO.File]::Copy(${literal(source)}, $msi)
  if ((Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash -ne '${sha256}') { throw 'WSL package checksum mismatch' }
  $signature = Get-AuthenticodeSignature -LiteralPath $msi
  if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne 'Microsoft Corporation') {
    throw 'WSL package Microsoft signature is invalid'
  }
  & (Join-Path $system 'dism.exe') /Online /Enable-Feature /FeatureName:VirtualMachinePlatform /All /NoRestart
  if ($LASTEXITCODE -eq 3010) { exit 26 }
  if ($LASTEXITCODE -ne 0) { exit 1 }
  $process = Start-Process -FilePath (Join-Path $system 'msiexec.exe') -ArgumentList @('/i', ('"' + $msi + '"'), '/qn', '/norestart') -Wait -PassThru
  if ($process.ExitCode -eq 3010) { exit 27 }
  exit $process.ExitCode
} finally { Remove-Item -LiteralPath $directory -Recurse -Force -ErrorAction SilentlyContinue }
`;
  const command = Buffer.from(install,'utf16le').toString('base64');
  const script = '$ErrorActionPreference = "Stop"; $p = Start-Process -Verb RunAs -Wait -PassThru ' +
    '-FilePath (Join-Path $PSHOME "powershell.exe") -ArgumentList ' + literal(`-NoProfile -NonInteractive -EncodedCommand ${command}`) +
    '; exit $p.ExitCode';
  return ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')];
}

async function bootId(run) {
  const result = await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().Ticks']);
  if (result.code !== 0 || !/^\d{12,20}$/.test(result.stdout)) throw new Error('Cannot read the Windows boot identity');
  return result.stdout;
}

async function writeState(file,state) {
  const temp = file + '.' + randomBytes(8).toString('hex');
  try {
    await fs.writeFile(temp,JSON.stringify(state),{flag:'wx',mode:0o600});
    await fs.rename(temp,file);
  } finally {
    await fs.rm(temp,{force:true});
  }
}

async function runFirstLaunch({mode, volumes, version, resources, userData, managedDir, executable,
  onProgress = () => {}}, run = runWindowsSystemCommand) {
  if (!['online','offline'].includes(mode) || !/^\d+\.\d+\.\d+(?:-[a-z][a-z0-9.-]{0,63})?$/.test(version) ||
      (mode === 'offline' && !path.isAbsolute(volumes ?? ''))) throw new Error('Invalid Windows setup request');
  const setup = path.join(resources,'eda-setup');
  const stateDir = path.join(userData,'eda-environment');
  const stateFile = path.join(stateDir,'windows-setup-'+version+'.json');
  const node = path.join(resources,'host-runtime','node.exe');
  const script = path.join(resources,'app.asar.unpacked','dsh-shell','setup','install-windows.cjs');
  const base = [script,'--manifest',path.join(setup,'toolchain-windows-x64.json'),'--mode',mode,'--version',version,
    '--cache',path.join(stateDir,'downloads')];
  if (mode === 'offline') base.push('--volumes',volumes);
  await fs.mkdir(stateDir,{recursive:true});
  let state = {phase:'prepare',boot:null};
  try {
    const saved = JSON.parse(await fs.readFile(stateFile,'utf8'));
    if (!['prepare','system','user'].includes(saved.phase) ||
        (saved.boot !== null && !/^\d{12,20}$/.test(saved.boot))) throw new Error('Invalid setup resume state');
    state = saved;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  async function defer() {
    const resume = await run('reg.exe',['add',RUN_ONCE,'/v','ChipGOEDASetup','/t','REG_SZ',
      '/d',quoteWindows(executable),'/f']);
    if (resume.code !== 0) throw new Error('Windows could not register setup to resume after sign-in');
    return {rebootRequired:true};
  }
  if (state.boot && state.boot === await bootId(run)) return defer();
  if (state.phase === 'prepare') {
    onProgress('prepare');
    const prepared = await run(node,[...base,'--phase','prepare'],{
      timeoutMs:60 * 60 * 1000,
      onStderrLine:line => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.state === 'transferring' && Number.isFinite(event.fraction)) onProgress('prepare',event.fraction);
      },
    });
    if (prepared.code !== 0) throw new Error('Windows toolchain download failed: '+(prepared.stderr || prepared.stdout).slice(-1500));
    state = {phase:'system',boot:null};
    await writeState(stateFile,state);
  }
  if (state.phase === 'system') {
    onProgress('checking-system');
    if (!await windowsRuntimeReady(run)) {
      onProgress('system');
      const verified = await run(node,[...base,'--phase','system'],{timeoutMs:30 * 60 * 1000});
      if (verified.code !== 0) throw Error('WSL package verification failed / WSL 安装包校验失败');
      const package_ = JSON.parse(verified.stdout);
      const powershell = process.platform === 'win32'
        ? path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
        : 'powershell.exe';
      const system = await run(powershell,elevationCommand(package_),{timeoutMs:30 * 60 * 1000});
      if (system.code === 26 || system.code === 27) {
        await writeState(stateFile,{phase:system.code === 26 ? 'system' : 'user',boot:await bootId(run)});
        return defer();
      }
      if (system.code !== 0) throw new Error(`无法启用 WSL2 或校验其安装包（${system.code}） / Could not enable WSL2 or verify its installer (${system.code})`);
    }
    await writeState(stateFile,{phase:'user',boot:null});
  }
  onProgress('user');
  const user = await run(node,[...base,'--phase','user',
    '--profile-dir',userData,'--managed-dir',managedDir,'--resources-dir',resources],{
    timeoutMs:60 * 60 * 1000,
    onStderrLine:line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (['import','load-images','doctor'].includes(event?.step)) onProgress(event.step);
    },
  });
  if (user.code !== 0) throw new Error('Windows EDA toolchain setup failed: '+(user.stderr || user.stdout).slice(-1500));
  await fs.rm(stateFile,{force:true});
  return {rebootRequired:false};
}

async function windowsSetupRequest(resources) {
  const setup = path.join(resources,'eda-setup');
  try {
    const mode = (await fs.readFile(path.join(setup,'mode.txt'),'utf8')).trim();
    if (!['online','offline'].includes(mode)) throw new Error('Invalid built-in setup mode');
    const volumes = mode === 'offline' ? (await fs.readFile(path.join(setup,'volumes.txt'),'utf16le')).trim() : null;
    return {mode,volumes};
  } catch (error) {
    if (error.code === 'ENOENT' && path.basename(error.path ?? '') === 'mode.txt') return null;
    throw error;
  }
}

module.exports = {runFirstLaunch,windowsSetupRequest,elevationCommand};
