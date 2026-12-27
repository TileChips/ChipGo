const {EDA_RUNTIME_RELATIVE} = require('../../engine/runner/runtime-paths.cjs');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {SESSION_ID_PATTERN, sessionIdentity, locateSessionDirectory} = require('./session-store.cjs');

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(value);

function sessionRuns(directory) {
  const found = new Map();
  for (const relative of ['runs','runs/_archived-cancelled-runs']) {
    const folder = path.join(directory,relative);
    if (!fs.existsSync(folder)) continue;
    if (fs.realpathSync(folder)!==folder) throw Error('Linked session runs directory');
    for (const entry of fs.readdirSync(folder,{withFileTypes:true})) {
      if (!entry.isDirectory() || !identifier(entry.name) || !entry.name.startsWith('run-') || found.has(entry.name)) continue;
      found.set(entry.name,{name:entry.name,relative:`${relative}/${entry.name}`});
    }
  }
  return [...found.values()];
}

async function recoverRestoreJournal(lock, {pidAlive, merge, source, record, runtime, priorMarker, destination}) {
  if (fs.existsSync(lock)) {
    const previous = read(lock);
    if (pidAlive(previous.pid)) throw Error('Session restoration is already running');
    if ((!merge && previous.sourceWorkspace !== source) || previous.sessionId !== record.sessionId ||
        !/^[a-f0-9-]{36}$/.test(previous.transactionId || '') ||
        !Array.isArray(previous.tags) || previous.tags.length > 100 || previous.tags.some(tag => !identifier(tag))) throw Error('Invalid restoration journal');
    const oldStaging = path.join(runtime, '.restore-' + previous.transactionId);
    const backup = path.join(oldStaging,'previous-session');
    if (priorMarker(destination).transactionId !== previous.transactionId) {
      if (fs.existsSync(backup) && !fs.existsSync(destination)) await fsp.rename(backup,destination);
      for (const tag of previous.tags) {
        const dir = path.join(runtime, 'runs', tag);
        if (priorMarker(dir).transactionId === previous.transactionId) await fsp.rm(dir, {recursive:true, force:true});
      }
    }
    await fsp.rm(oldStaging,{recursive:true,force:true});
    await fsp.unlink(lock);
  }
}

// Materialize completed evidence in a new checkout without restarting its Host.
// Publish the session last, so readers never see a partially copied run.
async function restoreWorkbenchSession({workspace, sourceWorkspace, sessionId, cwd, merge = false}) {
  const {pidAlive} = await require('../../plugins/dsh/agent/desktop.cjs').runs();
  if (!SESSION_ID_PATTERN.test(sessionId || '') || !cwd) throw Error('Invalid session identity or project');
  const source = fs.realpathSync(sourceWorkspace), target = fs.realpathSync(workspace);
  if (source === target) throw Error('Source and destination workspaces must differ');
  const oldRuntime = path.join(source, EDA_RUNTIME_RELATIVE);
  const runtime = path.join(target, EDA_RUNTIME_RELATIVE);
  const identity = sessionIdentity(sessionId);
  const key = [sessionId, 'session-' + identity, identity].find(name => fs.existsSync(path.join(oldRuntime, 'dsh', name, 'session.json')));
  if (!key || key.includes('..')) throw Error('Source session is missing');
  const sessionDir = path.join(oldRuntime, 'dsh', key);
  if (fs.realpathSync(sessionDir)!==sessionDir) throw Error('Linked source session');
  const record = read(path.join(sessionDir, 'session.json'));
  if (sessionIdentity(record.sessionId) !== identity || fs.realpathSync(record.workspace) !== source ||
      path.resolve(record.cwd || '') !== path.resolve(cwd)) throw Error('Source session ownership does not match');
  const destination = path.join(runtime, 'dsh', key);
  const markerName = 'workbench-restoration.json';
  const priorMarker = dir => {
    const file = path.join(dir, markerName);
    return fs.existsSync(file) ? read(file) : {};
  };
  if (fs.existsSync(destination) && !merge) {
    const restored = priorMarker(destination);
    if (restored.sourceWorkspace === source && restored.sessionId === record.sessionId) return {ok:true, alreadyRestored:true, sessionId:record.sessionId};
    throw Error('Destination already contains session state');
  }
  const stopped = state => ['completed','failed','cancelled','interrupted','timed-out','closed'].includes(state.status) &&
    !state.action && !pidAlive(state.supervisorPid);
  const runs = sessionRuns(sessionDir);
  if (!runs.length || runs.length > 100) throw Error('Source must contain bounded completed runs');
  const lock = path.join(runtime, '.restore-' + key + '.lock');
  await recoverRestoreJournal(lock, {pidAlive, merge, source, record, runtime, priorMarker, destination});
  let current = null;
  let retainCurrentTask = false;
  const currentRunIds = new Map();
  if (merge && fs.existsSync(destination)) {
    if (fs.realpathSync(destination) !== destination) throw Error('Linked destination session');
    current = read(path.join(destination,'session.json'));
    if (sessionIdentity(current.sessionId)!==identity || path.resolve(current.cwd)!==path.resolve(cwd) ||
        fs.realpathSync(current.workspace)!==target) throw Error('Destination session ownership does not match');
    retainCurrentTask = fs.existsSync(path.join(destination,'task/task.json'));
    for (const entry of sessionRuns(destination)) {
      const dir = path.join(destination,entry.relative);
      if (!stopped(read(path.join(dir,'state.json')))) throw Error('Destination has an active run');
      currentRunIds.set(entry.name,read(path.join(dir,'run.json')).tag);
    }
  }
  const tags = new Set();
  const selected = [];
  for (const entry of runs) {
    if (!identifier(entry.name)) throw Error('Invalid run identity');
    const dir = path.join(sessionDir,entry.relative);
    const run = read(path.join(dir, 'run.json')), state = read(path.join(dir, 'state.json'));
    if (sessionIdentity(run.sessionId) !== identity || fs.realpathSync(run.workspace) !== source || !identifier(run.tag)) throw Error('Run ownership does not match');
    if (currentRunIds.has(entry.name)) {
      if (currentRunIds.get(entry.name)!==run.tag) throw Error('Conflicting run identity');
      continue;
    }
    if (!stopped(state)) {
      if (merge) continue;
      throw Error('Only stopped terminal runs can be restored');
    }
    tags.add(run.tag);
    selected.push(entry);
  }
  if (!selected.length) return {ok:true,alreadyRestored:currentRunIds.size>0,runs:0,sessionId:record.sessionId};
  const handle = await fsp.open(lock, 'wx');
  const transactionId = crypto.randomUUID();
  const staging = path.join(runtime, '.restore-' + transactionId);
  const backup = path.join(staging,'previous-session');
  const published = [];
  let backedUp = false, committed = false;
  let files = 0, bytes = 0;
  const digest = async file => {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  };
  const copyFile = async (from, to, stat) => {
    if (!stat.isFile() || ++files > 50000 || (bytes += stat.size) > 2 * 1024 ** 3)
      throw Error('Restore evidence exceeds supported limits');
    const original = await digest(from);
    await fsp.copyFile(from,to,fs.constants.COPYFILE_EXCL);
    if (original !== await digest(to)) throw Error('Copied evidence checksum mismatch');
  };
  const collect = async (from, to, queue) => {
    const stat = await fsp.lstat(from);
    if (stat.isSymbolicLink()) throw Error('Restore source contains a symbolic link');
    if (stat.isDirectory()) {
      await fsp.mkdir(to, {recursive:true});
      for (const name of await fsp.readdir(from)) await collect(path.join(from,name),path.join(to,name),queue);
      return;
    }
    queue.push({from,to,stat});
    if (queue.length>=16) await flush(queue);
  };
  const flush = async queue => {
    const results = await Promise.allSettled(queue.splice(0).map(row=>copyFile(row.from,row.to,row.stat)));
    const failure = results.find(row=>row.status==='rejected');
    if (failure) throw failure.reason;
  };
  const copy = async (from,to) => {
    const queue = [];
    await collect(from,to,queue);
    await flush(queue);
  };
  const rebase = value => {
    if (typeof value === 'string' && (value === source || value.startsWith(source + path.sep))) return target + value.slice(source.length);
    if (Array.isArray(value)) return value.map(rebase);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key,item]) => [key,rebase(item)]));
    return value;
  };
  try {
    await handle.writeFile(JSON.stringify({pid:process.pid, transactionId, sourceWorkspace:source, sessionId:record.sessionId, tags:[...tags]}));
    await handle.sync();
    await fsp.mkdir(staging);
    const stagedSession = path.join(staging, 'session');
    if (current) await copy(destination,stagedSession);
    else await fsp.mkdir(stagedSession);
    if (!currentRunIds.size && !retainCurrentTask) {
      for (const name of await fsp.readdir(sessionDir)) {
        if (name==='runs' || name===markerName || fs.existsSync(path.join(stagedSession,name))) continue;
        await copy(path.join(sessionDir,name),path.join(stagedSession,name));
      }
      if (!retainCurrentTask && !fs.existsSync(path.join(stagedSession,'task/task.json')) &&
          fs.existsSync(path.join(sessionDir,'task/task.json'))) {
        await copy(path.join(sessionDir,'task'),path.join(stagedSession,'task'));
      }
    }
    for (const entry of selected) {
      await fsp.mkdir(path.dirname(path.join(stagedSession,entry.relative)),{recursive:true});
      await copy(path.join(sessionDir,entry.relative),path.join(stagedSession,entry.relative));
    }
    for (const tag of tags) {
      if (fs.existsSync(path.join(runtime, 'runs', tag))) throw Error('Destination engine run already exists');
      const sourceRunDir = path.join(oldRuntime,'runs',tag);
      if (fs.realpathSync(sourceRunDir)!==sourceRunDir) throw Error('Linked source run');
      await copy(sourceRunDir, path.join(staging, tag));
      await fsp.writeFile(path.join(staging, tag, 'workbench-restoration.json'), JSON.stringify({transactionId, sourceWorkspace:source, sessionId:record.sessionId}));
    }
    // Location metadata changes, while verifier evidence and its hashes remain
    // byte-identical. The original locations are retained in the receipt.
    const keepCurrent = current && (currentRunIds.size || retainCurrentTask);
    const owner = keepCurrent ? current : {...current,...rebase(record)};
    if (!keepCurrent && !selected.some(entry=>entry.name===owner.currentRunId)) {
      const newest = selected.filter(entry=>!entry.relative.startsWith('runs/_')).sort((a,b)=>a.name.localeCompare(b.name)).at(-1);
      owner.currentRunId = newest?.name ?? null;
      owner.currentTag = newest ? read(path.join(sessionDir,newest.relative,'run.json')).tag : null;
    }
    owner.boundTags = [...new Set([...(current?.boundTags || []),...tags])];
    await fsp.writeFile(path.join(stagedSession,'session.json'),JSON.stringify(owner,null,2)+'\n');
    for (const rel of [...(keepCurrent?[]:['task/task.json']), ...selected.map(entry => `${entry.relative}/run.json`)]) {
      const file = path.join(stagedSession, rel);
      if (fs.existsSync(file)) await fsp.writeFile(file, JSON.stringify(rebase(read(file)), null, 2) + '\n');
    }
    await fsp.writeFile(path.join(stagedSession, 'workbench-restoration.json'), JSON.stringify({
      schema:1, transactionId, sourceWorkspace:source, sessionId:record.sessionId, restoredAt:new Date().toISOString(), files, bytes,
    }, null, 2));
    await fsp.mkdir(path.join(runtime, 'runs'), {recursive:true});
    await fsp.mkdir(path.join(runtime, 'dsh'), {recursive:true});
    for (const tag of tags) {
      const dest = path.join(runtime, 'runs', tag);
      await fsp.rename(path.join(staging, tag), dest);
      published.push(dest);
    }
    if (current) {
      await fsp.rename(destination,backup);
      backedUp = true;
    }
    await fsp.rename(stagedSession, destination);
    committed = true;
    return {ok:true, sessionId:record.sessionId, runs:selected.length, files, bytes};
  } catch (error) {
    if (backedUp && !committed) {
      await fsp.rename(backup,destination);
      backedUp = false;
    }
    for (const dir of published) await fsp.rm(dir, {recursive:true, force:true});
    throw error;
  } finally {
    await handle.close();
    if (!backedUp || committed) {
      await fsp.rm(staging, {recursive:true, force:true});
      await fsp.unlink(lock);
    }
  }
}

async function restoreManagedHistory(workspace, sources, dshHome, onError) {
  const runtime = path.join(workspace,'desktop','eda','.runtime');
  if (!sources.length) return;
  await fsp.mkdir(runtime,{recursive:true});
  if (fs.realpathSync(runtime)!==runtime) throw Error('Linked destination runtime');
  for (const name of ['dsh','runs']) {
    const folder = path.join(runtime,name);
    if (fs.existsSync(folder) && fs.realpathSync(folder)!==folder) throw Error('Linked destination '+name);
  }
  for (const sourceWorkspace of sources) {
    const sessions = path.join(sourceWorkspace,'desktop','eda','.runtime','dsh');
    let entries;
    try { entries = await fsp.readdir(sessions,{withFileTypes:true}); }
    catch (error) { if (error.code==='ENOENT') continue; throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !SESSION_ID_PATTERN.test(entry.name)) continue;
      const folder = path.join(sessions,entry.name);
      try {
        const record = read(path.join(folder,'session.json'));
        if (sessionIdentity(entry.name)!==sessionIdentity(record.sessionId) ||
            !path.isAbsolute(record.cwd || '') ||
            !locateSessionDirectory(dshHome,record.sessionId).ok) continue;
        if (!sessionRuns(folder).length) continue;
        await restoreWorkbenchSession({workspace,sourceWorkspace,sessionId:record.sessionId,cwd:record.cwd,merge:true});
      } catch (error) { onError?.(entry.name,error); }
    }
  }
}

module.exports = {restoreWorkbenchSession,restoreManagedHistory};
