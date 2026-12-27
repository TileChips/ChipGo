import fs from 'node:fs';
import path from 'node:path';
import {bindHostSelectors} from '../../plugins/dsh/workbench/src/dsh-dom.mjs';

// Only use bindings from this checkout. Candidate packages are untrusted text.
const source = path.resolve(import.meta.dirname, '../../plugins/dsh/workbench/src');

function clientTokens(install, pkg) {
  const file = path.join(install, 'node_modules/@deepseek-ai', pkg, 'lib/client.js');
  const bundle = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  return new Set(bundle.match(/[\w-]+/g));
}

export function inspectSelectors(install, {directory = source, baseline} = {}) {
  const required = new Map();
  for (const file of fs.readdirSync(directory).sort()) {
    if (!file.endsWith('.css') && file !== 'dsh-dom.mjs') continue;
    bindHostSelectors(fs.readFileSync(path.join(directory, file), 'utf8'), (client, name) => {
      const pkg = 'dsh-client-ui-' + client;
      if (!required.has(pkg)) required.set(pkg, new Set());
      required.get(pkg).add(name);
    });
  }
  const missing = [];
  const added = [];
  let checked = 0;
  for (const [pkg, names] of required) {
    const tokens = clientTokens(install, pkg);
    if (baseline) {
      const previous = clientTokens(baseline, pkg);
      for (const name of tokens) {
        // New names are review hints. Only missing required bindings block an upgrade.
        if (/^(?!__)[\w-]{6}_[a-zA-Z][\w-]*$/.test(name) && !previous.has(name))
          added.push(pkg + '/' + name);
      }
    }
    for (const name of names) {
      checked++;
      if (!tokens.has(name)) missing.push(pkg + '/' + name);
    }
  }
  return {checked, missing: missing.sort(), ...(baseline && {added: added.sort()})};
}
