'use strict';

const {execFile, spawn} = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const runFile = require('node:util').promisify(execFile);

// Waiting for spawn matters: a blocked file or missing executable must not
// close the application and strand the user with no installer.
function launchDetached(file, args, spawnImpl) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(file, args, {detached: true, stdio: 'ignore', windowsHide: true});
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve(child);
    });
  });
}

function launchWindowsInstaller(file, {spawnImpl = spawn} = {}) {
  return launchDetached(file, ['/S', '--force-run'], spawnImpl);
}

// Both moves are on the installation volume. The old application remains
// available until Launch Services accepts the replacement. Arguments are
// passed as separate argv entries, never interpolated into shell source.
const macSwap = `set -eu
target=$1
stage=$2
pid=$3
backup="$stage/previous.app"
while kill -0 "$pid" 2>/dev/null; do sleep 0.25; done
if ! /bin/mv "$target" "$backup"; then
  /bin/rm -rf "$stage"
  /usr/bin/open "$target"
  exit 1
fi
if /bin/mv "$stage/next.app" "$target"; then
  if /usr/bin/open "$target"; then
    /bin/rm -rf "$stage"
    exit 0
  fi
  /bin/mv "$target" "$stage/next.app"
fi
/bin/mv "$backup" "$target"
/bin/rm -rf "$stage"
/usr/bin/open "$target"
exit 1
`;

// Prepare and verify the application while the old UI can still report
// errors (including a read-only /Applications or a full disk). Only the
// short rename-and-reopen step needs to happen after Electron exits.
async function launchMacInstaller(
  {file, extension, version, directory},
  {executable = process.execPath, spawnImpl = spawn, run = runFile} = {},
) {
  const target = path.resolve(executable, '..', '..', '..');
  if (path.extname(target) !== '.app' || !(await fs.lstat(target)).isDirectory())
    throw Error('Expected an installed macOS application');
  const stage = await fs.mkdtemp(path.join(path.dirname(target), '.chipgo-update-'));
  const next = path.join(stage, 'next.app');
  const mount = path.join(directory, 'image');
  let mounted = false;
  try {
    await fs.mkdir(mount);
    if (extension === '.dmg') {
      await run('/usr/bin/hdiutil', [
        'attach',
        '-nobrowse',
        '-readonly',
        '-mountpoint',
        mount,
        file,
      ]);
      mounted = true;
    } else {
      await run('/usr/bin/ditto', ['-x', '-k', file, mount]);
    }
    const source = path.join(mount, 'ChipGO.app');
    if (!(await fs.lstat(source)).isDirectory()) throw Error('Invalid ChipGO application');
    const plist = path.join(source, 'Contents', 'Info.plist');
    for (const [key, expected] of [
      ['CFBundleShortVersionString', version],
      ['CFBundleIdentifier', 'org.agenticeda.studio'],
    ]) {
      const {stdout} = await run('/usr/libexec/PlistBuddy', ['-c', 'Print :' + key, plist]);
      if (stdout.trim() !== expected) throw Error('Unexpected macOS application ' + key);
    }
    await run('/usr/bin/ditto', [source, next]);
    await run('/usr/bin/codesign', ['--verify', '--strict', next]);
    if (mounted) {
      await run('/usr/bin/hdiutil', ['detach', mount]);
      mounted = false;
    }
    return await launchDetached(
      '/bin/sh',
      ['-c', macSwap, 'chipgo-update', target, stage, String(process.pid)],
      spawnImpl,
    );
  } catch (error) {
    await fs.rm(stage, {recursive: true, force: true}).catch(() => {});
    if (mounted) await run('/usr/bin/hdiutil', ['detach', '-force', mount]).catch(() => {});
    throw error;
  }
}

function ubuntuUpdateAvailable() {
  return (
    process.platform === 'linux' &&
    process.arch === 'x64' &&
    require('node:fs').existsSync('/usr/bin/pkexec') &&
    require('node:fs').existsSync('/usr/bin/apt-get')
  );
}

async function launchInstaller(download, app) {
  if (process.platform === 'win32') return launchWindowsInstaller(download.file);
  if (process.platform === 'darwin') return launchMacInstaller(download);
  if (!ubuntuUpdateAvailable()) throw Error('Ubuntu update tools are unavailable');
  await runFile('/usr/bin/pkexec', ['/usr/bin/apt-get', 'install', '-y', '--', download.file], {
    maxBuffer: 1024 * 1024,
  });
  app.relaunch();
}

module.exports = {
  launchWindowsInstaller,
  launchMacInstaller,
  launchInstaller,
  ubuntuUpdateAvailable,
};
