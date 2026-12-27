import {adapterMemory, sshResources} from '../preflight.mjs';

export function inspectResources({flow, session, args, probeResources, signal}) {
  signal?.throwIfAborted();
  const minimum = args.minimum_memory_mib ?? 16384;
  if (flow?.runtime === 'ssh') return sshResources(flow.sshTarget, minimum);
  if (flow?.adapters)
    return adapterMemory(minimum, {flow, session, args, probe: probeResources, signal});
  if (typeof probeResources !== 'function') throw Error('Resource probe unavailable');
  return probeResources(session, args, signal);
}

// A failed diagnostic blocks automatic admission. Only the caller can accept
// an explicit operator override, with its original reason recorded in the run.
export async function resourceAdmission(request) {
  try {
    const result = await inspectResources(request);
    request.signal?.throwIfAborted();
    if (typeof result?.admission?.ready !== 'boolean')
      throw Error('Resource probe returned no admission decision');
    return result;
  } catch (error) {
    request.signal?.throwIfAborted();
    return {
      admission: {
        ready: false,
        status: 'diagnostic-error',
        reason: error?.message || String(error),
      },
    };
  }
}
