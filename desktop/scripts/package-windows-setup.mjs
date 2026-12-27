import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {parseArgs} from 'node:util';
import {setupInstallerName} from '../../plugins/dsh/shared/setup-release-contract.mjs';
import releaseSeries from '../src/runtime/release-series.json' with {type:'json'};
import security from '../src/setup/toolchain-manifest.cjs';
import {verifyInstallerToolchain} from './pack-toolchain.mjs';

const desktop = fileURLToPath(new URL('..',import.meta.url));
const {values} = parseArgs({options:{mode:{type:'string'},manifest:{type:'string'},'private-collaborators':{type:'boolean',default:releaseSeries.channel === 'private'}}});
if (process.platform !== 'win32' || process.arch !== 'x64' ||
    !['online','offline'].includes(values.mode) || !values.manifest) {
  throw new Error('On Windows x64, run package-windows-setup.mjs --mode <online|offline> --manifest <signed-manifest>');
}
if (values['private-collaborators'] !== (releaseSeries.channel === 'private')) throw Error('Packaging channel differs from release source');
const pkg = JSON.parse(fs.readFileSync(path.join(desktop,'package.json'),'utf8'));
const electronDist = path.join(desktop,'../node_modules','electron','dist');
const electronVersion = path.join(electronDist,'version');
const installedElectron = fs.existsSync(electronVersion) &&
  fs.readFileSync(electronVersion,'utf8').trim() === pkg.devDependencies.electron;
const bytes = fs.readFileSync(values.manifest);
const publicKey = security.readStableSetupPublicKey();
await verifyInstallerToolchain(JSON.parse(bytes),{appVersion:releaseSeries.toolchainManifestVersion,target:'windows-x64',publicKey});

const runtime = path.join(desktop,'.runtime');
fs.mkdirSync(runtime,{recursive:true});
const buildRoot = fs.mkdtempSync(path.join(runtime,'pack-windows-'+values.mode+'-'));
const setup = path.join(buildRoot,'setup');
fs.mkdirSync(setup);
fs.writeFileSync(path.join(setup,'toolchain-windows-x64.json'),bytes);
fs.writeFileSync(path.join(setup,'mode.txt'),values.mode+'\n');
const config = {...pkg.build,
  ...(installedElectron ? {electronDist} : {}),
  extraResources:[...pkg.build.extraResources,{from:setup,to:'eda-setup'}],
  directories:{...pkg.build.directories,output:path.join(buildRoot,'output')},
  nsis:{...pkg.build.nsis,runAfterFinish:true},
  artifactName:setupInstallerName(pkg.version,'windows-x64',values.mode,releaseSeries.schemaVersion),
};
const configPath = path.join(buildRoot,'builder.json');
fs.writeFileSync(configPath,JSON.stringify(config,null,2)+'\n');
const run = args => execFileSync(process.execPath,args,{cwd:desktop,stdio:'inherit'});
run(['scripts/build-eda-client.mjs']);
run(['../node_modules/electron-builder/cli.js','--win','nsis','--x64','--publish','never','--config',configPath]);
run(['scripts/verify-package.mjs',path.join(config.directories.output,'win-unpacked'),'--windows-setup',...(values['private-collaborators']?['--private-collaborators']:[])]);
console.log(path.join(config.directories.output,config.artifactName));
