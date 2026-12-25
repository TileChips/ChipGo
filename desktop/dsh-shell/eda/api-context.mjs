import {AsyncLocalStorage} from 'node:async_hooks';

// Only direct API operations inherit this channel; ordinary UI/model calls keep
// their existing answerer. Never synthesize a human answer from tool arguments.
export const apiOperationContext = new AsyncLocalStorage();
