import fs from 'node:fs';

// Preserve finite EDA evidence when another path class has no finite
// value. Keep non-standard numbers explicit so consumers can report N/A.
export function readMetricsJson(file, fallback = null) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    try { return JSON.parse(text); } catch {}
    const relaxed = text.replace(/(^|[,:\[]\s*)(-?Infinity|NaN)(?=\s*[,}\]])/g, '$1"$2"');
    return JSON.parse(relaxed);
  } catch {
    return fallback;
  }
}
