import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {isAgentLoopRequest} from '@deepseek-ai/dsh-llm';
import {readJson,atomicJsonWrite} from './state.mjs';
import {executionPolicy} from '@chipgo/core/policy/execution-policy';

// The official loop commits failed responses as assistant/attempt and invokes
// this hook BEFORE any tool execution. Retry the same request; never patch or
// execute partially parsed arguments, append a user prompt, or switch models.
const STALLED_RESPONSE='CHIPGO_MODEL_RESPONSE_TIMEOUT';
export const CANCELLATION_UNCONFIRMED='CHIPGO_MODEL_CANCELLATION_UNCONFIRMED';
const pendingCancellation = new WeakMap();
export const hasPendingCancellation = agent => pendingCancellation.has(agent);

export function transientModelFailure(failure) {
  if (!failure) return false;
  if (['AUTH','INVALID_REQUEST','ABORTED','QUOTA','RATE_LIMIT','CONTEXT_WINDOW_EXCEEDED'].includes(failure.code))return false;
  if ([STALLED_RESPONSE, CANCELLATION_UNCONFIRMED, 'STREAM_CLOSED', 'STREAM_IDLE_TIMEOUT',
       'TIMEOUT', 'TRANSPORT', 'REQUEST_TIMEOUT', 'ETIMEDOUT', 'ECONNRESET'].includes(failure.code)) return true;
  // Some providers attach the HTTP status, others only expose a protocol code.
  const status = failure.status ?? failure.httpStatus ?? failure.statusCode ??
    /^HTTP[_ ](5\d\d)$/.exec(failure.code)?.[1] ??
    /^HTTP(?:\/\d(?:\.\d)?)?\s+(5\d\d)\b/i.exec(failure.message)?.[1];
  return [500, 502, 503, 504].includes(Number(status)) || (status===undefined && failure.code==='SERVER');
}

// Bound a single model response, including reasoning-only streams. The tool
// executor runs outside this boundary, so long EDA stages have their own limits.
export async function* boundedResponse(next,request,timeoutMs,cancelTimeoutMs=5000,unsettled){
  const signal=request.signal;
  let outcome,wake,iterator,pending,done=false;
  const interrupt=value=>{outcome=value;wake?.(value);};
  const timer=setTimeout(()=>interrupt('timeout'),timeoutMs);
  const abort=()=>interrupt('aborted');
  signal.addEventListener('abort',abort,{once:true});
  try{
    if(signal.aborted)return;
    iterator=next()[Symbol.asyncIterator]();
    for(;;){
      const item=outcome ?? await new Promise((resolve,reject)=>{
        wake=resolve;
        pending=Promise.resolve(iterator.next());
        pending.then(resolve,reject);
      });
      wake=null;
      if(item==='aborted')return;
      if(item==='timeout'){
        // return() requests cancellation through the stream protocol. A stuck
        // next() may delay it. Retry only once that cancellation has settled.
        const cleanup=Promise.allSettled([pending,Promise.resolve().then(()=>iterator.return?.())]);
        done=true; // return() has been requested, including on a slow adapter.
        let timer;
        const settled=await Promise.race([cleanup.then(()=>true,()=>true),
          new Promise(resolve=>{timer=setTimeout(()=>resolve(false),cancelTimeoutMs);})]);
        clearTimeout(timer);
        if(signal.aborted)return;
        if(!settled)unsettled?.(cleanup);
        yield {type:'finish',reason:{kind:'error',failure:{code:settled?STALLED_RESPONSE:CANCELLATION_UNCONFIRMED,
          message:settled?'Timed out request settled before retry':
            'Adapter is still closing. Reconciliation waits for cancellation.'}}};
        return;
      }
      if(item.done){done=true;return;}
      yield item.value;
      if(item.value.type==='finish')return;
    }
  }finally{
    clearTimeout(timer);
    signal.removeEventListener('abort',abort);
    if(!done)Promise.resolve().then(()=>iterator?.return?.()).catch(()=>{});
  }
}

export function installProtocolRecovery(ctx,store,{sleep=delay,timeoutMs=180_000,cancelTimeoutMs=5000,preStepTimeoutMs=240_000}={}){
  if(typeof ctx.on!=='function')return;
  const attempts=new WeakMap();
  const preparingByAgent=new WeakMap();
  const trace=(agent,phase,status,fields={})=>{
    const session=store.forExec({agent});
    fs.appendFileSync(path.join(session.traceDir,'agent-progress.jsonl'),JSON.stringify({
      at:new Date().toISOString(),phase,status,...fields})+'\n');
  };
  const prepare=async(agent,signal,phase,fields,next)=>{
    if(!agent?.session || !signal)return next();
    trace(agent,phase,'started',fields);
    const controller=new AbortController();
    const key=agent.session;
    let waiting=preparingByAgent.get(key);
    if(!waiting)preparingByAgent.set(key,waiting=new Map());
    const previous=waiting.get(phase);
    const preparing=Promise.resolve(previous).catch(()=>{}).then(()=>{
      signal.throwIfAborted();
      return next();
    });
    waiting.set(phase,preparing);
    const settled=()=>{
      if(waiting.get(phase)===preparing)waiting.delete(phase);
    };
    preparing.then(settled,settled);
    try{
      const deadline=delay(preStepTimeoutMs,undefined,{signal:controller.signal}).then(()=>{
        trace(agent,phase,'timeout',fields);
        if(!signal.aborted)agent.cancel({kind:'hook',reason:'CHIPGO_STEP_PREPARATION_TIMEOUT'},{keepInbox:true});
        throw Error('CHIPGO_STEP_PREPARATION_TIMEOUT');
      });
      const result=await Promise.race([preparing,deadline]);
      trace(agent,phase,'finished',fields);
      return result;
    }finally{
      controller.abort();
    }
  };
  ctx.on('agent/pre-step',({agent,turn,step,signal},next)=>
    prepare(agent,signal,'step_preparation',{turn,step},next),{prepend:true});
  ctx.on('system-prompt/assemble',(_assembly,{scope,signal},next)=>
    prepare(scope,signal,'prompt_assembly',{},next),{prepend:true});
  ctx.on('tools/execute',async(exec,next)=>{
    if(!exec.agent || exec.parent)return next();
    trace(exec.agent,'tool','started',{tool:exec.name});
    const started=Date.now();
    const timer=setInterval(()=>trace(exec.agent,'tool','waiting',{
      tool:exec.name,elapsedMs:Date.now()-started}),30000);
    timer.unref?.();
    try{return await next();}
    finally{
      clearInterval(timer);
      trace(exec.agent,'tool','finished',{tool:exec.name,aborted:exec.signal?.aborted===true});
    }
  });
  ctx.on('agent/request',async({agent,signal,turn,step},next)=>{
    const config=await next();
    if(!signal)return config;
    attempts.set(signal,{agent,turn,step});
    return config;
  });
  ctx.on('llm/stream',(request,next)=>{
    if(!request.signal)return next();
    if(request.purpose==='compaction')return boundedResponse(next,request,timeoutMs);
    const attempt=attempts.get(request.signal);
    if(!isAgentLoopRequest(request)||!attempt)return next();
    const {agent,turn,step}=attempt;
    return (async function*(){
      trace(agent,'model','started',{turn,step});
      let lastProgress=0;
      try{
        const unsettled=cleanup=>{
          const closing=Promise.allSettled([pendingCancellation.get(agent),cleanup]);
          pendingCancellation.set(agent,closing);
          closing.then(()=>{
            if(pendingCancellation.get(agent)===closing)pendingCancellation.delete(agent);
          });
        };
        for await(const item of boundedResponse(next,request,timeoutMs,cancelTimeoutMs,unsettled)){
          const now=Date.now();
          if(item.type.endsWith('-delta')&&now-lastProgress>=15000){
            trace(agent,'model','streaming',{turn,step});
            lastProgress=now;
          }
          yield item;
        }
      }
      finally{trace(agent,'model','finished',{turn,step,aborted:request.signal.aborted});}
    })();
  });
  // Own protocol failures before the provider's general retry policy runs.
  // A cancelled turn or an unsettled stream must never trigger a second request.
  return ctx.on('agent/request-finish',async(payload,next)=>{
    if(payload.signal.aborted || payload.reason.kind==='aborted')return;
    if(payload.reason.kind!=='error')return next();
    const {failure}=payload.reason;
    const {code}=failure;
    if(code===CANCELLATION_UNCONFIRMED){
      // The harness freezes GenerateOptions. Only the owning loop can abort
      // its fetch signal. At request-finish the failed attempt is recorded
      // and none of its (possibly incomplete) tool calls have run.
      if(hasPendingCancellation(payload.agent)){
        payload.agent.cancel({kind:'hook',reason:code},{keepInbox:true});
      }
      return;
    }
    if(code!=='MALFORMED_RESPONSE'&&!transientModelFailure(failure))return next();
    const session=store.forExec({agent:payload.agent});
    const file=path.join(session.dir,'protocol-recovery.json');
    const policy=executionPolicy(session.task?.(),session.taskDir);
    const perStep=policy.protocol_retries??2,perTurn=policy.protocol_retries_per_turn??6;
    const state=readJson(file,{schema:1,turns:{}}),turn=state.turns[String(payload.turn)]??={steps:{},total:0};
    const step=String(payload.step),used=turn.steps[step]||0;
    const retry=used<perStep&&turn.total<perTurn;
    if(retry){turn.steps[step]=used+1;turn.total++;}
    const event={at:new Date().toISOString(),turn:payload.turn,step:payload.step,provider:payload.config.provider,code,status:failure.status??null,retry,retries:retry?used+1:used,perStep,perTurn,reason:retry?'retry_same_request':'protocol_retry_budget_exhausted'};
    state.last=event;atomicJsonWrite(file,state);
    fs.appendFileSync(path.join(session.traceDir,'protocol-recovery.jsonl'),JSON.stringify(event)+'\n');
    session.log(`[protocol] ${event.reason} step=${step} retry=${event.retries}/${perStep}`);
    if(!retry)return;
    const wait=Math.min(8000,(code==='MALFORMED_RESPONSE'?250:1000)*2**used);
    const requested=Number.isFinite(failure.providerRetryAfterMs)?failure.providerRetryAfterMs:0;
    try{await sleep(Math.max(wait,Math.min(requested,timeoutMs)),undefined,{signal:payload.signal});}catch(error){if(payload.signal?.aborted)return;throw error;}
    return {kind:'retry'};
  },{prepend:true});
}
