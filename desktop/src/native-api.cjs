// Parent-process native bridge. Only named desktop actions are admitted; no
// renderer, HTTP client, or child can request an arbitrary IPC channel.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const METHODS = new Set(require('../../plugins/dsh/agent/src/desktop-contract.cjs').methods);

function createNativeApi({directory, handlers}) {
  const pending = new Set();
  const recovering = new Set();
  let tail = Promise.resolve();
  async function save(id, record) {
    fs.mkdirSync(directory, {recursive: true, mode: 0o700});
    const file = path.join(directory, id + '.json');
    const temporary = file + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({id, ...record}), {mode: 0o600});
    try {
      for (let retry = 0; ; retry++) {
        try { fs.renameSync(temporary, file); break; }
        catch (error) {
          // A Windows poll or scanner may hold the file for several seconds.
          // Yield to Electron while retrying only the atomic replacement.
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || retry >= 32) throw error;
          await delay(Math.min(25 * (retry + 1), 250));
        }
      }
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  if (fs.existsSync(directory))
    for (const file of fs.readdirSync(directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
      try {
        const record = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
        if (file === record.id + '.json' && ['queued', 'running'].includes(record.status)) {
          // A queued job from a previous process must never be dispatched during recovery.
          recovering.add(record.id);
          save(record.id, {
            status: 'interrupted',
            error: {
              code: 'APP_RESTARTED',
              message: 'Application restarted; inspect state before repeating this action',
            },
          }).then(() => recovering.delete(record.id), () => {});
        }
      } catch {}
    }
  return async (message) => {
    const {id, method, arguments: args} = message;
    if (!/^[a-f0-9-]{36}$/.test(id || '') || !METHODS.has(method)) return;
    if (pending.has(id) || recovering.has(id)) return;
    try {
      if (
        JSON.parse(fs.readFileSync(path.join(directory, id + '.json'), 'utf8')).status !== 'queued'
      )
        return;
    } catch {}
    if (pending.size >= 16) {
      pending.add(id);
      try {
        await save(id, {
          status: 'failed',
          error: {code: 'NATIVE_BUSY', message: 'Too many native actions'},
        });
      } finally {
        pending.delete(id);
      }
      return;
    }
    pending.add(id);
    const previous = tail;
    let release;
    tail = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await save(id, {status: 'running', method});
      const handler = handlers.get('eda-desktop:' + method);
      if (!handler) throw Error('Desktop method is not registered');
      require('../../plugins/dsh/agent/src/desktop-contract.cjs').validate(method,args);
      const result = await handler({api: true}, args);
      await save(id, {status: result?.ok === false ? 'failed' : 'succeeded', result});
    } catch (error) {
      await save(id, {
        status: 'failed',
        error: {code: error.code || 'NATIVE_ERROR', message: error.message},
      });
    } finally {
      pending.delete(id);
      release();
    }
  };
}
module.exports = {createNativeApi};
