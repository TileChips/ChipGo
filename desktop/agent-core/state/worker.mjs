import {parentPort, workerData} from 'node:worker_threads';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const {dir, scope} = workerData;
fs.mkdirSync(dir, {recursive: true, mode: 0o700});
const file = path.join(dir, 'state.sqlite'),
  journal = path.join(dir, 'events.jsonl');
const checksum = (str) => createHash('sha256').update(str).digest('hex');
let db;
try {
  db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000');
  if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw Error('corrupt');
} catch (e) {
  if (![11, 26].includes(e.errcode) && e.message !== 'corrupt') throw e;
  db?.close();
  if (!fs.existsSync(journal)) throw e;
  fs.renameSync(file, file + '.damaged-' + Date.now());
  db = new DatabaseSync(file);
}
db.exec(`PRAGMA synchronous=FULL;
CREATE TABLE IF NOT EXISTS designs (id INTEGER PRIMARY KEY, scope TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, digest TEXT NOT NULL, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS records (kind TEXT, key TEXT, body TEXT NOT NULL, at INTEGER, PRIMARY KEY(kind,key));
CREATE INDEX IF NOT EXISTS timeline ON records(kind,at);
PRAGMA user_version=1;`);
db.prepare('INSERT OR IGNORE INTO designs VALUES (1,?)').run(JSON.stringify(scope));
if (db.prepare('SELECT scope FROM designs').get().scope !== JSON.stringify(scope))
  throw Error('Wrong task version');
const get = db.prepare('SELECT body FROM records WHERE kind=? AND key=?');
const read = (k, key) => JSON.parse(get.get(k, key)?.body ?? 'null');
const put = db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)');
const last = () => db.prepare('SELECT coalesce(max(seq),0) AS n FROM events').get().n;
function apply(seq, digest, payload) {
  const data = JSON.parse(payload);
  if (JSON.stringify(data.scope) !== JSON.stringify(scope) || checksum(payload) !== digest)
    throw Error('Invalid recovery journal');
  db.prepare('INSERT INTO events VALUES (?,?,?)').run(seq, digest, payload);
  for (const {kind, key, body, at} of data.events) {
    if (['snapshot', 'conclusion', 'hypothesis'].includes(kind) && read(kind, key)) continue;
    put.run(kind, key, JSON.stringify(body), at);
  }
}
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
// Fsync the redo log before exposing dispatch rights. Interrupted commands stay reserved.
transaction(() => {
  const bytes = fs.existsSync(journal) ? fs.readFileSync(journal) : Buffer.alloc(0);
  const end = bytes.lastIndexOf(10) + 1;
  const contents = bytes.subarray(0, end).toString('utf8');
  let seq = 0;
  for (const line of contents.split('\n')) {
    if (!line) continue;
    const r = JSON.parse(line);
    if (r.seq !== ++seq || checksum(r.payload) !== r.digest) throw Error('Broken journal sequence');
    if (seq > last()) apply(seq, r.digest, r.payload);
    else if (db.prepare('SELECT digest FROM events WHERE seq=?').get(seq)?.digest !== r.digest)
      throw Error('Journal conflicts with committed events');
  }
  if (seq !== last()) throw Error('Incomplete design-state journal');
  if (end < bytes.length) {
    // A torn, uncommitted final write cannot have authorized dispatch.
    fs.writeFileSync(journal + '.partial-' + Date.now(), bytes.subarray(end), {
      mode: 0o600,
      flush: true,
    });
    fs.truncateSync(journal, end);
  }
});
const rows = db.prepare(
  'SELECT key,body,at FROM records WHERE kind=? ORDER BY at DESC,rowid DESC LIMIT ?',
);
function list(kind, max = 500) {
  return rows.all(kind, max).map((r) => ({...JSON.parse(r.body), id: r.key, at: r.at}));
}
function commit(events, g) {
  return transaction(() => {
    if (g.sequence != null && g.sequence !== last()) throw Error('Stale sequence');
    for (const [key, expected] of g.evaluations ?? [])
      if ((read('evaluationHead', key)?.version ?? null) !== expected)
        throw Error('Stale evaluation');
    if (
      g.unique &&
      (list('stop', 1)[0]?.reason ||
        (read('pointer', 'completed')?.value &&
          read('pointer', 'completed').value === read('pointer', 'revision')?.value))
    )
      throw Error('Experiment stopped');
    for (const [name, expected] of Object.entries(g)) {
      if (
        ['active', 'revision', 'baselineRevision'].includes(name) &&
        (read('pointer', name)?.value ?? null) !== expected
      )
        throw Error('Stale ' + name);
    }
    if (g.unique && read('outbox', g.unique)) throw Error('Duplicate experiment');
    if (g.reserve) {
      const all = list('reservation', -1);
      const pending = all.filter((r) => !r.closed);
      for (const [name, limit] of Object.entries(g.limits)) {
        if (
          !Number.isFinite(limit) ||
          limit < 0 ||
          !Number.isFinite(g.reserve[name] ?? 0) ||
          (g.reserve[name] ?? 0) < 0 ||
          pending.reduce((n, r) => n + (r[name] ?? 0), g.reserve[name] ?? 0) > limit
        )
          throw Error('BUDGET_EXHAUSTED: ' + name);
      }
    }
    const seq = last() + 1,
      payload = JSON.stringify({scope, events}),
      digest = checksum(payload);
    apply(seq, digest, payload);
    fs.appendFileSync(journal, JSON.stringify({seq, digest, payload}) + '\n', {
      flush: true,
      mode: 0o600,
    });
    return seq;
  });
}
function view() {
  const out = {
    scope,
    sequence: last(),
    pointers: Object.fromEntries(list('pointer').map((r) => [r.id, r.value])),
  };
  for (const k of [
    'snapshot',
    'hypothesis',
    'experiment',
    'conclusion',
    'evaluationHead',
    'feedback',
    'decision',
    'stop',
    'outbox',
    'reservation',
  ])
    out[k] = list(k, -1);
  out.timeline = db
    .prepare('SELECT seq,payload FROM events ORDER BY seq DESC LIMIT 500')
    .all()
    .flatMap(({seq, payload}) =>
      JSON.parse(payload).events.map(({kind, key, body, at}) => ({
        seq,
        at,
        kind,
        key,
        status:
          body.status ??
          body.decision ??
          body.reason ??
          body.kind ??
          body.tool ??
          body.phase ??
          null,
        snapshot: body.snapshot ?? body.after,
        operationId: body.operationId,
      })),
    );
  out.evaluationHistory = out.conclusion;
  const current = new Map(out.evaluationHead.map((r) => [r.id, r.version]));
  out.conclusion = out.conclusion.filter(
    (r) => !current.has(r.experiment) || current.get(r.experiment) === r.id,
  );
  if (!out.stop[0]?.reason) out.stop = [];
  return out;
}
parentPort.on('message', ({key, action, events, guard}) => {
  try {
    parentPort.postMessage({key, value: action === 'view' ? view() : commit(events, guard)});
  } catch (e) {
    parentPort.postMessage({key, error: e.message});
  }
});
