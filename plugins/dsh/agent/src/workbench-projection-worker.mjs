import {parentPort} from 'node:worker_threads';
import {buildClientState, writeClientState} from './read-model.mjs';

parentPort.on('message', ({id, workspace, scope, action}) => {
  try {
    parentPort.postMessage({
      id,
      model:
        action === 'refresh'
          ? writeClientState({workspace, pluginVersion: scope.pluginVersion})
          : buildClientState({workspace, ...scope}),
    });
  } catch (error) {
    parentPort.postMessage({id, error: error?.message || String(error)});
  }
});
