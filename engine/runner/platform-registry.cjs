// Only reserved profile names are needed for routing. Load and validate the
// built-in assets on first access, never while importing a registered flow.
const providers = require('../chipgo_engine/flow-providers.json');
const platforms = {};
for (const [id, profile] of Object.entries(providers.builtin)) {
  if (!/^[a-z][a-z0-9_]*$/.test(id)) throw Error('Invalid platform identifier');
  let cached;
  Object.defineProperty(platforms, id, {enumerable:true, get() {
    if (cached) return cached;
    const index = require('../chipgo_engine/platforms/index.json');
    if (index.default !== providers.default || JSON.stringify(index.ids) !== JSON.stringify(Object.keys(providers.builtin)))
      throw Error('Invalid built-in platform index');
    const spec = require(`../chipgo_engine/platforms/${id}/platform.json`);
    const lock = require(`../chipgo_engine/platforms/${id}/lock.json`);
    if (spec.profile !== profile || !lock.assetHashes?.[spec.files.liberty] ||
        Object.keys(lock).some(key => Object.hasOwn(spec,key)))
      throw Error('Invalid or duplicate platform profile: ' + id);
    if (typeof spec.capabilities?.nativeLvs !== 'boolean' ||
        !['buffer_isolation','diode'].includes(spec.capabilities.antennaRepairMode))
      throw Error('Invalid platform capabilities: ' + id);
    return cached = {...spec, ...lock, default:id === index.default};
  }});
}
module.exports = platforms;
