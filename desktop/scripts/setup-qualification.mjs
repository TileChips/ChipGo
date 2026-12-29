import {verifyDistribution} from './verify-distribution.mjs';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {releaseSeries, manifest as toolchain} from '../tooling/setup.mjs';
import {PDK_PLATFORMS, isOrfsPdk} from '../../engine/runner/platforms.mjs';
import {installerName, QUALIFICATION, requireUbuntuSetupHost, setupBuildSelection, validSetupQualificationRun} from './verify-setup-release.mjs';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const {version} = await read(path.join(desktop, 'package.json'));
const schemaVersion = releaseSeries.schemaVersion;
const sourceCommit = () => execFileSync('git', ['rev-parse', 'HEAD'], {cwd:desktop, encoding:'utf8'}).trim();
const matrix = {
  'windows-x64': {runner:'windows-latest', packer:'package-windows-setup.mjs'},
  'macos-x64': {runner:'macos-15-intel', packer:'package-unix-setup.mjs'},
  'macos-arm64': {runner:'macos-15', packer:'dist:macos:arm64', manifestTarget:'linux-x64'},
  'linux-x64': {runner:'ubuntu-26.04', packer:'package-unix-setup.mjs'},
};

async function identity(file) {
  const info = await fs.lstat(file);
  if (!info.isFile() || !info.size) throw Error('Missing qualification file: ' + file);
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return {sha256:hash.digest('hex')};
}

async function inside(folder, relative) {
  if (typeof relative !== 'string' || !relative || path.posix.isAbsolute(relative) ||
      path.win32.isAbsolute(relative) || relative.includes('\\') || relative.split('/').includes('..')) throw Error('Invalid sample evidence path');
  const file = await fs.realpath(path.join(folder, relative));
  const rel = path.relative(folder, file);
  if (!rel || (rel === '..' || rel.startsWith('..' + path.sep)) || path.isAbsolute(rel)) throw Error('Sample evidence is outside the attempt');
  return file;
}

export async function nativeApp(connection) {
  const api = (route, body) => JSON.parse(execFileSync(process.execPath, [
    path.join(desktop, 'scripts/agent-api.mjs'), '--connection', connection, '--operator', '--path', route,
    ...(body ? ['--method', 'POST', '--key', randomUUID(), '--json', JSON.stringify(body)] : []),
  ], {encoding:'utf8', timeout:35000}));
  const health = api('/v1/health');
  const native = async (method, args = {}) => {
    const job = api('/v1/ui/desktop', {method, arguments:args});
    for (let i = 0; i < 60; i++) {
      const row = api(job.poll);
      if (row.status === 'succeeded') {
        if (row.result?.ok === false) throw Error('Native qualification API failed: ' + method);
        return row.result?.value ?? row.result;
      }
      if (['failed','interrupted','cancelled'].includes(row.status)) throw Error('Native qualification API failed: ' + method);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw Error('Native qualification API timed out: ' + method);
  };
  const bootstrap = await native('bootstrap');
  const storage = await native('storage-info');
  if (!Number.isInteger(health.hostPid) || health.hostPid <= 0 ||
      typeof storage?.installDir !== 'string' || !path.isAbsolute(storage.installDir) || bootstrap.version !== version ||
      bootstrap.arch !== process.arch || bootstrap.platform !== process.platform) {
    throw Error('The API does not belong to the installed native build');
  }
  const opened = await native('navigate', {panel:'workbench', tab:'overview'});
  if (opened?.ok === false) throw Error('Installed workbench could not be opened');
  for (let i = 0; i < 60; i++) {
    const state = await native('view-state');
    if (state?.view === 'workbench' && state.workbench?.status === 'ready') return storage;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw Error('Installed workbench did not become ready');
}

export async function readSampleResults(sampleRoot) {
  const root = await fs.realpath(sampleRoot);
  const manifest = await read(await inside(root, 'manifest.json'));
  if (manifest.benchmark !== 'chipgo-setup-sample') {
    throw Error('Qualification evidence must come from the setup qualification runner');
  }
  const attempt = await inside(root, 'attempt-01');
  const report = await inside(attempt, 'verdict.json');
  const verdictBytes = await fs.readFile(report);
  const verdict = JSON.parse(verdictBytes);
  const {artifacts, layout_verification: layout, lvs_verification: lvs} = verdict;
  const gds = await identity(await inside(attempt, artifacts?.gds?.path));
  const drc = await identity(await inside(attempt, layout?.report));
  if (gds.sha256 !== artifacts.gds.sha256 || drc.sha256 !== layout.report_sha256 ||
      layout.gds_sha256 !== gds.sha256) {
    throw Error('Packaged sample evidence differs from the independent verifier receipt');
  }
  const skipped = verdict.lvs_mode === 'skipped_non_native';
  const platform = manifest.pins?.platform;
  if (skipped) {
    const scope = verdict.verification_scope;
    const check = verdict.physical_checks?.lvs;
    if (!isOrfsPdk(platform) || PDK_PLATFORMS[platform].capabilities.nativeLvs !== false ||
        manifest.flowProfile?.adapters || layout.deck !== PDK_PLATFORMS[platform].files.drc ||
        scope?.platform !== platform ||
        scope.lvs !== 'skipped' || scope.lvs_mode !== verdict.lvs_mode || verdict.lvs_pass !== null || lvs !== null ||
        check?.status !== 'skipped' || check.reason !== verdict.lvs_mode ||
        verdict.physical_pass !== true || verdict.timing_pass !== true || verdict.electrical_pass !== true) {
      throw Error('Packaged sample has no valid non-native LVS skip receipt');
    }
  } else {
    if (![undefined,'full','macro_blackbox'].includes(verdict.lvs_mode)) throw Error('Invalid sample LVS mode');
    const lvsReport = await identity(await inside(attempt, lvs?.report));
    if (lvsReport.sha256 !== lvs.report_sha256 || lvs.gds_sha256 !== gds.sha256)
      throw Error('Packaged sample evidence differs from the independent verifier receipt');
  }
  return {passed:verdict.passed, verifierExit:verdict.verifier_exit, drcPassed:layout.violations === 0,
    ...(skipped ? {platform, lvsMode:verdict.lvs_mode, lvsPassed:null}
      : {lvsPassed:verdict.lvs_pass === true && lvs.passed === true && lvs.top_matched === true}),
    gdsSha256:gds.sha256, reportSha256:createHash('sha256').update(verdictBytes).digest('hex')};
}

async function record({target, directory, evidence, output, privateCollaborators}) {
  const platform = {win32:'windows', darwin:'macos', linux:'linux'}[process.platform];
  const mode = 'online';
  if (target !== platform + '-' + process.arch) {
    throw Error('Qualification requires the matching native OS and processor');
  }
  if (platform === 'linux') await requireUbuntuSetupHost();
  const entry = await read(evidence);
  const installer = await identity(path.join(directory, installerName(version, target, mode, schemaVersion)));
  const manifestTarget = matrix[target].manifestTarget ?? target;
  const manifest = path.join(directory, `toolchain-${manifestTarget}.json`);
  toolchain.verifySetupToolchain(await read(manifest), {target:manifestTarget,
    appVersion:releaseSeries.toolchainManifestVersion, publicKey:toolchain.readStableSetupPublicKey()});
  const manifestFile = await identity(manifest);
  if (entry.installerSha256 !== installer.sha256 || entry.toolchainManifestSha256 !== manifestFile.sha256) {
    throw Error('The native station used a different installer or toolchain manifest');
  }
  const storage = await nativeApp(entry.connection);
  const resources = platform === 'macos' ? path.resolve(storage.installDir,'../Resources') : path.join(storage.installDir,'resources');
  const policy = verifyDistribution(resources, privateCollaborators,{mac:platform === 'macos',target});
  if (storage.distribution?.channel !== policy.channel || storage.distribution?.updates !== policy.updates ||
      storage.distribution?.toolchain !== policy.toolchain) throw Error('Running desktop distribution mismatch');
  const verdict = await readSampleResults(entry.sampleRoot);
  const run = {target, mode, channel:policy.channel, installerSha256:installer.sha256, toolchainManifestSha256:manifestFile.sha256,
    cleanDevice:entry.cleanDevice === true, cleanProfile:entry.cleanProfile === true,
    freshToolchain:entry.freshToolchain === true, network:entry.network, hostReady:true, workbenchReady:true,
    verifiedPayloadCache:entry.verifiedPayloadCache, defaultSystemPolicy:entry.defaultSystemPolicy,
    upgrade:entry.upgrade && {
      fromVersion:entry.upgrade.fromVersion, hostReady:entry.upgrade.hostReady === true,
      workbenchReady:entry.upgrade.workbenchReady === true, dataPreserved:entry.upgrade.dataPreserved === true,
    }, verdict};
  if (!validSetupQualificationRun(run, {installer, manifestFile, mode, schemaVersion, version, privateCollaborators})) {
    throw Error('Native qualification did not pass');
  }
  const distribution = privateCollaborators ? {privateCollaborators:true} : {};
  await fs.writeFile(output, JSON.stringify({version, schemaVersion, sourceCommit:sourceCommit(), ...distribution, run}, null, 2) + '\n', {flag:'wx'});
}

async function combine({directory, output, includeUbuntu, privateCollaborators}) {
  const selection = setupBuildSelection(version, includeUbuntu, schemaVersion);
  const distribution = privateCollaborators ? {privateCollaborators:true} : {};
  const commit = sourceCommit();
  const runs = [];
  for (const target of selection.targets) {
    const receipt = await read(path.join(directory, `setup-qualified-${target}`, 'qualification.json'));
    const run = receipt.run;
    if (receipt.version !== version || receipt.schemaVersion !== schemaVersion || receipt.sourceCommit !== commit || receipt.privateCollaborators !== distribution.privateCollaborators ||
        receipt.run?.target !== target ||
        run?.mode !== 'online' || ![run.installerSha256,run.toolchainManifestSha256].every(value => /^[a-f0-9]{64}$/.test(value)) ||
        !validSetupQualificationRun(run, {installer:{sha256:run.installerSha256},manifestFile:{sha256:run.toolchainManifestSha256},
          mode:'online',schemaVersion,version,privateCollaborators})) {
      throw Error('Qualification receipt does not match source: ' + target);
    }
    runs.push(run);
  }
  await fs.writeFile(output ?? QUALIFICATION, JSON.stringify({
    schemaVersion, version, sourceCommit:commit, ...selection, ...distribution, runs,
  }, null, 2) + '\n', {flag:'wx'});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {positionals:[command], values} = parseArgs({allowPositionals:true, options:{
    'include-ubuntu':{type:'boolean'}, target:{type:'string'}, directory:{type:'string'},
    evidence:{type:'string'}, output:{type:'string'}, 'private-collaborators':{type:'boolean'},
  }});
  const includeUbuntu = values['include-ubuntu'] === true;
  const privateCollaborators = values['private-collaborators'] === true;
  if (command === 'matrix') {
    const {targets} = setupBuildSelection(version, includeUbuntu, schemaVersion);
    console.log(JSON.stringify({include:targets.map(target => ({target, manifestTarget:target, ...matrix[target], installer:installerName(version,target,'online',schemaVersion)}))}));
  } else if (command === 'record' && values.target && values.directory && values.evidence && values.output) {
    await record({...values, privateCollaborators});
  } else if (command === 'combine' && values.directory) {
    await combine({...values, includeUbuntu, privateCollaborators});
  } else throw Error('Use matrix, record --target --directory --evidence --output, or combine --directory [--include-ubuntu]');
}
