const fs = require('node:fs');
const {win32: path} = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');

const exec = promisify(execFile);
const appPathsScript = String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
foreach ($hive in 'CurrentUser', 'LocalMachine') {
  foreach ($view in 'Registry64', 'Registry32') {
    $root = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
    try {
      $key = $root.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\App Paths\Code.exe')
      if ($key) { try { $key.GetValue('') } finally { $key.Dispose() } }
    } finally { $root.Dispose() }
  }
}
`;

async function registeredCodeExecutables(env) {
  const systemRoot = env.SystemRoot || env.WINDIR;
  if (!systemRoot || !path.isAbsolute(systemRoot)) return [];
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const {stdout} = await exec(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(appPathsScript, 'utf16le').toString('base64')], {timeout:4000, windowsHide:true});
    return stdout.split(/\r?\n/);
  } catch { return []; }
}

function isFile(file) {
  try { return fs.statSync(file, {throwIfNoEntry:false})?.isFile() === true; }
  catch { return false; }
}

async function windowsVSCode({env=process.env, readRegistered=registeredCodeExecutables, exists=isFile}={}) {
  const clean = value => value.trim().replace(/^"(.*)"$/, '$1');
  const absolute = value => typeof value==='string' && path.isAbsolute(clean(value));
  const registered = (await readRegistered(env)).filter(absolute).map(clean).find(exists);
  if (registered) return registered;

  const programDirs = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']];
  const localPrograms = absolute(env.LOCALAPPDATA) ? [path.join(clean(env.LOCALAPPDATA), 'Programs')] : [];
  const installed = [...localPrograms, ...programDirs.filter(absolute).map(clean)]
    .map(dir=>path.join(dir, 'Microsoft VS Code', 'Code.exe')).find(exists);
  if (installed) return installed;

  for (const entry of (env.PATH || env.Path || '').split(path.delimiter).filter(absolute).map(clean)) {
    const direct = path.join(entry, 'Code.exe');
    if (exists(direct)) return direct;
    // The installer normally adds the bin directory, which only contains the CLI shim.
    if (path.basename(entry).toLowerCase()!=='bin' || !exists(path.join(entry,'code.cmd'))) continue;
    const sibling = path.join(path.dirname(entry), 'Code.exe');
    if (exists(sibling)) return sibling;
  }
  return null;
}

module.exports = {windowsVSCode};
