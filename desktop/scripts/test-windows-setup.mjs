// Exercise the actual release EXE only on a disposable GitHub-hosted runner.
// Never register/unregister an application on a developer's workstation.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {windowsInstallDirectories} from './agent-api-discovery.mjs';
import {restoreInstallerProfile} from '../tooling/local.mjs';

const {GITHUB_ACTIONS, RUNNER_ENVIRONMENT, RUNNER_TEMP} = process.env;
assert.ok(process.platform === 'win32' && GITHUB_ACTIONS === 'true' &&
  RUNNER_ENVIRONMENT === 'github-hosted' && RUNNER_TEMP, 'Requires a disposable Windows runner');
assert.deepEqual(windowsInstallDirectories(), [], 'Refusing to replace an existing installation');
const installer = path.resolve(process.argv[2]);
assert.ok(fs.statSync(installer).isFile());
const temp = fs.mkdtempSync(path.join(RUNNER_TEMP, 'chipgo-nsis-'));
const root = path.join(temp, 'ChipGO');
const profile = path.join(root, 'user-data');
const app = path.join(root, 'ChipGO.exe');
const uninstaller = path.join(root, 'Uninstall ChipGO.exe');
const backup = root + '.user-data-backup';
const project = path.join('workspaces', '会话 A', 'project.txt');
const external = path.join(temp, 'external');
const marker = 'keep my project';
const registration = () => windowsInstallDirectories().map(dir => dir.toLowerCase());
const run = (file, args) => execFileSync(file, args, {
  timeout: 240000, stdio: 'inherit', windowsHide: true, cwd: temp,
});
function install() {
  run(installer, ['/S', '/currentuser', '/D=' + root]);
  assert.equal(fs.statSync(app).isFile(), true);
  assert.equal(fs.statSync(uninstaller).isFile(), true);
  assert.deepEqual(registration(), [root.toLowerCase()]);
}
function remove() {
  // Same NSIS command as an upgrade, without --updated. Running a copy with
  // _?= makes the process synchronous so its actual exit status is observable.
  const copy = path.join(temp, 'test-uninstaller.exe');
  fs.copyFileSync(uninstaller, copy);
  run(copy, ['/S', '/currentuser', '_?=' + root]);
}
install();
fs.mkdirSync(path.dirname(path.join(profile, project)), {recursive: true});
fs.writeFileSync(path.join(profile, project), marker);
fs.writeFileSync(path.join(profile, 'chipgo-update-drafts.json'), '[]');
fs.writeFileSync(path.join(root, 'unrelated.txt'), marker);
fs.mkdirSync(external);
fs.writeFileSync(path.join(external, 'outside.txt'), marker);
fs.symlinkSync(external, path.join(root, 'external-link'), 'junction');
run(installer, ['/S', '/currentuser']);
assert.equal(fs.readFileSync(path.join(profile, project), 'utf8'), marker);
assert.equal(fs.readFileSync(path.join(profile, 'chipgo-update-drafts.json'), 'utf8'), '[]');
assert.equal(fs.existsSync(backup), false);
assert.deepEqual(registration(), [root.toLowerCase()]);
console.log('Installed and upgraded in place without moving profile data');

// Conflicting user backups must fail closed and leave a working retry path.
fs.mkdirSync(backup);
fs.writeFileSync(path.join(backup, 'existing.txt'), marker);
assert.throws(remove, error => error.status !== null && error.status !== 0);
assert.equal(fs.readFileSync(path.join(backup, 'existing.txt'), 'utf8'), marker);
assert.equal(fs.readFileSync(path.join(profile, project), 'utf8'), marker);
assert.equal(fs.existsSync(app) && fs.existsSync(uninstaller), true);
assert.deepEqual(registration(), [root.toLowerCase()]);
fs.renameSync(backup, path.join(temp, 'earlier-backup'));
remove();
assert.equal(fs.existsSync(app) || fs.existsSync(uninstaller), false);
assert.deepEqual(registration(), []);
assert.equal(fs.readFileSync(path.join(backup, project), 'utf8'), marker);
assert.equal(fs.readFileSync(path.join(root, 'unrelated.txt'), 'utf8'), marker);
assert.equal(fs.readFileSync(path.join(external, 'outside.txt'), 'utf8'), marker);
fs.unlinkSync(path.join(root, 'external-link'));
fs.unlinkSync(path.join(root, 'unrelated.txt'));
assert.deepEqual(fs.readdirSync(root), [], 'Unexpected application residue after uninstall');
fs.rmdirSync(root);
console.log('Uninstalled, kept profile and external files, removed registered program files');

install();
assert.equal(restoreInstallerProfile({isPackaged: true, getPath: () => app}, 'win32'), true);
assert.equal(fs.readFileSync(path.join(profile, project), 'utf8'), marker);
remove();
assert.equal(fs.existsSync(root), false);
assert.deepEqual(registration(), []);
fs.rmSync(temp, {recursive: true, force: true});
console.log('Reinstalled, restored original project and verified clean removal');
