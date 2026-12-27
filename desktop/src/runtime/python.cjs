'use strict';

const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const lock = require('./python-lock.json');

function bundledPython(resources, target = process.platform + '-' + process.arch) {
  if (!lock.targets[target]) throw Error('Unsupported Python target: ' + target);
  const minor = lock.version.split('.').slice(0,2).join('.');
  const root = path.join(resources, 'python-runtime');
  const exe = path.join(root, target.startsWith('win32-') ? 'python.exe' : 'bin/python' + minor);
  if (!fs.lstatSync(exe, {throwIfNoEntry:false})?.isFile())
    throw Error('Incomplete ChipGO Python runtime: ' + exe);
  return exe;
}

function verifyPython(resources, target) {
  const exe = bundledPython(resources, target);
  if (target === process.platform + '-' + process.arch) {
    const root = path.join(resources, 'python-runtime');
    const result = execFileSync(exe, ['-I','-B','-S','-c',
      'import sys,platform,ssl,sqlite3,ctypes,hashlib,json; print(json.dumps([platform.python_version(),sys.prefix]))'],
      {encoding:'utf8', windowsHide:true, timeout:60000});
    const [version, prefix] = JSON.parse(result);
    if (version !== lock.version || fs.realpathSync(prefix) !== fs.realpathSync(root))
      throw Error('Unexpected ChipGO Python runtime');
  }
  return exe;
}

module.exports = {lock, bundledPython, verifyPython};
