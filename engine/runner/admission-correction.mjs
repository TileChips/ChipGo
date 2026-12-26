import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {createVersion, taskState} from './task.mjs';

export function correctUnexecutedAdmission(root, {expected_version, reason, runs, evidence}) {
  const old = taskState(root);
  if (
    !old ||
    old.requirementsStatus !== 'confirmed' ||
    !old.requirements ||
    old.version !== expected_version
  )
    throw Error('Admission correction requires the current confirmed, sealed task version');
  if(old.acceptance){
    const a=old.acceptance;
    if(typeof a.dir!=='string'||!Object.keys(a.files||{}).length)throw Error('Incomplete maintainer acceptance identity');
    for(const [rel,expected] of Object.entries(a.files)){
      const file=path.resolve(a.dir,rel);
      if(!file.startsWith(path.resolve(a.dir)+path.sep)||crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==expected)throw Error('Maintainer acceptance changed; restore the sealed reference');
    }
  }
  if (typeof reason !== 'string' || reason.trim().length < 8 || reason.length > 2400)
    throw Error('An auditable admission correction reason is required');
  if (
    !Array.isArray(evidence) ||
    !evidence.length ||
    evidence.length > 6 ||
    evidence.some((e) => !e.path || !/^[a-f0-9]{64}$/.test(e.sha256))
  )
    throw Error('Cited original-source and correction evidence is required');
  if (!Array.isArray(runs) || !runs.length) throw Error('Missing owned run history');
  const allowed = new Set(['begin', 'plan', 'state', 'read', 'inspect', 'close']);
  for (const run of runs) {
    const s = run.state,
      e = s?.engineState;
    if (
      run.live ||
      !['cancelled', 'closed', 'interrupted'].includes(run.status) ||
      !e ||
      e.phase !== 'input_frozen' ||
      e.attempt !== 1 ||
      e.stage_index !== 0 ||
      e.failed ||
      e.functional_pass ||
      e.current_verdict ||
      s.verdict ||
      !Array.isArray(s.actions) ||
      s.actions.some((a) => !allowed.has(a.action))
    )
      throw Error(
        'ADMISSION_ALREADY_EXECUTED: correction is forbidden after any functional/stage/verification action',
      );
    if (fs.existsSync(run.paths.requestsDir)) {
      for (const name of fs.readdirSync(run.paths.requestsDir).filter((n) => n.endsWith('.json'))) {
        const request = JSON.parse(fs.readFileSync(path.join(run.paths.requestsDir, name), 'utf8'));
        if (!allowed.has(request.action))
          throw Error('ADMISSION_ALREADY_EXECUTED: an execution request was issued');
      }
    }
  }
  return createVersion(root, old.sourceFolder, old.definition, null, {
    source: 'unexecuted-admission-correction',
    reason,
    at: new Date().toISOString(),
    previousVersion: old.version,
    previousRequirementHash: old.requirementHash,
    runs: runs.map((r) => r.runId),
    evidence,
    unchangedDefinition: true,
  });
}
