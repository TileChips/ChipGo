const fs = require('node:fs/promises');
const path = require('node:path');
const {engineFiles, verifyStagedInventory} = require('../harness/engine-inventory.cjs');

module.exports = async ({appOutDir,packager,electronPlatformName}) => {
  const source = path.join(packager.projectDir,'eda');
  const target = path.join(packager.getResourcesDir(appOutDir),'eda-engine','desktop','eda');
  for (const name of engineFiles(source)) {
    const destination = path.join(target, name);
    await fs.mkdir(path.dirname(destination), {recursive:true});
    await fs.copyFile(path.join(source,name),destination);
  }
  verifyStagedInventory(target);
  // The marker is part of the signed application. Never patch a signed app.
  const series = require('../harness/release-series.json');
  if (electronPlatformName === 'darwin') {
    // The DMG installs Linux amd64 tools in Lima using the embedded Linux manifest.
    const {verifyInstallerToolchain} = await import('./pack-toolchain.mjs');
    const {readStableSetupPublicKey} = require('../dsh-shell/setup/toolchain-manifest.cjs');
    const file = path.join(packager.getResourcesDir(appOutDir),'macos-eda','toolchain-linux-x64.json');
    await verifyInstallerToolchain(JSON.parse(await fs.readFile(file,'utf8')), {
      appVersion:series.toolchainManifestVersion, target:'linux-x64', publicKey:readStableSetupPublicKey(),
    },path.join(target,'orfs-lock.json'));
  }
  if (!['private','public'].includes(series.channel)) throw Error('Unknown distribution channel');
  if (series.channel === 'private') {
    const setup = path.join(packager.getResourcesDir(appOutDir),'eda-setup');
    await fs.mkdir(setup,{recursive:true});
    await fs.writeFile(path.join(setup,'private-collaborators.txt'),'1\n',{mode:0o644});
  }
};
module.exports.engineFiles = engineFiles;
