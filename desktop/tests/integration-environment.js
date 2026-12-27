// Test scripts drive the engine from the host. The engine starts the tools in Docker.
const {execFileSync} = require('node:child_process');
const {toolEnvironment} = require('../../engine/runner/environment-command.cjs');
const {unifiedLock} = require('../../engine/runner/backends.cjs');

const required = process.env.EDA_STUDIO_REQUIRE_DOCKER_TESTS === '1';
exports.container = () => {
  if (process.env.CHIPGO_EDA_IMAGE) return {skip:false};
  if (required) throw Error('Requires the pinned EDA image');
  return {skip:'Requires the pinned EDA image'};
};
exports.verifier = {skip:required ? false : 'Set EDA_STUDIO_REQUIRE_DOCKER_TESTS=1 for real HDL verification'};
exports.run = ([program,...args],options) => {
  if (program !== 'python3') throw Error('Expected a Python integration test');
  const lock = unifiedLock(require('../../engine/chipgo_engine/orfs-lock.json'));
  const env = {...toolEnvironment(),CHIPGO_TOOLCHAIN_B64:Buffer.from(JSON.stringify(lock)).toString('base64')};
  return execFileSync(env.CHIPGO_ENGINE_PYTHON,['-I','-B',...args],{env,...options});
};
