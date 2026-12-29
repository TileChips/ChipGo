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

function hostPreload(runtime) {
  const root = path.join(runtime, 'node_modules');
  const prefix = pathToFileURL(root + path.sep).href;
  const entries = unpack(fs.readFileSync(path.join(runtime, 'preload.zst')));
  return {
    load(url, context, next) {
      const source = url.startsWith(prefix) && entries.get(url.slice(prefix.length));
      if (!source || !['module', 'commonjs'].includes(context.format) ||
          Object.keys(context.importAttributes || {}).length) return next(url, context);
      return {source, format: context.format, shortCircuit: true};
    },
  };
}

module.exports = {hostPreload, unpack};
