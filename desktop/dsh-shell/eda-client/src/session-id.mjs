// The web catalog may expose a bare UUID while older EDA host state stores the
// same session with a `session-` prefix. The prefix is a storage detail, not a
// different conversation.
export function sessionIdentity(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/^session-/, '');
}

export function sameSessionId(left, right) {
  const a = sessionIdentity(left);
  const b = sessionIdentity(right);
  return a !== '' && a === b;
}
