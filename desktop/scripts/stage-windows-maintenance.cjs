'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

// Bind uninstall ownership to the built payload, not a mutable list inside the
// user's chosen installation directory. Never recurse into unrelated files.
function installedPaths(root) {
  const entries = [];
  function visit(dir) {
    for (const item of fs.readdirSync(path.join(root, dir), {withFileTypes: true})) {
      const name = dir ? dir + '/' + item.name : item.name;
      if (/[\r\n:\\]/.test(item.name) || /^user-data(?:\/|$)/i.test(name) ||
          (!item.isDirectory() && !item.isFile())) throw Error('Unsafe installer entry: ' + name);
      entries.push(name.replaceAll('/', '\\') + (item.isDirectory() ? '\\' : ''));
      if (item.isDirectory()) visit(name);
    }
  }
  visit('');
  if (!entries.includes('ChipGO.exe') || !entries.includes('resources\\app.asar'))
    throw Error('Missing Windows application payload');
  // Leave the executable and the separately embedded uninstaller available
  // for retry if an earlier removal is denied by Windows.
  return entries.filter(name => name !== 'ChipGO.exe').concat('ChipGO.exe');
}

function stageWindowsMaintenance({appOutDir, packager}) {
  const staging = path.join(packager.projectDir, '.runtime', 'nsis');
  fs.mkdirSync(staging, {recursive: true});
  const list = path.join(staging, 'windows-files.txt');
  const output = path.join(staging, 'chipgo-maintenance.exe');
  fs.writeFileSync(list, installedPaths(appOutDir).join('\n') + '\n');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/optimize+',
    '/out:' + output, '/resource:' + list + ',files', path.join(packager.projectDir, 'build', 'windows-maintenance.cs')],
    {stdio: 'inherit', windowsHide: true});
}
module.exports = {installedPaths, stageWindowsMaintenance};
