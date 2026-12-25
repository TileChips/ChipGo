import fs from 'node:fs';
import path from 'node:path';
import {LlmAdapter,LlmError,attributionHeaders,resolveRetryPolicy} from '@deepseek-ai/dsh-llm';

const DEFAULT_REQUEST_TIMEOUT_MS=600000;
const MIN_REQUEST_TIMEOUT_MS=1000;
const MAX_REQUEST_TIMEOUT_MS=3600000;

// Bounded per-request deadline. The old hard 240s limit aborted long legitimate
// reasoning/16k-token answers. Priority: explicit adapter option > provider
// config > env > 600s default; invalid/too-small values fall back safely.
export function resolveRequestTimeout(value){
  const raw=value??process.env.EDA_ADAPTER_REQUEST_TIMEOUT_MS;
  if(raw===undefined||raw===null||raw==='')return DEFAULT_REQUEST_TIMEOUT_MS;
  const parsed=Number(raw);
  if(!Number.isFinite(parsed)||parsed<MIN_REQUEST_TIMEOUT_MS)return DEFAULT_REQUEST_TIMEOUT_MS;
  return Math.min(Math.floor(parsed),MAX_REQUEST_TIMEOUT_MS);
}

// SSE payload corruption is a protocol error, never a retryable network error.
function parseStreamPayload(text){
  let payload;
  try{payload=JSON.parse(text);}catch{throw new LlmError('Invalid JSON in model stream. Partial response saved without automatic retry.','PROTOCOL');}
  if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new LlmError('Invalid model stream structure. Partial response saved without automatic retry.','PROTOCOL');
  return payload;
}

export function wireMessages(options){
  const messages=[];
  if(options.system)messages.push({role:'system',content:options.system});
  for(const m of options.messages){
    const blocks=m.content||[],text=blocks.filter(b=>b.type==='text').map(b=>b.text).join('\n');
    if(m.role==='tool'){messages.push({role:'tool',tool_call_id:m.toolCallId||m.source.callId,content:text});continue;}
    if(m.role==='developer'){if(text)messages.push({role:'user',content:text});continue;}
    const message={role:m.role,content:text||null};
    if(m.role==='assistant'){
      const calls=blocks.filter(b=>b.type==='tool-call');
      if(calls.length)message.tool_calls=calls.map(b=>({id:b.id,type:'function',function:{name:b.name,arguments:b.arguments}}));
      const reasoning=blocks.filter(b=>b.type==='reasoning').map(b=>b.text).join('');
      if(reasoning)message.reasoning_content=reasoning;
    }
    if(message.content!==null||message.tool_calls)messages.push(message);
  }
  return messages;
}

export class StudioAdapter extends LlmAdapter {
  constructor({config,key,traceDir,notify,requestTimeoutMs}){
    super();this.config=config;this.key=key;this.traceDir=traceDir;this.notify=notify;this.calls=0;
    this.requestTimeoutMs=resolveRequestTimeout(requestTimeoutMs??config?.requestTimeoutMs);
    fs.mkdirSync(traceDir,{recursive:true});
  }
  providerInfo(provider){return {id:provider,name:'DeepSeek / ChipGO'};}
  // Only genuine provider/network failures are retryable. PROTOCOL, INCOMPLETE,
  // TIMEOUT and ABORTED are deliberately excluded so a broken stream is not
  // re-sent as duplicate billable model requests.
  providerRetryPolicy(){return resolveRetryPolicy({mode:'normal',maxRetries:2,retryableCodes:['RATE_LIMIT','SERVER_ERROR','NETWORK'],backoff:{initialDelayMs:1000,maxDelayMs:4000}});}
  async resolveModel(provider,model){return {provider,id:model,name:model,context:{contextWindow:this.config.contextWindow||128000},inputModalities:['text'],reasoning:{efforts:[{id:'high',name:'High'}]}};}
  async *stream(options){
    const turn=++this.calls;
    const body={model:options.model,messages:wireMessages(options),max_tokens:options.maxTokens||8192,stream:true,stream_options:{include_usage:true}};
    if(options.tools?.length)body.tools=options.tools.map(t=>({type:'function',function:{name:t.name,description:t.description,parameters:t.parameters}}));
    if(this.config.thinking&&options.purpose!=='compaction')Object.assign(body,{thinking:{type:'enabled'},reasoning_effort:'high'});
    if(options.purpose==='compaction')body.thinking={type:'disabled'};
    const prefix=path.join(this.traceDir,String(turn).padStart(2,'0'));
    fs.writeFileSync(prefix+'-request.json',JSON.stringify(body,null,2));
    const timeoutSignal=AbortSignal.timeout(this.requestTimeoutMs);
    const signals=[timeoutSignal];if(options.signal)signals.push(options.signal);
    const timeoutMessage='Model request timed out ('+Math.round(this.requestTimeoutMs/1000)+' seconds). Partial response saved without automatic retry.';
    let response;
    try{response=await fetch(this.config.endpoint,{method:'POST',redirect:'error',headers:{...attributionHeaders(),'content-type':'application/json',Authorization:'Bearer '+this.key},body:JSON.stringify(body),signal:AbortSignal.any(signals)});}
    catch(error){
      if(options.signal?.aborted)throw new LlmError('Model request stopped','ABORTED');
      if(timeoutSignal.aborted||error?.name==='TimeoutError')throw new LlmError(timeoutMessage,'TIMEOUT');
      throw new LlmError('Model network connection failed','NETWORK');
    }
    if(!response.ok)throw new LlmError('Model service returned HTTP '+response.status,response.status===429?'RATE_LIMIT':response.status>=500?'SERVER_ERROR':'AUTH',{status:response.status});
    let finish=null,usage={},model=body.model,text='',reasoning='',blockCount=0;
    const blocks=new Map(),toolBlocks=new Map();
    const newBlock=type=>{const i=blockCount++;blocks.set(i,{type,text:''});return i;};
    let textIndex,reasonIndex,lastNotify=0,reasonStart=null,reasonEnd=null,firstOutput=null,lastOutput=null;
    const metrics=()=>({reasoningCharacters:reasoning.length,reasoningCharactersPerSecond:reasonStart!==null&&reasonEnd>reasonStart?reasoning.length/((reasonEnd-reasonStart)/1000):null,outputTokensPerSecond:Number.isFinite(usage.completion_tokens)&&lastOutput>firstOutput?usage.completion_tokens/((lastOutput-firstOutput)/1000):null,cacheHitRate:Number.isFinite(usage.prompt_cache_hit_tokens)&&usage.prompt_tokens>0?usage.prompt_cache_hit_tokens/usage.prompt_tokens:null});
    const ingest=function*(payload){
      model=payload.model||model;if(payload.usage)usage=payload.usage;
      const choice=payload.choices?.[0];if(!choice)return;
      finish=choice.finish_reason||finish;
      const delta=choice.delta||choice.message||{};
      if(delta.reasoning_content||delta.content||delta.tool_calls?.length){firstOutput??=Date.now();lastOutput=Date.now();}
      if(delta.reasoning_content){reasonStart??=Date.now();reasonEnd=Date.now();if(reasonIndex===undefined){reasonIndex=newBlock('reasoning');yield {type:'block-start',index:reasonIndex,blockType:'reasoning'};}reasoning+=delta.reasoning_content;blocks.get(reasonIndex).text+=delta.reasoning_content;yield {type:'reasoning-delta',index:reasonIndex,text:delta.reasoning_content};}
      if(delta.content){if(textIndex===undefined){textIndex=newBlock('text');yield {type:'block-start',index:textIndex,blockType:'text'};}text+=delta.content;blocks.get(textIndex).text+=delta.content;yield {type:'text-delta',index:textIndex,text:delta.content};}
      for(const [ordinal,tc] of (delta.tool_calls||[]).entries()){const key=tc.index??ordinal;let i=toolBlocks.get(key);if(i===undefined){i=blockCount++;toolBlocks.set(key,i);blocks.set(i,{type:'tool-call',id:tc.id||'',name:'',arguments:''});yield {type:'block-start',index:i,blockType:'tool-call'};}const b=blocks.get(i);b.id=tc.id||b.id;b.name+=tc.function?.name||'';b.arguments+=tc.function?.arguments||'';yield {type:'tool-call-delta',index:i,id:b.id,...(tc.function?.name?{name:tc.function.name}:{}),argumentsDelta:tc.function?.arguments||''};}
    };
    try {
      if(response.headers.get('content-type')?.includes('text/event-stream')){
        let pending='';const reader=response.body.getReader(),decoder=new TextDecoder();
        while(true){
          let chunk;
          try{chunk=await reader.read();}
          catch(error){
            if(error instanceof LlmError)throw error;
            if(options.signal?.aborted)throw error;
            if(timeoutSignal.aborted)throw new LlmError(timeoutMessage,'TIMEOUT');
            throw new LlmError('Model stream interrupted. Partial response saved pending Harness retry.','NETWORK');
          }
          const {value,done}=chunk;
          pending+=done?decoder.decode():decoder.decode(value,{stream:true});
          const lines=pending.split('\n');pending=lines.pop();
          for(const line of lines){if(!line.startsWith('data:'))continue;const data=line.slice(5).trim();if(data==='[DONE]'||!data)continue;yield* ingest(parseStreamPayload(data));}
          if(Date.now()-lastNotify>150){this.notify({turn,text,reasoning,active:true,model,metrics:metrics()});lastNotify=Date.now();}
          if(done){if(pending.startsWith('data:')&&!pending.includes('[DONE]'))yield* ingest(parseStreamPayload(pending.slice(5).trim()));break;}
        }
      }else{
        let payload;
        try{payload=await response.json();}
        catch(error){
          if(options.signal?.aborted)throw error;
          if(timeoutSignal.aborted)throw new LlmError(timeoutMessage,'TIMEOUT');
          if(error instanceof SyntaxError)throw new LlmError('Invalid model response JSON. Partial response saved without automatic retry.','PROTOCOL');
          throw new LlmError('Model network connection failed','NETWORK');
        }
        if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new LlmError('Invalid model response structure. Partial response saved without automatic retry.','PROTOCOL');
        yield* ingest(payload);
      }
      for(const [index,block] of blocks)yield {type:'block-end',index,block};
      if(typeof usage.prompt_tokens==='number'&&typeof usage.completion_tokens==='number')yield {type:'usage',usage:{inputTokens:Math.max(0,usage.prompt_tokens-(usage.prompt_cache_hit_tokens||0)),outputTokens:usage.completion_tokens,totalTokens:usage.total_tokens??usage.prompt_tokens+usage.completion_tokens,cacheReadTokens:usage.prompt_cache_hit_tokens||0}};
      const content=[...blocks.values()];
      fs.writeFileSync(prefix+'-response.json',JSON.stringify({model,usage,choices:[{finish_reason:finish,message:{role:'assistant',content:text,reasoning_content:reasoning,tool_calls:content.filter(b=>b.type==='tool-call').map(b=>({id:b.id,type:'function',function:{name:b.name,arguments:b.arguments}}))}}]},null,2));
      this.notify({turn,text,reasoning,active:false,model,usage,metrics:metrics()});
      if(!['stop','tool_calls','length'].includes(finish))throw new LlmError('Incomplete model response: '+finish,'INCOMPLETE');
      this.lastFinish=finish;this.lastFinishCall=turn;
      yield {type:'finish',reason:{kind:finish==='tool_calls'?'tool-calls':finish==='length'?'max-tokens':'stop'}};
    }catch(error){
      fs.writeFileSync(prefix+'-partial.json',JSON.stringify({content:text,reasoning_content:reasoning,usage,finish,incomplete:true},null,2));
      this.notify({turn,text,reasoning,active:false,incomplete:true});
      if(error instanceof LlmError)throw error;
      if(options.signal?.aborted)throw error;
      throw new LlmError('Model stream processing failed. Partial response saved without automatic retry.','PROTOCOL');
    }
  }
}
