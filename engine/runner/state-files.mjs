import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TOOL_LOG_LIMIT = 512 * 1024;

export function atomicJsonWrite(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        break;
      } catch (error) {
        // Windows readers/antivirus briefly lock destinations; keep the old
        // snapshot intact and retry replacement rather than dropping a request.
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 9) throw error;
        Atomics.wait(
          new Int32Array(new SharedArrayBuffer(4)),
          0,
          0,
          Math.min(25 * (attempt + 1), 100),
        );
      }
    }
  } catch (error) {
    try {
      fs.rmSync(temp, {force: true});
    } catch {}
    throw error;
  }
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function appendLog(file, line) {
  try {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const stat = fs.existsSync(file) ? fs.statSync(file) : null;
    if (stat && stat.size > TOOL_LOG_LIMIT) fs.renameSync(file, file + '.1');
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}
