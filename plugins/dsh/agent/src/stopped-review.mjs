import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {atomicJsonWrite, readJson} from './state.mjs';

// Stopping a failed worker must not make its mandatory diagnosis impossible.
// This only appends a cited failure review; it cannot resume stages or publish PASS.
export function reviewStoppedFailure(active, job, args) {
  const state = readJson(active.paths.stateFile, null);
  if (
    active.live ||
    !state ||
    !['cancelled', 'interrupted', 'closed', 'failed'].includes(state.status)
  )
    throw Error('Stopped failure review requires a terminal, non-live run');
  const engine = state.engineState;
  if (
    args.phase !== 'failure' ||
    engine?.current_verdict?.passed === true ||
    (!engine?.failed && engine?.current_verdict?.passed !== false)
  )
    throw Error('Only an actual unaccepted failure may be reviewed after stopping');
  if (!Number.isSafeInteger(engine.attempt) || engine.attempt < 1)
    throw Error('Missing current attempt identity');
  if (typeof args.findings !== 'string' || !args.findings.trim() || args.findings.length > 2400)
    throw Error('Concise findings required (1–2400 characters)');
  if (args.claims !== undefined)
    throw Error('Stopped failure review accepts cited findings only; structured claims require a live evidence check');
  const physical=engine.verificationPolicy==='physical-signoff';
  // Historic reviews keep their original numeric-claim guard.
  if (!physical && /(?<![\w.])[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\s*(?:mW|uW|µW|nW|W)\b/.test(args.findings))
    throw Error(
      'Stopped failure reviews cannot assert numeric power; use accepted-run eda_compare',
    );
  if (physical && args.evidence_refs===undefined && engine.stage_failure?.report)
    args={...args,evidence_refs:[engine.stage_failure.report]};
  if (
    !Array.isArray(args.evidence_refs) ||
    !args.evidence_refs.length ||
    args.evidence_refs.length > 6
  )
    throw Error('Cite 1–6 current-attempt reports');
  const attempt = `attempt-${String(engine.attempt).padStart(2, '0')}`;
  const work = fs.realpathSync(path.join(job, attempt));
  const reportRefs = args.evidence_refs.map((ref) => {
    if (
      typeof ref !== 'string' ||
      !ref.startsWith(attempt + '/') ||
      ref.includes('\\') ||
      ref.split('/').some((p) => p === '..' || p === '.')
    )
      throw Error('Review must reference current-attempt evidence');
    const file = fs.realpathSync(path.join(job, ref));
    const relative = path.relative(work, file);
    if (
      !relative ||
      relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative) ||
      !fs.statSync(file).isFile()
    )
      throw Error('Review must reference current-attempt evidence');
    return {
      path: ref,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    };
  });
  const record = {
    phase: 'failure',
    findings: args.findings,
    evidence: reportRefs,
    attempt: engine.attempt,
    stopped: true,
    runId: active.runId,
    lifecycle: state.status,
    recordedAt: new Date().toISOString(),
    scope: 'Failure diagnosis only; frozen inputs and acceptance remain unchanged',
  };
  atomicJsonWrite(path.join(work, 'harness-review-failure.json'), record);
  const reviewed = [...new Set([...(engine.reviewed || []), 'failure'])];
  atomicJsonWrite(active.paths.stateFile, {
    ...state,
    engineState: {...engine, reviewed},
    updatedAt: record.recordedAt,
    stoppedFailureReview: {
      path: `${attempt}/harness-review-failure.json`,
      recordedAt: record.recordedAt,
    },
  });
  return record;
}
