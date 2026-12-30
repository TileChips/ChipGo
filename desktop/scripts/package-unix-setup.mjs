import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {parseArgs} from 'node:util';
import {setupInstallerName} from '../../plugins/dsh/shared/setup-release-contract.mjs';
import {releaseSeries, manifest as security} from '../tooling/setup.mjs';
import {verifyInstallerToolchain} from './pack-toolchain.mjs';
import {packageUbuntuDeb} from './package-ubuntu-deb.mjs';
import {requireUbuntuSetupHost} from './verify-setup-release.mjs';

const desktop = fileURLToPath(new URL('..',import.meta.url));
const {values} = parseArgs({options:{mode:{type:'string'},manifest:{type:'string'},volumes:{type:'string'},'private-collaborators':{type:'boolean',default:releaseSeries.channel === 'private'}}});
const mac = process.platform === 'darwin' && ['x64','arm64'].includes(process.arch);
const linux = process.platform === 'linux' && process.arch === 'x64';
if ((!mac && !linux) || !['online','offline'].includes(values.mode) || !values.manifest) {
  throw new Error('On native macOS or Ubuntu 26.04 LTS x64, run package-unix-setup.mjs --mode <online|offline> --manifest <signed-manifest> [--volumes <directory>]');
}
if (linux) await requireUbuntuSetupHost();
const target = (mac ? 'macos' : 'linux')+'-'+process.arch;
if (values['private-collaborators'] !== (releaseSeries.channel === 'private')) throw Error('Packaging channel differs from release source');
const pkg = JSON.parse(fs.readFileSync(path.join(desktop,'package.json'),'utf8'));
const electronDist = path.join(desktop,'../node_modules','electron','dist');
const electronVersion = path.join(electronDist,'version');
const installedElectron = fs.existsSync(electronVersion) &&
  fs.readFileSync(electronVersion,'utf8').trim() === pkg.devDependencies.electron;
const bytes = fs.readFileSync(values.manifest);
const manifest = JSON.parse(bytes);
const toolchainVersion = mac ? pkg.version : releaseSeries.toolchainManifestVersion;
const publicKey = security.readSetupPublicKey(toolchainVersion);
await verifyInstallerToolchain(manifest,{appVersion:toolchainVersion,target,publicKey});
const base = setupInstallerName(pkg.version,target,values.mode).replace(/\.(pkg|deb)$/, '');
const runtime = path.join(desktop,'.runtime');
fs.mkdirSync(runtime,{recursive:true});
const work = fs.mkdtempSync(path.join(runtime,'pack-'+target+'-'+values.mode+'-'));
const config = {...pkg.build,
  ...(installedElectron ? {electronDist} : {}),
  directories:{...pkg.build.directories,output:path.join(work,'output')},
};
if (mac) {
  const setup = path.join(work,'setup');
  fs.mkdirSync(setup);
  fs.writeFileSync(path.join(setup,'toolchain-'+target+'.json'),bytes);
  fs.writeFileSync(path.join(setup,'mode.txt'),values.mode+'\n');
  config.extraResources = [...pkg.build.extraResources,{from:setup,to:'eda-setup'}];
}
const configPath = path.join(work,'builder.json');
fs.writeFileSync(configPath,JSON.stringify(config,null,2)+'\n');
const run = (exe,args) => execFileSync(exe,args,{cwd:desktop,stdio:'inherit'});
const node = args => run(process.execPath,args);
node(['scripts/build-eda-client.mjs']);
node(['../node_modules/electron-builder/cli.js',mac?'--mac':'--linux','dir','--'+process.arch,'--publish','never','--config',configPath]);

const name = 'ChipGO.app';
const app = mac ? path.join(config.directories.output,process.arch === 'arm64' ? 'mac-arm64' : 'mac',name) :
  path.join(config.directories.output,'linux-unpacked');
node(['scripts/verify-package.mjs',app]);
if (mac) {
  const payload = path.join(work,'payload');
  fs.mkdirSync(payload);
  run('/usr/bin/ditto',[app,path.join(payload,name)]);
  const scripts = path.join(work,'scripts');
  fs.mkdirSync(scripts);
  const postinstall = path.join(scripts,'postinstall');
  fs.copyFileSync(path.join(desktop,'build','macos-setup','postinstall'),postinstall);
  fs.chmodSync(postinstall,0o755);
  const installer = path.join(work,base+'.pkg');
  run('/usr/bin/pkgbuild',['--root',payload,'--install-location','/Applications','--identifier','org.agenticeda.studio',
    '--version',pkg.version,'--scripts',scripts,installer]);
  console.log(installer);
} else {
  const installer = await packageUbuntuDeb({work,appDir:app,
    output:path.join(work,base+'.deb'),mode:values.mode,appVersion:pkg.version,toolchainVersion,manifest,publicKey,
    volumeDir:values.volumes && path.resolve(values.volumes), privateCollaborators:values['private-collaborators']});
  // The native package lifecycle is destructive. Only run it on disposable hosted builders.
  if (process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted')
    run('/bin/bash',['scripts/test-ubuntu-setup.sh',installer]);
  console.log(installer);
}
