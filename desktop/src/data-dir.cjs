// Relocatable conversation/data directory: pointer file, one-time profile migration
// and verified restart-time copying.
//
// Electron defaults every profile to `%APPDATA%\<product>` (C: on Windows). This product
// stores its profile beside the installation instead, inside `<install dir>\user-data`
// (the user-data subdirectory of the installation), and Settings can change it.
// This module owns discovery and migration; the shell (src/main.cjs) is the only
// caller of Electron's `app.setPath('userData', ...)`.
//
// It is deliberately pure Node (no Electron import) so `node --test` can exercise every
// branch against os.tmpdir fixtures without launching the application.
//
// BOM CONTRACT: DSH's JSON storage units reject a leading UTF-8 BOM (a hand-written
// workspace.json with a BOM crashed the workspace service), so every JSON write here is
// BOM-free and every read strips a BOM before JSON.parse. Hand-edited pointer files are
// therefore tolerated rather than fatal.
const fs = require('node:fs');
const path = require('node:path');

const POINTER_FILE = 'data-dir.json';
const DEFAULT_SUBDIR = 'user-data';
const MAC_STORAGE_NAME = 'ChipGO';
const SOURCE_STORAGE_NAME = 'ChipGO-Source';

function sourceDataRoot(appData) {
  const root = path.join(appData, SOURCE_STORAGE_NAME);
  fs.mkdirSync(root, {recursive:true, mode:0o700});
  if (!fs.lstatSync(root).isDirectory()) throw Error('Source profile must be a separate directory');
  return root;
}

function macDataRoot(appData) {
  const root = path.join(appData, MAC_STORAGE_NAME);
  fs.mkdirSync(root, {recursive:true, mode:0o700});
  return root;
}

// Top-level profile entries that hold user state worth moving. Logs (`dsh-host.log`,
// `dsh-shell.log`), caches (`host-compile-cache`) and Chromium's own generated
// directories are intentionally omitted: they rebuild themselves, and copying a locked
// cache only makes the move slower and more fragile.
// Preserve the historical `studio` session store during data-directory relocation
// and upgrades from versions that still wrote to it.
const MIGRATABLE_ENTRIES = Object.freeze([
  'settings.json',
  'dsh-home',
  'skills',
  'harness-home',
  'eda-environment',
  '.anonymous-user-id',
  'studio',
  'workspaces',
  'manual-library',
  'pico-tutorial.json',
  'workbench-evidence-roots.json',
  'activation.json', 'activation.journal', 'activation-snapshots', 'sets', 'components',
]);

// Windows antivirus/indexers briefly lock freshly created files; rename and delete
// deserve a few synchronous retries before a migration is declared failed.
const RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

// ---------------------------------------------------------------------------
// Small tolerant helpers
// ---------------------------------------------------------------------------

/** Remove one leading UTF-8 BOM (U+FEFF); other text is returned untouched. */
function stripBom(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

/** Read and parse a JSON file; null instead of throwing for missing/corrupt files. */
function readJsonSafe(file) {
  try {
    return JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

/** Block synchronously for a few milliseconds without a timer dependency. */
function sleepSync(milliseconds) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  } catch { /* Atomics unavailable: retry immediately */ }
}

/** True when `candidate` exists under any type, including a broken symlink. */
function entryExists(candidate) {
  try { fs.lstatSync(candidate); return true; } catch { return false; }
}

/** True when `candidate` is an existing directory (symlinks followed). */
function isDirectory(candidate) {
  try { return fs.statSync(candidate).isDirectory(); } catch { return false; }
}

/** Absolute path for an API argument, or null for missing/relative input. */
function directoryArgument(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '' || !path.isAbsolute(raw)) return null;
  return path.resolve(raw);
}

/** Compare two directories with the platform's own case rules. */
function samePath(left, right) {
  const normalize = value => (process.platform === 'win32' ? value.toLowerCase() : value);
  return normalize(path.resolve(left)) === normalize(path.resolve(right));
}

/** True when `child` resolves strictly inside `parent`. */
function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// ---------------------------------------------------------------------------
// JSON write (BOM-free, atomic)
// ---------------------------------------------------------------------------

/**
 * Write `value` as pretty UTF-8 JSON without a BOM and return the exact text written.
 *
 * The document is first written to a sibling `.tmp` file and then renamed over the
 * target, so a crash/AV lock leaves either the old or the new document, never a
 * half-written pointer. Renames are retried for the transient Windows sharing errors.
 */
function writeJsonAtomic(file, value, options) {
  const target = path.resolve(file);
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) throw new TypeError('data-dir: value is not JSON-serialisable');
  const text = json + '\n';
  fs.mkdirSync(path.dirname(target), {recursive: true});
  const temp = `${target}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    // 'utf8' never emits a BOM; only a literal U+FEFF prefix would, and there is none.
    fs.writeFileSync(temp, text, {encoding: 'utf8', ...options});
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(temp, target);
        return text;
      } catch (error) {
        lastError = error;
        if (!RETRYABLE_CODES.has(error.code)) break;
        sleepSync(10 * (attempt + 1));
      }
    }
    throw lastError;
  } catch (error) {
    try { fs.rmSync(temp, {force: true}); } catch {}
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Pointer file: <default userData>/data-dir.json -> {"dir": "<absolute path>"}
// ---------------------------------------------------------------------------

/**
 * Read the configured data directory from `<baseUserData>/data-dir.json`.
 *
 * Returns an absolute path string or null. Both `{"dir": "..."}` (format written by
 * `writePointer`) and a bare JSON string `"..."` are accepted; the directory itself is
 * not required to exist yet (a removable/second drive may be offline at read time).
 */
function readPointer(baseUserData) {
  const base = directoryArgument(baseUserData);
  if (!base) return null;
  const raw = readJsonSafe(path.join(base, POINTER_FILE));
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.dir : raw;
  if (typeof value !== 'string') return null;
  const dir = value.trim();
  if (dir === '' || !path.isAbsolute(dir)) return null;
  return path.resolve(dir);
}

/**
 * Persist the configured data directory next to the default profile.
 *
 * Passing `null` (or an empty string) clears the pointer, which restores the built-in
 * default on the next start. Relative/non-string directories are rejected because a
 * relative pointer would silently resolve against whatever cwd the next launch has.
 */
function writePointer(baseUserData, dir) {
  const base = directoryArgument(baseUserData);
  if (!base) throw new TypeError('data-dir: baseUserData must be an absolute directory');
  const file = path.join(base, POINTER_FILE);
  if (dir === null || dir === undefined || dir === '') {
    try { fs.rmSync(file, {force: true}); } catch {}
    return;
  }
  if (typeof dir !== 'string') throw new TypeError('data-dir: data directory must be an absolute path string');
  const raw = dir.trim();
  if (raw === '' || !path.isAbsolute(raw)) throw new TypeError('data-dir: data directory must be an absolute path');
  writeJsonAtomic(file, {dir: path.resolve(raw)});
}

// ---------------------------------------------------------------------------
// Default location
// ---------------------------------------------------------------------------

/**
 * Preserve the existing portable Windows installation profile. On macOS and
 * Linux, Electron's per-user directory keeps data out of the application bundle.
 */
function defaultDataDir(app, platform = process.platform) {
  try {
    if (!app || app.isPackaged !== true || platform !== 'win32') return null;
    const executable = app.getPath('exe');
    if (typeof executable !== 'string' || executable.trim() === '') return null;
    return path.join(path.dirname(path.resolve(executable.trim())), DEFAULT_SUBDIR);
  } catch {
    return null;
  }
}

/**
 * Resolve the effective data directory without side effects.
 *
 * An explicit pointer wins, then the packaged default, then null (caller keeps
 * Electron's default userData). This function intentionally does NOT call
 * `app.setPath`; the shell decides when Electron may be redirected.
 */
function resolveDataDir(app, baseUserData, platform = process.platform) {
  const pointed = readPointer(baseUserData);
  if (pointed) return pointed;
  return defaultDataDir(app, platform);
}

// ---------------------------------------------------------------------------
// Migration planning / execution
// ---------------------------------------------------------------------------

/**
 * Decide whether a one-time move is needed.
 *
 * `needed` is true when `fromDir` is an existing directory and `toDir` is a different
 * directory; `entries` lists the whitelisted top-level items that actually exist in
 * `fromDir` (migration order preserved). An empty `entries` list with `needed: true`
 * still means "the move happened": the old directory may hold only caches/logs that
 * should remain in place.
 */
function planMigration(fromDir, toDir) {
  const from = directoryArgument(fromDir);
  const to = directoryArgument(toDir);
  if (!from || !to || samePath(from, to) || !isDirectory(from)) return {needed: false, entries: []};
  const entries = MIGRATABLE_ENTRIES.filter(name => entryExists(path.join(from, name)));
  return {needed: true, entries};
}

// Keep the original profile intact. Recorded workspace and VM paths can still
// point into it after a move. Never dereference a junction while copying.
const {createHash} = require('node:crypto');
const pendingName = 'data-dir.pending.json';
const SKIPPABLE_TREE_ERRORS = new Set(['ENOENT', 'ENOTDIR']);

function copyLink(source, target) {
  const link = fs.readlinkSync(source);
  let directory = true;
  try { directory = fs.statSync(source).isDirectory(); } catch {}
  fs.symlinkSync(link, target, directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
}

function copyEntry(source, target) {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) return copyLink(source, target);
  if (stat.isFile()) return fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  if (!stat.isDirectory()) throw Error('Unsupported profile entry: ' + source);
  fs.mkdirSync(target, {mode: 0o700});
  for (const name of fs.readdirSync(source)) copyEntry(path.join(source,name), path.join(target,name));
}

function fingerprint(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) return 'link:' + fs.readlinkSync(file);
  const hash = createHash('sha256');
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(file).sort()) {
      hash.update(JSON.stringify([name, fingerprint(path.join(file,name))]));
    }
    return 'dir:' + hash.digest('hex');
  }
  if (!stat.isFile()) throw Error('Unsupported profile entry: ' + file);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf)) > 0) hash.update(buf.subarray(0,n));
    return 'file:' + hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function checkDestination(from, to) {
  if (!directoryArgument(from) || !directoryArgument(to)) throw Error('Invalid profile path');
  fs.mkdirSync(to, {recursive:true,mode:0o700});
  const a = fs.realpathSync(from), b = fs.realpathSync(to);
  if (samePath(a,b) || isInside(a,b) || isInside(b,a)) {
    throw Object.assign(Error('数据目录不能位于另一个数据目录内部 / Overlapping profile paths'), {code:'data-dir-nested'});
  }
  return {from:a, to:b};
}

function conflict(name) {
  throw Object.assign(Error('目标已包含数据，请选择空目录 / Choose an empty destination. Conflict: ' + name), {code:'data-dir-conflict'});
}

function emptyFolder(file) {
  return fs.lstatSync(file).isDirectory() && !fs.readdirSync(file).length;
}

/**
 * Remove one node without following links.
 *
 * Windows directory junctions can only be removed with rmdir (unlink fails with EPERM), while
 * file symlinks need unlink (rmdir reports ENOTDIR); the old implementation assumed unlink and
 * left stale junctions behind in the cleaned profile. Try both, then a forced remove.
 */
function removeNode(target) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.rmdirSync(target);
      return true;
    } catch (error) {
      if (!RETRYABLE_CODES.has(error.code) && error.code !== 'ENOTDIR' && error.code !== 'EPERM') break;
      sleepSync(20 * (attempt + 1));
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.unlinkSync(target);
      return true;
    } catch (error) {
      if (!RETRYABLE_CODES.has(error.code) && error.code !== 'EPERM' && error.code !== 'EISDIR') break;
      sleepSync(20 * (attempt + 1));
    }
  }
  try {
    fs.rmSync(target, {force: true, maxRetries: 5, retryDelay: 20});
    return !fs.existsSync(target);
  } catch {
    return false;
  }
}

/**
 * Best-effort recursive delete that never follows a symlink/junction.
 *
 * `fs.rmSync(entry, {recursive:true})` was avoided on purpose: on Windows a directory
 * junction can be traversed by older rm implementations and delete the real package it
 * points at (the profile code documents exactly that corruption). The walker lstats
 * every node and unlinks links instead of descending into them.
 */
function removeRecursive(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    // A dangling Windows junction can make lstat report ENOENT while the link itself still
    // exists and rmdir can remove it. Try the removal before giving up.
    if (SKIPPABLE_TREE_ERRORS.has(error.code)) removeNode(target);
    return;
  }
  if (stat.isSymbolicLink()) {
    removeNode(target);
    return;
  }
  if (stat.isDirectory()) {
    let children = [];
    try { children = fs.readdirSync(target); } catch { children = []; }
    for (const name of children) removeRecursive(path.join(target, name));
    removeNode(target);
    return;
  }
  removeNode(target);
}

// Copy to a private staging area. An interrupted promotion can resume if
// previously copied entries still match. A differing destination is never merged.
function migrateProfile(fromDir, toDir) {
  const plan = planMigration(fromDir, toDir);
  const result = {copied:[], skipped:[]};
  if (!plan.needed) return result;
  const {from,to} = checkDestination(fromDir,toDir);
  const before = new Map(plan.entries.map(name => [name, fingerprint(path.join(from,name))]));
  for (const name of MIGRATABLE_ENTRIES) {
    const target = path.join(to,name);
    if (!fs.lstatSync(target,{throwIfNoEntry:false})) continue;
    if (emptyFolder(target) && (!before.has(name) || before.get(name).startsWith('dir:'))) continue;
    if (before.get(name) !== fingerprint(target)) conflict(name);
    result.skipped.push(name);
  }
  const stage = fs.mkdtempSync(path.join(to,'.chipgo-move-'));
  try {
    for (const name of plan.entries) {
      if (result.skipped.includes(name)) continue;
      const staged = path.join(stage,name);
      copyEntry(path.join(from,name), staged);
      if (fingerprint(staged) !== before.get(name)) throw Error('Copy verification failed: ' + name);
      result.copied.push(name);
    }
    for (const name of result.copied) {
      const dest = path.join(to,name);
      if (fs.lstatSync(dest,{throwIfNoEntry:false})) {
        if (!emptyFolder(dest)) conflict(name);
        fs.rmdirSync(dest);
      }
      const staged = path.join(stage,name);
      if (fs.lstatSync(staged).isDirectory()) fs.renameSync(staged,dest);
      else copyEntry(staged,dest);
    }
    for (const name of MIGRATABLE_ENTRIES) {
      for (const root of [from,to]) {
        const file = path.join(root,name);
        const exists = fs.lstatSync(file,{throwIfNoEntry:false});
        if (root === to && exists && !before.has(name) && emptyFolder(file)) continue;
        const actual = exists ? fingerprint(file) : undefined;
        if (actual !== before.get(name)) throw Error('Profile changed during migration: ' + name);
      }
    }
    return result;
  } finally { removeRecursive(stage); }
}

function scheduleMigration(base, from, to) {
  const pending = path.join(base,pendingName);
  if (samePath(from,to)) { fs.rmSync(pending,{force:true}); return; }
  const paths = checkDestination(from,to);
  for (const name of MIGRATABLE_ENTRIES) {
    const target = path.join(paths.to,name);
    if (entryExists(target) && !emptyFolder(target)) conflict(name);
  }
  writeJsonAtomic(pending,paths);
}

function applyMigration(base, current, automatic) {
  const pending = path.join(base,pendingName);
  const request = readJsonSafe(pending);
  if (!request && !automatic) return null;
  const target = request ? request.to : automatic;
  if (request && !samePath(fs.realpathSync(current), request.from)) {
    if (!samePath(fs.realpathSync(current), target)) throw Error('Storage location changed. Select the destination again.');
    fs.unlinkSync(pending);
    return null;
  }
  if (request && !samePath(fs.realpathSync(target),target)) throw Error('Storage destination changed');
  // A Windows installation may already have a portable profile, but no
  // pointer yet. With no incoming user state there is nothing to merge.
  let result = {copied:[],skipped:[]};
  if (!request && !planMigration(current,target).entries.length) checkDestination(current,target);
  else result = migrateProfile(current,target);
  writePointer(base,target);
  if (request) {
    try { fs.unlinkSync(pending); } catch {} // A committed pointer wins on retry.
  }
  return {from:current,to:target,...result};
}

// NSIS moves only the directory under the application. A profile selected
// elsewhere may have newer projects and must never receive the portable copy.
function restoreInstallerProfile(app, platform = process.platform) {
  const target = defaultDataDir(app, platform);
  if (!target) return false;
  return restoreUpdateBackup(path.dirname(target) + '.user-data-backup', target);
}

/** Restore the installer backup without deleting any directory linked from it. */
function restoreUpdateBackup(backup, target) {
  const from = directoryArgument(backup);
  const to = directoryArgument(target);
  if (!from || !to || !from.endsWith('.user-data-backup') || samePath(from, to) || isInside(from, to) || isInside(to, from)) {
    throw Error('Invalid update backup location');
  }
  const marker = path.join(from, '.restore-pending');
  if (!fs.existsSync(marker)) return false;
  if (!fs.lstatSync(from).isDirectory() || !fs.lstatSync(marker).isFile() ||
      (entryExists(to) && !fs.lstatSync(to).isDirectory())) {
    throw Error('Update recovery requires real profile directories and a regular marker file');
  }

  checkDestination(from,to);
  const entries = fs.readdirSync(from).filter(name => name !== '.restore-pending');
  for (const name of entries) {
    const dest = path.join(to,name);
    if (entryExists(dest) && !emptyFolder(dest) && fingerprint(dest) !== fingerprint(path.join(from,name))) conflict(name);
  }
  fs.cpSync(from, to, {
    recursive: true,
    force: false,
    errorOnExist: false,
    filter: (source, destination) => {
      if (source === marker) return false;
      if (!fs.lstatSync(source).isSymbolicLink()) return true;
      // cpSync may try to recreate a Windows junction as a privileged symlink.
      if (!entryExists(destination)) copyLink(source, destination);
      return false;
    },
  });
  for (const name of entries) {
    if (fingerprint(path.join(from,name)) !== fingerprint(path.join(to,name))) conflict(name);
  }
  fs.unlinkSync(marker);
  removeRecursive(from);
  return true;
}

module.exports = {
  POINTER_FILE,
  DEFAULT_SUBDIR,
  MIGRATABLE_ENTRIES,
  stripBom,
  readJsonSafe,
  writeJsonAtomic,
  readPointer,
  writePointer,
  defaultDataDir,
  MAC_STORAGE_NAME, macDataRoot, SOURCE_STORAGE_NAME, sourceDataRoot,
  planMigration,
  migrateProfile,
  restoreUpdateBackup,
  restoreInstallerProfile,
  scheduleMigration,
  applyMigration,
  resolveDataDir,
};
