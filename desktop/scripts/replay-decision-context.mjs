// Replay an exported DSH JSONL without invoking a provider or starting an EDA run.
import fs from 'node:fs';
import {Session} from '@deepseek-ai/dsh-session';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
import {estimateMessage,estimateToolsTokens} from '@deepseek-ai/dsh-token-meter/estimate';
import {compactDecisionHistory} from '../../plugins/dsh/agent/src/decision-context.mjs';

const [header,...events]=fs.readFileSync(process.argv[2],'utf8').trim().split('\n').map(JSON.parse);
const session=Session.create(header.id,[],header);
const baseline=Session.create(header.id,[],header);
const sizes={original:[],compact:[]},usage={},checkpoint={};
let tools=0,originalHeader,compactHeader;
for(const e of events){
  if(e.type==='request/header'){
    tools=estimateToolsTokens(e.data.header);
    originalHeader=baseline.append(e.type,e.data).seq;
    compactHeader=session.append(e.type,e.data).seq;
  }
  if(e.type==='assistant/message'){
    for(const [key,value] of Object.entries(e.data.usage??{}))usage[key]=(usage[key]??0)+value;
    for(const [name,history] of [['original',baseline],['compact',session]]){
      sizes[name].push(tools+history.deriveMessages().reduce((n,m)=>n+estimateMessage(m),0));
    }
  }
  if(!e.surfaceOp)continue;
  if(e.surfaceOp!=='append')throw Error('This comparison requires an uncompacted baseline trace.');
  baseline.append(e.type,e.type==='developer/message'?{...e.data,headerSeq:originalHeader}:e.data,{surfaceOp:'append'});
  if(e.type==='tool/result'){
    try{
      const result=JSON.parse(e.data.message.content[0].text);
      if(result.task?.definition)checkpoint.contract=result.task.definition;
      if(result.remaining!=null&&result.policy)checkpoint.budget={remaining:result.remaining,policy:result.policy};
      const state=result.state??result.result?.state;
      if(state?.phase)Object.assign(checkpoint,{phase:state.phase,attempt:state.attempt,stage:state.checkpoint?.stage,
        decision:state.model_decision,verdict:state.current_verdict?.result_status,
        evidence:state.evidence?.slice(0,4).map(r=>r.path)});
    }catch{/* Non-JSON tool output has no checkpoint fields. */}
  }
  if(e.type==='user/message'&&e.data.source.kind==='eda-execution'){
    const notice=JSON.parse(e.data.content[0].text);
    compactDecisionHistory(session,{runId:notice.runId,receipt:notice.operationId});
    session.append('user/message',createUserMessage({source:e.data.source,content:[{type:'text',
      text:JSON.stringify({...notice,snapshot:checkpoint})}]}),{surfaceOp:'append'});
  }else session.append(e.type,e.type==='developer/message'?{...e.data,headerSeq:compactHeader}:e.data,{surfaceOp:'append'});
}
function stats(values){
  const ordered=[...values].sort((a,b)=>a-b);
  const quantile=p=>ordered[Math.ceil(ordered.length*p)-1];
  return {calls:values.length,median:quantile(.5),p95:quantile(.95),total:ordered.reduce((a,b)=>a+b,0)};
}
console.log(JSON.stringify({historicalProviderUsage:usage,estimatedInput:{original:stats(sizes.original),
  compact:stats(sizes.compact)},scope:'Fixed recorded actions. Decision snapshots use only observations preceding each notice. Estimates include tool schemas.'},null,2));
