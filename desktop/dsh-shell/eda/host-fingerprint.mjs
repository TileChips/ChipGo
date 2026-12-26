import {platformFiles} from '../../harness/platform-files.mjs';
import runtime from '../../harness/runtime-files.cjs';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const desktop = fileURLToPath(new URL('../../', import.meta.url));

export function hostFingerprint(root = desktop, profile) {
  const files = [
    'dsh-shell/appearance.cjs',
    'dsh-shell/docker-command.cjs',
    'dsh-shell/runtime/trial-gate.cjs',
    'dsh-shell/setup/engine-release.cjs',
    'dsh-shell/setup/run-engine.mjs',
    'dsh-shell/setup/managed-runtime.cjs',
    'dsh-shell/setup/engine-version.json',
    'dsh-shell/environment-command.cjs',
    'dsh-shell/manual-library.cjs',
    'dsh-shell/project-files.cjs',
    'dsh-shell/session-store.cjs',
    'dsh-shell/text-preview.cjs',
    'eda/evidence-protocol.json',
    'eda/flow-stages.json',
    'eda/flow-providers.json',
    ...(profile?.adapters
      ? []
      : [
          'dsh-shell/setup/controller.json',
          'dsh-shell/setup/image-identity.cjs',
          'eda/docker-identities.json',
          'eda/implementation-parameters.json',
          'eda/orfs-lock.json',
          ...platformFiles,
        ]),
  ];

  function collect(directory) {
    for (const entry of fs.readdirSync(path.join(root, directory), {withFileTypes: true})) {
      const name = directory + '/' + entry.name;
      if (!runtime.included(name)) continue;
      if (entry.isDirectory()) collect(name);
      else if (entry.isFile() && /\.(?:[cm]?js|json|py|sv|v|tcl)$/.test(entry.name))
        files.push(name);
    }
  }

  collect('dsh-shell/eda');
  collect('harness');
  collect('agent-core');
  const hash = createHash('sha256');
  for (const name of files.sort()) {
    const digest = createHash('sha256')
      .update(fs.readFileSync(path.join(root, name)))
      .digest('hex');
    hash.update(name + '\0' + digest + '\n');
  }
  return hash.digest('hex');
}
