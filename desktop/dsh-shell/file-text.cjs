function makeFileMatcher({query='',caseSensitive=false,wholeWord=false,regex=false}={}) {
  if (!query) return null;
  const expression=regex?query:query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp(wholeWord?`(?<![\\p{L}\\p{N}_])(?:${expression})(?![\\p{L}\\p{N}_])`:expression,caseSensitive?'gu':'giu');
}

function fileSeverity(text) {
  text=text.replace(/^\s*\[(?:\d{4}-\d{2}-\d{2}[T ]+)?\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z)?\]\s*/, '');
  if (/^\s*(?:\[?(?:fatal|error|critical warning)\b|.*\bslack\s*\(VIOLATED\))/i.test(text)) return 'error';
  if (/^\s*\[?warn(?:ing)?\b/i.test(text)) return 'warning';
  return 'info';
}

module.exports={makeFileMatcher,fileSeverity};
