'use strict';

const path = require('node:path');
const {installHost} = require('../../plugins/dsh/agent/desktop.cjs');
const {inTrial} = require('./runtime/trial-gate.cjs');
const {createRuntimeGate, runtimeWaitMs} = require('./runtime/runtime-gate.cjs');

installHost({
  api: 1,
  kind: 'desktop',
  inTrial,
  ensureRuntime: createRuntimeGate(),
  runtimeWaitMs,
  bootstrap: require.resolve('./host-bootstrap.cjs'),
  bundledSkills: path.resolve(__dirname, '../builtin-skills'),
  sessionStore: require('./session-store.cjs'),
  legacySessionDiagnostic: require('./setup/managed-runtime.cjs').legacySessionDiagnostic,
  createManualLibrary: () =>
    require('./manual-library.cjs').createLibrary({
      bundle: process.env.CHIPGO_MANUAL_BUNDLE,
      userDir: process.env.CHIPGO_USER_MANUALS,
    }),
  async startApi(options) {
    const {startHostApi} = await require('../../plugins/dsh/agent/desktop.cjs').api();
    return startHostApi(options);
  },
  fingerprintFiles: [
    'desktop/src/agent-host.cjs',
    'plugins/dsh/agent/desktop.cjs',
    'desktop/src/host-bootstrap.cjs',
    'desktop/src/runtime/trial-gate.cjs',
    'desktop/src/runtime/runtime-gate.cjs',
    'desktop/src/setup/managed-runtime.cjs',
    'desktop/src/manual-library.cjs',
    'desktop/src/session-store.cjs',
  ],
});
