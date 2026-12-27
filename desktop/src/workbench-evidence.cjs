const {EDA_RUNTIME_RELATIVE} = require('../../engine/runner/runtime-paths.cjs');
const fs = require('node:fs');
const path = require('node:path');
const {SESSION_ID_PATTERN, sessionIdentity} = require('./session-store.cjs');
const {isEdaRoot} = require('./workspace-detect.cjs');

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function evidenceRoots(workspaces) {
  const roots = [];
  for (const workspace of workspaces) {
    try {
      if (!isEdaRoot(workspace)) continue;
      const root = fs.realpathSync(workspace);
      if (!roots.includes(root)) roots.push(root);
    } catch {}
  }
  return roots;
}

function readHistoryRoots(file) {
  try {
    if (fs.statSync(file).size > 64 * 1024) return [];
    const roots = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(roots) ? roots.slice(0, 32).filter(root => typeof root === 'string' && path.isAbsolute(root)) : [];
  } catch { return []; }
}

function readOwnedRecord(directory, file) {
  const target = fs.realpathSync(file);
  if (!inside(directory, target) || fs.statSync(target).size > 1024 * 1024) return null;
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

function ownsRun(dir, root, record, identity, runId) {
  if (typeof runId !== 'string' || !/^run-[A-Za-z0-9-]{1,80}$/.test(runId)) return false;
  for (const parent of ['runs', 'runs/_archived-cancelled-runs']) {
    try {
      const run = readOwnedRecord(dir, path.join(dir, parent, runId, 'run.json'));
      if (run?.runId === runId && sessionIdentity(run.sessionId) === identity &&
          (!run.workspace || fs.realpathSync(run.workspace) === root) &&
          (!run.cwd || !path.relative(path.resolve(record.cwd), path.resolve(run.cwd)))) return true;
    } catch {}
  }
  return false;
}

// Prefer a run with an owned identity over a task-only record left behind when
// a conversation is opened from a new checkout. Keep evidence in its original
// runtime and give an explicitly requested run priority over other bindings.
function sessionEvidenceWorkspace({workspace, candidates = [], sessionId, cwd = '', detailRunId}) {
  if (!SESSION_ID_PATTERN.test(sessionId || '')) return workspace;
  const identity = sessionIdentity(sessionId);
  let runRoot = null, taskRoot = null;
  for (const root of evidenceRoots([workspace, ...candidates])) {
    let sessions;
    try { sessions = fs.realpathSync(path.join(root, `${EDA_RUNTIME_RELATIVE}/dsh`)); } catch { continue; }
    if (!inside(root, sessions)) continue;
    for (const key of [sessionId, 'session-' + identity, identity]) {
      try {
        const dir = fs.realpathSync(path.join(sessions, key));
        if (!inside(sessions, dir)) continue;
        const record = readOwnedRecord(dir, path.join(dir, 'session.json'));
        if (!record || sessionIdentity(record.sessionId) !== identity) continue;
        if (fs.realpathSync(record.workspace) !== root) continue;
        if (cwd && (!record.cwd || path.relative(path.resolve(record.cwd), path.resolve(cwd)))) continue;
        if (detailRunId && ownsRun(dir, root, record, identity, detailRunId)) return root;
        let hasRun = ownsRun(dir, root, record, identity, record.currentRunId);
        if (!hasRun) {
          for (const parent of ['runs', 'runs/_archived-cancelled-runs']) {
            try {
              const folder = fs.realpathSync(path.join(dir, parent));
              if (!inside(dir, folder)) continue;
              hasRun = fs.readdirSync(folder, {withFileTypes: true}).some(entry =>
                entry.isDirectory() && ownsRun(dir, root, record, identity, entry.name));
              if (hasRun) break;
            } catch {}
          }
        }
        if (hasRun && !detailRunId) return root;
        if (hasRun) runRoot ||= root;
        if (!taskRoot && fs.existsSync(path.join(dir, 'task/task.json'))) taskRoot = root;
        break;
      } catch {
        // A removed checkout or incomplete identity record is not a binding.
      }
    }
  }
  return runRoot || taskRoot || workspace;
}

module.exports = {evidenceRoots, readHistoryRoots, sessionEvidenceWorkspace};
