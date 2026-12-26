const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash, randomBytes} = require('node:crypto');

const {previousPrivateVersions} = require('../../harness/release-series.json');
const REQUIRED = require('../../harness/engine-inventory.json');
const LEGACY = ['engine.py','doctor.py','harness_bridge.py','verify.py','orfs-lock.json','lvs/klayout-lock.json'];
const VERSION = /^\d+\.\d+\.\d+(?:-[a-z][a-z0-9.-]{0,63})?$/;
const TARGETS = new Set(['win32-x64','darwin-x64','darwin-arm64','linux-x64']);

function runtimeDirectory(userData, version) {
  if (!VERSION.test(version ?? '')) throw new Error('Invalid managed runtime version');
  return path.join(userData,'eda-environment','releases',version);
}

function hash(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function engineIdentity(root, inventory = REQUIRED) {
  const engine = path.join(root,'desktop','eda');
  const files = {};
  for (const name of inventory) {
    const file = path.join(engine,name);
    if (fs.realpathSync(file) !== path.join(fs.realpathSync(engine),name.replaceAll('/',path.sep)) ||
        !fs.lstatSync(file).isFile()) throw new Error('Invalid managed EDA engine file: '+name);
    files[name] = hash(file);
  }
  const lock = JSON.parse(fs.readFileSync(path.join(engine,'orfs-lock.json'),'utf8'));
  return {
    sha256:createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    imageId:lock.image_id,
    simulationImageId:lock.simulation_image_id,
  };
}

function stageEngine(resources, userData, version) {
  const source = path.join(resources,'eda-engine');
  const identity = engineIdentity(source);
  const root = runtimeDirectory(userData,version);
  const workspace = path.join(root,'engine');
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  if (fs.existsSync(workspace)) {
    // Repair immutable engine files in place so jobs under .runtime stay available.
    const destination = path.join(workspace,'desktop','eda');
    const realRoot=fs.realpathSync(root);
    if (fs.realpathSync(workspace)!==path.join(realRoot,'engine')) throw Error('Invalid engine root');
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
    fs.cpSync(source,path.join(temporary,'engine'),{recursive:true,filter(file) {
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

function markRuntimeReady({userData, version, platform = process.platform, arch = process.arch, report, controller, endpoint, imageIds}) {
  const root = runtimeDirectory(userData,version);
  const identity = engineIdentity(path.join(root,'engine'));
  if (report?.passed !== true || report.image_id !== identity.imageId ||
      report.simulation_image_id !== identity.simulationImageId ||
      !/^sha256:[a-f0-9]{64}$/.test(identity.imageId ?? '') ||
      !/^sha256:[a-f0-9]{64}$/.test(identity.simulationImageId ?? '') ||
      typeof report.native_lvs !== 'string' || !report.native_lvs.includes('KLayout')) {
    throw new Error('Managed EDA runtime has not passed the packaged toolchain probe');
  }
  // A new desktop version has a separate Docker store. Reinstalling the same
  // version updates its engine in place, but the previous receipt survives.
  const pending = {};
  const keep = new Set([identity.imageId,identity.simulationImageId]);
  const queue = receipt => {
    const replaced = installedImageIds(receipt).filter(id=>!keep.has(id));
    if (replaced.length) pending[receipt.version]=replaced;
  };
  const previous = readReceipt(root);
  if (previous?.version===version && previous.platform===platform && previous.arch===arch) {
    queue(previous);
  }
  for (const prior of previousRuntimes(userData,path.join(root,'engine'),platform,arch)) {
    queue(prior);
  }
  writeReceipt(root,{schema:2,version,platform,arch,identity,files:REQUIRED,
    ...(controller ? {controller,endpoint,imageIds} : {}),
    ...(Object.keys(pending).length ? {pendingImages:pending} : {})});
}

function installedImageIds(receipt) {
  const {identity,version,pendingImages,retiredImages} = receipt;
  const pending = pendingImages?.[version];
  const candidates = [identity?.imageId,identity?.simulationImageId];
  if (Array.isArray(pending)) candidates.push(...pending);
  return [...new Set(candidates)].filter(id=>typeof id==='string' && /^sha256:[a-f0-9]{64}$/.test(id) &&
    !(Array.isArray(retiredImages) && retiredImages.includes(id)));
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

function linuxSocket(userData, version) {
  if (!VERSION.test(version ?? '')) throw new Error('Invalid managed runtime version');
  const userRuntime = process.env.XDG_RUNTIME_DIR || path.posix.join('/run/user',String(process.getuid?.()));
  if (!path.posix.isAbsolute(userRuntime)) throw new Error('Invalid Unix runtime directory');
  const suffix = createHash('sha256').update(path.resolve(userData)+'\0'+version).digest('hex').slice(0,16);
  const socket = path.posix.join(userRuntime,'chipgo-'+suffix+'.sock');
  if (Buffer.byteLength(socket) > 103) throw new Error('The Unix runtime directory is too long for a Docker socket');
  return socket;
}

function unixRuntimeEnvironment(userData, version, platform = process.platform, userHome = os.homedir()) {
  const root = runtimeDirectory(userData,version);
  if (platform === 'darwin') {
    // Keep Lima's SSH and host-agent sockets outside long Application Support
    // paths. Give each profile its own durable VM directory.
    const home = path.join(userHome,'.chipgo-lima',
      createHash('sha256').update(path.resolve(userData)).digest('hex').slice(0,12));
    const instance = 'chipgo-'+createHash('sha256').update(version).digest('hex').slice(0,12);
    if (Buffer.byteLength(path.join(home,instance,'ssh.sock')) > 100) throw new Error('The Lima socket path is too long');
    return {
      CHIPGO_LIMA_HOME:home,
      CHIPGO_LIMACTL:path.join(root,'tools','bin','limactl'),
      CHIPGO_LIMA_INSTANCE:instance,
    };
  }
  if (platform === 'linux') {
    return {
      PATH:[path.join(root,'tools','bin'),process.env.PATH || ''].filter(Boolean).join(path.delimiter),
      DOCKER_HOST:'unix://'+linuxSocket(userData,version),
      DOCKER_CONTEXT:'',
      CHIPGO_KLAYOUT_ROOT:path.join(root,'tools','klayout'),
    };
  }
  throw new Error('Unsupported managed Unix runtime');
}

function managedRuntime(app, userData, platform = process.platform, arch = process.arch, resources = process.resourcesPath) {
  if (!app?.isPackaged || !TARGETS.has(platform+'-'+arch)) return null;
  try {
    const version = app.getVersion();
    const root = runtimeDirectory(userData,version);
    const receipt = JSON.parse(fs.readFileSync(path.join(root,'ready.json'),'utf8'));
    if (receipt.schema !== 2 || receipt.version !== version || receipt.platform !== platform || receipt.arch !== arch) return null;
    if (receipt.retiredImages?.some(id=>id===receipt.identity.imageId || id===receipt.identity.simulationImageId)) return null;
    const workspace = path.join(root,'engine');
    // The old receipt only attests to the installed engine, not a replacement
    // package with the same version number and a new image lock.
    const lock = path.join('desktop','eda','orfs-lock.json');
    if (resources && hash(path.join(resources,'eda-engine',lock)) !== hash(path.join(workspace,lock))) return null;
    const identity = engineIdentity(workspace);
    if (identity.sha256 !== receipt.identity?.sha256 || identity.imageId !== receipt.identity?.imageId ||
        !identity.simulationImageId || identity.simulationImageId !== receipt.identity?.simulationImageId) return null;
    const resolved = fs.realpathSync(workspace);
    if (receipt.controller) {
      if (receipt.controller !== require('./controller.json').id) return null;
      return {workspace:resolved,env:{}};
    }
    if (platform === 'win32') return {workspace:resolved,distro:'ChipGO-EDA-'+version.replaceAll('.','-')};
    return {workspace:resolved,env:unixRuntimeEnvironment(userData,version,platform)};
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
    if (!VERSION.test(version) || current !== path.join(releases,version,'engine')) return [];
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
      .filter(entry=>entry.isDirectory() && VERSION.test(entry.name) && (compare(entry.name,version)<0 || fromPrivate(entry.name)))
      .sort((a,b)=>compare(b.name,a.name));
    return previous.flatMap(({name}) => {
      try {
        const candidate = path.join(releases,name,'engine');
        const old = JSON.parse(fs.readFileSync(path.join(releases,name,'ready.json'),'utf8'));
        const files = old.schema===1 ? LEGACY : old.files;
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

module.exports = {engineIdentity,stageEngine,markRuntimeReady,managedRuntime,managedHistoryWorkspaces,runtimeDirectory,unixRuntimeEnvironment,linuxSocket,
  readReceipt,writeReceipt,previousRuntimes,installedImageIds};
