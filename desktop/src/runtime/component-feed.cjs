'use strict';

// Offline only. The supervising shell supplies its own trusted paths, policy and
// public key. No URI, archive, redirect or key from a catalog is ever consumed.
const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {componentOwner, digestComponent, validateComponentSet} = require('./compatibility.cjs');

// The bundled DSH dependency tree alone has over 130,000 files.
const MAX_CATALOG = 48 * 1024 ** 2;
const MAX_COMPONENT = 4 * 1024 ** 3;
const MAX_FILES = 250_000;
const HEX = /^[a-f0-9]{64}$/;

function changedComponents(current, next) {
  return Object.keys(next)
    .filter((id) => current[id]?.sha256 !== next[id].sha256)
    .sort();
}

function check(condition, reason) {
  if (!condition) throw Error('COMPONENT_FEED ' + reason);
}

function checkInventory(record, files) {
  check(
    files && isDeepStrictEqual(Object.keys(files).sort(), Object.keys(record.components).sort()),
    'inventory',
  );
  const names = new Set();
  for (const [id, entries] of Object.entries(files)) {
    check(record.components[id].size <= MAX_COMPONENT, 'payload limit');
    check(
      Array.isArray(entries) && entries.length && entries.length + names.size <= MAX_FILES,
      'file count',
    );
    for (const [index, name] of entries.entries()) {
      check(
        typeof name === 'string' && name.length <= 1024 && (!index || name > entries[index - 1]),
        'file list',
      );
      const parts = name.split('/');
      check(
        parts.length <= 64 &&
          parts.every(
            (part) =>
              part &&
              !/[. ]$|[\x00-\x1f\\:*?"<>|]/.test(part) &&
              !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part),
          ),
        'unsafe file',
      );
      const key = name.normalize('NFC').toLowerCase();
      check(!names.has(key) && componentOwner(name, record.target) === id, 'file ownership');
      names.add(key);
    }
  }
}

// Sign exactly {purpose,record,files}. A release/setup signature has a different
// purpose and there is deliberately no default component trust root.
function componentKey(key) {
  check(
    key instanceof crypto.KeyObject && key.type === 'public' && key.asymmetricKeyType === 'ed25519',
    'component key',
  );
  const {installerPublicKey} = require('../update-integrity.cjs');
  const {readSetupPublicKey, readStableSetupPublicKey} = require('../setup/toolchain-manifest.cjs');
  const otherRoots = [
    installerPublicKey('0.1.0', 'public'),
    installerPublicKey('0.1.0', 'private'),
    readSetupPublicKey('1.0.0'),
    readSetupPublicKey('1.0.0-preview'),
    readStableSetupPublicKey(),
  ];
  check(
    !otherRoots.some((pem) => key.equals(crypto.createPublicKey(pem))),
    'cannot reuse installer key',
  );
}

function authenticatedCatalog(envelope, policy) {
  const {componentPublicKey: key, minSequence = 0, revoked = []} = policy;
  componentKey(key);
  const {signature, ...body} = envelope;
  check(body.purpose === 'chipgo.component-set.v1' && Object.keys(body).length === 3, 'purpose');
  const bytes = Buffer.from(JSON.stringify(body));
  check(
    bytes.length + 128 <= MAX_CATALOG &&
      typeof signature === 'string' &&
      /^[A-Za-z0-9+/]{86}==$/.test(signature) &&
      crypto.verify(null, bytes, key, Buffer.from(signature, 'base64')),
    'catalog signature',
  );
  const payload = JSON.parse(bytes);
  const {record, files} = payload;
  validateComponentSet(record, policy);
  check(Object.keys(record).length === 8, 'unexpected set fields');
  check(
    Number.isSafeInteger(minSequence) && minSequence >= 0 && record.sequence > minSequence,
    'sequence',
  );
  check(Array.isArray(revoked) && !revoked.includes(record.id), 'revoked');
  checkInventory(record, files);
  return {...payload, signature};
}

function verifyComponentCatalog(envelope, policy) {
  return authenticatedCatalog(envelope, policy).record;
}

function directory(dir, create = false) {
  check(path.isAbsolute(dir) && !/^[/\\]{2}/.test(dir), 'local directory required');
  if (create && !fs.lstatSync(dir, {throwIfNoEntry: false})) {
    fs.mkdirSync(dir, {mode: 0o700});
    syncDirectory(path.dirname(dir));
  }
  check(fs.lstatSync(dir).isDirectory() && fs.realpathSync(dir) === dir, 'linked directory');
  return dir;
}

function regular(file) {
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o7000), 'unsafe file');
  return stat;
}

function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Copy only bounded regular files into a private, initially empty directory.
// No archive extraction or recursive copy of untrusted names.
function copyFile(file, target, stat, buffer) {
  const input = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(input);
    check(
      opened.isFile() && opened.ino === stat.ino && opened.dev === stat.dev && opened.nlink === 1,
      'changed source',
    );
    const output = fs.openSync(target, 'wx', 0o600);
    try {
      for (let left = stat.size; left > 0; ) {
        const bytes = fs.readSync(input, buffer, 0, Math.min(left, buffer.length));
        check(bytes > 0, 'short read');
        fs.writeFileSync(output, buffer.subarray(0, bytes));
        left -= bytes;
      }
      check(fs.readSync(input, buffer, 0, 1) === 0, 'oversized source');
      fs.fchmodSync(output, stat.mode & 0o777);
      fs.fsyncSync(output);
    } finally {
      fs.closeSync(output);
    }
  } finally {
    fs.closeSync(input);
  }
}

function inspectPayload(dir, component, files, copyTo) {
  const expected = new Set(files);
  const prefixes = new Set();
  for (const name of files) {
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1))
      prefixes.add(name.slice(0, i));
  }
  const buffer = copyTo && Buffer.allocUnsafe(128 * 1024);
  let remaining = component.size;
  function visit(folder, prefix) {
    const stream = fs.opendirSync(folder);
    try {
      for (let item; (item = stream.readSync()); ) {
        const name = prefix + item.name;
        const file = path.join(folder, item.name);
        if (item.isDirectory()) {
          check(prefixes.has(name) && fs.lstatSync(file).isDirectory(), 'unlisted directory');
          if (copyTo) fs.mkdirSync(path.join(copyTo, name), {mode: 0o700});
          visit(file, name + '/');
        } else {
          const stat = regular(file);
          check(expected.delete(name) && stat.size <= remaining, 'file list or size');
          remaining -= stat.size;
          if (copyTo) copyFile(file, path.join(copyTo, name), stat, buffer);
        }
      }
    } finally {
      stream.closeSync();
    }
    if (copyTo) syncDirectory(path.join(copyTo, prefix));
  }
  visit(directory(dir), '');
  check(!remaining && !expected.size, 'incomplete payload');
}

function verifyPayload(dir, component, files, target) {
  inspectPayload(dir, component, files);
  const actual = digestComponent(dir, {target});
  check(
    actual.sha256 === component.sha256 &&
      actual.size === component.size &&
      isDeepStrictEqual(actual.files, files),
    'payload digest',
  );
}

function readCatalog(sets, id) {
  check(typeof id === 'string' && HEX.test(id), 'set id');
  const file = path.join(directory(path.join(sets, id)), 'catalog.json');
  const stat = regular(file);
  check(stat.size <= MAX_CATALOG, 'catalog limit');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    check(
      opened.isFile() &&
        opened.ino === stat.ino &&
        opened.dev === stat.dev &&
        opened.nlink === 1 &&
        opened.size === stat.size,
      'changed catalog',
    );
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < bytes.length; ) {
      const length = fs.readSync(fd, bytes, offset, bytes.length - offset);
      check(length > 0, 'truncated catalog');
      offset += length;
    }
    check(fs.readSync(fd, Buffer.alloc(1), 0, 1) === 0, 'catalog grew');
    return JSON.parse(bytes);
  } finally {
    fs.closeSync(fd);
  }
}

function verifyStagedSet({root, id, ...policy}) {
  const sets = directory(path.join(directory(root), 'sets'));
  const cache = directory(path.join(root, 'components'));
  const envelope = readCatalog(sets, id);
  const record = verifyComponentCatalog(envelope, policy);
  check(record.id === id, 'set id mismatch');
  for (const [name, component] of Object.entries(record.components)) {
    verifyPayload(
      path.join(cache, component.sha256),
      component,
      envelope.files[name],
      record.target,
    );
  }
  return record;
}

// A previous Supervisor may still have these paths open. Preserve every
// referenced directory, even if it has become corrupt or the record expired.
function referenced(sets, current, digest) {
  const uses = (record) => Object.values(record.components).some((c) => c.sha256 === digest);
  return (
    uses(current) ||
    fs.readdirSync(sets).some((id) => {
      // An installed.json receipt describes the packaged resources, not the cache.
      const dir = directory(path.join(sets, id));
      if (!fs.lstatSync(path.join(dir, 'catalog.json'), {throwIfNoEntry: false})) return false;
      return uses(readCatalog(sets, id).record);
    })
  );
}

function publish(destination, fill, orphan) {
  const parent = path.dirname(destination);
  const temp = fs.mkdtempSync(path.join(parent, '.stage-'));
  try {
    fill(temp);
    syncDirectory(temp);
    if (orphan) {
      const stat = fs.lstatSync(destination);
      check(stat.ino === orphan.ino && stat.dev === orphan.dev, 'cache changed');
      fs.renameSync(destination, path.join(parent, '.damaged-' + crypto.randomUUID()));
    }
    check(!fs.lstatSync(destination, {throwIfNoEntry: false}), 'already published');
    fs.renameSync(temp, destination);
    syncDirectory(parent);
  } finally {
    fs.rmSync(temp, {recursive: true, force: true});
  }
}

// current is the independently verified installed combination. Publishing its
// successor does not write activation.json or load code from the cache.
function stageComponentSet({root, sourceRoot, current, envelope: input, ...policy}) {
  validateComponentSet(current, policy);
  const envelope = authenticatedCatalog(input, policy);
  const {record} = envelope;
  const changes = changedComponents(current.components, record.components);
  check(record.sequence > current.sequence && record.id !== current.id, 'sequence');
  for (const id of ['shell', 'runtime']) {
    check(
      isDeepStrictEqual(current.components[id], record.components[id]),
      'requires full installer',
    );
  }
  for (const id of changes) {
    check(
      !envelope.files[id].some((name) => /\.(exe|dll|node|dylib|msi|so(?:\.\d+)*)$/i.test(name)),
      'requires full installer',
    );
  }
  directory(sourceRoot);
  const sets = directory(path.join(directory(root), 'sets'), true);
  const cache = directory(path.join(root, 'components'), true);
  const set = path.join(sets, record.id);
  const existing = fs.lstatSync(set, {throwIfNoEntry: false});
  if (existing)
    check(isDeepStrictEqual(readCatalog(sets, record.id), envelope), 'conflicting catalog');

  for (const [id, component] of Object.entries(record.components)) {
    const files = envelope.files[id];
    const destination = path.join(cache, component.sha256);
    const prior = fs.lstatSync(destination, {throwIfNoEntry: false});
    if (prior) {
      directory(destination);
      try {
        verifyPayload(destination, component, files, record.target);
        continue;
      } catch (error) {
        if (referenced(sets, current, component.sha256)) throw error;
      }
    }
    publish(
      destination,
      (temp) => {
        inspectPayload(path.join(sourceRoot, component.sha256), component, files, temp);
        verifyPayload(temp, component, files, record.target);
      },
      prior,
    );
  }

  if (!existing)
    publish(set, (temp) => {
      fs.writeFileSync(path.join(temp, 'catalog.json'), JSON.stringify(envelope), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
    });
  return verifyStagedSet({...policy, root, id: record.id});
}

module.exports = {changedComponents, verifyComponentCatalog, stageComponentSet, verifyStagedSet};
