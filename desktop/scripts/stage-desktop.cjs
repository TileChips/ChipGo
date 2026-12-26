const fs = require('node:fs');
const path = require('node:path');
const stageEngine = require('./stage-eda-engine.cjs');

// electron-builder omits node_modules from extraResources, including nested
// package trees. Move the isolated production install intact before signing.
module.exports = async context => {
  await stageEngine(context);
  const {appOutDir, packager} = context;
  const resources = packager.getResourcesDir(appOutDir);
  const runtime = path.join(resources, 'dsh-runtime');
  const source = path.join(packager.projectDir, '.runtime/pack/dsh-runtime/node_modules');
  const target = path.join(runtime, 'node_modules');
  if (fs.existsSync(target)) throw Error('Unexpected second DSH dependency tree');
  try {
    fs.renameSync(source, target);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    fs.cpSync(source, target, {recursive: true, errorOnExist: true, force: false});
  }
  const {verifyRuntime, verifyBindings} = await import('./stage-dsh-runtime.mjs');
  const {verifyWorkbench} = await import('./stage-workbench.mjs');
  const arch = {0:'ia32', 1:'x64', 2:'arm', 3:'arm64'}[context.arch];
  verifyRuntime(runtime, context.electronPlatformName, arch);
  verifyWorkbench(path.join(resources, 'chipgo-workbench'));
  if (context.electronPlatformName === process.platform && arch === process.arch)
    verifyBindings(runtime, path.join(resources, 'app.asar.unpacked'), process.execPath);
};
