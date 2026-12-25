import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {readConnection, fetchLocalApi} from '../dsh-shell/api-connection.cjs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {DEFAULT_SUBDIR, MAC_STORAGE_NAME, SOURCE_STORAGE_NAME, readPointer} from '../dsh-shell/data-dir.cjs';

const {name, build} = createRequire(import.meta.url)('../package.json');

function installerGuid() {
  if (build.nsis.guid) return build.nsis.guid;
  // electron-builder's NSIS UUID v5 namespace, applied to the packaged app ID.
  const namespace = Buffer.from('50e065bc313411e69bab38c9862bdaf3', 'hex');
  const bytes = createHash('sha1').update(namespace).update(build.appId).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const id = bytes.subarray(0, 16).toString('hex');
  return [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-');
}

export function windowsInstallDirectories(query = execFileSync, env = process.env) {
  const executable = path.win32.join(env.SystemRoot || env.WINDIR || '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!path.win32.isAbsolute(executable)) return [];
  const guid = installerGuid().replaceAll("'", "''");
  // Read only the installer's keys. Explicit UTF-8 keeps non-ASCII directories intact.
  const script = `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$locations = foreach ($hive in 'CurrentUser','LocalMachine') {
  foreach ($view in 'Registry64','Registry32') {
    try {
      $root = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
      try {
        foreach ($key in 'Software\\${guid}', 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}') {
          $record = $root.OpenSubKey($key)
          if ($record) {
            try { $record.GetValue('InstallLocation') } finally { $record.Dispose() }
          }
        }
      } finally { $root.Dispose() }
    } catch {}
  }
}
ConvertTo-Json -Compress -InputObject @($locations)
`;
  try {
    const result = query(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], {
      encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const directories = JSON.parse(result);
    if (!Array.isArray(directories)) return [];
    return [...new Set(directories.flatMap(value =>
      typeof value === 'string' && path.win32.isAbsolute(value.trim()) ? [value.trim()] : []))];
  } catch {
    return [];
  }
}

function defaultDataRoot(env) {
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), name);
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', MAC_STORAGE_NAME);
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), name);
}

export function discoveryFiles({connection, env = process.env, defaultRoot, sourceRoot, installDirectories} = {}) {
  const fromHost = home => path.resolve(home, 'eda-agent-api', 'connection.json');
  if (connection) return {explicit: true, files: [path.resolve(connection)]};
  if (env.DSH_HOME) return {explicit: true, files: [fromHost(env.DSH_HOME)]};
  const fromProfile = root => fromHost(path.join(root, 'dsh-home'));
  if (env.EDA_STUDIO_TEST_DATA) return {explicit: true, files: [fromProfile(env.EDA_STUDIO_TEST_DATA)]};
  const installs = installDirectories ?? (process.platform === 'win32' ? windowsInstallDirectories(undefined, env) : []);
  // With two desktops open, require a choice instead of silently targeting the installed app.
  const installed = defaultRoot ?? defaultDataRoot(env);
  const source = sourceRoot ?? (!defaultRoot && path.join(path.dirname(installed), SOURCE_STORAGE_NAME));
  const profiles = [readPointer(installed), installed, ...(source ? [readPointer(source), source] : []),
    ...installs.map(dir => path.join(dir, DEFAULT_SUBDIR))];
  return {explicit: false, files: [...new Set(profiles.filter(Boolean).map(fromProfile))]};
}

async function healthyConnection(file) {
  try {
    const candidate = readConnection(file);
    const response = await fetchLocalApi(candidate, '/v1/health', {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const health = await response.json();
    if (health.apiVersion === candidate.connection.apiVersion && health.hostPid === candidate.connection.pid) return candidate;
  } catch {
    // Ignore stale, malformed or unavailable registrations while considering other profiles.
  }
  return null;
}

export async function discoverConnection(options) {
  const {explicit, files} = discoveryFiles(options);
  if (explicit) return readConnection(files[0]);
  const unique = new Map();
  for (const file of files) {
    try {
      const real = fs.realpathSync.native(file);
      unique.set(process.platform === 'win32' ? real.toLowerCase() : real, real);
    } catch {
      // This profile has no currently readable discovery file.
    }
  }
  const candidates = (await Promise.all([...unique.values()].map(healthyConnection))).filter(Boolean);
  const instances = new Map(candidates.map(candidate => [candidate.url.origin + '/' + candidate.connection.pid, candidate]));
  if (instances.size === 1) return instances.values().next().value;
  if (instances.size > 1) {
    const choices = [...instances.values()].map(candidate => '  ' + candidate.file).join('\n');
    throw Error('Multiple ChipGO Hosts are ready. Choose one with --connection:\n' + choices);
  }
  throw Error('No ready ChipGO Host was found. Checked:\n' + files.map(file => '  ' + file).join('\n'));
}
