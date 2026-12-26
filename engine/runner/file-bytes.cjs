const fs = require('node:fs');

// Return null for an oversized file without allocating or reading its contents.
function readFileWithin(file, maxBytes) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw Error('Select a regular file');
    if (stat.size > maxBytes) return null;
    const bytes = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (fs.fstatSync(fd).size !== offset) throw Error('File changed, retry');
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {readFileWithin};
