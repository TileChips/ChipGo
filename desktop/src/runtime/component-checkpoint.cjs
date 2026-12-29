'use strict';

// Only the main process has access to the OS credential service. The worker
// receives the authenticated fingerprint, never key material or arbitrary paths.
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHmac, randomBytes, randomUUID, timingSafeEqual} = require('node:crypto');
const purpose = 'chipgo.startup.v1';
const lifetime = 7 * 24 * 60 * 60 * 1000;
const maxBytes = 8192;
const digest = /^[0-9a-f]{64}$/;

function authenticate(key, userData, {issued, id, sequence, fingerprint}) {
  return createHmac('sha256', key)
    .update(JSON.stringify([purpose, userData, issued, id, sequence, fingerprint]))
    .digest();
}

// A locked or absent keyring must never hold startup open. Do not persist a
// plaintext key or downgrade to Chromium's basic Linux password store.
async function protectedOperation(storage, run) {
  if (!storage) return null;
  let timer;
  try {
    if (process.platform === 'linux' &&
        !['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(storage.getSelectedStorageBackend()))
      return null;
    const operation = async () => await storage.isAsyncEncryptionAvailable() ? run() : null;
    return await Promise.race([
      operation(),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 350); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function fileName(userData) {
  return path.join(userData, 'component-checkpoint.json');
}

async function regularFile(file) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes))
    throw Error('UNSAFE_CHECKPOINT');
  return stat;
}

async function readCheckpoint(userData, storage) {
  if (!storage) return null;
  try {
    const file = fileName(userData);
    if (!await regularFile(file)) return null;
    const s = JSON.parse(await fs.readFile(file, 'utf8'));
    const age = Date.now() - s.issued;
    if (!Number.isSafeInteger(s.issued) || age < 0 || age > lifetime ||
        !Number.isSafeInteger(s.sequence) || !digest.test(s.id) || !digest.test(s.fingerprint) ||
        !digest.test(s.mac) || typeof s.sealed !== 'string') return null;
    const key = await protectedOperation(storage,
      () => storage.decryptStringAsync(Buffer.from(s.sealed, 'base64')));
    if (!key || key.shouldReEncrypt || !digest.test(key.result)) return null;
    const mac = authenticate(Buffer.from(key.result, 'hex'), userData, s);
    if (!timingSafeEqual(mac, Buffer.from(s.mac, 'hex'))) return null;
    return {id: s.id, sequence: s.sequence, fingerprint: s.fingerprint};
  } catch {
    return null;
  }
}

async function saveCheckpoint(userData, storage, measurement) {
  if (!storage || !measurement) return;
  const file = fileName(userData);
  const temp = file + '.' + randomUUID();
  try {
    await regularFile(file);
    const key = randomBytes(32);
    const sealed = await protectedOperation(storage, () => storage.encryptStringAsync(key.toString('hex')));
    if (!sealed?.length) return;
    const record = {...measurement, issued: Date.now(), sealed: sealed.toString('base64')};
    record.mac = authenticate(key, userData, record).toString('hex');
    const bytes = Buffer.from(JSON.stringify(record));
    if (bytes.length > maxBytes) return;
    await fs.writeFile(temp, bytes, {flag: 'wx', mode: 0o600, flush: true});
    await fs.rename(temp, file);
  } catch {
    // An interrupted or read-only profile remains usable via full verification.
    await fs.unlink(temp).catch(() => {});
  }
}

module.exports = {readCheckpoint, saveCheckpoint};
