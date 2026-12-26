// A test-only ad hoc build must not become a public installer.
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import series from '../src/runtime/release-series.json' with {type:'json'};
import {checkReleaseDocuments} from './release-source.mjs';
import pkg from '../package.json' with {type:'json'};

const cwd = fileURLToPath(new URL('..',import.meta.url));
if (series.channel !== 'public' || process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw Error('Build the public release from the public source snapshot on Apple Silicon');
}
checkReleaseDocuments(path.dirname(cwd),pkg.version,'public');
const identity = process.env.CSC_NAME?.trim();
if (!identity || identity === '-' || !(process.env.APPLE_KEYCHAIN_PROFILE || process.env.APPLE_ID || process.env.APPLE_API_KEY)) {
  throw Error('Configure a Developer ID signing identity (CSC_NAME) and Apple notarization credentials');
}
const run = args => execFileSync(process.execPath,args,{cwd,stdio:'inherit'});
run(['scripts/build-eda-client.mjs']);
run(['../node_modules/electron-builder/cli.js','--mac','dmg','--arm64','--publish','never',
  '-c.mac.identity='+identity,'-c.forceCodeSigning=true','-c.mac.notarize=true']);
run(['scripts/verify-package.mjs',path.join(pkg.build.directories.output,'mac-arm64','ChipGO.app'),'--public']);
