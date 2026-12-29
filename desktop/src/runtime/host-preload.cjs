// A read-through cache of small, immutable runtime inputs. Node still resolves
// every module, including conditional exports, real paths and plugin overrides.
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {zstdDecompressSync} = require('node:zlib');

function unpack(bytes) {
  const raw = zstdDecompressSync(bytes, {maxOutputLength: 64 * 1024 * 1024});
  const boundary = raw.indexOf(10);
  if (boundary < 0) throw Error('Invalid Host preload header');
  const entries = new Map();
  let offset = boundary + 1;
  for (const [name, size] of JSON.parse(raw.toString('utf8', 0, boundary))) {
    if (typeof name !== 'string' || !/^[\w@./-]+$/.test(name) ||
        name.split('/').some(part => !part || part === '.' || part === '..') ||
        entries.has(name) || !Number.isSafeInteger(size) || size < 0 || offset + size > raw.length)
      throw Error('Invalid Host preload entry');
    entries.set(name, raw.subarray(offset, offset + size));
    offset += size;
  }
  if (offset !== raw.length) throw Error('Unexpected Host preload data');
  return entries;
}

// Only immutable package descriptors from the verified runtime are eligible.
// Uncached paths (particularly user profiles), buffers and options retain
// native semantics. This function is never installed on the global fs object.
const manifests = new Map();
function readFileSync(file, options) {
  if (options === 'utf8' && manifests.has(file)) return manifests.get(file);
  return fs.readFileSync(...arguments);
}

function hostPreload(runtime) {
  const root = path.join(runtime, 'node_modules');
  const prefix = pathToFileURL(root + path.sep).href;
  const entries = unpack(fs.readFileSync(path.join(runtime, 'preload.zst')));
  const scanners = new Set();
  const facade = pathToFileURL(path.join(__dirname, 'manifest-fs.mjs')).href;
  manifests.clear();
  for (const [name, bytes] of entries) {
    if (!name.endsWith('/package.json')) continue;
    manifests.set(path.join(root, name), bytes.toString('utf8'));
    entries.delete(name);
  }
  // Native fs is the fallback for older archives and other Harness builds.
  function metadata(pkg) {
    const source = manifests.get(path.join(root, pkg, 'package.json'));
    if (!source) return;
    try {
      const manifest = JSON.parse(source);
      if (manifest?.name === pkg && manifest.type === 'module') return manifest.version;
    } catch {} // Leave invalid descriptors to the regular Node/DSH loader.
  }
  const version = metadata('@deepseek-ai/dsh');
  for (const pkg of ['@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh-client-modules']) {
    if (version && metadata(pkg) === version) scanners.add(prefix + pkg + '/lib/index.js');
  }
  return {
    resolve(name, context, next) {
      return next(name === 'node:fs' && scanners.has(context.parentURL) ? facade : name, context);
    },
    load(url, context, next) {
      const source = url.startsWith(prefix) && entries.get(url.slice(prefix.length));
      if (!source || !['module', 'commonjs'].includes(context.format) ||
          Object.keys(context.importAttributes || {}).length) return next(url, context);
      return {source, format: context.format, shortCircuit: true};
    },
  };
}

module.exports = {hostPreload, unpack, readFileSync};
