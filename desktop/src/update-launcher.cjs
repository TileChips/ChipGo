'use strict';

const {spawn} = require('node:child_process');

/**
 * Start a Windows installer and resolve only after Windows confirms that the
 * child process was created.  `spawn()` itself is asynchronous: returning
 * success immediately used to make the app quit even when the installer could
 * not be launched (missing file, blocked executable, or invalid path).
 */
function launchWindowsInstaller(file, {spawnImpl = spawn} = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(file, ['/S', '--force-run'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    const fail = error => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const started = () => {
      if (settled) return;
      settled = true;
      try { child.unref(); } catch {}
      resolve(child);
    };
    child.once('error', fail);
    child.once('spawn', started);
  });
}

module.exports = {launchWindowsInstaller};
