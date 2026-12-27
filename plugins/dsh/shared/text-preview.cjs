const fs = require('node:fs');

// Caller first confines the canonical path to the EDA runtime. Never load an
// entire netlist/DEF just to show its header; both bytes and rendered lines stop.
function readTextPreview(target) {
  const maxBytes = 256 * 1024, maxLines = 2000;
  const descriptor = fs.openSync(target, 'r');
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw Error('Expected a regular text file');
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes));
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = fs.readSync(descriptor, buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!count) break;
      bytesRead += count;
    }
    const raw = buffer.subarray(0, bytesRead);
    if (raw.includes(0)) throw Object.assign(Error('Binary file has no text preview'), {code:'binary-preview'});
    const byteTruncated = bytesRead < stat.size;
    // Streaming decode omits a trailing partial UTF-8 code point at the cap.
    const text = new TextDecoder('utf-8').decode(raw, {stream:byteTruncated});
    const lines = text.split(/\r?\n/);
    const truncated = byteTruncated || lines.length > maxLines;
    return {text:lines.slice(0, maxLines).join('\n'), eof:!truncated, truncated, bytesRead};
  } finally { fs.closeSync(descriptor); }
}
module.exports = {readTextPreview};
