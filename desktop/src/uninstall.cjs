'use strict';

// Uninstall targets are derived from this running installation. No path, image
// name, executable or command may be supplied by the renderer or the Agent API.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {execFile, spawn} = require('node:child_process');
const {promisify} = require('node:util');
const {freezeHost, resumeHost} = require('./runtime/maintenance.cjs');
const {readReceipt} = require('./setup/managed-runtime.cjs');
const {matchesImage} = require('../../engine/runner/image-identity.cjs');
const lock = require('../../engine/chipgo_engine/orfs-lock.json');
const runFile = promisify(execFile);

function regular(file, directory = false) {
  try {
    const stat = fs.lstatSync(file);
    return directory ? stat.isDirectory() : stat.isFile();
  } catch {
    return false;
  }
}

function appTarget(platform, exe, home, valid = regular) {
  if (platform === 'darwin') {
    const bundle = path.resolve(exe, '../../..');
    const allowed = ['/Applications', path.join(home, 'Applications')];
    if (
      allowed.includes(path.dirname(bundle)) &&
      path.basename(bundle) === 'ChipGO.app' &&
      exe === path.join(bundle, 'Contents/MacOS/ChipGO') &&
      valid(bundle, true)
    )
      return bundle;
  } else if (platform === 'win32') {
    const win = path.win32;
    const uninstaller = win.join(win.dirname(exe), 'Uninstall ChipGO.exe');
    if (
      win.isAbsolute(exe) &&
      win.basename(exe).toLowerCase() === 'chipgo.exe' &&
      valid(win.dirname(exe), true) &&
      valid(uninstaller)
    )
      return uninstaller;
  } else if (
    platform === 'linux' &&
    exe === '/opt/chipgo/chipgo' &&
    valid('/usr/bin/pkexec') &&
    valid('/usr/bin/dpkg')
  )
    return 'chipgo';
  return null;
}

function managedImage(userData, env) {
  const receipt = readReceipt(path.join(userData, 'eda-environment'));
  const endpoint = env.DOCKER_HOST;
  if (
    !env.CHIPGO_DOCKER_CLI ||
    !path.isAbsolute(env.CHIPGO_DOCKER_CLI) ||
    !/^(unix:\/\/\/|npipe:\/\/)/.test(endpoint || '') ||
    env.DOCKER_CONTEXT ||
    env.CHIPGO_RUNTIME_MANIFEST ||
    env.CHIPGO_EDA_IMAGE_SOURCE ||
    receipt?.endpoint !== endpoint ||
    receipt?.runtime?.source !== 'pull' ||
    receipt.runtime.id !== env.CHIPGO_EDA_IMAGE ||
    !matchesImage(lock.image_id, receipt.runtime.id, lock.architecture)
  )
    return null;
  return lock.image;
}

async function removeUnusedImage(ref, env, run = runFile) {
  if (ref !== lock.image) throw Error('Unknown image');
  const cli = (args) => run(env.CHIPGO_DOCKER_CLI, args, {env, windowsHide: true, timeout: 15000});
  const inspected = await cli([
    'image',
    'inspect',
    ref,
    '--format',
    '{{.Id}} {{.Os}}/{{.Architecture}}',
  ]);
  const [id, platform] = inspected.stdout.trim().split(' ');
  if (platform !== lock.architecture || !matchesImage(lock.image_id, id, platform))
    throw Error('Unknown image');
  // Include stopped containers and never force removal or prune shared layers.
  if ((await cli(['ps', '-aq', '--filter', 'ancestor=' + id])).stdout.trim())
    throw Error('Image in use');
  await cli(['image', 'rm', '--no-prune', ref]);
}

function canRecycle({app, userData, baseUserData, platform = process.platform}) {
  const trash = platform === 'darwin' ? '/usr/bin/trash' : '/usr/bin/gio';
  const profile = path.join(
    app.getPath('appData'),
    platform === 'darwin' ? 'ChipGO' : require('../package.json').name,
  );
  return (
    platform !== 'win32' &&
    userData === profile &&
    baseUserData === profile &&
    regular(profile, true) &&
    regular(trash) &&
    !fs.existsSync(path.join(profile, 'data-dir.json'))
  );
}

function planUninstall({
  app,
  userData,
  baseUserData,
  platform = process.platform,
  env = process.env,
}) {
  if (!app.isPackaged || env.EDA_STUDIO_TEST_DATA) return null;
  const target = appTarget(platform, app.getPath('exe'), app.getPath('home'));
  if (!target) return null;
  const canTrashData = canRecycle({app, userData, baseUserData, platform});
  return {platform, canTrashData, canRemoveImage: !!managedImage(userData, env)};
}

function detached(file, args, cwd, spawnProcess = spawn) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(file, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      cwd,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

// An open Electron profile can still receive writes at shutdown. Wait for the
// process to exit and check the original directory identity before recycling.
// The helper never falls back to permanent deletion if the OS trash is disabled.
function recycleAfterExit(platform, profile, launch = detached) {
  const stat = fs.lstatSync(profile, {bigint: true});
  if (platform === 'win32' || !stat.isDirectory()) throw Error('Unsafe profile');
  const check =
    platform === 'darwin' ? '/usr/bin/stat -f %d:%i "$2"' : '/usr/bin/stat -c %d:%i -- "$2"';
  const recycle = platform === 'darwin' ? '/usr/bin/trash "$2"' : '/usr/bin/gio trash -- "$2"';
  const script = [
    'set -eu',
    'n=0',
    'while kill -0 "$1" 2>/dev/null; do',
    '  n=$((n+1)); [ "$n" -lt 90 ] || exit 1; /bin/sleep 1',
    'done',
    '[ -d "$2" ] && [ ! -L "$2" ] || exit 1',
    '[ "$(' + check + ')" = "$3" ] || exit 1',
    recycle,
  ].join('\n');
  return launch(
    '/bin/sh',
    ['-c', script, 'chipgo-trash', String(process.pid), profile, stat.dev + ':' + stat.ino],
    '/',
  );
}

async function removeApplication(platform, target, {shell, run = runFile, launch = detached}) {
  if (platform === 'win32') {
    await launch(target, [], path.win32.dirname(path.win32.dirname(target)));
  } else if (platform === 'darwin') {
    await shell.trashItem(target);
    if (fs.existsSync(target)) throw Error('Application is still installed');
  } else if (platform === 'linux' && target === 'chipgo') {
    const owner = await run('/usr/bin/dpkg-query', ['--search', '/opt/chipgo/chipgo']);
    if (!/^chipgo(?::amd64)?: \/opt\/chipgo\/chipgo$/m.test(owner.stdout))
      throw Error('Unknown package owner');
    await run('/usr/bin/pkexec', ['/usr/bin/dpkg', '--purge', 'chipgo'], {maxBuffer: 1024 * 1024});
    if (fs.existsSync('/opt/chipgo/chipgo')) throw Error('Application is still installed');
  } else throw Error('Unsupported installation');
}

async function uninstall(ctx, options, operations = {}) {
  const {app, state, dialog, uiText: t, userData, log} = ctx;
  const reject = (zh, en) => ({ok: false, message: t(zh, en)});
  if (state.maintenance || state.checkingComponents || state.quitting) {
    return reject('请等待当前操作完成。', 'Wait for the current operation to finish.');
  }
  const plan = (operations.plan || planUninstall)(ctx);
  if (
    !plan ||
    !options ||
    typeof options.trashData !== 'boolean' ||
    typeof options.cleanupImage !== 'boolean' ||
    (options.trashData && !plan.canTrashData) ||
    (options.cleanupImage && !plan.canRemoveImage)
  ) {
    return reject(
      '当前安装无法执行此操作，请使用系统卸载入口。',
      'Use your system uninstaller for this installation.',
    );
  }
  state.maintenance = 'uninstall';
  let freeze,
    started = false;
  try {
    const action = t('继续卸载', 'Continue');
    const lines = [
      options.trashData
        ? t(
            '退出后，以下目录内的项目、对话和设置将移入废纸篓。',
            'Projects, conversations and settings in this folder will move to the Trash after exit.',
          ) +
          '\n' +
          userData
        : t(
            '默认保留你的项目、对话和设置。',
            'Your projects, conversations and settings are kept by default.',
          ),
    ];
    if (options.cleanupImage)
      lines.push(
        t(
          '将先移除未使用的 ChipGO 工具镜像。',
          'The unused ChipGO tool image will be removed first.',
        ),
      );
    const result = await dialog.showMessageBox(state.win, {
      type: 'warning',
      title: 'ChipGO',
      message: t('退出并卸载 ChipGO？', 'Quit and uninstall ChipGO?'),
      detail: lines.join('\n\n'),
      buttons: [t('取消', 'Cancel'), action],
      defaultId: 0,
      cancelId: 0,
    });
    if (result.response !== 1) return {ok: false, cancelled: true};
    freeze = {host: state.host, id: randomUUID()};
    if (!(await (operations.freeze || freezeHost)(ctx, freeze))) {
      return reject(
        '请先结束正在运行的任务，再卸载 ChipGO。',
        'Finish active tasks before uninstalling ChipGO.',
      );
    }
    const target = (operations.target || appTarget)(
      plan.platform,
      app.getPath('exe'),
      app.getPath('home'),
    );
    if (!target || state.quitting) throw Error('Installation changed');
    if (options.cleanupImage) {
      try {
        await (operations.removeImage || removeUnusedImage)(
          managedImage(userData, process.env),
          process.env,
        );
      } catch (error) {
        log('Uninstall kept the tool image: ' + error.message);
        return reject(
          '镜像仍在使用或 Docker 不可用。可取消勾选清理镜像后重试。',
          'The image is in use or Docker is unavailable. Deselect image cleanup and retry.',
        );
      }
    }
    await (operations.remove || removeApplication)(plan.platform, target, ctx);
    started = true;
    if (options.trashData) {
      try {
        if (!(operations.canRecycle || canRecycle)(ctx)) throw Error('Profile changed');
        await (operations.recycle || recycleAfterExit)(plan.platform, userData);
      } catch (error) {
        log('Uninstall kept the profile: ' + error.message);
        await dialog.showMessageBox(state.win, {
          type: 'info',
          message: t(
            '程序已卸载，数据目录已保留。',
            'Application removed. Your data folder was kept.',
          ),
          detail: userData,
        });
      }
    }
    return {ok: true};
  } catch (error) {
    log('Uninstall failed: ' + error.message);
    return reject(
      '未能完成卸载。请确认已授权并关闭占用文件的程序后重试。',
      'Uninstall did not finish. Check permissions, close programs using ChipGO files and retry.',
    );
  } finally {
    if (started) {
      ctx.beginQuit();
      app.quit();
    } else {
      await resumeHost(freeze, log);
      state.maintenance = null;
    }
  }
}

module.exports = {
  planUninstall,
  appTarget,
  managedImage,
  removeUnusedImage,
  removeApplication,
  recycleAfterExit,
  uninstall,
};
