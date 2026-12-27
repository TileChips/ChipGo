'use strict';

const path = require('node:path');
const {promisify} = require('node:util');
const run = promisify(require('node:child_process').execFile);
const {toolchainVersion} = require('../runtime/release-series.json');
const {digest} = require('../../../engine/runner/image-identity.cjs');
const {readReceipt} = require('./managed-runtime.cjs');
const {inspectImage} = require('./eda-image.cjs');

function validate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid runtime options');
  const {jobs = 0, reserve = 0, next = null} = input;
  if (!Number.isInteger(jobs) || jobs < 0 || jobs > 8 ||
      ![0,1024,2048,4096,8192].includes(reserve) ||
      ![null,'pull','build'].includes(next)) throw Error('Invalid runtime options');
  return {jobs, reserve, next};
}

function readOptions(prefs) {
  try { return validate(prefs.runtimeOptions ?? {}); }
  catch { return validate({}); }
}

function resourceEnv({jobs, reserve}) {
  return {...(jobs && {EDA_BUILD_JOBS:String(jobs)}),
    ...(reserve && {CHIPGO_EDA_RESERVE_MIB:String(reserve)})};
}

function imageInfo(userData, packaged, env = process.env) {
  const id = env.CHIPGO_EDA_IMAGE, platform = env.CHIPGO_EDA_PLATFORM;
  const receipt = readReceipt(path.join(userData,'eda-environment'));
  const source = packaged && id && receipt?.runtime?.id === id ? receipt.runtime.source : null;
  const canSwitch = !!(packaged && ['pull','build'].includes(source) && !env.CHIPGO_EDA_IMAGE_SOURCE && !env.CHIPGO_RUNTIME_MANIFEST);
  return {source:source || 'manifest', canSwitch, version:toolchainVersion, id, platform,
    registryDigest:source === 'pull' ? receipt.identity?.imageId : undefined};
}

async function runtimeStatus(userData, packaged, env = process.env, execute = run) {
  const result = {...imageInfo(userData, packaged, env), docker:false, available:false};
  const {id, platform} = result;
  if (!env.CHIPGO_DOCKER_CLI || !digest.test(id)) return result;
  const cli = args => execute(env.CHIPGO_DOCKER_CLI, args, {env,timeout:5000,windowsHide:true});
  const [info, image] = await Promise.all([
    cli(['info','--format','{{.OSType}} {{.Architecture}} {{.NCPU}} {{.MemTotal}}']).catch(()=>null),
    inspectImage(cli,id,platform,id),
  ]);
  const [os, arch, cores, bytes] = info?.stdout.trim().split(' ') || [];
  return {...result, docker:os === 'linux', arch, cores:Number(cores) || 0,
    memoryGiB:Math.round(Number(bytes)/1073741824) || 0, available:image === id};
}

module.exports = {readOptions, validate, imageInfo, resourceEnv, runtimeStatus};
