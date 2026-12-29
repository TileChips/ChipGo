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
      ...(Object.hasOwn(record, 'startupSha256') ? ['startupSha256'] : []),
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
  if (Object.hasOwn(record, 'startupSha256')) check(hex(record.startupSha256), 'startup digest');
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
      /^desktop\/src\/(?:(?:agent-host|host(?:-bootstrap)?|profile)\.cjs|runtime\/(?:(?:bindings|trial-gate|runtime-gate|host-preload)\.cjs|manifest-fs\.mjs))$/.test(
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

// Packaging and explicit verification hash the entire inventory. Launch uses
// the same canonical byte format, restricted to the entry points below.
function digestFiles(root, files) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(512 * 1024);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let size = 0;
  for (const name of files) {
    const fd = fs.openSync(path.join(root, name), flags);
    try {
      const stat = fs.fstatSync(fd);
      const expected = stat.size;
      check(stat.isFile() && Number.isSafeInteger(expected) && expected >= 0, name);
      hash.update(JSON.stringify([name, expected, stat.mode & 0o7777]) + '\n');
      let length = 0;
      while (length < expected) {
        const bytes = fs.readSync(fd, buffer, 0, Math.min(expected - length, buffer.length));
        check(bytes > 0, name);
        hash.update(buffer.subarray(0, bytes));
        length += bytes;
      }
      check(fs.readSync(fd, buffer, 0, 1) === 0, name);
      size += expected;
    } finally {
      fs.closeSync(fd);
    }
  }
  return {size, sha256: hash.digest('hex')};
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
    if (approved.startupSha256 !== undefined)
      check(approved.startupSha256 === startupDigest(resources), 'startup digest');
    return approved;
  } catch (error) {
    throw incompatible(error);
  }
}

// Never enumerate Resources on launch. Some entry points are inside ASAR
// depending on the target. The sealed digest binds both presence and content
// of every loose entry. The Node executable is checked separately at spawn.
const startupEntries = [
  'app.asar',
  'host-runtime/runtime.json',
  'dsh-runtime/receipt.json',
  'dsh-runtime/package.json',
  'dsh-runtime/preload.zst',
  'dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js',
  'dsh-runtime/node_modules/@deepseek-ai/dsh/package.json',
  'dsh-runtime/node_modules/@deepseek-ai/cordis/package.json',
  'chipgo-workbench/package.json',
  'chipgo-workbench/lib/client.js',
  'eda-setup/engine-release.json',
  'eda-engine/desktop/eda/orfs-lock.json',
  supervisor,
  'app.asar.unpacked/plugins/dsh/agent/host.mjs',
  'app.asar.unpacked/node_modules/@chipgo/core/package.json',
  'app.asar.unpacked/node_modules/@chipgo/core/src/index.mjs',
  ...[
    'main.cjs', 'preload.bundle.cjs', 'host.cjs', 'host-bootstrap.cjs', 'agent-host.cjs',
    'profile.cjs', 'runtime/bindings.cjs', 'runtime/manifest-fs.mjs',
    'runtime/host-preload.cjs', 'runtime/trial-gate.cjs', 'runtime/runtime-gate.cjs',
  ].map(name => 'app.asar.unpacked/desktop/src/' + name),
].sort();

function startupDigest(resources) {
  const parents = new Set();
  const files = startupEntries.filter(name => {
    let dir = resources;
    for (const part of name.split('/').slice(0, -1)) {
      dir = path.join(dir, part);
      if (parents.has(dir)) continue;
      const stat = fs.lstatSync(dir, {throwIfNoEntry: false});
      if (!stat) return false;
      check(stat.isDirectory(), name);
      parents.add(dir);
    }
    const stat = fs.lstatSync(path.join(resources, name), {throwIfNoEntry: false});
    if (!stat) return false;
    check(stat.isFile() && stat.nlink === 1, name);
    return true;
  });
  return digestFiles(resources, files).sha256;
}

function verifyStartupSet(resources, options) {
  try {
    const approved = approval(resources, options);
    check(approved.startupSha256 === startupDigest(resources), 'startup digest');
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
  startupDigest,
};
