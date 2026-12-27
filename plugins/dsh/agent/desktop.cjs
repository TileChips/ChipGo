'use strict';
// Keep ESM services lazy. The Desktop host installs its provider before loading DSH.
const path = require('node:path');
const {installHost, HOST_API} = require('./src/host-services.cjs');
const {modePresetRows, retiredPresets} = require('./src/agent-modes.cjs');
const {purgeSessionArtifacts} = require('./src/session-cleanup.cjs');
const {createWorkbenchProjection} = require('./src/workbench-projection.cjs');

function createProjection(shellRoot) {
  // Electron workers start in the unpacked runtime, outside app.asar.
  return createWorkbenchProjection({
    workerFile: path.resolve(shellRoot, '../plugins/dsh/agent/src/workbench-projection-worker.mjs'),
  });
}

const results = () => import('./src/optimization-results.mjs');

module.exports = {
  HOST_API,
  installHost,
  modePresetRows,
  retiredPresets,
  purgeSessionArtifacts,
  purgeSessionEvidence: purgeSessionArtifacts,
  createProjection,
  api: () => import('./src/api-host.mjs'),
  runs: () => import('./src/runs.mjs'),
  planning: () => import('./src/optimization-plan.mjs'),
  results,
  evidence: results,
};
