'use strict';
const {EDA_RUNTIME_RELATIVE} = require('../../../engine/runner/runtime-paths.cjs');

const fs = require('node:fs');
const path = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const {openActivation} = require('./activation.cjs');
const {changedComponents} = require('./component-feed.cjs');
const {SESSION_ID_PATTERN, sessionIdentity} = require('../session-store.cjs');
const {syncDirectory, inspect, verifyTaskHistory} = require('./activation-snapshot.cjs');
const terminal = new Set(['completed', 'failed', 'cancelled', 'closed', 'interrupted']);

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}

function read(file) {
  const info = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!info) return null;
  if (!info.isFile() || info.size > 4 * 1024 * 1024) throw Error('UNSAFE_COMPONENT_STATE');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function directories(root) {
  const info = fs.lstatSync(root, {throwIfNoEntry: false});
  if (!info) return [];
  if (!info.isDirectory()) throw Error('UNSAFE_COMPONENT_STATE');
  return fs.readdirSync(root, {withFileTypes: true}).flatMap((entry) => {
    if (entry.isSymbolicLink()) throw Error('UNSAFE_COMPONENT_STATE');
    return entry.isDirectory() ? [path.join(root, entry.name)] : [];
  });
}

// The stable Electron instance lock is already held. The Host can still have
// detached workers. Read their receipts without invoking any recovery action.
function canSwitch(userData, currentPid) {
  for (const name of [
    'dsh-home/eda-agent-api',
    `eda-environment/workspace/${EDA_RUNTIME_RELATIVE}/dsh`,
  ]) {
    let folder = userData;
    for (const part of name.split('/')) {
      folder = path.join(folder, part);
      const info = inspect(folder);
      if (!info) break;
      if (!info.isDirectory()) throw Error('UNSAFE_COMPONENT_STATE');
    }
  }
  const connection = read(path.join(userData, 'dsh-home', 'eda-agent-api', 'connection.json'));
  if (connection?.pid !== currentPid && alive(connection?.pid)) return false;
  const runtime = path.join(
    userData,
    'eda-environment',
    'workspace',
    'desktop',
    'eda',
    '.runtime',
    'dsh',
  );
  for (const session of directories(runtime)) {
    for (const dir of directories(path.join(session, 'runs'))) {
      if (!path.basename(dir).startsWith('run-')) continue;
      const state = read(path.join(dir, 'state.json'));
      const heartbeat = read(path.join(dir, 'heartbeat.json'));
      const recent =
        Date.now() - (Number(heartbeat?.at) || Date.parse(heartbeat?.updatedAt || '')) < 15000;
      if (
        !terminal.has(state?.status) ||
        state.closeReason === 'ssh-detached' ||
        (recent && alive(heartbeat.pid))
      )
        return false;
    }
  }
  return true;
}

// These receipts are for history, not a source of executable paths or trust.
// Only a freshly measured, installer-approved set can enter the Host.
function receiptPath(userData, id, create = false) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(id)) throw Error('INVALID_COMPONENT_ID');
  let folder = userData;
  for (const item of ['sets', id]) {
    folder = path.join(folder, item);
    if (create && !fs.existsSync(folder)) fs.mkdirSync(folder, {mode: 0o700});
    const info = fs.lstatSync(folder, {throwIfNoEntry: false});
    if (info && !info.isDirectory()) throw Error('UNSAFE_COMPONENT_STATE');
  }
  return path.join(folder, 'installed.json');
}

function remember(userData, verified) {
  const file = receiptPath(userData, verified.id, true);
  const prior = read(file);
  if (prior) {
    for (const field of ['id', 'components', 'channel', 'target', 'protocols']) {
      if (!isDeepStrictEqual(prior[field], verified[field])) throw Error('INCOMPATIBLE ' + field);
    }
    if (prior.sequence > verified.sequence) throw Error('COMPONENT_SEQUENCE');
    if (prior.sequence === verified.sequence) return;
  }
  const temp = file + '.' + require('node:crypto').randomUUID();
  fs.writeFileSync(temp, JSON.stringify(verified), {mode: 0o600, flag: 'wx', flush: true});
  fs.renameSync(temp, file);
  syncDirectory(path.dirname(file));
}

// The UI's launch list intentionally omits archived and unregistered sessions.
// Require every durable conversation in the verified snapshot except tombstones.
function savedSessions(entries) {
  const deleted = new Set();
  const sessions = new Map();
  for (const [file, hash] of entries) {
    if (hash === null) continue;
    const tombstone = /^dsh-home\/eda-agent-api\/deleted-sessions\/([^/]+)\.json$/.exec(file);
    if (tombstone) deleted.add(sessionIdentity(tombstone[1]));
    if (!file.startsWith('dsh-home/sessions/') || !path.posix.basename(file).startsWith('session.'))
      continue;
    const match = /^dsh-home\/sessions\/(?:[^/]+\/)?([^/]+)\/session\.v4\.jsonl\.zstd$/.exec(file);
    if (!match || !SESSION_ID_PATTERN.test(match[1]) || sessions.has(sessionIdentity(match[1])))
      throw Error('COMPONENT_MIGRATION_REQUIRED');
    sessions.set(sessionIdentity(match[1]), match[1]);
  }
  for (const id of deleted) sessions.delete(id);
  return [...sessions.values()];
}

function openDesktopSet(userData, verified, {apiOnly = false, rollback = false} = {}) {
  const {id, components, protocols} = verified;
  const handle = openActivation(userData, {
    initialActive: ['dsh-home/sessions', 'dsh-home/storages', 'eda-environment/workspace'].some(
      (name) => fs.existsSync(path.join(userData, name)),
    )
      ? 'legacy'
      : id,
    verify: (candidate) => candidate === id,
    canRestore: () => canSwitch(userData),
  });
  try {
    const state = handle.state;
    if (state.phase === 'diagnostic') throw Error('COMPONENT_RECOVERY_REQUIRED');
    if (state.failed === id && state.active !== id)
      throw Error('COMPONENT_REJECTED: reinstall the last healthy ChipGO package');
    const previous = read(receiptPath(userData, state.active));
    const switching = state.active !== id;
    const legacy = state.active === 'legacy';
    if (
      rollback &&
      (!switching || id !== state.previous || !previous || !read(receiptPath(userData, id)))
    )
      throw Error('COMPONENT_ROLLBACK_UNAVAILABLE');
    const floor = Math.max(state.highestSequence || 0, previous?.sequence || 0);
    if (switching) {
      if (
        !legacy &&
        (!previous || previous.target !== verified.target || previous.channel !== verified.channel)
      )
        throw Error('COMPONENT_REINSTALL_REQUIRED');
      if (!rollback && verified.sequence <= floor) throw Error('COMPONENT_SEQUENCE');
      const format = legacy ? 1 : previous.protocols.sessionWrite;
      if (protocols.sessionRead !== format || protocols.sessionWrite !== format)
        throw Error('COMPONENT_MIGRATION_REQUIRED');
      if (apiOnly) throw Error('COMPONENT_DESKTOP_REQUIRED');
      if (!canSwitch(userData))
        throw Error('ACTIVATION_BUSY: finish active runs before restarting ChipGO');
    }
    remember(userData, verified);
    if (state.phase === 'staged' && state.pending !== id) handle.recover('installer changed');
    let expectedSessions = [];
    if (switching) {
      if (handle.state.phase === 'idle') handle.stage(id);
      handle.begin(undefined, (entries) => {
        expectedSessions = savedSessions(entries);
      });
    } else if (verified.sequence > (state.highestSequence || 0))
      handle.noteSequence(verified.sequence);
    const changed = switching ? changedComponents(previous?.components || {}, components) : [];
    const versions = Object.fromEntries(
      Object.entries(components).map(([name, item]) => [name, item.version]),
    );
    return {
      id,
      expectedSessions,
      get trial() {
        return handle.state.phase === 'trial';
      },
      status: () => ({
        id,
        versions,
        changed,
        restart: !!handle.state.pending,
        rolledBack: !!handle.state.failed,
      }),
      commit() {
        handle.healthy({sequence: verified.sequence, rollback, checkHistory: verifyTaskHistory});
      },
      fail(reason) {
        if (this.trial) handle.recover(reason);
      },
      close() {
        handle.close();
      },
    };
  } catch (error) {
    handle.close();
    throw error;
  }
}

async function probeTrial(request, pid, expectedSessions = [], {localEngineReady = false} = {}) {
  const health = await request('/v1/health');
  if (
    health.status !== 200 ||
    health.body?.hostPid !== pid ||
    health.body.apiVersion !== 1 ||
    !health.body.componentTrial ||
    health.body.activeOperations !== 0
  )
    throw Error('TRIAL_HOST_IDENTITY');
  if (health.body.approvalGuard !== true) throw Error('TRIAL_APPROVAL_GUARD');
  const denied = await request('/v1/sessions/activation-probe/tools', {
    name: 'component_trial_probe',
    arguments: {},
  });
  if (denied.status !== 503 || denied.body?.error?.code !== 'COMPONENT_TRIAL')
    throw Error('TRIAL_WRITE_GUARD');
  const missing = new Set(expectedSessions.map(sessionIdentity));
  let offset = 0;
  do {
    const route = expectedSessions.length
      ? '/v1/sessions?limit=200&offset=' + offset
      : '/v1/sessions?limit=1';
    const history = await request(route);
    if (
      history.status !== 200 ||
      !Array.isArray(history.body?.sessions) ||
      !Number.isSafeInteger(history.body.total) ||
      history.body.total < offset + history.body.sessions.length
    )
      throw Error('TRIAL_HISTORY');
    for (const row of history.body.sessions) missing.delete(sessionIdentity(row.id));
    offset += history.body.sessions.length;
    if (!history.body.sessions.length || offset >= history.body.total) break;
  } while (missing.size);
  if (missing.size) throw Error('TRIAL_HISTORY');
  // A packaged trial already verified the staged engine and ran bundled
  // Python in the worker. A local daemon outage must not roll back healthy
  // application files. Docker's own self-check still gates tool execution.
  if (localEngineReady) return;
  const engine = await request('/v1/ui/environment-check', {});
  if (engine.status !== 200 || engine.body?.report?.status !== 'ready') throw Error('TRIAL_ENGINE');
}

module.exports = {openDesktopSet, probeTrial, canSwitch};
