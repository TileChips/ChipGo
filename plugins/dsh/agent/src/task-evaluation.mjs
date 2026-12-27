import fs from 'node:fs';
import path from 'node:path';
import {engineRunDir} from './runs.mjs';
import {readJson} from './state.mjs';
import {artifactReference, implementationResults} from '../../../../engine/runner/api/results.mjs';
import {refreshAttemptLedger} from './attempt-ledger.mjs';
import {appendEvaluationEvent,failureClass} from './evaluation-events.mjs';

function readLines(file){
  try {
    return fs.readFileSync(file,'utf8').split(/\r?\n/).flatMap(line=>{
      try{const row=line?JSON.parse(line):null;return row && typeof row==='object'?[row]:[];}catch{return [];}
    });
  } catch(error){if(error.code==='ENOENT')return [];throw error;}
}

const date=value=>{const n=Date.parse(value);return Number.isFinite(n)?n:null;};
function occupied(intervals){
  let end=0,sum=0;
  for(const [start,stop] of intervals.sort((a,b)=>a[0]-b[0])){
    sum+=Math.max(0,stop-Math.max(start,end));
    end=Math.max(end,stop);
  }
  return sum/1000;
}

export function installQuestionAttribution(ctx,store){
  ctx.on?.('session/event',(dsh,event)=>{
    const source=event?.data?.source;
    if(event.type!=='user/message' || source?.kind!=='user-question-reply' || source.outcome!=='answered')return;
    const session=store.sessions.get(dsh.id);
    const task=session?.task();
    if(!task)return;
    appendEvaluationEvent(session.traceDir,{kind:'question-answer',taskId:task.id,taskVersion:task.version,
      callId:source.callId,source:source.origin==='auto-answer'?'auto-answer':'user-answer',
      channel:'dsh-question-reply',sequence:event.seq});
  });
}

function collectRunActivity(session, task, versionRows) {
  const runs=[],actions=[],intervals=[];
  const dir = session.runsDir;
  if (fs.existsSync(dir)) {
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      if(!entry.isDirectory() || !/^run-[\w-]+$/.test(entry.name))continue;
      const folder=path.join(dir,entry.name);
      const binding=readJson(path.join(folder,'run.json'));
      if(!binding || !/^[\w-]{1,60}$/.test(binding.tag))continue;
      const job=engineRunDir(session.workspace,binding.tag);
      const identity=readJson(path.join(job,'manifest.json'))?.task ??
        readJson(path.join(job,'input/task-requirements.json')) ??
        (binding.designInputDir?readJson(path.join(binding.designInputDir,'task-requirements.json')):null);
      const matching=(binding.taskId??identity?.id)===task.id && (binding.taskVersion??identity?.version)===task.version;
      if(!matching)continue;
      const rows=versionRows.filter(row=>row.tag===binding.tag);
      const state=readJson(path.join(folder,'state.json'),{})??{};
      const raw=readLines(path.join(folder,'evaluation-events.jsonl'));
      const events=raw.map(row=>({...row,runId:binding.runId}));
      const dispatched=new Set(events.filter(row=>row.kind==='executor-request').map(row=>row.requestId));
      const requestDir=path.join(folder,'requests');
      if(fs.existsSync(requestDir))
        for(const name of fs.readdirSync(requestDir))
          if(/^req-[\w-]+\.started$/.test(name))dispatched.add(name.slice(0,-8));
      const runRef=path.relative(session.dir,path.join(folder,'evaluation-events.jsonl')).replaceAll('\\','/');
      const taskRun=binding.runId;
      for(const engine of readLines(path.join(job,'events.jsonl'))){
        actions.push({kind:'engine-event',runId:taskRun,requestId:engine.request_id??null,source:engine.source??'unknown',
          action:engine.action,stage:engine.stage??null,attempt:engine.attempt??null,
          at:date(binding.createdAt)!==null && Number.isFinite(engine.elapsed_seconds)?
            new Date(date(binding.createdAt)+engine.elapsed_seconds*1000).toISOString():binding.createdAt,
          failureClass:failureClass(engine.result??engine),failureCategory:engine.failure_category??null,
          evidence:artifactReference('events.jsonl',binding.tag)});
      }
      actions.push(...events.map(row=>({...row,evidence:artifactReference(runRef)})));
      const pending=state.status==='starting'||state.status==='running'||state.status==='idle'||state.status==='cancelling';
      const status=state.status??'unknown';
      const started=date(state.startedAt??binding.createdAt);
      const stop=date(state.completedAt??state.discoveredAt)??(pending?Date.now():null);
      if(started!==null && stop!==null)intervals.push([started,stop]);
      const independentlyAccepted=rows.some(row=>{
        if(row.kind!=='implementation' || !row.accepted)return false;
        try{return implementationResults(path.join(job,'attempt-'+String(row.attempt).padStart(2,'0'))).accepted;}
        catch{return false;}
      });
      const latestFailure=events.findLast(row=>row.failureClass && row.failureClass!=='batch_limit' && row.kind!=='delivery-failure');
      const lastFailedAttempt=rows.findLast(row=>row.failure);
      const outcome=state.terminationCategory??(independentlyAccepted?'accepted':
        status==='cancelled'?'cancelled':status==='failed'||status==='interrupted'?
        latestFailure?.failureClass??'unclassified_failure':
        failureClass({failure_category:lastFailedAttempt?.failure?.category,result_status:lastFailedAttempt?.verdict})??
        latestFailure?.failureClass??(pending?'in_progress':'incomplete'));
      const cancellation=readJson(path.join(folder,'control.json'));
      if(cancellation?.action==='cancel' && cancellation.source){
        actions.push({kind:'stop-request',runId:taskRun,source:cancellation.source,action:'cancel',at:cancellation.at});
      }
      runs.push({runId:taskRun,tag:binding.tag,status,outcome,accepted:independentlyAccepted,
        predecessor:binding.begin?.harness?.supersedes??binding.begin?.harness?.rerun_of??null,
        attempts:rows.length,
        startedAt:binding.createdAt??null,wallSeconds:started!==null && stop!==null?Math.max(0,(stop-started)/1000):null,
        executorActionSeconds:events.filter(row=>row.kind==='executor-action' && Number.isFinite(row.seconds))
          .reduce((sum,row)=>sum+row.seconds,0),
        unknownRequests:pending?0:[...dispatched].filter(request=>/^req-[\w-]+$/.test(request??'') &&
          !fs.existsSync(path.join(folder,'responses',request+'.json'))).length,
        evidence:raw.length?artifactReference(runRef):null});
    }
  }
  return {runs, actions, intervals};
}

export function evaluateTask(session,task=session.task()){
  if(!task?.id)return {taskVersion:null,outcome:'no-task',runs:[],actions:[],totals:null,bySource:{},failures:{}};
  const {rows:ledger}=refreshAttemptLedger(session);
  const versionRows=ledger.filter(row=>row.version===task.version);
  const {runs, actions, intervals} = collectRunActivity(session, task, versionRows);
  const runIds=new Set(runs.map(row=>row.runId));
  for(const trace of readLines(path.join(session.traceDir,'trajectory.jsonl'))){
    if(!(trace.task_id===task.id && trace.task_version===task.version || !trace.task_id && runIds.has(trace.run_id)))continue;
    actions.push({kind:'tool-call',source:trace.source??'unknown',callId:trace.call_id??null,runId:trace.run_id??null,
      action:trace.tool,at:trace.at,attempt:trace.attempt??null,outcome:trace.execution_status??null,
      mutating:trace.mutating??null,
      failureClass:trace.failure_class??null,failureCategory:trace.failure_category??null,evidence:artifactReference('trace/trajectory.jsonl')});
  }
  const answers=new Map();
  for(const event of readLines(path.join(session.traceDir,'evaluation-events.jsonl'))){
    if(event.taskId!==task.id || event.taskVersion!==task.version)continue;
    if(event.kind==='question-answer'){
      const key=event.callId?JSON.stringify([event.callId,event.questions??null]):JSON.stringify(event);
      if(!answers.has(key) || answers.get(key).source==='unknown')answers.set(key,event);
    }else actions.push(event);
  }
  actions.push(...[...answers.values()].map(row=>({...row,evidence:artifactReference('trace/evaluation-events.jsonl')})));
  actions.sort((a,b)=>(date(a.at)??0)-(date(b.at)??0));
  runs.sort((a,b)=>(date(a.startedAt)??0)-(date(b.startedAt)??0));
  const bySource={},failures={};
  for(const event of actions){
    if(event.kind==='engine-event' || event.kind==='executor-request')continue;
    const key=event.source??'unknown';
    const counter=bySource[key]??={actions:{},failureClasses:{}};
    counter[event.kind]=(counter[event.kind]??0)+1;
    if(event.action)counter.actions[event.action]=(counter.actions[event.action]??0)+1;
    if(event.kind==='tool-call' && event.mutating!==null){
      const type=event.mutating?'mutatingToolCalls':'readOnlyToolCalls';
      counter[type]=(counter[type]??0)+1;
    }
    if(event.failureClass){
      failures[event.failureClass]=(failures[event.failureClass]??0)+1;
      counter.failureClasses[event.failureClass]=(counter.failureClasses[event.failureClass]??0)+1;
    }
  }
  const recentBlock=actions.findLast(row=>['budget_exhausted','executor_failure','protocol_failure','resource_blocked'].includes(row.failureClass));
  const outcome=runs.some(run=>run.accepted)?'accepted':runs.at(-1)?.outcome??recentBlock?.failureClass??'not_started';
  const runOutcomes={};
  for(const run of runs)runOutcomes[run.outcome]=(runOutcomes[run.outcome]??0)+1;
  const projection=session.taskDir&&readJson(path.join(session.taskDir,'design-state','v'+task.version,'monitor.json'));
  const scoped=projection?.scope?.task===task.id&&projection?.scope?.owner===session.sessionId&&
    projection?.scope?.hash===task.requirementHash&&projection?.scope?.version===task.version;
  return {taskVersion:task.version,outcome,runs,actions,bySource,failures,runOutcomes,
    ...(scoped?{designState:{sequence:projection.sequence,pointers:projection.pointers,
      stop:projection.stop,totals:projection.totals,modelCalls:projection.budget.cost.modelCalls}}:{}),
    totals:{runs:runs.length,attempts:versionRows.length,
      runWallSeconds:occupied(intervals),
      executorActionSeconds:runs.reduce((sum,run)=>sum+run.executorActionSeconds,0),
      elapsedSeconds:intervals.length?(Math.max(...intervals.map(row=>row[1]))-Math.min(...intervals.map(row=>row[0])))/1000:null,
      manualAnswers:bySource['user-answer']?.['question-answer']??0,automaticAnswers:bySource['auto-answer']?.['question-answer']??0,
      unknownAnswers:bySource.unknown?.['question-answer']??0,manualStops:bySource.user?.['stop-request']??0},
    scope:'Counts are recorded events by layer and origin. A tool call and its executor actions are separate records; arbitrary user messages are excluded.'};
}
