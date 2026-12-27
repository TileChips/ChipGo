import {createHash, timingSafeEqual} from 'node:crypto';

export const sha = (value) => createHash('sha256').update(value).digest('hex');

export function apiError(status, code, message) {
  return Object.assign(Error(message), {status, code});
}
export function sameSecret(actual, expected) {
  const a = Buffer.from(actual || ''),
    b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function bodyOf(req, maxBytes = 256 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''))
    throw apiError(415, 'JSON_REQUIRED', 'Use application/json');
  let bytes = 0,
    chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes)
      throw apiError(413, 'BODY_TOO_LARGE', `Request exceeds ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw apiError(400, 'INVALID_JSON', 'Invalid JSON object');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw apiError(400, 'INVALID_JSON', 'Expected a JSON object');
  return value;
}

export function key(req) {
  const value = req.headers['idempotency-key'];
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(value))
    throw apiError(
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
      'Supply a unique Idempotency-Key; reuse it only for retries of the same request',
    );
  return value;
}
