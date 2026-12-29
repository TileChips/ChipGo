import {engineDirectory} from '../../../../engine/runner/engine-directory.cjs';
import path from 'node:path';
import {toolEnvironment} from '../../../../engine/runner/environment-command.cjs';
import {spawn} from 'node:child_process';
import {environmentCommand, linuxPath} from '../../../../engine/runner/api/execution.mjs';
import {getHost} from './host-services.cjs';

// Keep Docker and launcher diagnostics separate from the probe's JSON.
// Accept UTF-16 stderr from Windows and rely on the child exit status.
export function probeCommand(command, {signal, timeoutMs = 45000} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command.executable, command.args, {env:toolEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal});
    let out = '', stderr = Buffer.alloc(0);
    const timer = setTimeout(() => { child.kill(); reject(Error('Resource diagnostics timed out. EDA jobs were left running.')); }, timeoutMs);
    child.stdout.on('data', b => { out += b; if (out.length > 256000) child.kill(); });
    child.stderr.on('data', b => { stderr = Buffer.concat([stderr, b]).subarray(-8000); });
    child.once('error', e => { clearTimeout(timer); reject(e); });
    child.once('close', code => {
      clearTimeout(timer);
      const nulCount = [...stderr].filter(b => b === 0).length;
      const err = stderr.toString(nulCount > stderr.length / 8 ? 'utf16le' : 'utf8');
      if (code !== 0) { reject(Error(`Resource diagnostics failed (exit ${code}): ${err || out.slice(-2000)}`)); return; }
      try { resolve({...JSON.parse(out), exitCode: code, transportWarnings: err.trim() || null}); }
      catch { reject(Error('Invalid JSON from resource diagnostics. Capacity remains unverified.')); }
    });
  });
}

export async function runtimeProbe(session, args, signal) {
  const minimum = args.minimum_memory_mib ?? 512;
  if (!Number.isInteger(minimum) || minimum < 512 || minimum > 1048576) throw Error('minimum_memory_mib must be an integer from 512 to 1048576');
  if (args.container && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(args.container)) throw Error('Invalid container name');
  if (args.log_path && (!args.container || typeof args.log_path !== 'string' || !args.log_path.startsWith('/') || args.log_path.length > 4096)) throw Error('Logs require a container name and absolute Linux path');
  await getHost().ensureRuntime?.(signal);
  const script = await linuxPath(path.join(engineDirectory(session.workspace), 'runtime_probe.py'), session.provider.distro);
  const argv = ['python3', script, '--minimum-memory-mib', String(minimum)];
  if (args.container) argv.push('--container', args.container);
  if (args.log_path) argv.push('--log-path', args.log_path);
  return probeCommand(environmentCommand(argv, session.provider.distro), {signal});
}
