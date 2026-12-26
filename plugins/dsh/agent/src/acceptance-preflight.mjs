import {engineDirectory} from '../../../../engine/runner/engine-directory.cjs';
import fs from 'node:fs';
import path from 'node:path';
import {acceptanceReadiness} from '../../../../engine/runner/acceptance-readiness.mjs';
import {enforceRequirements} from '../../../../engine/runner/task.mjs';
import {environmentCommand, linuxPath} from '../../../../engine/runner/transport.mjs';
import {costCommandArgs} from './task-cost.mjs';

export async function acceptancePreflight({session, admitted, directory, signal, runCommand, timeout, constraintRepair}) {
  const readiness = acceptanceReadiness(session.task());
  if (!session.task()?.acceptance) return {ready:false,blocked:false,diagnostic_only:true,notes:['Reference package is optional; eda_begin runs the spec testbench before synthesis'],next_actions:['eda_begin']};
  if (!readiness.ready) return {...readiness, started:false, blocked:false, diagnostic_only:true, next_actions:['eda_begin'], failure_category:'acceptance_diagnostic'};
  // Preview identity and stage the sealed oracle without freezing task requirements.
  enforceRequirements(session.taskDir, admitted, {freeze:false,constraintRepair});
  const output = path.join(directory, 'acceptance-preflight');
  const script = await linuxPath(path.join(engineDirectory(session.spec().workspace), 'acceptance_preflight.py'), session.provider.distro);
  const argv = ['python3',script,'--input',await linuxPath(admitted.dir,session.provider.distro),'--output',await linuxPath(output,session.provider.distro)];
  if(timeout!==undefined)argv.push('--timeout',String(timeout));
  const cancelFile=path.join(directory,'preflight-cancel-request');
  const runner=await linuxPath(path.join(engineDirectory(session.spec().workspace), 'cooperative_runner.py'),session.provider.distro);
  const command=await costCommandArgs(session,'preparation',['python3',runner,await linuxPath(cancelFile,session.provider.distro),...argv]);
  const execution = await runCommand(environmentCommand(command,session.provider.distro),{signal,onCancel:()=>fs.writeFileSync(cancelFile,'cancel')});
  const receiptFile=path.join(output,'preflight.json');
  if(!fs.existsSync(receiptFile))throw Error('Acceptance preflight did not produce evidence: '+execution.stderr);
  const receipt=JSON.parse(fs.readFileSync(receiptFile,'utf8'));
  if(execution.returncode!==(receipt.ready===true?0:1))throw Error('Acceptance preflight exit/receipt mismatch');
  if(receipt.ready)fs.copyFileSync(receiptFile,path.join(admitted.dir,'acceptance-preflight.json'));
  return {ready:receipt.ready===true, status:receipt.status, started:false, blocked:false, diagnostic_only:true,
    failure_category:receipt.ready?null:'acceptance_preflight', blockers:receipt.blockers,
    evidence_protocol:receipt.evidence_protocol, evidence:receiptFile, scope:receipt.scope, next_actions:['eda_begin'], instruction:'Optional diagnostic only; do not loop on this before physical implementation'};
}
