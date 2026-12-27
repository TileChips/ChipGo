/** DSH emits both `session-<uuid>` and bare UUIDs for imported/orphan rows. */
const SESSION_ID_PATTERN = /^(?:session-)?[A-Za-z0-9][A-Za-z0-9._-]{7,119}$/;

function sessionIdentity(value) {
  return String(value || '').replace(/^session-/i, '').toLowerCase();
}

module.exports = {SESSION_ID_PATTERN, sessionIdentity};
