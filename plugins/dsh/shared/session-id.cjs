/** DSH emits both `session-<uuid>` and bare UUIDs for imported/orphan rows. */
const SESSION_ID_PATTERN = /^(?:session-)?[A-Za-z0-9][A-Za-z0-9._-]{7,119}$/;

function sessionIdentity(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/^session-/, '');
}

function sameSessionId(left, right) {
  const a = sessionIdentity(left);
  const b = sessionIdentity(right);
  return a !== '' && a === b;
}

module.exports = {SESSION_ID_PATTERN, sessionIdentity, sameSessionId};
