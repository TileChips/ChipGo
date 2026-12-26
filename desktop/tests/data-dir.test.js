// Pure-node tests for relocatable profile storage (desktop/dsh-shell/data-dir.cjs).
//
// Every fixture lives under os.tmpdir(); the real %APPDATA% profile is never touched.
// A leading UTF-8 BOM is treated as hostile input throughout: reads must tolerate it and
// every JSON document this module writes must be BOM-free.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dataDir = require('../dsh-shell/data-dir.cjs');

const {POINTER_FILE, DEFAULT_SUBDIR} = dataDir;
const BOM = '\uFEFF';

const rm = dir => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 20});

/** Run a synchronous test body inside a throw-away directory, then remove it. */
function scratch(prefix, run, parent = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(parent, prefix));
  try {
    run(root);
  } finally {
    rm(root);
  }
}

const hasBom = file => {
  const bytes = fs.readFileSync(file);
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
};

/** Minimal Electron `app` stand-in: only isPackaged and getPath('exe') are used. */
function fakeApp({packaged = false, exe = null} = {}) {
  return {
    isPackaged: packaged,
    getPath(name) {
      if (name !== 'exe') throw Error(`unexpected getPath(${name})`);
      if (exe instanceof Error) throw exe;
      return exe;
    },
  };
}

test('exports the relocation contract and strips exactly one leading BOM', () => {
  assert.equal(POINTER_FILE, 'data-dir.json');
  assert.equal(DEFAULT_SUBDIR, 'user-data');
  assert.equal(dataDir.stripBom(BOM + '{"ok":1}'), '{"ok":1}');
  assert.equal(dataDir.stripBom('{"ok":1}'), '{"ok":1}');
  assert.equal(dataDir.stripBom(BOM + BOM + 'x'), BOM + 'x');
  assert.equal(dataDir.stripBom(''), '');
  assert.deepEqual(dataDir.MIGRATABLE_ENTRIES, [
    'settings.json', 'dsh-home', 'skills', 'harness-home', 'eda-environment', '.anonymous-user-id', 'studio',
    'workspaces', 'manual-library', 'pico-tutorial.json', 'workbench-evidence-roots.json',
    'activation.json','activation.journal','activation-snapshots','sets','components',
  ]);
});

test('readJsonSafe tolerates a BOM and fails closed for missing or corrupt documents', () => {
  scratch('eda-datadir-json-', root => {
    const file = path.join(root, 'a.json');
    const dir = path.join(root, 'user-data');
    fs.writeFileSync(file, BOM + JSON.stringify({dir}), 'utf8');
    assert.deepEqual(dataDir.readJsonSafe(file), {dir});
    assert.equal(dataDir.readJsonSafe(path.join(root, 'missing.json')), null);
    fs.writeFileSync(file, '{not json', 'utf8');
    assert.equal(dataDir.readJsonSafe(file), null);
    fs.writeFileSync(file, BOM, 'utf8');
    assert.equal(dataDir.readJsonSafe(file), null);
  });
});

test('writeJsonAtomic creates parents and writes a BOM-free, parseable document', () => {
  scratch('eda-datadir-write-', root => {
    const file = path.join(root, 'nested', 'deeper', 'settings.json');
    const first = {schema: 1, title: '中文标题', nested: [{a: true}, null]};
    dataDir.writeJsonAtomic(file, first);
    assert.equal(hasBom(file), false);
    assert.equal(fs.readFileSync(file, 'utf8').codePointAt(0), 0x7b); // '{'
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), first);
    // Overwrite in place: the new document replaces the old one atomically.
    dataDir.writeJsonAtomic(file, {schema: 2});
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {schema: 2});
    // No sibling .tmp files survive a successful write.
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')), []);
    // A non-serialisable value is rejected without clobbering the existing document.
    assert.throws(() => dataDir.writeJsonAtomic(file, undefined), TypeError);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {schema: 2});
  });
});

test('writePointer/readPointer round-trip and tolerate a hand-written BOM', () => {
  scratch('eda-datadir-pointer-', root => {
    const base = path.join(root, 'appdata', 'eda-agent-studio');
    const target = path.join(root, 'ChipGO', 'user data');
    assert.equal(dataDir.readPointer(base), null); // pointer file does not exist yet
    dataDir.writePointer(base, target);
    const pointerFile = path.join(base, POINTER_FILE);
    assert.equal(hasBom(pointerFile), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(pointerFile, 'utf8')), {dir: path.resolve(target)});
    assert.equal(dataDir.readPointer(base), path.resolve(target));
    // The recorded directory is allowed to be missing (e.g. an offline second drive).
    assert.equal(fs.existsSync(target), false);
    // A BOM injected by a text editor must not break resolution.
    fs.writeFileSync(pointerFile, BOM + JSON.stringify({dir: target}), 'utf8');
    assert.equal(dataDir.readPointer(base), path.resolve(target));
    // The bare-JSON-string form is tolerated as well.
    fs.writeFileSync(pointerFile, BOM + JSON.stringify(target), 'utf8');
    assert.equal(dataDir.readPointer(base), path.resolve(target));
  });
});

test('readPointer rejects values that would resolve unpredictably', () => {
  scratch('eda-datadir-pointer-bad-', root => {
    const base = path.join(root, 'appdata');
    fs.mkdirSync(base, {recursive: true});
    const pointerFile = path.join(base, POINTER_FILE);
    const invalid = [
      JSON.stringify({dir: 'relative/user-data'}),
      JSON.stringify({dir: ''}),
      JSON.stringify({dir: '   '}),
      JSON.stringify({dir: 42}),
      JSON.stringify({dir: null}),
      JSON.stringify(['D:/data']),
      JSON.stringify('relative'),
      JSON.stringify(123),
      '{"dir":',
      '',
      BOM,
    ];
    for (const body of invalid) {
      fs.writeFileSync(pointerFile, body, 'utf8');
      assert.equal(dataDir.readPointer(base), null, `accepted invalid pointer ${JSON.stringify(body)}`);
    }
    fs.rmSync(pointerFile, {force: true});
    assert.equal(dataDir.readPointer(base), null);
    assert.equal(dataDir.readPointer(path.join(root, 'absent')), null);
    assert.equal(dataDir.readPointer(null), null);
  });
});

test('writePointer rejects unusable arguments and null clears the override', () => {
  scratch('eda-datadir-pointer-write-', root => {
    const base = path.join(root, 'appdata');
    assert.throws(() => dataDir.writePointer(base, 'relative/data'), TypeError);
    assert.throws(() => dataDir.writePointer(base, 42), TypeError);
    assert.throws(() => dataDir.writePointer('relative-base', path.join(root, 'data')), TypeError);
    assert.equal(fs.existsSync(path.join(base, POINTER_FILE)), false);
    dataDir.writePointer(base, path.join(root, 'data'));
    assert.equal(dataDir.readPointer(base), path.resolve(root, 'data'));
    dataDir.writePointer(base, null);
    assert.equal(dataDir.readPointer(base), null);
    assert.equal(fs.existsSync(path.join(base, POINTER_FILE)), false);
    dataDir.writePointer(base, path.join(root, 'data'));
    dataDir.writePointer(base, '');
    assert.equal(dataDir.readPointer(base), null);
  });
});

test('defaultDataDir retains the portable profile only for installed Windows builds', () => {
  const exe = path.join(os.tmpdir(), 'ChipGO Application', 'ChipGO.exe');
  assert.equal(dataDir.defaultDataDir(fakeApp({packaged: true, exe}), 'win32'), path.join(path.dirname(exe), DEFAULT_SUBDIR));
  assert.equal(dataDir.defaultDataDir(fakeApp({packaged: true, exe}), 'darwin'), null);
  assert.equal(dataDir.defaultDataDir(fakeApp({packaged: true, exe}), 'linux'), null);
  assert.equal(dataDir.defaultDataDir(fakeApp({packaged: false, exe}), 'win32'), null);
  assert.equal(dataDir.defaultDataDir(null), null);
  assert.equal(dataDir.defaultDataDir({}), null);
  assert.equal(dataDir.defaultDataDir(fakeApp({packaged: true, exe: ''})), null);
  assert.equal(dataDir.defaultDataDir(fakeApp({packaged: true, exe: Error('no exe')})), null);
});

test('resolveDataDir prefers the pointer, then the packaged default, then null', () => {
  scratch('eda-datadir-resolve-', root => {
    const base = path.join(root, 'appdata');
    const packaged = fakeApp({packaged: true, exe: path.join(root, 'install', 'ChipGO.exe')});
    const dev = fakeApp({packaged: false, exe: path.join(root, 'node_modules', 'electron', 'electron.exe')});
    assert.equal(dataDir.resolveDataDir(packaged, base, 'win32'), path.join(root, 'install', DEFAULT_SUBDIR));
    assert.equal(dataDir.resolveDataDir(packaged, base, 'linux'), null);
    assert.equal(dataDir.resolveDataDir(dev, base), null);
    dataDir.writePointer(base, path.join(root, 'chosen'));
    assert.equal(dataDir.resolveDataDir(packaged, base, 'linux'), path.resolve(root, 'chosen'));
    assert.equal(dataDir.resolveDataDir(dev, base), path.resolve(root, 'chosen'));
    // A corrupt pointer degrades to the built-in default instead of throwing.
    fs.writeFileSync(path.join(base, POINTER_FILE), '{"dir":', 'utf8');
    assert.equal(dataDir.resolveDataDir(packaged, base, 'win32'), path.join(root, 'install', DEFAULT_SUBDIR));
  });
});

test('planMigration lists only whitelisted entries that exist in the source', () => {
  scratch('eda-datadir-plan-', root => {
    const from = path.join(root, 'old');
    const to = path.join(root, 'new');
    fs.mkdirSync(path.join(from, 'dsh-home', 'sessions'), {recursive: true});
    fs.writeFileSync(path.join(from, 'dsh-home', 'sessions', 'session.v4.jsonl.zstd'), 'x');
    fs.writeFileSync(path.join(from, 'settings.json'), '{}');
    fs.mkdirSync(path.join(from, 'skills'));
    fs.writeFileSync(path.join(from, '.anonymous-user-id'), 'id');
    fs.writeFileSync(path.join(from, 'dsh-host.log'), 'log');
    fs.mkdirSync(path.join(from, 'host-compile-cache'));
    assert.deepEqual(dataDir.planMigration(from, to), {
      needed: true,
      entries: ['settings.json', 'dsh-home', 'skills', '.anonymous-user-id'],
    });
    assert.equal(fs.existsSync(to), false); // planning never creates the target
    assert.deepEqual(dataDir.planMigration(from, from), {needed: false, entries: []});
    assert.deepEqual(dataDir.planMigration(path.join(root, 'absent'), to), {needed: false, entries: []});
    assert.deepEqual(dataDir.planMigration('relative/old', to), {needed: false, entries: []});
    // A logs/caches-only profile still reports the move.
    const stale = path.join(root, 'stale');
    fs.mkdirSync(stale);
    fs.writeFileSync(path.join(stale, 'dsh-host.log'), 'log');
    assert.deepEqual(dataDir.planMigration(stale, path.join(root, 'new2')), {needed: true, entries: []});
  });
});

test('migrateProfile copies whitelisted entries recursively without overwriting', () => {
  scratch('eda-datadir-migrate-', root => {
    const from = path.join(root, 'old');
    const to = path.join(root, 'new');
    fs.mkdirSync(path.join(from, 'dsh-home', 'storages'), {recursive: true});
    fs.writeFileSync(path.join(from, 'settings.json'), JSON.stringify({endpoint: 'old'}));
    fs.writeFileSync(path.join(from, 'dsh-home', 'storages', 'workspace.json'), '{"tables":{"workspaces":{}}}');
    fs.mkdirSync(path.join(from, 'skills'), {recursive: true});
    fs.writeFileSync(path.join(from, 'skills', 'eda.md'), 'skill');
    fs.mkdirSync(path.join(from, 'harness-home'), {recursive: true});
    fs.writeFileSync(path.join(from, 'harness-home', 'h.json'), '{}');
    fs.mkdirSync(path.join(from, 'eda-environment'), {recursive: true});
    fs.writeFileSync(path.join(from, 'eda-environment', 'environment.json'), '{}');
    fs.writeFileSync(path.join(from, '.anonymous-user-id'), 'uid');
    fs.mkdirSync(path.join(from, 'studio'), {recursive: true});
    fs.writeFileSync(path.join(from, 'studio', 'studio.json'), '{"sessions":[]}');
    fs.writeFileSync(path.join(from, 'dsh-host.log'), 'log');
    fs.mkdirSync(path.join(from, 'host-compile-cache'), {recursive: true});
    fs.writeFileSync(path.join(from, 'host-compile-cache', 'blob'), 'cache');
    fs.writeFileSync(path.join(from, POINTER_FILE), JSON.stringify({dir: path.join(root, 'elsewhere')}));
    // A profile that already exists in the target (fresh install, newer settings) wins.
    fs.mkdirSync(path.join(to, 'skills'), {recursive: true});
    fs.writeFileSync(path.join(to, 'skills', 'keep.md'), 'keep');
    fs.writeFileSync(path.join(to, 'settings.json'), JSON.stringify({endpoint: 'new'}));

    assert.throws(() => dataDir.migrateProfile(from,to), /Conflict/);
    assert.equal(fs.existsSync(path.join(to,'dsh-home')),false);
    for (const name of ['settings.json','skills']) fs.renameSync(path.join(to,name),path.join(root,name));
    const result = dataDir.migrateProfile(from, to);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.copied, ['settings.json', 'dsh-home', 'skills', 'harness-home', 'eda-environment', '.anonymous-user-id', 'studio']);

    assert.deepEqual(dataDir.readJsonSafe(path.join(root, 'settings.json')), {endpoint: 'new'});
    assert.deepEqual(fs.readdirSync(path.join(root, 'skills')), ['keep.md']);
    assert.equal(fs.readFileSync(path.join(root, 'skills', 'keep.md'), 'utf8'), 'keep');
    assert.equal(
      fs.readFileSync(path.join(to, 'dsh-home', 'storages', 'workspace.json'), 'utf8'),
      fs.readFileSync(path.join(from, 'dsh-home', 'storages', 'workspace.json'), 'utf8'),
    );
    assert.deepEqual(
      fs.readdirSync(path.join(to, 'dsh-home', 'storages')),
      ['workspace.json'],
    );
    assert.equal(fs.readFileSync(path.join(to, 'studio', 'studio.json'), 'utf8'), '{"sessions":[]}');
    // Logs, caches and the pointer itself are not part of the profile move.
    assert.equal(fs.existsSync(path.join(to, 'dsh-host.log')), false);
    assert.equal(fs.existsSync(path.join(to, 'host-compile-cache')), false);
    assert.equal(fs.existsSync(path.join(to, POINTER_FILE)), false);
    // The source is only read here.
    assert.deepEqual(dataDir.readJsonSafe(path.join(from, 'settings.json')), {endpoint: 'old'});
  });
});

test('migrateProfile is a no-op for the same/missing source and rejects nested directories', () => {
  scratch('eda-datadir-migrate-guard-', root => {
    const from = path.join(root, 'old');
    fs.mkdirSync(from);
    fs.writeFileSync(path.join(from, 'settings.json'), '{}');
    assert.deepEqual(dataDir.migrateProfile(from, from), {copied: [], skipped: []});
    const missing = path.join(root, 'new-missing');
    assert.deepEqual(dataDir.migrateProfile(path.join(root, 'absent'), missing), {copied: [], skipped: []});
    assert.equal(fs.existsSync(missing), false);
    // A target inside the source would recurse forever while copying the source.
    assert.throws(() => dataDir.migrateProfile(from, path.join(from, 'nested')), /数据目录不能位于另一个数据目录内部/);
    // The source may not live inside the target either.
    const outer = path.join(root, 'outer');
    const inner = path.join(outer, 'inner');
    fs.mkdirSync(inner, {recursive: true});
    assert.throws(() => dataDir.migrateProfile(inner, outer), /数据目录不能位于另一个数据目录内部/);
  });
});

test('migrateProfile recreates junctions instead of copying their targets', t => {
  scratch('eda-datadir-migrate-link-', root => {
    const from = path.join(root, 'old');
    const shared = path.join(root, 'shared-plugin');
    fs.mkdirSync(from);
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'host.mjs'), 'export {};\n');
    try {
      fs.symlinkSync(shared, path.join(from, 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      t.skip('symlinks unavailable in this environment');
      return;
    }
    const to = path.join(root, 'new');
    assert.deepEqual(dataDir.migrateProfile(from, to), {copied: ['skills'], skipped: []});
    assert.equal(fs.lstatSync(path.join(to, 'skills')).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(to, 'skills', 'host.mjs'), 'utf8'), 'export {};\n');
  });
});

test('installer restore keeps the deployed plugin when the backup contains a junction', () => {
  scratch('eda-update-backup-link-', root => {
    const backup = path.join(root, 'app.user-data-backup');
    const profile = path.join(root, 'app', 'user-data');
    const plugin = path.join(root, 'app', 'resources', 'client-plugin');
    const session = path.join('dsh-home', 'sessions', 'example.json');
    fs.mkdirSync(path.join(backup, path.dirname(session)), {recursive: true});
    fs.mkdirSync(plugin, {recursive: true});
    fs.writeFileSync(path.join(backup, '.restore-pending'), 'pending');
    fs.writeFileSync(path.join(backup, session), '{"session":"example"}');
    fs.writeFileSync(path.join(plugin, 'client.js'), 'deployed client');
    fs.symlinkSync(plugin, path.join(backup, 'client-link'), process.platform === 'win32' ? 'junction' : 'dir');

    assert.equal(dataDir.restoreUpdateBackup(backup, profile), true);
    assert.equal(fs.readFileSync(path.join(profile, session), 'utf8'), '{"session":"example"}');
    assert.equal(fs.readFileSync(path.join(plugin, 'client.js'), 'utf8'), 'deployed client');
    assert.equal(fs.existsSync(path.join(profile, '.restore-pending')), false);
    assert.equal(fs.existsSync(backup), false);
    assert.equal(dataDir.restoreUpdateBackup(backup, profile), false);
  });
});

test('installer recovery keeps a relocated profile separate from both portable conversations', () => {
  scratch('chipgo-portable-', root => {
    const install = path.join(root,'app'), backup = install+'.user-data-backup';
    const base = path.join(root,'base'), active = path.join(root,'selected');
    const target = path.join(install, dataDir.DEFAULT_SUBDIR);
    const app = {isPackaged:true, getPath:name=>name==='exe'?path.join(install,'ChipGO.exe'):active};
    for (const dir of [install,base,active,backup]) fs.mkdirSync(dir);
    dataDir.writePointer(base,active);
    fs.writeFileSync(path.join(active,'latest'),'keep');
    fs.writeFileSync(path.join(backup,'.restore-pending'),'');
    const files = ['dsh-home/sessions/first.jsonl','dsh-home/sessions/second.jsonl','workspaces/project/note'];
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(backup,file)),{recursive:true});
      fs.writeFileSync(path.join(backup,file),file);
    }
    assert.equal(dataDir.restoreInstallerProfile(app,'darwin'),false);
    assert.equal(dataDir.restoreInstallerProfile({...app,isPackaged:false},'win32'),false);
    assert.equal(dataDir.restoreInstallerProfile(app,'win32'),true);
    assert.equal(dataDir.restoreInstallerProfile(app,'win32'),false);
    for (const file of files) assert.equal(fs.readFileSync(path.join(target,file),'utf8'),file);
    assert.equal(dataDir.readPointer(base),active);
    assert.deepEqual(fs.readdirSync(active),['latest']);
    assert.equal(fs.readFileSync(path.join(active,'latest'),'utf8'),'keep');
  });
});

test('an installer backup cannot be redirected into a linked project', () => {
  scratch('chipgo-portable-link-', root => {
    const backup = path.join(root,'app.user-data-backup'), project = path.join(root,'project');
    const target = path.join(root,'target');
    fs.mkdirSync(backup);
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(backup,'.restore-pending'),'');
    fs.writeFileSync(path.join(backup,'session'),'preserve');
    fs.symlinkSync(project,target,'junction');
    assert.throws(()=>dataDir.restoreUpdateBackup(backup,target),/real profile directories/);
    assert.equal(fs.readFileSync(path.join(backup,'session'),'utf8'),'preserve');
    assert.deepEqual(fs.readdirSync(project),[]);
  });
});

test('restart copies late writes, workspaces, manuals and sessions without cleaning old paths', () => {
  scratch('eda-profile-', root => {
    const target = path.join(root,'new'), base = path.join(root,'base');
    fs.mkdirSync(base);
    fs.mkdirSync(path.join(target,'dsh-home'),{recursive:true});
    dataDir.scheduleMigration(base,base,target);
    assert.equal(dataDir.readPointer(base), null);
    const files = ['dsh-home/sessions/session.jsonl','workspaces/default-workspace/top.v',
      'manual-library/imports/a.pdf','pico-tutorial.json','workbench-evidence-roots.json'];
    for (const name of [...files,'unknown']) {
      fs.mkdirSync(path.dirname(path.join(base,name)),{recursive:true});
      fs.writeFileSync(path.join(base,name),name);
    }
    dataDir.applyMigration(base,base);
    assert.equal(dataDir.resolveDataDir(fakeApp(),base),fs.realpathSync(target));
    assert.equal(dataDir.applyMigration(base,target),null);
    for (const name of files) {
      for (const dir of [target,base]) assert.equal(fs.readFileSync(path.join(dir,name),'utf8'),name);
    }
    assert.equal(fs.readFileSync(path.join(base,'unknown'),'utf8'),'unknown');
  });
});

test('copy interruption, changed source and pointer failure preserve the active profile', t => {
  scratch('eda-profile-', root => {
    const base = path.join(root,'base'), from = path.join(root,'current'), target = path.join(root,'new');
    dataDir.writePointer(base,from);
    fs.mkdirSync(from);
    const file = path.join(from,'settings.json');
    fs.writeFileSync(file,'first');
    dataDir.scheduleMigration(base,from,target);
    const copy = fs.copyFileSync;
    const broken = t.mock.method(fs,'copyFileSync',()=>{throw Error('disk full');});
    assert.throws(()=>dataDir.applyMigration(base,from),/disk full/);
    broken.mock.restore();
    const changed = t.mock.method(fs,'copyFileSync',(...args)=>{copy(...args);fs.writeFileSync(file,'latest');});
    assert.throws(()=>dataDir.applyMigration(base,from),/changed/);
    changed.mock.restore();
    assert.equal(dataDir.readPointer(base),from);
    assert.equal(fs.readFileSync(file,'utf8'),'latest');
    assert.throws(()=>dataDir.applyMigration(base,from),/Conflict/);
    assert.equal(fs.readFileSync(path.join(target,'settings.json'),'utf8'),'first');
    const next = path.join(root,'other');
    dataDir.scheduleMigration(base,from,next);
    const rename = t.mock.method(fs,'renameSync',()=>{throw Error('pointer locked');});
    assert.throws(()=>dataDir.applyMigration(base,from),/pointer locked/);
    rename.mock.restore();
    assert.equal(dataDir.readPointer(base),from);
    dataDir.applyMigration(base,from);
    assert.equal(dataDir.readPointer(base),fs.realpathSync(next));
  });
});

test('overlap through a directory alias and conflicting installer backups fail closed', () => {
  scratch('eda-profile-', root => {
    const base = path.join(root,'base'), alias = path.join(root,'alias');
    fs.mkdirSync(base);
    fs.symlinkSync(base,alias,'junction');
    assert.throws(()=>dataDir.scheduleMigration(base,base,path.join(alias,'nested')),/Overlapping/);
    const backup = path.join(root,'app.user-data-backup');
    fs.mkdirSync(backup);
    fs.writeFileSync(path.join(backup,'.restore-pending'),'');
    for (const dir of [base,backup]) fs.writeFileSync(path.join(dir,'settings.json'),dir);
    assert.throws(()=>dataDir.restoreUpdateBackup(backup,base),/Conflict/);
    for (const dir of [base,backup]) assert.equal(fs.readFileSync(path.join(dir,'settings.json'),'utf8'),dir);
  });
});

test('migrateProfile preserves dangling links instead of aborting the whole move', () => {
  scratch('eda-datadir-dangling-', root => {
    const from = path.join(root, 'from');
    const to = path.join(root, 'to');
    const deep = path.join(from, 'dsh-home', 'profiles', 'p', 'plugin-link-backups', 'scope');
    fs.mkdirSync(deep, {recursive: true});
    fs.writeFileSync(path.join(from, 'dsh-home', 'config.yaml'), 'a: 1\n');
    // Stale plugin backups can leave a link pointing at a removed target; that must not stop
    // the settings/session store from being relocated.
    try {
      fs.symlinkSync(path.join(root, 'removed-target'), path.join(deep, 'dsh-client-ui-eda'), 'junction');
    } catch {
      return; // junction creation unavailable (non-admin sandbox): covered by lstat skip test
    }
    const result = dataDir.migrateProfile(from, to);
    assert.deepEqual(result.copied, ['dsh-home']);
    assert.equal(fs.readFileSync(path.join(to, 'dsh-home', 'config.yaml'), 'utf8'), 'a: 1\n');
  });
});

test('macOS creates only the current profile and keeps other data isolated', {skip:process.platform === 'win32'}, () => {
  scratch('chipgo-profile-', appData => {
    const other = path.join(appData, require('../package.json').name);
    const root = path.join(appData, 'ChipGO');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'history'), 'saved');
    assert.equal(dataDir.macDataRoot(appData), root);
    assert.ok(fs.lstatSync(root).isDirectory());
    assert.ok(fs.lstatSync(other).isDirectory());
    assert.deepEqual(fs.readdirSync(root), []);
    assert.deepEqual(fs.readdirSync(other), ['history']);
    assert.equal(fs.readFileSync(path.join(other, 'history'), 'utf8'), 'saved');
    fs.writeFileSync(path.join(root, 'settings.json'), '{}');
    assert.equal(dataDir.macDataRoot(appData), root);
    assert.deepEqual(fs.readdirSync(root), ['settings.json']);
  }, '/tmp');
  scratch('chipgo-fresh-', appData => {
    assert.equal(dataDir.macDataRoot(appData),path.join(appData,'ChipGO'));
    assert.deepEqual(fs.readdirSync(appData), ['ChipGO']);
  });
});

test('source and installed desktops start with separate profiles, registries and migration pointers', () => {
  scratch('chipgo-profiles-', appData => {
    const installed = dataDir.macDataRoot(appData);
    const workspace = path.join(installed, 'dsh-home', 'storages', 'workspace.json');
    fs.mkdirSync(path.dirname(workspace), {recursive: true});
    fs.writeFileSync(workspace, '{}');
    dataDir.writePointer(installed, path.join(appData, 'relocated'));
    const source = dataDir.sourceDataRoot(appData);
    assert.notEqual(fs.realpathSync(source), fs.realpathSync(installed));
    assert.deepEqual(fs.readdirSync(source), []);
    assert.equal(dataDir.readPointer(source), null);
    assert.equal(fs.readFileSync(workspace, 'utf8'), '{}');
  });
});

test('Windows first start adopts an existing portable profile only when the base is empty', () => {
  scratch('eda-portable-', root => {
    const base = path.join(root,'base'), portable = path.join(root,'portable');
    fs.mkdirSync(base);
    fs.mkdirSync(portable);
    fs.writeFileSync(path.join(portable,'settings.json'),'portable');
    dataDir.applyMigration(base,base,portable);
    assert.equal(dataDir.readPointer(base),portable);
    dataDir.writePointer(base,null);
    fs.writeFileSync(path.join(base,'settings.json'),'base');
    assert.throws(()=>dataDir.applyMigration(base,base,portable),/Conflict/);
    assert.equal(dataDir.readPointer(base),null);
    assert.equal(fs.readFileSync(path.join(portable,'settings.json'),'utf8'),'portable');
    assert.equal(fs.readFileSync(path.join(base,'settings.json'),'utf8'),'base');
  });
});
