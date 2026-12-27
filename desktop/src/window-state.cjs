'use strict';

const {setTimeout: delay} = require('node:timers/promises');

async function setWindowState(window, state, platform = process.platform) {
  // Linux window managers acknowledge state changes asynchronously. Wait for
  // the same flags the API reports before returning or applying a new size.
  async function change(read, desired, apply) {
    if (read() === desired) return;
    apply();
    if (platform !== 'linux') return;
    const deadline = performance.now() + 5000;
    for (;;) {
      if (window.isDestroyed()) throw Error('Window closed during state change');
      if (read() === desired) return;
      if (performance.now() >= deadline) throw Error(`Window manager did not enter the ${state} state`);
      await delay(16);
    }
  }

  if (state === 'normal') {
    await change(() => window.isMinimized(), false, () => window.restore());
    await change(() => window.isFullScreen(), false, () => window.setFullScreen(false));
    await change(() => window.isMaximized(), false, () => window.unmaximize());
  } else if (state === 'maximized') {
    await change(() => window.isMaximized(), true, () => window.maximize());
  } else if (state === 'minimized') {
    await change(() => window.isMinimized(), true, () => window.minimize());
  } else if (state === 'fullscreen') {
    await change(() => window.isFullScreen(), true, () => window.setFullScreen(true));
  }
}

module.exports = {setWindowState};
