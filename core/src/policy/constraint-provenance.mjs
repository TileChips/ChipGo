import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Provenance is based on the original task snapshot, never an agent's label.
export function constraintProvenance(task, config, admittedDir) {
  const original = Object.entries(task.sourceHashes || {}).filter(([name]) => /\.sdc$/i.test(name));
  const files = {};
  for (const key of ['PNR_SDC_FILE', 'SIGNOFF_SDC_FILE']) {
    const ref = config[key];
    if (typeof ref !== 'string' || !ref.startsWith('dir::')) continue;
    const root = path.resolve(admittedDir), file = path.resolve(root, ref.slice(5));
    const relative = path.relative(root, file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('SDC outside admitted input');
    const bytes = fs.readFileSync(file);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const matches = original.filter(([, hash]) => hash === sha256).map(([name]) => name);
    files[key] = {path: ref.slice(5), sha256,
      origin: matches.length ? 'original-task-snapshot' : task.sourceHashes ? 'added-or-modified-during-task' : 'unknown',
      originalPaths: matches,
      declarations: bytes.toString('utf8').split(/\r?\n/).filter(line => /^\s*(?:create_clock|set_(?:input_delay|output_delay|clock_uncertainty|clock_transition|driving_cell|load|false_path|multicycle_path))\b/.test(line)),
      interpretation: 'Source text only; evaluated Tcl coverage is verified separately. Origin does not validate interface/reset assumptions.'};
  }
  return {schema: 1, files,
    note: 'Document interface evidence for added I/O and reset delays. Freezing constraints does not establish upstream provenance.'};
}
