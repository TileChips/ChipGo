// Use DSH's owned draft/session APIs; never synthesize DOM keystrokes or auto-send.
import {setActiveSession, setSessionProject} from './eda-session.js';
import {tr} from './i18n.js';
import {zhMission} from './locales-mission.js';

export const FILE_REFERENCE='chipgo-file-lines';

/**
 * Localized copy from the shared EDA dictionary. When no locale service is bound
 * (pure Node callers) the Chinese dictionary value keeps the established messages.
 */
function text(key) {
  const value = tr(key, '');
  return value === '' || value === key ? (zhMission[key] ?? key) : value;
}

export function createMissionActions(ctx,openSource) {
  ctx.effect?.(()=>ctx.inputTriggers.registerSource({
    trigger:'@',name:FILE_REFERENCE,showGroupTitle:false,candidates:async()=>[],onPick:()=>undefined,
    openReference:(session,{ref})=>{
      try{const value=JSON.parse(ref);openSource(session.sessionId,value);return true;}
      catch{return false;}
    },
    codec:{
      clipboardText:ref=>JSON.parse(ref).label,
      serialize:async ref=>{
        const {reference,excerpt}=JSON.parse(ref);
        return excerpt?`${reference}\n${excerpt}`:reference;
      },
    },
  }), 'chipgo: source references');
  const initialize=(binding,prompt)=>{
    if (!binding) throw Error(text('mission.actions.bindingMissing'));
    const result=ctx.conversation.input.requestDraftInitialization(binding,{prompt,clearPreviousDraft:false});
    if (result==='preserved') throw Error(text('mission.actions.draftPreserved'));
    if (result!=='applied') throw Error(text('mission.actions.submitting'));
  };
  return {
    openConversation(sessionId){if(sessionId)ctx.uiWorkspace.openSession(sessionId);else ctx.uiWorkspace.startSession();},
    async appendFileReference(sessionId, reference) {
      await ctx.sessions.using(sessionId,{source:'controllerOperation'},async ref=>{
        const binding=await ref.ready;
        const input=ctx.conversation.input.for(binding.ctx);
        if(reference.prompt){
          const result=ctx.conversation.input.requestDraftInitialization(binding,{prompt:reference.prompt,whenDraftExists:'append'});
          if(result!=='applied')throw Error(text('mission.actions.submitting'));
        }
        const state=input.state.getSnapshot();
        if(state.phase!=='plain')throw Error(text('mission.actions.submitting'));
        // The input API measures each existing chip as one editor character.
        const at=state.occurrences.reduce((end,item)=>end-item.length+1,state.draft.length);
        if(!input.insertReference({source:FILE_REFERENCE,ref:JSON.stringify(reference),label:reference.label,
          appearance:'file',clipboardText:reference.label},{start:at,end:at,draftRev:state.draftRev}))
          throw Error(text('mission.actions.submitting'));
      });
    },
    async prepareTask({cwd,sessionId,prompt}) {
      if (sessionId) {
        await ctx.sessions.using(sessionId,{source:'controllerOperation'},async ref=>{
          const binding=await ref.ready;
          initialize(binding,prompt);
          setActiveSession(sessionId);
          setSessionProject(sessionId,cwd);
          ctx.uiWorkspace.openSession(sessionId);
        });
      } else {
        const workspace=await ctx.workspaces.create({path:cwd});
        await ctx.uiWorkspace.openWorkspace(workspace.workspaceId,id=>{
          setActiveSession(id);
          setSessionProject(id,cwd);
          initialize(ctx.sessions.binding(id),prompt);
        });
      }
    },
  };
}
