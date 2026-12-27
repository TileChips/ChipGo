const {EDA_RUNTIME_RELATIVE} = require('../../../engine/runner/runtime-paths.cjs');
const {sessionIdentity} = require('../../../plugins/dsh/shared/session-id.cjs');
const fs = require('node:fs');
const {validRuntimeReceipt} = require('../../../engine/runner/image-identity.cjs');
const {
  requiredFiles: REQUIRED,
  engineIdentity, packagedEngine, verifiedEngine, publishEngine, instanceWorkspace, runtimeRoot,
} = require('../../../engine/runner/api/runtime.cjs');
const path = require('node:path');
const {createHash, randomBytes} = require('node:crypto');

const {previousPrivateVersions} = require('../runtime/release-series.json');
const VERSION = /^\d+\.\d+\.\d+(?:-[a-z][a-z0-9.-]{0,63})?$/;
const TARGETS = new Set(['win32-x64','darwin-x64','darwin-arm64','linux-x64']);

function runtimeDirectory(userData, version) {
  if (!VERSION.test(version ?? '')) throw new Error('Invalid managed runtime version');
  return path.join(userData,'eda-environment','releases',version);
}

function hash(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}


// Keep mutable Host state independent from the verified engine snapshots.
function prepareEngineWorkspace(userData, engine) {
  const source = verifiedEngine(userData,engine);
  runtimeRoot(instanceWorkspace(userData));
  return copyWorkspace(source,path.join(userData,'eda-environment'),'workspace',engine);
}

function copyWorkspace(source,root,name,identity) {
  const workspace = path.join(root,name);
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  if (fs.existsSync(workspace)) {
    // Preserve the mutable Host state while refreshing just its tool files.
    const destination = path.join(workspace,'desktop','eda');
    const realRoot=fs.realpathSync(root);
    if (fs.realpathSync(workspace)!==path.join(realRoot,name)) throw Error('Invalid engine root');
    // Avoid opening every original and copy a second time on a healthy restart.
    // The digest includes every required file and rejects redirected paths.
    try {
      if (engineIdentity(workspace).sha256 === identity.sha256) return workspace;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const name of REQUIRED) {
      const file = path.join(destination,name);
      const original = path.join(source,'desktop','eda',name);
      const parent = path.dirname(file);
      let ancestor = parent;
      while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
      if (fs.realpathSync(ancestor)!==path.join(realRoot,path.relative(root,ancestor))) throw Error('Invalid engine directory');
      fs.mkdirSync(parent,{recursive:true});
      const stat = fs.lstatSync(file,{throwIfNoEntry:false});
      if (stat && !stat.isFile()) throw Error('Unsafe engine file');
      if (!stat || hash(file) !== hash(original)) {
        const temp = file+'.repair-'+randomBytes(8).toString('hex');
        try {
          fs.copyFileSync(original,temp,fs.constants.COPYFILE_EXCL);
          fs.renameSync(temp,file);
        } finally { fs.rmSync(temp,{force:true}); }
      }
    }
    if (engineIdentity(workspace).sha256 !== identity.sha256) throw Error('Managed EDA engine differs from the installer');
    return workspace;
  }
  const temporary = fs.mkdtempSync(path.join(root,'.engine-'));
  try {
    fs.cpSync(path.join(source,'desktop'),path.join(temporary,'engine','desktop'),{recursive:true,filter(file) {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Managed EDA resources cannot contain symbolic links');
      return true;
    }});
    if (engineIdentity(path.join(temporary,'engine')).sha256 !== identity.sha256) {
      throw new Error('Unable to verify copied EDA engine');
    }
    fs.renameSync(path.join(temporary,'engine'),workspace);
  } finally {
    // Only remove the scratch directory created by this operation.
    fs.rmSync(temporary,{recursive:true,force:true});
  }
  return workspace;
}

function markRuntimeReady({userData, version, engine, platform = process.platform, arch = process.arch, report, endpoint, runtime}) {
  const root = path.join(userData,'eda-environment');
  const identity = engineIdentity(instanceWorkspace(userData));
  verifiedEngine(userData,engine);
  if (identity.sha256 !== engine.sha256) throw Error('ENGINE_ID');
  if (!validRuntimeReceipt({runtime}) || report?.passed !== true || report.image_id !== runtime.id ||
      !/^sha256:[a-f0-9]{64}$/.test(identity.imageId ?? '') ||
      !report.versions?.klayout?.includes('KLayout') || !report.simulators?.iverilog || !report.simulators.verilator) {
    throw new Error('Managed EDA runtime has not passed the packaged toolchain probe');
  }
  writeReceipt(root,{schema:3,engineVersion:engine.version,version,platform,arch,identity,files:REQUIRED,endpoint,runtime});
}

function readReceipt(root) {
  try {return JSON.parse(fs.readFileSync(path.join(root,'ready.json'),'utf8'));}
  catch {return null;}
}

function writeReceipt(root,receipt) {
  const temporary = path.join(root,'.ready-'+randomBytes(8).toString('hex'));
  try {
    fs.writeFileSync(temporary,JSON.stringify(receipt),{flag:'wx',mode:0o600});
    fs.renameSync(temporary,path.join(root,'ready.json'));
  } finally {
    fs.rmSync(temporary,{force:true});
  }
}

// Keep rootless storage and the systemd socket together across shell-only updates.
function rootlessRuntime(userData, {sha256}) {
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256))
    throw Error('Invalid managed rootless toolchain digest');
  return {root:path.join(userData,'eda-environment','rootless',sha256),version:sha256};
}

function linuxSocket(userData, version) {
  if (!VERSION.test(version ?? '') && !/^[a-f0-9]{64}$/.test(version ?? '')) throw new Error('Invalid managed runtime version');
  const userRuntime = process.env.XDG_RUNTIME_DIR || path.posix.join('/run/user',String(process.getuid?.()));
  if (!path.posix.isAbsolute(userRuntime)) throw new Error('Invalid Unix runtime directory');
  const suffix = createHash('sha256').update(path.resolve(userData)+'\0'+version).digest('hex').slice(0,16);
  const socket = path.posix.join(userRuntime,'chipgo-'+suffix+'.sock');
  if (Buffer.byteLength(socket) > 103) throw new Error('The Unix runtime directory is too long for a Docker socket');
  return socket;
}

function managedRuntime(app, userData, platform = process.platform, arch = process.arch, resources = process.resourcesPath) {
  if (!app?.isPackaged || !TARGETS.has(platform+'-'+arch)) return null;
  try {
    const receipt = readReceipt(path.join(userData,'eda-environment'));
    if (!validRuntimeReceipt(receipt) || receipt.schema !== 3 || receipt.platform !== platform ||
        receipt.arch !== arch || receipt.retiredImages?.includes(receipt.runtime.id)) return null;
    const engine = packagedEngine(resources);
    if (receipt.engineVersion !== engine.version || receipt.identity?.sha256 !== engine.sha256) return null;
    verifiedEngine(userData,engine);
    const workspace = instanceWorkspace(userData);
    if (fs.realpathSync(workspace)!==instanceWorkspace(fs.realpathSync(userData))) return null;
    runtimeRoot(workspace);
    const identity = engineIdentity(workspace);
    if (identity.sha256 !== receipt.identity?.sha256 || identity.imageId !== receipt.identity?.imageId) return null;
    return {workspace:fs.realpathSync(workspace)};
  } catch {
    return null;
  }
}

function previousRuntimes(userData, workspace, platform, arch) {
  if (!workspace || !TARGETS.has(platform+'-'+arch)) return [];
  try {
    const releases = fs.realpathSync(path.join(userData,'eda-environment','releases'));
    const current = fs.realpathSync(workspace);
    const version = path.basename(path.dirname(current));
    const instance = fs.realpathSync(userData);
    if (releases!==path.join(instance,'eda-environment','releases')) return [];
    const modern = current === instanceWorkspace(instance);
    if (!modern && (!VERSION.test(version) || current !== path.join(releases,version,'engine'))) return [];
    const compare = (a,b) => {
      const [av, ...ap] = a.split('-'), [bv, ...bp] = b.split('-');
      return av.localeCompare(bv,'en',{numeric:true}) ||
        Number(!ap.length)-Number(!bp.length) ||
        ap.join('-').localeCompare(bp.join('-'),'en',{numeric:true});
    };
    // Installations from the prior version series can precede the public build.
    // Their engine and receipt still undergo verification.
    const fromPrivate = name => previousPrivateVersions.includes(name) && compare(version,name)<0;
    const previous = fs.readdirSync(releases,{withFileTypes:true})
      .filter(entry=>entry.isDirectory() && VERSION.test(entry.name) && (modern || compare(entry.name,version)<0 || fromPrivate(entry.name)))
      .sort((a,b)=>compare(b.name,a.name));
    return previous.flatMap(({name}) => {
      try {
        const candidate = path.join(releases,name,'engine');
        const old = JSON.parse(fs.readFileSync(path.join(releases,name,'ready.json'),'utf8'));
        const files = old.files;
        const validated = old.version===name && old.platform===platform && old.arch===arch &&
          fs.realpathSync(candidate)===candidate &&
          Array.isArray(files) && files.length && files.every(f=>typeof f==='string' && !path.isAbsolute(f) && !f.includes('..') && !f.includes('\\')) &&
          files.includes('orfs-lock.json');
        if (validated) {
          const identity = engineIdentity(candidate,files);
          if (identity.sha256===old.identity?.sha256) return [{...old,identity,workspace:candidate}];
        }
      } catch {}
      return [];
    });
  } catch { return []; }
}

function managedHistoryWorkspaces(userData, workspace, platform = process.platform, arch = process.arch) {
  return previousRuntimes(userData,workspace,platform,arch).flatMap(({workspace}) => {
    const runtime = path.join(workspace,'desktop','eda','.runtime');
    try {return fs.realpathSync(runtime)===runtime ? [workspace] : [];} catch {return [];}
  });
}

// A legacy receipt still owns its conversation even when its execution files
// were removed. Resolve only the requested session under this instance's old
// releases. Never manufacture an empty task in the new workspace for that ID.
function legacySessionDiagnostic(workspace,sessionId,key) {
  const userData = path.dirname(path.dirname(workspace));
  if (workspace!==instanceWorkspace(userData) ||
      fs.existsSync(path.join(runtimeRoot(workspace),'dsh',key,'session.json'))) return null;
  const releases = path.join(userData,'eda-environment','releases');
  if (!fs.lstatSync(releases,{throwIfNoEntry:false})?.isDirectory()) return null;
  const identity = sessionIdentity;
  const keys = new Set([key,identity(key),'session-'+identity(key)]);
  for (const release of fs.readdirSync(releases,{withFileTypes:true})) {
    if (!release.isDirectory() || !VERSION.test(release.name)) continue;
    const candidate = path.join(releases,release.name,'engine');
    for (const name of keys) {
      if (!name || name==='.' || name.includes('..') || /[\\/]/.test(name)) continue;
      const file = path.join(candidate,`${EDA_RUNTIME_RELATIVE}/dsh`,name,'session.json');
      if (!fs.existsSync(file)) continue;
      try {
        if (fs.realpathSync(file)===file && fs.lstatSync(file).isFile()) {
          const record = JSON.parse(fs.readFileSync(file,'utf8'));
          if (identity(record.sessionId)===identity(sessionId) && record.workspace===candidate &&
              managedHistoryWorkspaces(userData,workspace).includes(candidate))
            return {code:'LEGACY_SESSION_READ_ONLY',message:'This conversation belongs to a previous EDA installation. View its original evidence in the workbench or start a new conversation.'};
        }
      } catch {}
      return {code:'LEGACY_ENGINE_UNAVAILABLE',message:'The original EDA installation or session binding cannot be verified. Restore it to inspect this conversation.'};
    }
  }
  return null;
}

module.exports = {legacySessionDiagnostic,engineIdentity,stageEngine:publishEngine,prepareEngineWorkspace,markRuntimeReady,managedRuntime,managedHistoryWorkspaces,runtimeDirectory,rootlessRuntime,linuxSocket,
  readReceipt};
