// Candidate qualification never signs, publishes, or grants release approval.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import compatibility from '../dsh-shell/runtime/compatibility.cjs';
import feed from '../dsh-shell/runtime/component-feed.cjs';

export const requiredChecks = [
  'installerSignature',
  'installedFiles',
  'source',
  'legacy',
  'integration',
  'ui',
  'api',
  'environment',
  'historyResume',
  'restart',
  'cancel',
  'teamAuthorization',
  'compile',
  'waveform',
  'physical',
  'independentAcceptance',
  'taskRecovery',
  'clientOnly',
  'runtimeOnly',
  'engineOnly',
  'rollback',
];

// Input for manual review comes from the protected release process. Never
// accept a candidate job's report as authentication of a reviewer.
export function assess(candidate, review) {
  if (!review) return {status: 'candidate-only', missing: requiredChecks};
  if (
    !/^[0-9a-f]{64}$/.test(candidate.artifactSha256) ||
    !/^[0-9a-f]{40}$/.test(candidate.source) ||
    !/^[0-9a-f]{64}$/.test(candidate.id) ||
    !['id', 'source', 'target', 'artifactSha256'].every((k) => candidate[k] === review[k]) ||
    typeof review.reviewer !== 'string' ||
    !/^[a-zA-Z0-9_.-]{1,80}$/.test(review.reviewer)
  )
    throw Error('EVIDENCE_MISMATCH');
  const missing = requiredChecks.filter((key) => review.checks?.[key] !== 'passed');
  const exceptions = {};
  for (const key of missing) {
    const reason = review.checks?.[key];
    if (typeof reason !== 'string' || !/^skipped: \S.{0,120}$/.test(reason))
      throw Error('CHECK_FAILED ' + key);
    exceptions[key] = reason;
  }
  const {milliseconds, sessions, recovered, duplicates, lost} = review.recovery || {};
  if (!missing.includes('rollback') || !missing.includes('taskRecovery')) {
    if (
      ![milliseconds, sessions, recovered].every(Number.isSafeInteger) ||
      milliseconds < 0 ||
      sessions < 1 ||
      sessions !== recovered ||
      duplicates !== 0 ||
      lost !== 0
    )
      throw Error('RECOVERY_FAILED');
  }
  return {
    status: missing.length ? 'candidate-only' : 'eligible-for-review',
    missing,
    exceptions,
    reviewer: review.reviewer,
    recovery: {milliseconds, sessions, recovered, duplicates, lost},
  };
}

// Deliberately change a private copy. Each change must invalidate exactly one
// digest, and restoring the bytes must restore the original measured identity.
export function drill(resources, approved) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-qualification-'));
  const copy = path.join(scratch, 'Resources');
  const probes = {
    client: 'chipgo-workbench/lib/client.js',
    runtime: 'dsh-runtime/receipt.json',
    engine: 'eda-engine/desktop/eda/engine.py',
  };
  const results = {};
  try {
    fs.cpSync(resources, copy, {recursive: true, mode: fs.constants.COPYFILE_FICLONE});
    for (const [name, file] of Object.entries(probes)) {
      const target = path.join(copy, file);
      const {size, mode} = fs.statSync(target);
      fs.chmodSync(target, mode | 0o200);
      fs.appendFileSync(target, '\n');
      fs.chmodSync(target, mode);
      const actual = compatibility.measureBundledSet(copy, approved);
      assert.deepEqual(feed.changedComponents(approved.components, actual.components), [name]);
      assert.throws(() => compatibility.matchSet(approved, actual), /INCOMPATIBLE/);
      results[name] = actual.components[name].sha256;
      fs.chmodSync(target, mode | 0o200);
      fs.truncateSync(target, size);
      fs.chmodSync(target, mode);
    }
    compatibility.matchSet(approved, compatibility.measureBundledSet(copy, approved));
    return results;
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const block of fs.createReadStream(file)) hash.update(block);
  return hash.digest('hex');
}

if (import.meta.main) {
  const [app, output, installer, reviewPath] = process.argv.slice(2);
  if (!app || !output || !!installer !== !!reviewPath)
    throw Error('Usage: qualify-components.mjs app output [installer reviewed-evidence.json]');
  const resources = path.resolve(app, app.endsWith('.app') ? 'Contents/Resources' : 'resources');
  const target = process.platform + '-' + process.arch;
  const channel = fs.existsSync(path.join(resources, 'eda-setup/private-collaborators.txt'))
    ? 'preview'
    : 'stable';
  const approved = compatibility.verifyBundledSet(resources, {target, channel});
  const git = (...args) => execFileSync('git', args, {encoding: 'utf8'}).trim();
  const source = git('rev-parse', 'HEAD');
  const dirty = !!git(
    'status',
    '--porcelain',
    '--',
    '.',
    '../.github/workflows/component-qualification.yml',
  );
  if (installer && dirty) throw Error('CLEAN_SOURCE_REQUIRED');
  const candidate = {
    source,
    id: approved.id,
    target,
    artifactSha256: installer ? await sha256(installer) : null,
  };
  const review = reviewPath ? JSON.parse(fs.readFileSync(reviewPath, 'utf8')) : null;
  const verdict = assess(candidate, review);
  const changedDigests = drill(resources, approved);
  fs.writeFileSync(
    output,
    JSON.stringify(
      {schema: 1, ...candidate, dirty, approved, changedDigests, ...verdict},
      null,
      2,
    ) + '\n',
    {flag: 'wx'},
  );
  console.log(target, candidate.id, verdict.status);
  if (installer && verdict.status !== 'eligible-for-review') process.exitCode = 1;
}
