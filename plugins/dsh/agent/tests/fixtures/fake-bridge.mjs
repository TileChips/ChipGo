// Deterministic stand-in for engine/chipgo_engine/harness_bridge.py used by
// desktop/tests/dsh-host-tools.test.js. It speaks the same JSON-line protocol so
// the durable supervisor/run manager can be exercised without WSL, Docker or a
// real EDA flow. Set FAKE_ENGINE_ROOT to also write the classic run evidence
// files that run_report/run_summary read.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {createHash} from 'node:crypto';

const state = {tag: null, attempt: 1, stage_index: 0, failed: false, functional_pass: false, plan: null, reviewed: [], current_verdict: null};
const sshJob = process.argv[2] === '--detach-ssh' ? process.argv[3] : null;

function engineJob(tag) {
  const root = process.env.FAKE_ENGINE_ROOT;
  if (!root) return null;
  return path.join(root, tag);
}

function saveJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function begin(args) {
  state.tag = args.tag;
  state.model_supervised = args.model_supervised;
  state.verificationPolicy=args.verificationPolicy;
  if(state.verificationPolicy==='physical-signoff')state.functional_pass=null;
  state.attempt = 1;
  state.frontend_feedback = args.frontendFeedback ?? null;
  if(state.frontend_feedback){state.current_verdict={passed:false};state.reviewed=['failure'];}
  const job = engineJob(args.tag);
  if (job) {
    fs.mkdirSync(job, {recursive: true});
    saveJson(path.join(job, 'manifest.json'), {benchmark: args.benchmark, mode: 'fake', inputs: {}});
    saveJson(path.join(job, 'desktop-status.json'), {state: 'running', activity: 'fake', benchmark: args.benchmark});
    saveJson(path.join(job, 'attempt-01', 'verdict.json'), {passed: false, fake: true});
    fs.writeFileSync(path.join(job, 'attempt-01', 'route.log'), 'fake route log\n');
  }
  return {tag: args.tag, state: snapshot(), tool_versions: {}};
}

function snapshot() {
  return {
    model_decision:state.model_decision, tag: state.tag, attempt: state.attempt, stage_index: state.stage_index, failed: state.failed,
    verificationPolicy:state.verificationPolicy, functional_pass: state.functional_pass, plan: state.plan, reviewed: [...state.reviewed],
    evidence: [], metrics: {}, power: null, current_verdict: state.current_verdict,
    frontend_feedback:state.frontend_feedback,
  };
}

function execute(action, args, respond) {
  const after = result => respond(result);
  if (action === 'begin') {
    if (args.failBegin) {
      respond(null, 'fake begin rejected: pinned image missing');
      return;
    }
    after(begin(args));
    return;
  }
  if(action==='restore'){
    const file = sshJob && args.remote ? path.join(sshJob,'ssh-resume.json') : path.join(process.cwd(),'.idle-'+args.tag+'.json');
    const receipt=fs.readFileSync(file,'utf8');
    if(createHash('sha256').update(receipt).digest('hex')!==args.resumeSha256){respond(null,'Idle snapshot changed');return;}
    if (sshJob && args.remote) {
      const saved = JSON.parse(receipt);
      Object.assign(state, saved.state);
      // Keep the remote result pending until the test has queried the reattachment.
      const timer = setInterval(() => {
        if (!fs.existsSync(path.join(sshJob, 'resume-ready'))) return;
        clearInterval(timer);
        after({restored:true, state:snapshot(), reconciled:saved.reconciled});
      }, 20);
      return;
    }
    Object.assign(state,JSON.parse(receipt));
    after({restored:true,state:snapshot()});return;
  }
  if(action==='park'){
    const receipt=JSON.stringify(state);
    fs.writeFileSync(path.join(process.cwd(),'.idle-'+state.tag+'.json'),receipt);
    after({parked:true,sha256:createHash('sha256').update(receipt).digest('hex')});return;
  }
  if (!state.tag) {
    respond(null, 'Call eda_begin before flow actions');
    return;
  }
  switch (action) {
    case 'next':
    case 'advance': {
      if(state.frontend_feedback){after({blocked:true,complete:false,next:{action:'optimize_rtl',blocked:true},frontend_feedback:state.frontend_feedback,state:snapshot()});return;}
      if (state.model_supervised && ['stage','verify'].includes(state.model_decision?.decision?.action)) {
        const receipt=state.model_decision;
        if (receipt.used) { after({blocked:true}); return; }
        receipt.used=true;
        const next={action:receipt.decision.action,arguments:receipt.decision.stage?{name:receipt.decision.stage}:{}};
        execute(next.action,next.arguments,result=>after({executed:next,result,state:snapshot()}));
        return;
      }
      const names=['synthesis','route','signoff'];
      const next=!state.plan?{action:'plan',arguments:{steps:['rtl','synthesis','route','signoff','verify']}}:
        state.verificationPolicy!=='physical-signoff'&&!state.functional_pass?{action:'functional',arguments:{}}:
        state.stage_index===2&&!state.reviewed.includes('route')?{action:'review',arguments:{phase:'route'}}:
        state.stage_index<3?{action:'stage',arguments:{name:names[state.stage_index]}}:
        !state.reviewed.includes('signoff')?{action:'review',arguments:{phase:'signoff'}}:{action:'verify',arguments:{}};
      if(action==='next') after({next,state:snapshot()});
      else execute(next.action,next.arguments,result=>after({executed:next,result,state:snapshot()}));
      return;
    }
    case 'state': after(snapshot()); return;
    case 'repair_options':
      after({state:snapshot(),checkpoint_options:{checkpoints:[]},
        readmission_repair:{reason:'Confirmed internal cell geometry',config_merge:{ADDITIONAL_DONT_USE_CELLS:['LOGIC_X2']}}});
      return;
    case 'plan':
      state.plan = args.steps;
      after({steps: args.steps, attempt: state.attempt});
      return;
    case 'functional':
      state.functional_pass = true;
      after({passed: true, command: 'fake-iverilog'});
      return;
    case 'stage':
      state.stage_index += 1;
      after({name: args.name, returncode: 0, metrics: {}});
      return;
    case 'inspect':
      after({attempt: state.attempt, stage_index: state.stage_index, reports: ['attempt-01/route.log']});
      return;
    case 'read':
      after({path: args.path, sha256: '0'.repeat(64), text: 'fake', truncated: false});
      return;
    case 'review':
      state.reviewed.push(args.phase);
      if (state.model_supervised && args.decision) {
        state.model_decision={phase:args.phase,decision:args.decision,generation:{fixture:'hash'},
          model_step:args.fixtureProvenance.model_step,source:args.fixtureProvenance.source,attempt:state.attempt,used:false,evidence:[]};
        after(state.model_decision);
        return;
      }
      after({
        phase: args.phase, findings: args.findings, attempt: state.attempt, claims: args.claims,decision:args.decision,
        evidence: (args.evidence_refs || []).map(ref => ({path: ref, sha256: '0'.repeat(64)})),
      });
      return;
    case 'restart':
      state.attempt += 1;
      state.stage_index = 0;
      state.functional_pass = state.verificationPolicy==='physical-signoff'?null:false;
      state.reviewed = [];
      state.current_verdict = null;
      after({attempt: state.attempt, changes: args.changes});
      return;
    case 'power':
      after({corners: {}, activityAssumption: 'vectorless'});
      return;
    case 'verify':
      state.current_verdict = {passed: args.forceFail !== true, rtl2gds_complete: true,
        ...(state.verificationPolicy==='physical-signoff'?{verification_policy:state.verificationPolicy,functional_pass:null}:{} )};
      if (engineJob(state.tag)) saveJson(path.join(engineJob(state.tag), `attempt-${String(state.attempt).padStart(2,'0')}`, 'verdict.json'), {...state.current_verdict,fake:true});
      after({...state.current_verdict, attempt: state.attempt});
      return;
    case 'close':
      if (process.argv.includes('--crash-on-close')) process.exit(3);
      after({closed: true});
      if (process.argv.includes('--exit-after-close')) process.stdout.end(() => process.exit(0));
      return;
    default:
      respond(null, 'Unknown EDA capability');
  }
}

const lines = readline.createInterface({input: process.stdin});
lines.on('line', line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if(request.action==='review')request.arguments.fixtureProvenance=request.provenance;
  const respond = (result, error) => {
    if (sshJob && !error && ['stage', 'advance'].includes(request.action)) {
      saveJson(path.join(sshJob, 'ssh-status.json'), {state:'running'});
      saveJson(path.join(sshJob, 'ssh-resume.json'), {state, inputId:'fixture-input',
        pending:{key:'fixture-pending',request:{id:request.id,action:request.action}},reconciled:{
        request: request.provenance.request_id,
        action: result.executed?.action ?? request.action,
        args: result.executed?.arguments ?? request.arguments,
        result: result.executed ? result.result : result,
      }});
      process.exit(131);
    }
    const message = {id: request.id};
    if (error) message.error = error;
    else message.result = result;
    process.stdout.write(JSON.stringify(message) + '\n');
  };
  if (request.action === 'crash') { process.exit(3); return; }
  if (request.action === 'exit') { respond({exiting: true}); setTimeout(() => process.exit(0), 10); return; }
  try {
    const delay = Number(request.arguments?.delayMs);
    if (sshJob && request.action === 'review' && delay) {
      saveJson(path.join(sshJob, 'ssh-resume.json'), {inputId:'fixture-input',pending:{key:'review',request}});
    }
    if (request.action==='stage' && request.arguments?.renew) {
      const job=engineJob(state.tag);
      saveJson(path.join(job,'status.json'),{attempt:state.attempt});
      saveJson(path.join(job,'attempt-01','verification-progress.json'),{
        stage:'formal_equivalence',tag:state.tag,attempt:state.attempt,lease_id:'fake-proof',
        request_id:String(request.id-(request.arguments.renew==='stale'?1:0)),expires_at_ms:Date.now()+4000,
      });
    }
    if (delay > 0) setTimeout(() => execute(request.action, request.arguments || {}, respond), delay);
    else execute(request.action, request.arguments || {}, respond);
  } catch (error) {
    respond(null, String(error?.message || error));
  }
});
