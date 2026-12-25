const assert = require('node:assert/strict');
const {win32} = require('node:path');
const {test} = require('node:test');
const {windowsVSCode} = require('../dsh-shell/editor-launcher.cjs');
const drive = 'X:' + win32.sep;

test('VS Code discovery uses the registered Windows installation', async () => {
  const installed = win32.join(drive, '应用', 'Microsoft VS Code', 'Code.exe');
  const detected = await windowsVSCode({
    env:{LOCALAPPDATA:win32.join(drive, 'Users', 'Example', 'AppData', 'Local')},
    readRegistered:async()=>['', win32.join(drive, 'Removed', 'Code.exe'), `"${installed}"`],
    exists:file=>file===installed,
  });
  assert.equal(detected, installed);
});

test('VS Code discovery accepts the CLI bin directory without launching a batch file', async () => {
  const installDir = win32.join(drive, 'Tools', 'VS Code');
  const installed = win32.join(installDir, 'Code.exe');
  const bin = win32.join(installDir, 'bin');
  const files = new Set([installed, win32.join(bin, 'code.cmd')]);
  assert.equal(await windowsVSCode({
    env:{Path:`. ;"${bin}"`}, readRegistered:async()=>[], exists:file=>files.has(file),
  }), installed);
});

test('VS Code discovery retains default installs and rejects relative PATH entries', async () => {
  const system = win32.join(drive, 'Program Files');
  const installed = win32.join(system, 'Microsoft VS Code', 'Code.exe');
  assert.equal(await windowsVSCode({
    env:{ProgramFiles:system}, readRegistered:async()=>[], exists:file=>file===installed,
  }), installed);
  assert.equal(await windowsVSCode({
    env:{PATH:'.;bin'}, readRegistered:async()=>[], exists:()=>true,
  }), null);
});
