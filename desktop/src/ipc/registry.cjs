'use strict';
const {assertDesktopSender} = require('../navigation.cjs');

function createIpcRegistry({state, ipcMain, nativeHandlers}) {
  // Native file access is restricted to this window's current Host main frame.
  const trialReads = new Set([
    'bootstrap',
    'settings',
    'workspace',
    'workbench-health',
    'read-workbench-summary',
    'storage-info',
    'appearance',
  ]);
  const handle = (channel, action) => {
    const handler = (...args) => {
      if (state.checkingComponents && !trialReads.has(channel.replace('eda-desktop:', '')))
        throw Error('COMPONENT_TRIAL');
      return action(...args);
    };
    nativeHandlers.set(channel, handler);
    ipcMain.handle(channel, async (event, ...args) => {
      assertDesktopSender(event, state.win, state.host?.url);
      try {
        return await handler(event, ...args);
      } catch (error) {
        if (
          [
            'eda-desktop:read-workbench-file',
            'eda-desktop:read-workbench-bytes',
            'eda-desktop:list-workbench-files',
          ].includes(channel) &&
          error?.code
        )
          return {ok: false, code: error.code, message: error.message};
        throw error;
      }
    });
  };
  return handle;
}

module.exports = {createIpcRegistry};
