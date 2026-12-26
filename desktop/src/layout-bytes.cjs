const fs = require('node:fs/promises');
const path = require('node:path');

// Resolve and authorize the evidence path in the caller before reading.
async function readLayoutSlice(target, offset) {
  const directory = path.basename(path.dirname(target));
  const name = path.basename(target);
  const page = /^layout-data-[a-f0-9]{24}$/.test(directory) && /^(?:summary|(?:instances|names|nets)-[0-9]+)\.json(?:\.gz)?$/.test(name);
  const legacy = /^attempt-\d+$/.test(directory) && name === 'layout-view.json.gz';
  if (!Number.isSafeInteger(offset) || offset < 0 || !(page || legacy)) {
    throw Error('Invalid layout page request');
  }
  const handle = await fs.open(target,'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || offset > stat.size) throw Error('Invalid layout page offset');
    const buffer = Buffer.alloc(Math.min(1024 * 1024, stat.size - offset));
    const {bytesRead} = await handle.read(buffer,0,buffer.length,offset);
    if (!bytesRead && offset < stat.size) throw Error('Layout page changed during read');
    return {data:new Uint8Array(buffer.subarray(0,bytesRead)),nextOffset:offset+bytesRead<stat.size ? offset+bytesRead : null};
  } finally { await handle.close(); }
}
module.exports = {readLayoutSlice};
