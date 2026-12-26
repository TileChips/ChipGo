// Extend the official SDK transport with official resume and command services.
// The agent loop, persistence, goal, plan and compaction remain upstream-owned.
import {HarnessSdkJsonRpcServer} from '@deepseek-ai/dsh-sdk-jsonrpc-server';
import {JsonRpcLineTransport} from '@deepseek-ai/dsh-sdk-protocol';
import {brandString} from '@deepseek-ai/dsh-brand';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url),{SkillLibrary}=require('../skills.js');
export const name='studio-session-server';
export const inject=['agents','sessions','sessionPersistence','llm','commands','goals','planMode','tokenMeter','compaction'];
export function apply(ctx){
 const spec=JSON.parse(process.env.EDA_HARNESS_SPEC),transport=new JsonRpcLineTransport(process.stdin,process.stdout);
 class StudioServer extends HarnessSdkJsonRpcServer {
  async createSession(id){
   if(id!==spec.sdkSessionId)throw Error('Session identity mismatch');
   if(!spec.resumeSession)return super.createSession(id);
   const rec={handle:await ctx.agents.resume({resumeSessionId:brandString(id),agentOptions:{provider:this.provider,model:this.model,maxTokens:this.maxTokens}})};
   this.sessions.set(id,rec);return rec;
  }
  state(agent){
   const measured=ctx.tokenMeter.measure(agent.session),window=spec.provider.contextWindow||128000;
   return {sdkSessionId:String(agent.session.id),resumed:!!spec.resumeSession,status:agent.status,goal:ctx.goals.get(agent)||null,plan:ctx.planMode.get(agent),context:{usedTokens:measured.totalTokens,window,ratio:measured.totalTokens/window,estimated:measured.baseline.kind!=='usage',source:measured.baseline.kind},commands:ctx.commands.list(agent).map(c=>({name:c.name,description:c.description}))};
  }
  async handleRequest(method,params){
   if(['studio/open','studio/state','studio/command'].includes(method)){
    if(!this.initialized)throw Error('Runtime not initialized');
    const {handle}=await this.getOrCreateSession(params.sessionId),agent=handle.agent;
    if(method==='studio/command'){
     const execution=await ctx.commands.execute(agent,params.line,[],new AbortController().signal);
     if(!execution)throw Error('Unknown command. Enter / for available commands.');
     return {...execution,runtime:this.state(agent)};
    }
    return this.state(agent);
   }
   return super.handleRequest(method,params);
  }
 }
 const server=new StudioServer(ctx,transport,{maxTokensAsSuccess:false});
 ctx.commands.register({name:'skill',description:'Use /skill name [task] or omit arguments to list skills',handler:({agent,rawInput})=>{
  if(!spec.skillsRoot)return {kind:'error',text:'Skill library not configured'};
  const library=new SkillLibrary(spec.skillsRoot),input=rawInput.trim(),skills=library.list();
  if(!input)return {kind:'success',text:skills.length?skills.map(s=>`- ${s.name}（${s.id}）`).join('\n'):'No skills imported. Use Skills beside the composer to import one.'};
  const [name,...rest]=input.split(/\s+/),matches=skills.filter(s=>s.id===name||s.name===name);
  if(matches.length!==1)return {kind:'error',text:matches.length?'Multiple skills share this name. Use the listed ID.':'Skill not found: '+name};
  const skill=library.read(matches[0].id);agent.followup(createUserMessage({content:[{type:'text',text:`The user explicitly invoked skill ${skill.id} (${skill.name}). Read it with skill_load and work within current permissions. Task: ${rest.join(' ')||'Assist with the current project using this skill.'}`}],source:{kind:'user'}}));
  return {kind:'success',text:'Skill invoked: '+skill.name};
 }});
 let pulse;const publish=()=>{for(const rec of server.sessions.values()){try{transport.notify('studio.session-state',server.state(rec.handle.agent));}catch{}}};
 ctx.on('session/event',(_s,e)=>{if(['request/header','turn/end','step/end','goal/change','plan/mode','compaction/summary'].includes(e.type)){clearTimeout(pulse);pulse=setTimeout(publish,100);}});
 transport.onRequest(async(method,params)=>{
  if(method==='initialize')await ctx.get('loader')?.await();
  const result=await server.handleRequest(method,params);
  if(method==='shutdown')setImmediate(async()=>{await transport.flush();await ctx.root.fiber.dispose();process.exit(0);});
  return result;
 });
 ctx.effect(()=>{transport.start();return async()=>{clearTimeout(pulse);await server.shutdown();transport.close();};});
}
