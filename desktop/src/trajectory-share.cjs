// Scrub structured values before Markdown clipping or JSONL serialization.
// This is a sharing aid, not a guarantee that design content is confidential.
const secret = /(?:api[-_]?key|password|passwd|authorization|cookie|token|private[-_]?key|secret|credential|access[-_]?key)(?:[-_]?id)?$/i;
const hidden = '[REDACTED]';

function scrubText(text) {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, hidden)
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\b(?:Bearer|Basic)\s+[^\s"'\\,;]+/gi, hidden)
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w.-]+/gi, hidden)
    .replace(/((?:[\w-]{0,80}(?:api[-_]?key|password|passwd|authorization|cookie|token|private[-_]?key|secret|credential|access[-_]?key)|-H|-u)["']?\s*(?:[:=]\s*|\s+))(?:"[^"]*"|'[^']*'|[^\s,;}&]+)/gi, '$1[REDACTED]')
    .replace(/(["'])(?:[a-z]:[\\/]|\/|\\\\)[^"'\r\n]*\1/gi, '[PATH]')
    .replace(/(^|[\s=:(,<>])(?:[a-z]:[\\/]|\/(?!\/)|\\\\|~\/)[^\r\n"'<>|]*/gim, '$1[PATH]');
}

function scrub(value, key = '') {
  if (secret.test(key) && !/^(?:input|output|total|cached)[_-]?tokens?$/i.test(key)) return hidden;
  if (typeof value === 'string') {
    if (/^\s*[\[{]/.test(value)) {
      try { return JSON.stringify(scrub(JSON.parse(value))); } catch {}
    }
    return scrubText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item,i) => typeof value[i-1] === 'string' && /^(?:--[\w-]+|-[Hu])$/.test(value[i-1])
      && (secret.test(value[i-1]) || /^-[Hu]$/.test(value[i-1])) ? hidden : scrub(item));
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name,item]) => [scrubText(name),scrub(item,name)]));
}

function shareLog(text) {
  return text.split(/\r?\n/).map(line => {
    if (!line.trim()) return '';
    try { return JSON.stringify(scrub(JSON.parse(line))); }
    catch { return JSON.stringify({type:'redacted-invalid-event'}); }
  }).join('\n');
}
module.exports = {shareLog};
