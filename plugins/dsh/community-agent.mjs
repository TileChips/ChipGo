// Out-of-tree plugins live under the profile, separate from DSH's node_modules.
// Share the running CLI's service objects, without installing a second DSH.
import {realpathSync} from 'node:fs';
import {createRequire, registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {checkCompatibility} from './check-compatibility.mjs';

const cli = pathToFileURL(realpathSync(process.argv[1])).href;
const require = createRequire(cli);
checkCompatibility(require);
const sources = new URL('./agent/src/', import.meta.url).href;
const binding = registerHooks({
  resolve(id, context, next) {
    if (context.parentURL?.startsWith(sources) && id.startsWith('@deepseek-ai/'))
      return next(id, {...context, parentURL: cli});
    return next(id, context);
  },
});
let host;
try {
  host = await import('./agent/host.mjs');
} finally {
  binding.deregister();
}

export const {name, inject} = host;
export async function apply(ctx) {
  const {resolveWorkspace} = await import('./agent/src/state.mjs');
  if (!resolveWorkspace())
    throw Error('Set EDA_WORKSPACE to an absolute ChipGO engine workspace before starting DSH');
  return host.apply(ctx);
}
