const fs = require('node:fs');
const path = require('node:path');
const stageEngine = require('./stage-eda-engine.cjs');

// By default NSIS injects elevate.exe into its archive *after* afterPack.
// Stage the same toolset binary and signing policy before recording the set.
async function stageInstallerHelper(resources, {electronPlatformName,targets,packager}) {
  if (electronPlatformName !== 'win32') return;
  const nsis = targets.find(target => target.name === 'nsis');
  if (!nsis) return;
  const {getNsisElevatePath} = require('app-builder-lib/out/toolsets/windows');
  const source = await getNsisElevatePath(packager.config.toolsets?.nsis, nsis.options.customNsisBinary);
  const destination = path.join(resources,'elevate.exe');
  fs.copyFileSync(source,destination,fs.constants.COPYFILE_EXCL);
  const {signAndEditExecutable,signExecutable} = packager.platformSpecificBuildOptions;
  if (signAndEditExecutable !== false && signExecutable !== false) await packager.signIf(destination);
}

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
  const {stagePython} = await import('./stage-python.mjs');
  stagePython(resources, context.electronPlatformName+'-'+arch, packager.projectDir);
  verifyRuntime(runtime, context.electronPlatformName, arch);
  verifyWorkbench(path.join(resources, 'chipgo-workbench'));
  if (context.electronPlatformName === process.platform && arch === process.arch)
    verifyBindings(runtime, path.join(resources, 'app.asar.unpacked', 'desktop'), process.execPath);
  await stageInstallerHelper(resources,context);
  const {buildComponentSet, channel} = await import('./build-component-set.mjs');
  buildComponentSet(resources,{target:context.electronPlatformName+'-'+arch,channel});
  if (context.electronPlatformName === 'win32' && context.targets.some(t => t.name === 'nsis'))
    require('./stage-windows-maintenance.cjs').stageWindowsMaintenance(context);
};
module.exports.stageInstallerHelper = stageInstallerHelper;
