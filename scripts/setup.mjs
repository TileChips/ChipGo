// Bootstrap with stock Node only. All build and toolchain checks are shared
// with Desktop and the image release workflow.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {isAbsolute, resolve} from 'node:path';
import {parseArgs, parseEnv} from 'node:util';
import environment from '../engine/runner/environment-command.cjs';

const root = resolve(import.meta.dirname, '..');
process.chdir(root);
const {values} = parseArgs({options:{
  check: {type:'boolean'}, 'pull-image': {type:'boolean'}, 'build-image': {type:'boolean'}, 'no-cache': {type:'boolean'},
}});
const check = values.check;
const build = values['build-image'];
const pull = values['pull-image'];
if ([check, build, pull].filter(Boolean).length > 1 || (values['no-cache'] && !build))
  throw Error('Choose --pull-image or --build-image [--no-cache]. doctor only checks the current selection.');
const config = 'desktop/.env.source';
const settings = existsSync(config) ? parseEnv(readFileSync(config,'utf8')) : null;
const workspace = process.env.EDA_WORKSPACE ?? settings?.EDA_WORKSPACE;
if ((check && !settings) || (settings && !workspace) || (workspace && (!isAbsolute(workspace) || resolve(workspace)!==root)))
  throw Error('Set EDA_WORKSPACE to this checkout in desktop/.env.source and check your shell overrides.');
const manifest = process.env.CHIPGO_RUNTIME_MANIFEST ?? settings?.CHIPGO_RUNTIME_MANIFEST;
if (manifest && (!isAbsolute(manifest) || build || pull))
  throw Error('Use an absolute CHIPGO_RUNTIME_MANIFEST or unset it before choosing another image.');
if (manifest) process.env.CHIPGO_RUNTIME_MANIFEST = manifest;
if (settings?.CHIPGO_EDA_REPOSITORY) process.env.CHIPGO_EDA_REPOSITORY ??= settings.CHIPGO_EDA_REPOSITORY;
const expected = readFileSync('.nvmrc', 'utf8').trim();
if (process.versions.node !== expected) throw Error('Use Node.js ' + expected + ' from .nvmrc');
const run = (exe,...args) => execFileSync(exe, args, {stdio:'inherit', windowsHide:true});
const node = (...args) => run(process.execPath, ...args);
const python = environment.nativePython();
run(python, '--version');
run(process.env.CHIPGO_DOCKER_CLI || 'docker', 'info', '--format', '{{.OSType}}/{{.Architecture}}');

const parser = 'desktop/.runtime/parser-deps';
const requirement = 'desktop/parser-requirements.txt';
if (!check) {
  node(process.env.npm_execpath, 'ci', '--include=dev', '--no-audit', '--no-fund');
  node('node_modules/electron/install.js');
  run(python, '-m', 'pip', 'download', '--require-hashes', '--only-binary=:all:',
    '--no-deps', '-r', requirement, '--dest', parser);
}
const expectedHash = readFileSync(requirement,'utf8').match(/--hash=sha256:([a-f0-9]{64})/)[1];
const wheel = existsSync(parser) && readdirSync(parser).some(f => f.endsWith('.whl') &&
  createHash('sha256').update(readFileSync(resolve(parser, f))).digest('hex') === expectedHash);
if (!wheel) throw Error('Missing or damaged PDF parser. Run npm run setup.');
node('desktop/scripts/harness-version.mjs');
node('desktop/scripts/build-eda-client.mjs', ...(check ? ['--check'] : []));
node('toolchain/runtime.mjs', check ? 'check' : build ? 'build' : pull ? 'pull' : 'prepare',
  ...(values['no-cache'] ? ['--no-cache'] : []));
if (!check && !existsSync(config))
  writeFileSync(config, 'EDA_WORKSPACE=' + JSON.stringify(root.replaceAll('\\','/')) + '\n', {flag:'wx', mode:0o600});
console.log('ChipGO source checks passed. Start with npm run dev.');
