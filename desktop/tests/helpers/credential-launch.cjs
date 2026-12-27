const { _electron: electron } = require('@playwright/test');

// Playwright's default Electron loader forces --password-store=basic. Run
// credential scenarios against the real Linux keyring in the test D-Bus session.
// The test profile contains only local fixtures. Never relax safeStorage checks.
module.exports = function launchWithCredentials(options) {
  if (process.platform !== 'linux') return electron.launch(options);
  return electron.launch({
    ...options,
    executablePath: options.executablePath || require('electron'),
    args: ['--password-store=gnome-libsecret', ...options.args],
  });
};
