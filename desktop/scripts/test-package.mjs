import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const pkg = JSON.parse(fs.readFileSync('package.json'));
const out = pkg.build.directories.output;
const app = process.argv[2] ? path.resolve(process.argv[2]) : process.platform === 'darwin'
  ? path.join(out, process.arch === 'arm64' ? 'mac-arm64' : 'mac', 'ChipGO.app')
  : path.join(out, process.platform === 'linux' ? 'linux-unpacked' : 'win-unpacked');
const executable = {
  darwin:'Contents/MacOS/ChipGO', linux:pkg.build.linux.executableName, win32:'ChipGO.exe',
}[process.platform];
if (!executable) throw new Error('Unsupported package test platform: ' + process.platform);
const exe = path.join(app, executable);
const smokeTests = [
  'chipgo-api.spec.js',
  'dsh-conversation-layout.spec.js',
  'dsh-agent-api.spec.js',
  'dsh-ui-api.spec.js',
  'update-popup.spec.js',
];
for (const args of [
  ['scripts/verify-package.mjs', app],
  ['../node_modules/@playwright/test/cli.js', 'test', ...smokeTests],
]) {
  const result=spawnSync(process.execPath,args,{stdio:'inherit',env:{...process.env,EDA_TEST_EXE:path.resolve(exe)}});
  if(result.error)throw result.error;
  if(result.status!==0)process.exit(result.status||1);
}
