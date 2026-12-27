// Per-task reference authoring, with an immutable candidate outside the work copy.
// Registration is preparation, never proof of correctness or a signoff PASS.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {confined, digest} from './project.mjs';
import {inventory} from './inputs.mjs';
import {taskState, canonical, copyInputs} from './task.mjs';
import {assertOracleIdentity} from './oracle-identity.mjs';
import {acceptanceReadiness} from './acceptance-readiness.mjs';

const simulationProtocol = JSON.parse(fs.readFileSync(new URL('../chipgo_engine/simulation-protocol.json',import.meta.url),'utf8'));

function taskForAuthoring(root) {
  const task = taskState(root);
  if (task?.requirementsStatus !== 'confirmed') throw Error('TASK_CONFIRMATION_REQUIRED');
  if (task.requirements || task.revisionBaseRequirements) throw Error('REFERENCE_FROZEN: Acceptance is frozen');
  if (task.acceptance?.source === 'maintainer') throw Error('MAINTAINED_REFERENCE_FIXED: Use the maintained reference');
  return task;
}
const write = (file, value) => fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n');

export function prepareReference(root, relative = 'acceptance-reference') {
  const task = taskForAuthoring(root);
  const dir = confined(task.workFolder,relative,true);
  if (fs.existsSync(dir)) throw Error('REFERENCE_PATH_EXISTS: Inspect existing package or choose a new directory');
  fs.mkdirSync(dir,{recursive:true});
  write(path.join(dir,'reference.json'),{schema:1,basis:'specification',specification:task.definition,
    spec_files:['SPEC.md'],model:'model.py',expected_values:'independent-model'});
  fs.writeFileSync(path.join(dir,'SPEC.md'),'# Confirmed specification\n\n'+task.definition.functionalSpec+'\n\n'+task.definition.interfaceSpec+'\n\nDocument arithmetic, reset, latency and protocol assumptions here.\n');
  fs.writeFileSync(path.join(dir,'model.py'),'# Implement the specification, without reading/executing DUT RTL or simulation outputs.\n# Invocation: python3 model.py --output /out\n# Write each acceptance.json data_files target under --output, deterministically.\nraise RuntimeError("REFERENCE_MODEL_NOT_IMPLEMENTED")\n');
  write(path.join(dir,'acceptance.json'),{design_name:'',testbench:'tb.v',top:'tb',pass_marker:'FUNCTIONAL_PASS',
    data_files:{'vectors.hex':'vectors.hex'},coverage_bins:{},scope:''});
  write(path.join(dir,'preflight.json'),{negative_controls:[],instruction:'Use {id, failure_marker, force:{signal:"dut.<output>[bit]",value:"1\u0027b0"}}. Backend injects the force; do not edit assertions.'});
  write(path.join(dir,'evidence-protocol.json'),simulationProtocol);
  return {evidence_protocol:simulationProtocol,status:'authoring',path:relative,ready:false,
    next_actions:['project_write: implement model.py, SPEC.md, tb.v, acceptance.json and preflight.json',
      'project_run: generate deterministic vectors from model.py', 'eda_reference_register', 'eda_begin'],
    instruction:'Implement a specification oracle and assertion tests; exact counts, coverage lists and fault controls are optional diagnostics, not startup prerequisites. Backend regenerates vectors without mounting the DUT; registration is not acceptance.'};
}

export function registerReference(root, relative) {
  const task = taskForAuthoring(root);
  const dir = confined(task.workFolder,relative);
  const manifest = JSON.parse(fs.readFileSync(confined(dir,'reference.json'),'utf8'));
  if (manifest.schema!==1 || manifest.basis!=='specification' || manifest.expected_values!=='independent-model' ||
      canonical(manifest.specification)!==canonical(task.definition)) throw Error('REFERENCE_SPECIFICATION_MISMATCH');
  if (!Array.isArray(manifest.spec_files) || !manifest.spec_files.length || !manifest.model?.endsWith('.py')) throw Error('REFERENCE_PROVENANCE_INCOMPLETE');
  for (const file of [...manifest.spec_files,manifest.model]) if (!fs.statSync(confined(dir,file)).isFile()) throw Error('REFERENCE_ASSET_MISSING');
  const contract = JSON.parse(fs.readFileSync(confined(dir,'acceptance.json'),'utf8'));
  if (!contract.data_files || Array.isArray(contract.data_files) || !Object.keys(contract.data_files).length) throw Error('REFERENCE_VECTORS_REQUIRED');
  for (const source of Object.values(contract.data_files)) confined(dir,source);
  confined(dir,contract.testbench);
  assertOracleIdentity(dir,contract);
  const files = Object.fromEntries(inventory(dir).files.map(f=>[f.path,digest(f.absolute)]));
  const packageHash=crypto.createHash('sha256').update(canonical(files)).digest('hex');
  const reference={source:'specification-reference',scope:contract.scope,contract,files,packageHash,dir};
  const readiness=acceptanceReadiness({...task,acceptance:reference});
  if(!readiness.ready) return {...readiness,registered:false};
  const dest=path.join(root,'versions','v'+task.version,'reference-candidates',packageHash);
  if(!fs.existsSync(dest)) copyInputs(dir,dest);
  for(const [file,expected] of Object.entries(files)) if(digest(confined(dest,file))!==expected || digest(confined(dir,file))!==expected) throw Error('REFERENCE_CHANGED_DURING_REGISTRATION');
  task.acceptance={...reference,dir:dest};
  const temp=path.join(root,'task.'+crypto.randomUUID()+'.tmp');write(temp,task);fs.renameSync(temp,path.join(root,'task.json'));
  return {evidence_protocol:simulationProtocol,registered:true,status:'simulation-required',ready:false,packageHash,source:reference.source,
    next_actions:['eda_begin'],scope:contract.scope};
}
