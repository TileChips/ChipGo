const fs = require('node:fs');
const path = require('node:path');
const {SESSION_ID_PATTERN, sessionIdentity} = require('../../../../desktop/src/session-store.cjs');

const active = new Set(['running', 'queued', 'starting', 'stopping', 'cancelling', 'idle']);
const runIdPattern = /^run-[A-Za-z0-9-]{1,80}$/;
const tagPattern = /^dsh-\d+-[a-f0-9]+$/;

function directory(root, parts) {
  let current = root;
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[\\/]/.test(part)) throw Error('Invalid evidence path');
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Linked or invalid evidence directory');
  }
  const relative = path.relative(root, fs.realpathSync(current));
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') throw Error('Evidence path outside its root');
  return current;
}

function record(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Linked or invalid evidence record');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function checkTree(target) {
  const stack = [target];
  while (stack.length) {
    const file = stack.pop(), stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw Error('Linked evidence refused');
    if (stat.isDirectory()) for (const name of fs.readdirSync(file)) stack.push(path.join(file, name));
  }
}

function artifactRoot(run, owner) {
  const stored = run.begin.projectArtifacts.root;
  const drive = typeof stored === 'string' && /^\/mnt\/([a-z])\/(.*)$/i.exec(stored);
  const native = drive && process.platform === 'win32' ? drive[1]+':/'+drive[2] : stored;
  return [run.artifactProjectRoot,native,owner.cwd,run.projectFolder].find(file =>
    typeof file === 'string' && path.isAbsolute(file) && fs.existsSync(file));
}

function purgeSessionEvidence(workspace, sessionIds, execute=false) {
  if (!Array.isArray(sessionIds) || !sessionIds.length ||
      sessionIds.some(id => typeof id !== 'string' || !SESSION_ID_PATTERN.test(id) || id.includes('..'))) throw Error('Invalid session IDs');
  const root = fs.realpathSync(workspace), targets = new Set();
  const runtime = directory(root, ['desktop','eda','.runtime']);
  if (runtime) for (const id of new Set(sessionIds)) {
    const identity = sessionIdentity(id);
    const sessions = directory(runtime, ['dsh']);
    if (!sessions) break;
    for (const name of fs.readdirSync(sessions).filter(name => sessionIdentity(name) === identity)) {
      const dir = directory(sessions, [name]);
      const ownerFile = path.join(dir, 'session.json');
      const hasOwner = !!fs.lstatSync(ownerFile, {throwIfNoEntry:false});
      const owner = hasOwner ? record(ownerFile) : null;
      if (hasOwner && (!owner || sessionIdentity(owner.sessionId) !== identity || !owner.workspace ||
          fs.realpathSync(owner.workspace) !== root)) throw Error('Evidence ownership mismatch');
      const runs = directory(dir, ['runs']);
      for (const runId of runs ? fs.readdirSync(runs).filter(name => runIdPattern.test(name)) : []) {
        const control = directory(runs, [runId]);
        const run = record(path.join(control, 'run.json'));
        if (!run) {
          // A supervisor can leave final state and cost logs after a partial deletion.
          const state = record(path.join(control, 'state.json')) || record(path.join(control, 'heartbeat.json'));
          if (state && !['completed','failed','cancelled','closed','interrupted'].includes(state.status))
            throw Object.assign(Error('Active EDA run must be stopped first'), {code:'EDA_RUN_ACTIVE'});
          continue;
        }
        // Only a validated owner can authorize following a run outside this session directory.
        if (!owner) throw Error('Evidence ownership mismatch');
        if (sessionIdentity(run.sessionId) !== identity || !tagPattern.test(run.tag) ||
            (run.runId && run.runId !== runId)) throw Error('Run ownership mismatch');
        const state = record(path.join(control, 'state.json'));
        if (!state || active.has(state.status)) throw Object.assign(Error('Active EDA run must be stopped first'), {code:'EDA_RUN_ACTIVE'});
        const job = directory(runtime, ['runs', run.tag]);
        if (job) {
          const manifest = record(path.join(job, 'desktop-task.json'));
          if (manifest?.sessionId && sessionIdentity(manifest.sessionId) !== identity) throw Error('Run ownership mismatch');
        }
        const origin = run.begin?.projectArtifacts?.runId === runId && artifactRoot(run,owner);
        if (origin) {
          const project = fs.realpathSync(origin);
          const published = directory(project, ['.chipgo', 'runs', runId]);
          if (published) {
            const index = record(path.join(published, 'run.json'));
            if (index && (index.run_id !== runId || index.backend_run !== run.tag)) throw Error('Project artifact ownership mismatch');
            targets.add(published);
          }
        }
        if (job) targets.add(job);
      }
      targets.add(dir);
    }
  }
  const paths = [...targets];
  for (const target of paths) checkTree(target);
  if (execute) for (const target of paths) fs.rmSync(target, {recursive:true, force:true, maxRetries:4, retryDelay:100});
  return {executed:execute, sessionIds, paths, sourceDirectoriesDeleted:false};
}

module.exports = {purgeSessionEvidence};
