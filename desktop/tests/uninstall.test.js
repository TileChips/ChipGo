const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  appTarget,
  planUninstall,
  uninstall,
  removeApplication,
  managedImage,
  removeUnusedImage,
  recycleAfterExit,
} = require('../src/uninstall.cjs');
const lock = require('../../engine/chipgo_engine/orfs-lock.json');
function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-uninstall-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}
test('only the active packaged installation is eligible', (t) => {
  const home = temp(t);
  const root = path.join(home, 'Applications', 'ChipGO.app');
  fs.mkdirSync(root, {recursive: true});
  const exe = path.join(root, 'Contents', 'MacOS', 'ChipGO');
  const app = {getPath: (key) => ({home, exe, appData: home})[key], isPackaged: true};
  const userData = path.join(home, 'ChipGO');
  fs.mkdirSync(userData);
  const ctx = {app, userData, baseUserData: userData, env: {}, platform: 'darwin'};
  assert.equal(appTarget('darwin', exe, home), root);
  assert.equal(
    appTarget('darwin', exe.replace('ChipGO.app', 'Other.app'), home, () => true),
    null,
  );
  assert.equal(planUninstall({...ctx, env: {EDA_STUDIO_TEST_DATA: userData}}), null);
  assert.equal(planUninstall({...ctx, app: {isPackaged: false}}), null);
  assert.equal(planUninstall({...ctx, userData: home}).canTrashData, false);
  fs.writeFileSync(path.join(userData, 'data-dir.json'), '{}');
  assert.equal(planUninstall(ctx).canTrashData, false);
  assert.equal(
    appTarget('linux', '/opt/chipgo/chipgo', home, () => true),
    'chipgo',
  );
  assert.equal(
    appTarget('linux', '/opt/local/chipgo', home, () => true),
    null,
  );
  const winExe = path.win32.join('X' + ':\\', '测试', 'ChipGO.exe');
  assert.equal(
    appTarget('win32', winExe, home, () => true),
    path.win32.join(path.win32.dirname(winExe), 'Uninstall ChipGO.exe'),
  );
  assert.equal(
    appTarget('win32', winExe, home, () => false),
    null,
  );
});
function session() {
  const calls = [];
  const ctx = {
    uiText: (_zh, en) => en,
    log: () => {},
    userData: 'profile',
    app: {getPath: () => '', quit: () => calls.push('quit')},
    beginQuit: () => calls.push('begin'),
    state: {host: {componentControl: async (type) => calls.push(type)}},
    dialog: {
      showMessageBox: async (_window, options) => {
        assert.equal(options.defaultId, 0);
        calls.push('confirm');
        return {response: 1};
      },
    },
  };
  const ops = {
    plan: () => ({platform: 'darwin', canTrashData: true, canRemoveImage: true}),
    target: () => 'app',
    freeze: async () => {
      calls.push('freeze');
      return true;
    },
    remove: async () => calls.push('remove'),
    canRecycle: () => true,
    recycle: async () => calls.push('trash'),
    removeImage: async () => calls.push('image'),
  };
  return {ctx, calls, ops};
}
const keep = {trashData: false, cleanupImage: false};
test('uninstall keeps projects, preferences and Docker unless individually selected', async () => {
  const {ctx, calls, ops} = session();
  assert.deepEqual(await uninstall(ctx, keep, ops), {ok: true});
  assert.deepEqual(calls, ['confirm', 'freeze', 'remove', 'begin', 'quit']);
});
test('the native confirmation defaults to cancel and cancellation never touches files', async () => {
  const {ctx, calls, ops} = session();
  ctx.dialog.showMessageBox = async () => ({response: 0});
  assert.ok((await uninstall(ctx, keep, ops)).cancelled);
  assert.equal(ctx.state.maintenance, null);
  assert.deepEqual(calls, []);
});
test('rejects racing updates, invalid cleanup requests and running tasks', async () => {
  const {ctx, calls, ops} = session();
  ctx.state.maintenance = 'update';
  assert.equal((await uninstall(ctx, keep, ops)).ok, false);
  ctx.state.maintenance = null;
  assert.equal((await uninstall(ctx, {trashData: 'true', cleanupImage: false}, ops)).ok, false);
  assert.equal(
    (
      await uninstall(
        ctx,
        {...keep, trashData: true},
        {...ops, plan: () => ({canTrashData: false})},
      )
    ).ok,
    false,
  );
  assert.deepEqual(calls, []);
  assert.equal((await uninstall(ctx, keep, {...ops, freeze: async () => false})).ok, false);
  assert.deepEqual(calls, ['confirm', 'component-resume']);
});
test('uninstall failure releases the host, retains the profile and permits retry', async () => {
  const {ctx, calls, ops} = session();
  assert.equal(
    (
      await uninstall(
        ctx,
        {...keep, trashData: true},
        {
          ...ops,
          remove: async () => {
            throw Error('locked');
          },
        },
      )
    ).ok,
    false,
  );
  assert.deepEqual(calls, ['confirm', 'freeze', 'component-resume']);
  assert.ok((await uninstall(ctx, {trashData: true, cleanupImage: true}, ops)).ok);
  assert.deepEqual(calls.slice(-7), [
    'confirm',
    'freeze',
    'image',
    'remove',
    'trash',
    'begin',
    'quit',
  ]);
});
test('profile recycling passes literal path arguments, waits for exit, and never falls back to rm', async (t) => {
  const profile = path.join(temp(t), "用户's Folder $()");
  fs.mkdirSync(profile);
  for (const platform of ['linux', 'darwin']) {
    const args = await recycleAfterExit(platform, profile, async (_, argv) => argv);
    assert.equal(args[4], profile);
    assert.ok(args[1].includes('kill -0'));
    assert.ok(args[1].includes('trash'));
    assert.doesNotMatch(args[1], /\brm\b/);
    assert.ok(!args[1].includes(profile));
  }
  assert.throws(() => recycleAfterExit('win32', profile));
});
test('Ubuntu checks the DEB owner, Windows invokes only the interactive uninstaller', async () => {
  const calls = [];
  await assert.rejects(
    removeApplication('linux', 'chipgo', {
      run: async () => ({stdout: 'another: /opt/chipgo/chipgo'}),
    }),
    /Unknown package/,
  );
  if (!fs.existsSync('/opt/chipgo/chipgo')) {
    await removeApplication('linux', 'chipgo', {
      run: async (exe, args) => {
        calls.push([exe, args]);
        return {stdout: 'chipgo: /opt/chipgo/chipgo\n'};
      },
    });
    assert.deepEqual(calls.at(-1), ['/usr/bin/pkexec', ['/usr/bin/dpkg', '--purge', 'chipgo']]);
  }
  await removeApplication('win32', 'Uninstall ChipGO.exe', {
    launch: async (file, args) => calls.push([file, args]),
  });
  assert.deepEqual(calls.at(-1), ['Uninstall ChipGO.exe', []]);
});
test('only the verified local pulled image can be removed and any container blocks removal', async (t) => {
  const profile = temp(t),
    root = path.join(profile, 'eda-environment');
  fs.mkdirSync(root);
  const env = {
    DOCKER_HOST: 'unix:///var/run/docker.sock',
    CHIPGO_DOCKER_CLI: path.join(profile, 'docker'),
    CHIPGO_EDA_IMAGE: lock.image_id,
  };
  fs.writeFileSync(
    path.join(root, 'ready.json'),
    JSON.stringify({endpoint: env.DOCKER_HOST, runtime: {id: lock.image_id, source: 'pull'}}),
  );
  assert.equal(managedImage(profile, env), lock.image);
  assert.equal(managedImage(profile, {...env, DOCKER_HOST: 'ssh://other'}), null);
  assert.equal(managedImage(profile, {...env, CHIPGO_EDA_IMAGE_SOURCE: 'build'}), null);
  const calls = [];
  let inUse = true;
  const run = async (file, args) => {
    calls.push(args);
    return {
      stdout:
        args[1] === 'inspect'
          ? lock.image_id + ' ' + lock.architecture
          : args[0] === 'ps' && inUse
            ? 'busy'
            : '',
    };
  };
  await assert.rejects(removeUnusedImage(lock.image, env, run), /in use/);
  assert.equal(calls.length, 2);
  inUse = false;
  await removeUnusedImage(lock.image, env, run);
  assert.deepEqual(calls.at(-1), ['image', 'rm', '--no-prune', lock.image]);
  await assert.rejects(removeUnusedImage('other', env, run), /Unknown image/);
});
