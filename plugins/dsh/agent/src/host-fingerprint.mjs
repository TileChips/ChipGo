import {platformFiles} from '../../../../engine/runner/platform-files.mjs';
import {getHost} from './host-services.cjs';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const repository = fileURLToPath(new URL('../../../../', import.meta.url));

export function hostFingerprint(root = repository, profile) {
  const files = [
    'plugins/dsh/agent/package.json',
    'plugins/dsh/agent/host.mjs',
    ...getHost().fingerprintFiles,
    'engine/chipgo_engine/simulation-protocol.json',
    'engine/chipgo_engine/flow-stages.json',
    'engine/chipgo_engine/flow-providers.json',
    ...(profile?.adapters
      ? []
      : [
          'engine/chipgo_engine/docker-identities.json',
          'engine/chipgo_engine/implementation-parameters.json',
          'engine/chipgo_engine/orfs-lock.json',
          ...platformFiles.map((file) => 'engine/chipgo_engine/' + file),
        ]),
  ];

  function collect(directory) {
    for (const entry of fs.readdirSync(path.join(root, directory), {withFileTypes: true})) {
      const name = directory + '/' + entry.name;
      if (entry.isDirectory()) collect(name);
      else if (entry.isFile() && /\.(?:[cm]?js|json|py|sv|v|tcl)$/.test(entry.name))
        files.push(name);
    }
  }

  collect('plugins/dsh/agent/src');
  // Visual preferences and release notices cannot change execution evidence.
  for (const name of [
    'project-files.cjs',
    'file-tree-rules.cjs',
    'report-window.cjs',
    'text-preview.cjs',
    'session-id.cjs',
    'desktop-contract.cjs',
    'verification-log.mjs',
    'result-state.mjs',
    'execution-metrics.mjs',
  ])
    files.push('plugins/dsh/shared/' + name);
  if (
    getHost().kind === 'community' &&
    fs.existsSync(path.join(root, 'plugins/dsh/community-agent.mjs'))
  ) {
    files.push(
      'plugins/dsh/community-agent.mjs',
      'plugins/dsh/compatibility.json',
      'plugins/dsh/check-compatibility.mjs',
    );
  }
  collect('engine/runner');
  const core = fs.existsSync(path.join(root, 'core/src')) ? 'core' : 'node_modules/@chipgo/core';
  files.push(core + '/package.json');
  collect(core + '/src');
  const hash = createHash('sha256');
  const paths = files.map((name) => [
    name.replace(/^node_modules\/@chipgo\/core\//, 'core/'),
    name,
  ]);
  for (const [logical, name] of paths.sort()) {
    const digest = createHash('sha256')
      .update(fs.readFileSync(path.join(root, name)))
      .digest('hex');
    hash.update(logical + '\0' + digest + '\n');
  }
  return hash.digest('hex');
}
