// Enable before the Host imports its dependency graph. Windows may terminate a
// child without Node exit hooks, so flush once the Host announces readiness.
if (process.env.CHIPGO_COMPONENT_TRIAL) require('./runtime/trial-gate.cjs');
const modules = require('node:module');
require('./runtime/bindings.cjs').bindRuntime();

// Windows readers can transiently hold a DSH storage file during replacement.
// Retrying the same rename preserves atomicity and never repeats a business RPC.
if (process.platform === 'win32' && process.env.DSH_HOME) {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const storage = path.resolve(process.env.DSH_HOME,'storages').toLowerCase();
  const rename = fs.rename;
  fs.rename = async (source,target) => {
    const local = typeof source === 'string' && typeof target === 'string' &&
      [source,target].every(file=>path.dirname(path.resolve(file)).toLowerCase()===storage);
    if (!local) return rename(source,target);
    const delays=[15,40,90,160];
    for (const delay of delays) {
      try { return await rename(source,target); }
      catch (error) {
        if (!['EPERM','EBUSY','EACCES'].includes(error.code)) throw error;
        await new Promise(resolve=>setTimeout(resolve,delay));
      }
    }
    return rename(source,target);
  };
  modules.syncBuiltinESMExports();
}

if (process.env.NODE_COMPILE_CACHE && typeof modules.enableCompileCache === 'function') {
  modules.enableCompileCache(process.env.NODE_COMPILE_CACHE);
  const write = process.stdout.write;
  let tail = '';
  process.stdout.write = function(chunk, ...args) {
    tail = (tail + chunk.toString()).slice(-512);
    const result = write.call(this, chunk, ...args);
    if (tail.includes('dsh web:')) {
      process.stdout.write = write;
      setImmediate(() => { try { modules.flushCompileCache?.(); } catch {} });
    }
    return result;
  };
}
