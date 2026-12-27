// Synthetic blocking/failure cases for worker isolation; no EDA operations.
const {parentPort} = require('node:worker_threads');
const path = require('node:path');
parentPort.on('message', ({id, workspace}) => {
  const name = path.basename(workspace);
  if (name === 'crash') throw new Error('SYNTHETIC worker failure');
  if (name === 'hang') {while (true) { /* terminated by the bounded reader */ }}
  const until = Date.now() + 150;
  while (Date.now() < until) { /* model a synchronous evidence scan */ }
  parentPort.postMessage({id, model: {workspace, synthetic: true}});
});
