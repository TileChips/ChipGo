'use strict';
const {EDA_RUNTIME_RELATIVE} = require('../../../engine/runner/runtime-paths.cjs');

const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');

// This is a closed list of instance-relative locations. The source checkout,
// engine binaries, API connection and the user's other DSH homes are out of scope.
const runtime = `eda-environment/workspace/${EDA_RUNTIME_RELATIVE}`;
const DEFAULT_PATHS = Object.freeze([
  'settings.json',
  'dsh-home/sessions',
  'dsh-home/storages',
  'dsh-home/profiles',
  'dsh-home/cordis.patch.yml',
  'dsh-home/chipgo-update-drafts.json',
  'dsh-home/eda-agent-api/operations',
  'dsh-home/eda-agent-api/deleted-sessions',
  'dsh-home/eda-agent-api/workspace-deletions',
  runtime + '/dsh',
  runtime + '/dsh-client-state.json',
]);

function checkPaths(paths) {
  if (
    !Array.isArray(paths) ||
    !paths.length ||
    new Set(paths).size !== paths.length ||
    paths.some((name) => !DEFAULT_PATHS.includes(name))
  )
    throw Error('UNSAFE_SNAPSHOT_PATH');
}

function excluded(relative, name) {
  if (/\.(?:lock|pid)$/i.test(name)) return true;
  if (relative.startsWith('dsh-home/profiles/'))
    return /^(?:node_modules|plugin-link-backups)$/i.test(name);
  const sessions = runtime + '/dsh/';
  if (relative.startsWith(sessions)) {
    // Never roll back evidence, project inputs or working copies. Core state
    // lives separately in <session>/task/design-state.
    const subpath = relative.slice(sessions.length);
    if (!subpath.includes('/')) return /^(runs|trace|admissions|tool\.log)$/i.test(name);
    if (/^[^/]+\/task$/i.test(subpath)) return /^(versions|work-v\d+)$/i.test(name);
  }
  return false;
}

function inspect(file) {
  const stat = fs.lstatSync(file, {throwIfNoEntry: false});
  if (stat && !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1)))
    throw Error('UNSAFE_ACTIVATION_PATH');
  return stat;
}

// Windows does not provide directory fsync through node:fs. There, rely on
// same-volume replacement and flushed file contents, plus the redo journal.
function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(
    dir,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
  );
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function directory(root, relative, create) {
  let current = root;
  for (const part of relative.split('/')) {
    if (part === '.') continue;
    const parent = current;
    current = path.join(current, part);
    const stat = inspect(current);
    if (stat && !stat.isDirectory()) throw Error('UNSAFE_ACTIVATION_PATH');
    if (!stat) {
      if (!create) return null;
      fs.mkdirSync(current, {mode: 0o700});
      syncDirectory(parent);
    }
  }
  return current;
}

function hashFile(file, remaining = Infinity) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buf = Buffer.allocUnsafe(128 * 1024);
    while (remaining > 0) {
      const size = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining));
      if (!size) break;
      hash.update(buf.subarray(0, size));
      remaining -= size;
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

// Use the same traversal for capturing, checking, archiving and restoring.
// Missing files and empty directories are part of the identity as well.
function scan(root, paths, archive) {
  checkPaths(paths);
  const entries = new Map();
  function visit(relative) {
    if (archive && relative === taskHistory) {
      if (inspect(path.join(root, relative))) throw Error('SNAPSHOT_CHANGED');
      for (const {name, data} of archive
        .prepare('SELECT name, data FROM files ORDER BY rowid')
        .iterate()) {
        if (typeof name !== 'string' || !inHistory(name) || entries.has(name) ||
            name.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part)))
          throw Error('SNAPSHOT_CHANGED');
        entries.set(name, data === null ? null : createHash('sha256').update(data).digest('hex'));
      }
      return;
    }
    const target = path.join(root, relative);
    const stat = inspect(target);
    if (!stat) return;
    if (stat.isFile()) {
      entries.set(relative, hashFile(target));
      return;
    }
    entries.set(relative, null);
    for (const name of fs.readdirSync(target).sort()) {
      if (excluded(relative, name)) continue;
      if (/[\\:]/.test(name)) throw Error('UNSAFE_SNAPSHOT_PATH');
      visit(relative + '/' + name);
    }
  }
  for (const name of paths) {
    if ((archive && name === taskHistory) || directory(root, path.posix.dirname(name), false))
      visit(name);
  }
  const hash = createHash('sha256').update(JSON.stringify(paths));
  for (const item of entries) hash.update(JSON.stringify(item));
  return {entries, hash: hash.digest('hex')};
}

// A task can have thousands of cost and operation records. Persist their
// directory tree in a single transaction, keeping the logical snapshot digest
// identical to a loose tree. Old snapshots still use the original reader.
const taskHistory = runtime + '/dsh';
const inHistory = (name) => name === taskHistory || name.startsWith(taskHistory + '/');
const historyFile = (dir) => path.join(dir, 'task-history.sqlite');

function packHistory(root, dest, entries) {
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(historyFile(dest));
  try {
    db.exec(
      'PRAGMA synchronous=FULL; BEGIN; CREATE TABLE files(name TEXT UNIQUE NOT NULL, data BLOB) STRICT',
    );
    const insert = db.prepare('INSERT INTO files VALUES (?, ?)');
    for (const [name, hash] of entries) {
      if (!inHistory(name)) continue;
      if (hash === null) insert.run(name, null);
      else {
        const fd = fs.openSync(
          path.join(root, name),
          fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
        );
        try {
          insert.run(name, fs.readFileSync(fd));
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  syncDirectory(dest);
}

function withHistory(dir, read) {
  const file = historyFile(dir);
  const stat = inspect(file);
  if (!stat) return read(null);
  if (!stat.isFile()) throw Error('SNAPSHOT_CHANGED');
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN');
    return read(db);
  } finally {
    db.close();
  }
}

function copyFile(from, to, data) {
  const temp = path.join(path.dirname(to), '.activation-' + randomUUID());
  if (data === undefined)
    fs.copyFileSync(from, temp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  else fs.writeFileSync(temp, data, {mode: 0o600, flag: 'wx'});
  try {
    fs.chmodSync(temp, 0o600);
    const fd = fs.openSync(temp, 'r+');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, to);
    syncDirectory(path.dirname(to));
  } finally {
    fs.rmSync(temp, {force: true});
  }
}

function copyTree(source, dest, entries, archive) {
  const lookup = archive?.prepare('SELECT data FROM files WHERE name=?');
  for (const [name, hash] of entries) {
    if (hash === null) directory(dest, name, true);
    else {
      directory(dest, path.posix.dirname(name), true);
      const data = lookup && inHistory(name) ? lookup.get(name).data : undefined;
      copyFile(path.join(source, name), path.join(dest, name), data);
    }
  }
}

function capture(root, paths, inspectEntries) {
  const {entries, hash} = scan(root, paths);
  const base = directory(root, 'activation-snapshots', true);
  const id = randomUUID();
  const dest = path.join(base, id);
  fs.mkdirSync(dest, {mode: 0o700});
  syncDirectory(base);
  // Amortize SQLite setup for large histories only. Session files remain
  // separate so the existing append-only trial checks can read their prefixes.
  if (entries.size > 128 && entries.has(taskHistory)) {
    packHistory(root, dest, entries);
    copyTree(
      root,
      dest,
      [...entries].filter(([name]) => !inHistory(name)),
    );
  } else copyTree(root, dest, entries);
  const snapshot = {id, hash, paths};
  const verified = checked(root, snapshot);
  inspectEntries?.(verified.entries);
  return snapshot;
}

function checked(root, snapshot, restoreInto) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(snapshot?.id))
    throw Error('INVALID_SNAPSHOT');
  const dir = directory(root, 'activation-snapshots/' + snapshot.id, false);
  if (!dir) throw Error('SNAPSHOT_MISSING');
  return withHistory(dir, (db) => {
    const {entries, hash} = scan(dir, snapshot.paths, db);
    if (hash !== snapshot.hash) throw Error('SNAPSHOT_CHANGED');
    if (restoreInto) copyTree(dir, restoreInto, entries, db);
    return {dir, entries};
  });
}

// The caller has durably archived the trial before the first replacement.
// Keep the backup intact so replay after SIGKILL is idempotent.
function restore(root, snapshot, archive) {
  checked(root, archive);
  const current = scan(root, snapshot.paths);
  const {entries} = checked(root, snapshot, root);
  for (const [name, hash] of [...current.entries].reverse()) {
    if (entries.has(name)) continue;
    const target = path.join(root, name);
    if (hash !== null) fs.unlinkSync(target);
    else {
      try {
        fs.rmdirSync(target);
      } catch (error) {
        if (error.code === 'ENOTEMPTY') continue; // excluded run, plugin or lock
        throw error;
      }
    }
    syncDirectory(path.dirname(target));
  }
  // A directory retained only for excluded evidence may survive the restore.
  const restored = scan(root, snapshot.paths).entries;
  for (const [name, hash] of entries) {
    if (restored.get(name) !== hash) throw Error('RESTORE_FAILED');
  }
  for (const [name, hash] of restored) {
    if (hash !== null && !entries.has(name)) throw Error('RESTORE_FAILED');
  }
}

function decodeEvents(bytes) {
  const decoded = require('node:zlib').zstdDecompressSync(bytes, {maxOutputLength: 4096});
  return decoded
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
}

function validMetadata(row, type) {
  return (
    row?.type === type &&
    Object.keys(row).length === 4 &&
    Number.isSafeInteger(row.seq) &&
    row.seq >= 0 &&
    Number.isSafeInteger(row.time) &&
    row.time >= 0
  );
}

// DSH can record the standard preset immediately after ending an API seed.
// Never allow this exception on an existing conversation or a selected preset.
function initializesStandardPreset(backup, original, end, selected) {
  if (
    original > 4096 ||
    !validMetadata(selected, 'agent-preset/selected') ||
    selected.seq !== end.seq + 1 ||
    selected.time < end.time ||
    JSON.stringify(selected.data) !== '{"agentPreset":"standard"}'
  )
    return false;
  const [header, ...seed] = decodeEvents(fs.readFileSync(backup));
  const types = ['permission/preset', 'sandbox/mode', 'approval/policy', 'team/mode'];
  return (
    header?.type === 'session' &&
    end.seq === types.length &&
    seed.length === types.length &&
    seed.every((event, i) => event.type === types[i] && event.seq === i)
  );
}

// Validate the entire old prefix before inspecting any appended metadata.
function appendedEndSeed(file, backup, digest) {
  const original = inspect(backup)?.size;
  const extra = inspect(file)?.size - original;
  if (!(extra > 0 && extra <= 4096) || hashFile(file, original) !== digest) return false;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(extra);
    if (fs.readSync(fd, bytes, 0, extra, original) !== extra) return false;
    const rows = decodeEvents(bytes);
    const [end, selected] = rows;
    if (!validMetadata(end, 'session/end-seed') || JSON.stringify(end.data) !== '{}') return false;
    return (
      rows.length === 1 ||
      (rows.length === 2 && initializesStandardPreset(backup, original, end, selected))
    );
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

// The trial may re-open a session, but must not rewrite task definitions,
// drop an operation or re-execute a recorded design event.
function verifyTaskHistory(root, entries, backup) {
  const current = scan(root, [runtime + '/dsh', 'dsh-home/sessions']).entries;
  for (const [file, hash] of entries) {
    if (
      hash !== null &&
      file.startsWith('dsh-home/sessions/') &&
      file.endsWith('/session.v4.jsonl.zstd') &&
      current.get(file) !== hash &&
      (!current.has(file) || !appendedEndSeed(path.join(root, file), path.join(backup, file), hash))
    )
      throw Error('TRIAL_HISTORY');
    if (
      hash === null ||
      !file.startsWith(runtime + '/dsh/') ||
      !/\/task\/(?:task\.json|design-state\/.*(?:state\.sqlite|events\.jsonl))$/.test(file)
    )
      continue;
    if (current.get(file) !== hash) throw Error('TRIAL_TASK_RECOVERY');
    const full = path.join(root, file);
    if (file.endsWith('/task.json') && !JSON.parse(fs.readFileSync(full, 'utf8')))
      throw Error('TRIAL_TASK_RECOVERY');
    if (file.endsWith('/state.sqlite')) {
      const {DatabaseSync} = require('node:sqlite');
      const db = new DatabaseSync(full, {readOnly: true});
      try {
        if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok')
          throw Error('TRIAL_TASK_RECOVERY');
      } finally {
        db.close();
      }
    }
  }
}

module.exports = {
  verifyTaskHistory,
  DEFAULT_PATHS,
  checkPaths,
  inspect,
  syncDirectory,
  capture,
  checked,
  restore,
};
