'use strict';

// Electron normally presents app.asar as a directory. Hash its physical bytes
// just as the Node packaging and verification scripts do.
const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {included} = require('./runtime-files.cjs');
const {version: shellVersion} = require('../../package.json');

const targets = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'];
const names = ['shell', 'runtime', 'host', 'client', 'core', 'engine'];
const protocols = Object.freeze({
  bridgeApi: 1,
  coreApi: 1,
  runSchema: 1,
  sessionRead: 1,
  sessionWrite: 1,
});
const supervisor = 'app.asar.unpacked/engine/runner/supervisor.mjs';
const windowsReadAhead = 16;
const hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const version = (value) =>
  typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[0-9a-zA-Z.-]+)?$/.test(value);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function check(condition, field) {
  if (!condition) throw Error('INCOMPATIBLE ' + field);
}

// The caller authenticates the approval separately. A digest match alone
// must never authorize a new publisher or a different combination.
function matchSet(approved, actual) {
  for (const key of ['id', 'target', 'channel', 'components', 'protocols'])
    check(
      Object.hasOwn(approved, key) &&
        Object.hasOwn(actual, key) &&
        isDeepStrictEqual(approved[key], actual[key]),
      key,
    );
  return approved.id;
}

// An identical payload can be reissued without assigning a new content ID.
// Only the enclosing signed record determines its expiry and release order.
function componentSetId({target, channel, components, protocols}) {
  return sha(
    JSON.stringify({target, channel, components, protocols}, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    ),
  );
}

function keysAre(object, fields) {
  return (
    object &&
    typeof object === 'object' &&
    !Array.isArray(object) &&
    Object.keys(object).length === fields.length &&
    fields.every((key) => Object.hasOwn(object, key))
  );
}

function validateComponentSet(record, {target, channel, now = Date.now()}) {
  check(
    keysAre(record, [
      'schema',
      'id',
      'sequence',
      'target',
      'channel',
      'expiresAt',
      'components',
      'protocols',
    ]) &&
      record.schema === 1 &&
      Number.isSafeInteger(record.sequence) &&
      record.sequence > 0,
    'schema or sequence',
  );
  check(targets.includes(target) && record.target === target, 'target');
  check(['stable', 'preview'].includes(channel) && record.channel === channel, 'channel');
  check(
    typeof record.expiresAt === 'string' &&
      Date.parse(record.expiresAt) > now &&
      new Date(record.expiresAt).toISOString() === record.expiresAt,
    'expiresAt',
  );
  check(isDeepStrictEqual(record.protocols, protocols), 'protocols');
  check(keysAre(record.components, names), 'components');
  for (const name of names) {
    const component = record.components[name];
    const fields = ['version', 'size', 'sha256'];
    if (name === 'runtime')
      fields.push('node', 'cli', 'cordis', 'lockSha256', 'nativeAbi', 'flavor');
    if (name === 'engine')
      fields.push(
        'supervisorSha256',
        'imageId',
        'pdkSha256',
        'toolchainSha256',
      );
    check(
      keysAre(component, fields) &&
        version(component.version) &&
        hex(component.sha256) &&
        Number.isSafeInteger(component.size) &&
        component.size > 0,
      name,
    );
  }
  const {runtime, engine} = record.components;
  check(
    [runtime.node, runtime.cli, runtime.cordis].every(version) &&
      runtime.node.startsWith('24.') &&
      runtime.nativeAbi === 137 &&
      hex(runtime.lockSha256) &&
      ['clean', 'adapted'].includes(runtime.flavor),
    'runtime',
  );
  check(
    [engine.supervisorSha256, engine.pdkSha256, engine.toolchainSha256].every(hex) &&
      typeof engine.imageId === 'string' && /^sha256:[a-f0-9]{64}$/.test(engine.imageId),
    'engine',
  );
  check(record.id === componentSetId(record), 'id');
  return record;
}

// Paths are relative to Resources on every platform. The ASAR container is
// owned by the shell, unpacked files and extra resources each have one owner.
function componentOwner(name, target) {
  check(
    typeof name === 'string' &&
      !/[\\:\0]/.test(name) &&
      !name.split('/').some((part) => !part || part === '.' || part === '..'),
    'path',
  );
  const unpacked = 'app.asar.unpacked/';
  check(included(name.startsWith(unpacked) ? name.slice(unpacked.length) : name), name);
  if (['app.asar', 'default_app.asar', 'app-update.yml'].includes(name)) return 'shell';
  if (target === 'win32-x64' && name === 'elevate.exe') return 'shell';
  if (
    target.startsWith('darwin-') &&
    [
      'icon.icns',
      'LICENSE.electron.txt',
      'LICENSES.chromium.html',
    ].includes(name)
  )
    return 'shell';
  if (name.startsWith('chipgo-workbench/')) return 'client';
  if (/^(?:dsh-runtime|host-runtime|python-runtime)\//.test(name)) return 'runtime';
  if (name === supervisor || name.startsWith('eda-engine/')) return 'engine';
  if (name === 'eda-setup/private-collaborators.txt') return 'shell';
  if (
    /^eda-setup\/(?:Dockerfile|mode\.txt|chipgo-manuals\.json|engine-release\.json|toolchain-(?:linux-x64|windows-x64|macos-(?:arm64|x64))\.json|offline-volumes\/[^/]+)$/.test(
      name,
    )
  )
    return 'engine';
  if (/^(?:example-projects|flow-examples|attachment-parsers)\//.test(name)) return 'host';
  if (name.startsWith(unpacked)) {
    const file = name.slice(unpacked.length);
    if (file.startsWith('node_modules/@chipgo/core/')) return 'core';
    if (
      /^(?:engine|plugins\/dsh|desktop\/(?:builtin-skills|examples)|node_modules)\//.test(file) ||
      /^desktop\/src\/(?:agent-host\.cjs$|host(?:-bootstrap)?\.cjs$|profile\.cjs$|runtime\/(?:bindings|trial-gate|runtime-gate|host-preload)\.cjs$)/.test(
        file,
      )
    )
      return 'host';
    if (file.startsWith('desktop/')) return 'shell';
  }
  throw Error('INCOMPATIBLE unowned file ' + name);
}

function collectEntries(entries, relative, visit, files) {
  for (const entry of entries) {
    const name = relative ? relative + '/' + entry.name : entry.name;
    check(!/[\\:]/.test(entry.name), 'path');
    if (entry.isDirectory()) visit(name);
    else {
      check(entry.isFile(), 'linked or special file ' + name);
      files.push(name);
    }
  }
}

function listFiles(root) {
  check(fs.lstatSync(root).isDirectory(), 'resource root');
  const files = [];
  function visit(relative) {
    const entries = fs.readdirSync(path.join(root, relative), {withFileTypes: true});
    collectEntries(entries, relative, visit, files);
  }
  visit('');
  return files.sort();
}

async function parallel(items, run) {
  let next = 0;
  async function consume() {
    while (next < items.length) await run(items[next++]);
  }
  await Promise.all(Array.from({length: Math.min(windowsReadAhead, items.length)}, consume));
}

// NTFS directory traversal itself is expensive. Keep a bounded number of
// independent reads in flight, then restore the same order as packaging.
async function windowsFiles(root) {
  let dirs = [''];
  const files = [];
  while (dirs.length) {
    const level = dirs;
    dirs = [];
    await parallel(level, async relative => {
      const entries = await fs.promises.readdir(path.join(root, relative), {withFileTypes: true});
      collectEntries(entries, relative, name => dirs.push(name), files);
    });
  }
  return files.sort();
}

// Prefix each stream with an unambiguous name, byte length and mode. Bound
// memory independently of binary size and refuse a link swapped in at open.
const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
function fileDigest(metadata) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(512 * 1024);
  let size = 0;
  return {
    append(name, fd) {
      try {
        const stat = fs.fstatSync(fd, {bigint: true});
        const lengthExpected = Number(stat.size);
        check(stat.isFile() && Number.isSafeInteger(lengthExpected), name);
        const critical = metadata?.add(name, stat);
        hash.update(JSON.stringify([name, lengthExpected, Number(stat.mode) & 0o7777]) + '\n');
        let length = 0;
        while (length < lengthExpected) {
          const bytes = fs.readSync(fd, buffer, 0, Math.min(lengthExpected - length, buffer.length));
          check(bytes > 0, name);
          hash.update(buffer.subarray(0, bytes));
          critical?.update(buffer.subarray(0, bytes));
          length += bytes;
        }
        check(fs.readSync(fd, buffer, 0, 1) === 0, name);
        size += length;
      } finally {
        fs.closeSync(fd);
      }
    },
    finish: () => ({size, sha256: hash.digest('hex')}),
  };
}

function digestFiles(root, files, fileChecked, metadata) {
  const digest = fileDigest(metadata);
  for (const name of files) {
    digest.append(name, fs.openSync(path.join(root, name), readFlags));
    fileChecked?.();
  }
  return digest.finish();
}

// On Windows most cold-start I/O time is spent opening thousands of small
// files. Overlap the opens, but consume the same handles in canonical order.
// Never buffer entire files or trust a previous installation's measurements.
async function digestWithReadAhead(root, files, fileChecked, metadata) {
  const digest = fileDigest(metadata);
  const pending = [];
  let next = 0;
  function enqueue() {
    const file = path.join(root, files[next++]);
    pending.push(new Promise(resolve => {
      fs.open(file, readFlags, (error, fd) => resolve({error, fd}));
    }));
  }
  try {
    while (next < files.length && pending.length < windowsReadAhead) enqueue();
    for (const name of files) {
      const {error, fd} = await pending.shift();
      if (error) throw error;
      digest.append(name, fd);
      if (next < files.length) enqueue();
      fileChecked();
    }
    return digest.finish();
  } finally {
    await Promise.all(pending.map(async opening => {
      const {error, fd} = await opening;
      if (!error) fs.closeSync(fd);
    }));
  }
}

function digestComponent(root) {
  const files = listFiles(root);
  return {...digestFiles(root, files), files};
}

// The Windows helper writes beside its executable after the desktop opens.
// This is runtime output only. Build inventories and component feeds stay strict.
const windowsHelperLog =
  'dsh-runtime/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/win-x64/dsh-cua-windows.log';

function bundleFiles(resources, {target}, installed, inventory = listFiles(resources)) {
  check(targets.includes(target), 'target');
  const files = Object.fromEntries(names.map((name) => [name, []]));
  for (const file of inventory) {
    if (file === 'component-set.json') continue;
    if (installed && target === 'win32-x64' && file === windowsHelperLog) {
      const stat = fs.lstatSync(path.join(resources, file));
      check(stat.isFile() && stat.nlink === 1, file);
      continue;
    }
    files[componentOwner(file, target)].push(file);
  }
  return files;
}

function inspectBundle(resources, {target}, files) {
  const bytes = (name) => fs.readFileSync(path.join(resources, name));
  const read = (name) => JSON.parse(bytes(name));
  const node = read('host-runtime/runtime.json');
  const receipt = read('dsh-runtime/receipt.json');
  const runtime = read('dsh-runtime/package.json');
  check(
    [node, receipt].every((info) => info.platform + '-' + info.arch === target) &&
      receipt.version === runtime.version,
    'runtime identity',
  );
  const workbench = read('chipgo-workbench/package.json');
  check(workbench.chipgo?.bridgeApi === protocols.bridgeApi, 'workbench bridge');
  const engine = read('eda-setup/engine-release.json');
  const lock = read('eda-engine/desktop/eda/orfs-lock.json');
  const catalog = read('eda-setup/chipgo-manuals.json');
  check(engine.imageId === lock.image_id && catalog.toolchain?.image_id === lock.image_id, 'image lock');
  const pdk = files.engine.filter((name) => name.startsWith('eda-engine/desktop/eda/platforms/'));
  check(pdk.length > 0, 'PDK inventory');
  const components = {
    shell: {version: shellVersion},
    runtime: {
      version: runtime.version,
      node: node.version,
      nativeAbi: node.nativeAbi,
      flavor: receipt.flavor,
      cli: read('dsh-runtime/node_modules/@deepseek-ai/dsh/package.json').version,
      cordis: read('dsh-runtime/node_modules/@deepseek-ai/cordis/package.json').version,
      lockSha256: sha(bytes('dsh-runtime/package-lock.json')),
    },
    host: {version: shellVersion},
    client: {version: workbench.version},
    core: {version: read('app.asar.unpacked/node_modules/@chipgo/core/package.json').version},
    engine: {
      version: engine.version,
      imageId: lock.image_id,
      supervisorSha256: sha(bytes(supervisor)),
      pdkSha256: digestFiles(resources, pdk).sha256,
      toolchainSha256: sha(bytes('eda-setup/toolchain-linux-x64.json')),
    },
  };
  return components;
}

function measuredSet({target, channel}, components) {
  const actual = {target, channel, components, protocols};
  return {id: componentSetId(actual), ...actual};
}

function measureBundledSet(resources, options, {installed = false} = {}) {
  const files = bundleFiles(resources, options, installed);
  const components = inspectBundle(resources, options, files);
  for (const name of names) Object.assign(components[name], digestFiles(resources, files[name]));
  return measuredSet(options, components);
}

// This manifest is sealed by the enclosing signed installer. Never use a
// downloaded record or the writable component cache as a bundled approval.
function approval(resources, options) {
  const file = path.join(resources, 'component-set.json');
  check(fs.lstatSync(resources).isDirectory(), 'resources');
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size < 64 * 1024, 'manifest');
  return validateComponentSet(JSON.parse(fs.readFileSync(file, 'utf8')), options);
}

function incompatible(error) {
  if (error.message.startsWith('INCOMPATIBLE')) return error;
  return Error('INCOMPATIBLE packaged components', {cause: error});
}

function verifyBundledSet(resources, options) {
  try {
    const approved = approval(resources, options);
    matchSet(approved, measureBundledSet(resources, options, {installed: true}));
    return approved;
  } catch (error) {
    throw incompatible(error);
  }
}

// Check the shell, launcher and the executable Host preload by content even
// on a warm start. The Node executable is also hashed by packagedNode before
// spawn. The immutable approved set binds the complete bundle, not a version.
function startupFile(name) {
  return name === 'app.asar' || name === 'dsh-runtime/preload.zst' ||
    name === 'host-runtime/runtime.json' || name.startsWith('chipgo-workbench/') ||
    name.startsWith('app.asar.unpacked/desktop/src/') ||
    name.startsWith('dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin');
}

function installation(resources, approved) {
  const hash = createHash('sha256').update(JSON.stringify([path.resolve(resources), approved]));
  let supported = true;
  let precise = false;
  return {
    // During full verification these stats come from the very same handles
    // as the measured bytes. Never seal a second, later snapshot of the tree.
    add(name, stat) {
      check(stat.isFile() && stat.nlink === 1n, name);
      if (stat.ino === 0n || stat.ctimeNs <= 0n) supported = false;
      if (stat.ctimeNs % 1000000n !== 0n) precise = true;
      hash.update(JSON.stringify(name) + ' ' + [
        stat.dev, stat.ino, stat.mode, stat.size, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs,
      ].join(' ') + '\n');
      return startupFile(name) ? hash : null;
    },
    finish: () => supported && precise ? hash.digest('hex') : null,
  };
}

async function unchanged(resources, approved, files, checkpoint) {
  const metadata = installation(resources, approved);
  const critical = fileDigest(metadata);
  const inventory = names.flatMap(name => files[name]);
  const stats = new Map();
  if (approved.target === 'win32-x64') {
    await parallel(inventory, async name => {
      if (!startupFile(name))
        stats.set(name, await fs.promises.lstat(path.join(resources, name), {bigint: true}));
    });
  }
  for (const name of inventory) {
    const file = path.join(resources, name);
    if (startupFile(name)) critical.append(name, fs.openSync(file, readFlags));
    else metadata.add(name, stats.get(name) || fs.lstatSync(file, {bigint: true}));
  }
  return metadata.finish() === checkpoint.fingerprint;
}

// Runs only on the startup worker. Packaging keeps the synchronous API.
async function verifyStartupSet(resources, options, onProgress, {checkpoint, onMeasured} = {}) {
  try {
    const approved = approval(resources, options);
    const inventory = options.target === 'win32-x64' ? await windowsFiles(resources) : listFiles(resources);
    const files = bundleFiles(resources, options, true, inventory);
    const total = names.reduce((count, name) => count + files[name].length, 0);
    let done = 0;
    const checked = () => onProgress(++done, total);
    onProgress(0, total);
    if (checkpoint?.id === approved.id && checkpoint.sequence === approved.sequence && hex(checkpoint.fingerprint) &&
        await unchanged(resources, approved, files, checkpoint)) {
      onProgress(total, total);
      onMeasured?.('metadata');
      return approved;
    }
    const metadata = installation(resources, approved);
    const components = inspectBundle(resources, options, files);
    for (const name of names) {
      const digest = options.target === 'win32-x64'
        ? await digestWithReadAhead(resources, files[name], checked, metadata)
        : digestFiles(resources, files[name], checked, metadata);
      Object.assign(components[name], digest);
    }
    matchSet(approved, measuredSet(options, components));
    onMeasured?.('full', metadata.finish());
    return approved;
  } catch (error) {
    throw incompatible(error);
  }
}

module.exports = {
  matchSet,
  componentSetId,
  validateComponentSet,
  componentOwner,
  digestComponent,
  measureBundledSet,
  verifyBundledSet,
  verifyStartupSet,
  windowsReadAhead,
};
