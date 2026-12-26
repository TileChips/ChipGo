// Use the selected configuration and its ordinary backend defaults directly.
export function implementationIntent(root, design, config, expected) {
  if (expected !== undefined) return {source:'explicit-assertions',expected};
  const entries=['CORE_UTILIZATION','PLACE_DENSITY','CORE_ASPECT_RATIO'].filter(key=>Object.hasOwn(config,key));
  return {source:design?.config?'selected-config':'backend-defaults',
    expected:entries.length ? Object.fromEntries(entries.map(key=>[key,config[key]])) : undefined};
}
