const path = require('node:path');
const {sign} = require('app-builder-lib/out/codeSign/macCodeSign');

// Keep electron-builder's signer, entitlements, keychain, retry and verification
// policy. osx-sign visits nested binaries before the enclosing application.
// Seal their signed bytes immediately before the app signature covers Resources.
module.exports = async (options) => {
  const {buildComponentSet, channel} = await import('./build-component-set.mjs');
  const resources = path.join(options.app, 'Contents/Resources');
  let sealed = false;
  await sign({
    ...options,
    optionsForFile(file) {
      if (file === options.app) {
        buildComponentSet(resources, {
          target: 'darwin-' + process.arch,
          channel,
          finalizing: 'runtime',
        });
        sealed = true;
      }
      return options.optionsForFile(file);
    },
  });
  if (!sealed) throw Error('Missing component manifest before application signature');
};
