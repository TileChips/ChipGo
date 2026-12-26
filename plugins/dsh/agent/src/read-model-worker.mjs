import {parentPort,workerData} from 'node:worker_threads';
import {writeClientState} from './read-model.mjs';
try{
  parentPort.postMessage({state:writeClientState(workerData)});
}catch(error){
  parentPort.postMessage({error:error.message});
}
