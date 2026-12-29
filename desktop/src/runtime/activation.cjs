'use strict';

function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(id);
}

function transition(s, event) {
  if (!validId(s?.active) || !validId(s.pending) || s.active === s.pending)
    throw Error('INVALID_TRANSITION');
  if (s.phase === 'staged' && event === 'begin') return {...s, phase: 'trial'};
  if (s.phase === 'trial' && ['healthy', 'recover'].includes(event)) {
    return {active: event === 'healthy' ? s.pending : s.active, pending: null, phase: 'idle'};
  }
  throw Error('INVALID_TRANSITION');
}

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {
  DEFAULT_PATHS,
  checkPaths,
  inspect,
  syncDirectory,
  capture,
  checked,
  restore,
} = require('./activation-snapshot.cjs');

function fail(code) {
  throw Object.assign(Error(code), {code});
}

// An empty SQLite transaction holds an OS lock, not a PID lease. A killed
// process cannot leave an unclaimable lock or race a stale-lock remover.
function acquire(root) {
  const file = path.join(root, 'activation.lock');
  for (const suffix of ['', '-journal', '-wal', '-shm']) inspect(file + suffix);
  const lock = new DatabaseSync(file);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) fail('ACTIVATION_LOCKED');
    throw error;
  }
}

function validate(s) {
  if (
    s?.schema !== 1 ||
    s.migration !== 1 ||
    !validId(s.active) ||
    !['idle', 'staged', 'trial', 'diagnostic'].includes(s.phase) ||
    [s.previous, s.failed].some((id) => id !== null && !validId(id))
  )
    fail('INVALID_ACTIVATION');
  if (
    s.highestSequence !== undefined &&
    (!Number.isSafeInteger(s.highestSequence) || s.highestSequence < 1)
  )
    fail('INVALID_ACTIVATION');
  if (['staged', 'trial'].includes(s.phase)) {
    if (!validId(s.pending) || s.pending === s.active) fail('INVALID_ACTIVATION');
  } else if (s.pending !== null) fail('INVALID_ACTIVATION');
  if (s.phase === 'trial' || s.previous !== null) {
    if (!s.snapshot || !s.hash) fail('INVALID_ACTIVATION');
    checkPaths(s.paths);
  }
  return s;
}

function readState(file) {
  if (!inspect(file)) return null;
  return validate(JSON.parse(fs.readFileSync(file, 'utf8')));
}

// This check only determines whether to force full verification. Activation
// still acquires the exclusive lock and handles recovery independently.
function activeCheckpoint(userData, checkpoint) {
  if (!checkpoint || !inspect(userData)?.isDirectory() ||
      inspect(path.join(userData, 'activation.journal'))) return null;
  const state = readState(path.join(userData, 'activation.json'));
  return state?.phase === 'idle' && state.active === checkpoint.id &&
    state.highestSequence === checkpoint.sequence ? checkpoint : null;
}

function writeState(file, state) {
  const tmp = file + '.' + randomUUID();
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(state) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  syncDirectory(path.dirname(file));
}

// The caller owns Host shutdown and active-run checks. It supplies verification
// against the trusted catalog, never a decision based on cache presence alone.
function openActivation(
  userData,
  {initialActive = 'bundled', verify, canRestore = () => true} = {},
) {
  if (!path.isAbsolute(userData) || path.parse(userData).root === path.resolve(userData))
    fail('UNSAFE_ACTIVATION_PATH');
  userData = path.resolve(userData);
  if (!inspect(userData)) fs.mkdirSync(userData, {recursive: true, mode: 0o700});
  const instance = inspect(userData);
  if (!instance.isDirectory()) fail('UNSAFE_ACTIVATION_PATH');
  const root = fs.realpathSync(userData);
  const file = path.join(root, 'activation.json');
  const journal = path.join(root, 'activation.journal');
  const lock = acquire(root);
  let closed = false;
  let state;
  function assertInstance() {
    const current = inspect(root);
    if (current?.dev !== instance.dev || current.ino !== instance.ino)
      fail('UNSAFE_ACTIVATION_PATH');
  }
  function close() {
    if (!closed) {
      closed = true;
      lock.close();
    }
  }
  function writable() {
    if (closed) fail('ACTIVATION_CLOSED');
    if (state.phase === 'diagnostic') fail('ACTIVATION_DIAGNOSTIC');
    assertInstance();
  }
  function approved(id) {
    if (verify?.(id) !== true) fail('UNVERIFIED_COMPONENT_SET');
  }
  function persist(next) {
    validate(next);
    try {
      assertInstance();
      // A durable journal is the commit point. Replay is safe even if the
      // checkpoint rename completed but unlinking the journal did not.
      writeState(journal, next);
      writeState(file, next);
      fs.unlinkSync(journal);
      syncDirectory(root);
      state = next;
      return structuredClone(next);
    } catch (error) {
      close(); // ambiguous I/O result, reopen before any further decision
      throw error;
    }
  }
  function snapshot() {
    return {id: state.snapshot, hash: state.hash, paths: state.paths};
  }
  function stage(id) {
    writable();
    if (state.phase !== 'idle' || !validId(id) || id === state.active) fail('INVALID_TRANSITION');
    approved(id);
    return persist({...state, phase: 'staged', pending: id, reason: null});
  }
  function begin(paths = DEFAULT_PATHS, inspectEntries) {
    writable();
    const trial = transition(state, 'begin');
    approved(trial.pending);
    const backup = capture(root, [...paths], inspectEntries);
    return persist({
      ...trial,
      snapshot: backup.id,
      hash: backup.hash,
      paths: backup.paths,
      prior: state.previous ? snapshot() : null,
      archive: null,
      archiveHash: null,
    });
  }
  function noteSequence(sequence) {
    writable();
    if (state.phase !== 'idle' || sequence <= (state.highestSequence || 0))
      fail('INVALID_TRANSITION');
    persist({...state, highestSequence: sequence});
  }
  function healthy({sequence, rollback = false, checkHistory} = {}) {
    writable();
    const next = transition(state, 'healthy');
    approved(state.pending);
    const {entries, dir} = checked(root, snapshot());
    checkHistory?.(root, entries, dir);
    const updated = {
      ...state,
      ...next,
      previous: state.active,
      prior: null,
      failed: null,
      reason: null,
    };
    if (sequence) updated.highestSequence = Math.max(sequence, state.highestSequence || 0);
    if (rollback) {
      if (state.pending !== state.previous) fail('INVALID_TRANSITION');
      // The pre-trial snapshot is the full post-upgrade history. Keep the
      // live history only after the previous reader has opened it successfully.
      Object.assign(updated, {
        previous: null,
        archive: state.snapshot,
        archiveHash: state.hash,
        failed: state.active,
        reason: 'MANUAL_ROLLBACK',
      });
    }
    return persist(updated);
  }
  function diagnostic(reason) {
    return persist({...state, phase: 'diagnostic', pending: null, failed: state.pending, reason});
  }
  function recover(reason = 'INTERRUPTED_TRIAL') {
    writable();
    const failed = state.pending;
    if (state.phase === 'staged')
      return persist({...state, phase: 'idle', failed, pending: null, reason});
    const next = transition(state, 'recover');
    if (canRestore() !== true) fail('ACTIVATION_BUSY');
    try {
      if (!state.archive) {
        const archive = capture(root, state.paths);
        persist({...state, archive: archive.id, archiveHash: archive.hash, reason});
      }
      restore(root, snapshot(), {id: state.archive, hash: state.archiveHash, paths: state.paths});
    } catch (error) {
      if (closed) throw error;
      return diagnostic('RESTORE_FAILED');
    }
    const prior = state.prior;
    return persist({
      ...state,
      ...next,
      prior: null,
      failed,
      reason: state.reason ?? reason,
      snapshot: prior?.id ?? null,
      hash: prior?.hash ?? null,
      paths: prior?.paths ?? null,
    });
  }
  function rollback(canRead) {
    writable();
    if (state.phase !== 'idle' || !state.previous) fail('INVALID_TRANSITION');
    if (canRestore() !== true) fail('ACTIVATION_BUSY');
    const archive = capture(root, state.paths);
    persist({...state, archive: archive.id, archiveHash: archive.hash});
    // Retain the entire current history only if the old reader explicitly
    // accepts it. Never overwrite post-upgrade writes with the older backup.
    try {
      approved(state.previous);
      checked(root, snapshot());
      if (canRead?.(structuredClone(state)) !== true)
        return diagnostic('MANUAL_MIGRATION_REQUIRED');
    } catch (error) {
      if (closed) throw error;
      return diagnostic('MANUAL_MIGRATION_REQUIRED');
    }
    return persist({
      ...state,
      active: state.previous,
      previous: null,
      failed: state.active,
      reason: 'MANUAL_ROLLBACK',
    });
  }
  try {
    const redo = readState(journal);
    if (redo) persist(redo);
    else state = readState(file);
    if (!state)
      persist({
        schema: 1,
        migration: 1,
        active: initialActive,
        phase: 'idle',
        pending: null,
        previous: null,
        snapshot: null,
        archive: null,
        failed: null,
        reason: null,
      });
    if (state.phase === 'trial') recover();
    return {
      get state() {
        return structuredClone(state);
      },
      stage,
      begin,
      healthy,
      noteSequence,
      recover,
      rollback,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

module.exports = {transition, openActivation, activeCheckpoint, DEFAULT_PATHS};
