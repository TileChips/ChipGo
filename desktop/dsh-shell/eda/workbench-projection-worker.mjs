import {parentPort} from 'node:worker_threads';
import {buildClientState} from './read-model.mjs';

parentPort.on('message', ({id, workspace, scope}) => {
  try { parentPort.postMessage({id, model: buildClientState({workspace, ...scope})}); }
  catch (error) { parentPort.postMessage({id, error: error?.message || String(error)}); }
});
