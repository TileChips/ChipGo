// Readiness is a preparation result, never a signoff verdict.
import fs from 'node:fs';
import path from 'node:path';
import {digest, confined} from './project.mjs';
import {assertOracleIdentity} from './oracle-identity.mjs';

export function acceptanceReadiness(task) {
  if ((task?.verificationPolicy ?? task?.definition?.acceptance) === 'physical-signoff' ||
      (task?.workFolder && fs.existsSync(path.join(task.workFolder,'preflight.json')) && !task?.definition?.acceptance) ||
      (task?.requirementsStatus === 'confirmed' && !task?.requirements && !task?.definition?.acceptance))
    return {ready:true, status:'physical-signoff', blockers:[], blocks_physical_implementation:false,
      next_actions:['eda_begin'], scope:'Physical acceptance'};
  const blockers = [];
  const add = (code, message) => blockers.push({code, message});
  for (const key of ['functionalSpec', 'interfaceSpec'])
    if (!task?.definition?.[key]?.trim()) add('CONTRACT_'+key.toUpperCase(), `Specify ${key}`);
  if (!(Number.isFinite(task?.definition?.period) && task.definition.period > 0))
    add('CONTRACT_CLOCK', 'Specify a positive target clock period');
  const reference = task?.acceptance;
  if (!reference || !['maintainer','specification-reference'].includes(reference.source)) {
    // A spec-based self-checking testbench is sufficient; a separate reference package is optional.
  } else {
    try {
      for (const [name, hash] of Object.entries(reference.files))
        if (digest(confined(reference.dir, name)) !== hash) throw Error('reference asset changed: '+name);
      const c = JSON.parse(fs.readFileSync(confined(reference.dir, 'acceptance.json'), 'utf8'));
      assertOracleIdentity(reference.dir, c);
      if (!c.scope || !c.design_name || !c.top || !c.testbench || !c.pass_marker)
        add('REFERENCE_CONTRACT_INCOMPLETE', 'Complete reference top, scope and testbench');
    } catch (e) { add('REFERENCE_INVALID', 'Invalid maintained reference: '+e.message); }
  }
  return {ready:blockers.length===0, status:blockers.length?'needs-verification-preparation':'simulation-required', blockers, blocks_physical_implementation:false,
    reference:reference ? {source:reference.source, packageHash:reference.packageHash, scope:reference.scope} : null,
    next_actions:['eda_begin', 'Use a spec-based self-checking testbench; RTL simulation must pass before synthesis'],
    scope:'Pre-synthesis acceptance preparation; final gate, physical and timing signoff remain mandatory'};
}
