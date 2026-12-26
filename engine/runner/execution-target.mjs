import fs from 'node:fs';

const local = {mode:'local', host:'', root:''};

export function sshHostAlias(value) {
  const host=typeof value==='string' ? value.trim() : '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(host))
    throw Error('Enter an OpenSSH host alias');
  return host;
}

export function executionTarget(value) {
  if (!value || typeof value !== 'object' || !['local', 'ssh'].includes(value.mode)) {
    throw Error('Select Local or SSH');
  }
  const host = typeof value.host === 'string' ? value.host.trim() : '';
  const root = typeof value.root === 'string' ? value.root.trim().replace(/\/+$/, '') : '';
  if (value.mode === 'local' && !host && !root) return {...local};
  sshHostAlias(host);
  if (!/^\/[\w.-]+(?:\/[\w.-]+)*$/.test(root) || root.split('/').some(part => part === '.' || part === '..')) {
    throw Error('Enter an absolute remote workspace path');
  }
  return {mode:value.mode, host, root};
}

export function readExecutionTarget(file = process.env.CHIPGO_EXECUTION_TARGET_FILE) {
  if (!file || !fs.existsSync(file)) return {...local};
  return executionTarget(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export function withExecutionTarget(profile, target) {
  if (target.mode !== 'ssh') return profile;
  return {...profile, runtime:'ssh', sshTarget:{id:'desktop-ssh', host:target.host, root:target.root, python:'python3'}};
}
