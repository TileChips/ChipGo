// Compare recorded conditions only. Unknown evidence never proves comparability.
export const RUN_ANALYSIS_KEYS = ['requirementHash','image','pdk','pdkRevision','library','period','corners'];
export const POWER_ANALYSIS_KEYS = ['activity','powerMethod','powerCorner','coverage'];
export function analysisComparison(a, b, required = RUN_ANALYSIS_KEYS) {
  const missing = [], differences = [];
  const keys = [...new Set([...required, ...[...RUN_ANALYSIS_KEYS,'clock'].filter(key => a?.[key] !== undefined || b?.[key] !== undefined)])];
  const known = value => Array.isArray(value) ? value.length > 0 : typeof value === 'number' ? Number.isFinite(value) && value > 0 : typeof value === 'string' && value.trim() !== '';
  const normalized = value => Array.isArray(value) ? JSON.stringify([...value].sort()) : value;
  for (const key of keys) {
    if (!known(a?.[key]) || !known(b?.[key])) missing.push(key);
    else if (normalized(a[key]) !== normalized(b[key])) differences.push({key, baseline:a[key], candidate:b[key]});
  }
  return {basis:differences.length ? 'different' : missing.length ? 'unknown' : 'matched', missing, differences};
}
export const powerComparable = (a,b) => POWER_ANALYSIS_KEYS.every(key => a?.[key] && a[key] === b?.[key]);
