'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const test = require('node:test');
const {installedPaths} = require('../scripts/stage-windows-maintenance.cjs');

function payload(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-windows-inventory-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  fs.mkdirSync(path.join(dir, 'resources'));
  fs.writeFileSync(path.join(dir, 'ChipGO.exe'), 'application');
  fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'application');
  return dir;
}

test('the Windows maintenance inventory covers long paths and retains the executable until last', t => {
  const root = payload(t);
  const nested = path.join('resources', ...Array(15).fill('a-long-dependency-name'));
  fs.mkdirSync(path.join(root, nested), {recursive:true});
  fs.writeFileSync(path.join(root, nested, '组件.js'), 'payload');
  const list = installedPaths(root);
  assert.equal(list.at(-1), 'ChipGO.exe');
  assert.ok(list.indexOf('resources\\') >= 0);
  assert.ok(list.indexOf('resources\\') < list.indexOf('resources\\app.asar'));
  assert.ok(list.includes(path.join(nested, '组件.js').replaceAll('/', '\\')));
  fs.writeFileSync(path.join(root, 'workspace.txt'), 'extra');
  assert.ok(!list.includes('workspace.txt'));
});

test('profile data and junctions cannot be embedded as owned program files', t => {
  const root = payload(t);
  const profile = path.join(root, 'USER-DATA');
  fs.mkdirSync(profile);
  assert.throws(() => installedPaths(root), /Unsafe installer entry/);
  fs.rmdirSync(profile);
  const outside = payload(t);
  fs.symlinkSync(outside, path.join(root, 'resources', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => installedPaths(root), /Unsafe installer entry/);
});

test('Windows uninstall never recursively deletes the selected directory or force-kills workspace programs', () => {
  const script = fs.readFileSync(path.join(__dirname, '../build/installer.nsh'), 'utf8');
  assert.doesNotMatch(script, /RMDir\s+\/r|Stop-Process|taskkill/i);
  assert.match(script, /ChipGOMaintain check[\s\S]*?PRESERVE_USER_DATA[\s\S]*?ChipGOMaintain remove/);
  assert.ok(script.indexOf('ChipGOMaintain upgrade') < script.indexOf('DeleteRegValue SHELL_CONTEXT'));
});
