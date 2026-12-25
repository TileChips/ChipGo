// Frozen benchmark snapshots use the original filenames. Never rename a
// signed input or replace it with synthesized metadata during admission.
export function projectMetadataName(kind, has) {
  const current = `chipgo-${kind}.json`;
  const legacy = `chipmind-${kind}.json`;
  return has(current) || !has(legacy) ? current : legacy;
}
