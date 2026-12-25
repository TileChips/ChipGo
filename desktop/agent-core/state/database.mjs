import {Worker} from 'node:worker_threads';
import {randomUUID, createHash} from 'node:crypto';
import {canonical} from '../../harness/task.mjs';

export const hash = (value) => createHash('sha256').update(canonical(value)).digest('hex');
const id = (kind) => kind + '-' + randomUUID();
export const event = (kind, body, key = id(kind)) => ({kind, body, key, at: Date.now()});

/** A worker owns the SQLite connection. No SQL crosses the Host boundary. */
export class Database {
  constructor(dir, scope) {
    this.pending = new Map();
    this.worker = new Worker(new URL('./worker.mjs', import.meta.url), {
      workerData: {dir, scope},
      execArgv: [],
    });
    this.worker.on('message', ({key, value, error}) => {
      const request = this.pending.get(key);
      this.pending.delete(key);
      if (!this.pending.size) this.worker.unref();
      if (error) request.reject(Error(error));
      else request.resolve(value);
    });
    const fail = (err) => {
      this.failed = err;
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
    this.worker.on('error', fail);
    this.worker.on('exit', () => fail(Error('Design state closed')));
    this.worker.unref();
  }
  call(action, args = {}) {
    if (this.failed) return Promise.reject(this.failed);
    const key = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(key, {resolve, reject});
      this.worker.ref();
      this.worker.postMessage({key, action, ...args});
    });
  }
  commit(events, guard = {}) {
    return this.call('commit', {events, guard});
  }
  view() {
    return this.call('view');
  }
  close() {
    return this.worker.terminate();
  }
}
