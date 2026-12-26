// Public application presentation operations. Business writes still use Host RPC.
import {openFeedback} from './settings-feedback.jsx';
import {desktopBridge} from './bridge.js';
import {closeTopModal} from '@deepseek-ai/dsh-client-ui-primitives';
import {closeWorkbenchDetail} from './details.jsx';
import {closeWorkbenchSelect, selectSnapshot} from './workbench-select.jsx';
import {dismissPromptTemplates, promptTemplateAction} from './prompt-templates.jsx';
import {focusSurface} from './keyboard.js';
import {surfaceViewOptions} from './surface-picker.jsx';
import {getAppearance, setAppearance} from './appearance.js';
import {liquidGlassState,previewLiquidGlass} from './liquid-glass.js';
import {rightbarMode} from './rightbar-layout.js';
import {selectToolCatalog} from './trajectory-tool-list.jsx';
import {readTurnChange} from './turn-files.jsx';
import {tutorialHint} from './pico-tutorial.jsx';
import {sameSessionId} from './session-id.mjs';
let controller=null;
let updateController=null;
export function registerUpdateController(value){updateController=value;return ()=>{if(updateController===value)updateController=null;};}
export function registerWorkbenchController(value){controller=value;return ()=>{if(controller===value)controller=null;};}
export const settleView=()=>new Promise(resolve=>{
  // A fully occluded Electron window may stop animation frames. API calls must
  // complete without focus, mouse input, or a visible window on screen.
  const fallback=setTimeout(resolve,150);
  requestAnimationFrame(()=>requestAnimationFrame(()=>{clearTimeout(fallback);resolve();}));
});
async function workbench(sessionId){
  const deadline=Date.now()+12000;
  while((!controller || (sessionId !== undefined && controller.scopeId !== sessionId)) && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,50));
  if(!controller || (sessionId !== undefined && controller.scopeId !== sessionId))throw Error('Workbench is not mounted for the selected conversation');
  return controller;
}
export function toggleWorkbenchSidebar(){controller?.rightSidebar(rightbarMode()==='closed'?'open':'close');}
export async function openSourceFromChat(navigation,sessionId,{path,first,last}){
  if(!sessionId)throw Error('Source reference has no conversation');
  await navigation.select('workbench',sessionId);
  const live=await workbench(sessionId);
  return live.action({action:'source-open',path,line:first,endLine:last});
}
export async function openTaskFromSurface(navigation,sessionId){
  await navigation.select('workbench',sessionId);
  const live=await workbench(sessionId);
  return live.action({action:'task-open',mode:'spec'});
}

export async function openTutorialTab(navigation, sessionId, tab) {
  navigation.openWorkbench(sessionId);
  const live = await workbench(sessionId);
  const current = navigation.getSnapshot();
  if (current.view !== 'workbench' || current.sessionId !== sessionId) throw Error('The active view changed');
  await live.navigate(sessionId ? {tab,sessionId} : {tab});
  await settleView();
}

export function installPresentation(ctx,{openWorkbench,navigation,loadData,modelSetup,conversationSidebar,sessionDelete,picoTutorial}){
  let navigationSequence=0;
  const bridge=desktopBridge();
  if(!bridge?.registerPresentation)return ()=>{};
  const visitHistory=[];
  let cursor=-1, traveling=false;
  const caption=()=>document.getElementById('chipgo-caption');
  const sendCaptionState=()=>{
    const detail={back:!traveling && cursor>0,forward:!traveling && cursor<visitHistory.length-1,
      hasSession:!!navigation.getSnapshot().sessionId};
    caption()?.dispatchEvent(new CustomEvent('chipgo-caption-history',{detail}));
    return detail;
  };
  let disposed=false;
  function rememberLocation(){
    if(traveling || disposed)return;
    const {view,sessionId}=navigation.getSnapshot();
    const current=visitHistory[cursor];
    if(current?.view===view && current.sessionId===sessionId)return;
    visitHistory.splice(cursor+1);
    visitHistory.push({view,sessionId});
    if(visitHistory.length>100)visitHistory.shift();
    cursor=visitHistory.length-1;
    sendCaptionState();
  }
  let queued=false;
  const offHistory=navigation.subscribe(()=>{
    if(queued)return;
    queued=true;
    queueMicrotask(()=>{queued=false;rememberLocation();});
  });
  rememberLocation();
  const pressCommand = id => ctx.shortcuts.registry.invoke(id,{source:'menu',region:'page',modal:null,target:null});
  async function travel(command){
    if(traveling)return sendCaptionState();
    const step=command==='back'?-1:1;
    traveling=true;
    try{
      let index=cursor+step;
      while(visitHistory[index]){
        const entry=visitHistory[index];
        if(navigation.isHistoryLocationVisible(entry.sessionId)){
          await navigation.select(entry.view,entry.sessionId);
          cursor=index;
          break;
        }
        visitHistory.splice(index,1);
        if(step<0){cursor--;index--;}
      }
    }finally{traveling=false;sendCaptionState();}
    return {...navigation.getSnapshot(),...sendCaptionState()};
  }
  const offPresentation=bridge.registerPresentation(async function present(method,args={}){

    if(!args || typeof args!=='object' || Array.isArray(args))throw Error('Expected an arguments object');
    if(method==='caption-menu'){
      if(args.action==='state')return sendCaptionState();
      if(args.action==='open' || args.action==='close'){
        const bar=caption();
        if(!bar?.getClientRects().length)throw Error('Window menu is unavailable');
        bar.dispatchEvent(new CustomEvent('chipgo-caption-menu',{detail:args.action==='open'?args.menu:null}));
        const open=!!document.getElementById('chipgo-caption-menu');
        return {open};
      }
      const command=args.command;
      if(command==='back'||command==='forward')return travel(command);
      if(command==='new-chat')return pressCommand('session.new');
      if(['chat','trajectory','workbench'].includes(command))return navigation.select(command);
      if(command==='open-project')return pressCommand('workspace.add');
      if(command==='shortcuts')return pressCommand('shortcuts.open');
      if(command==='settings')return present('settings-open');
      if(command==='feedback')return present('settings-open',{section:'feedback'});
      if(command==='left-sidebar')return present('sidebar-toggle');
      if(command==='right-sidebar')return present('right-sidebar',{action:rightbarMode()==='closed'?'open':'close'});
      throw Error('Unknown caption menu command');
    }
    if(method==='delete-dialog'){
      if(args.action==='open') sessionDelete.open(args.kind,args.id);
      else await sessionDelete.confirmTarget(args.kind,args.id);
      await settleView();
      return {open:!!document.querySelector('.eda-delete-dialog')};
    }
    if(method==='sidebar-toggle'){
      ctx.layout.toggleSidebar();
      await settleView();
      return {collapsed:!!document.querySelector('.hHd-Xa_collapsed')};
    }
    if(method==='right-sidebar'){
      if(navigation.getSnapshot().view==='workbench'){
        if(['open-file','open-change'].includes(args.action))throw Error('Open Chat or Trajectory to use this sidebar action');
        const live=await workbench(navigation.getSnapshot().sessionId);
        live.rightSidebar(args.action);
        await settleView();
        const mode=rightbarMode();
        return {mode,expanded:mode!=='closed'};
      }
      const result=await conversationSidebar.action(args);
      await settleView();
      const mode=rightbarMode();
      return {...result,mode,expanded:mode!=='closed'};
    }
    if(method==='file-viewer' || method==='trajectory-action'){
      const [selector,eventName]=method==='file-viewer'
        ? ['[data-eda-file-sidebar]','chipgo-file-viewer']
        : [{timeline:'[data-chipgo-trajectory-timeline]',inspector:'[data-chipgo-trajectory-table]',page:'[data-chipgo-trajectory-page]'}[args.target],'chipgo-trajectory-action'];
      const scope=navigation.getSnapshot();
      if(!selector || (method==='trajectory-action' && scope.view!=='trajectory'))throw Error('Open the requested view first');
      const fileState=method==='file-viewer' && args.action==='state';
      const deadline=Date.now()+3000;
      do {
        const current=navigation.getSnapshot();
        if(current.view!==scope.view || current.sessionId!==scope.sessionId)
          throw Error('The active view or conversation changed');
        const surface=[...document.querySelectorAll(selector)].find(node=>!node.closest('[hidden]') && node.getClientRects().length);
        const detail={args};
        surface?.dispatchEvent(new CustomEvent(eventName,{detail}));
        if(detail.result){
          const result=await detail.result;
          await settleView();
          return result;
        }
        if(fileState && !surface && rightbarMode()==='closed')
          return {open:false,files:[],selected:null,document:null,reader:null};
        await settleView();
      } while(Date.now()<deadline);
      throw Error('Open the requested view first');
    }
    if(method==='appearance-state')return {...getAppearance(), colorScheme:ctx.theme.getTheme().active.colorScheme,material:liquidGlassState()};
    if(method==='material-preview' && args.surface==='wafer'){
      const canvas=document.querySelector('.wSkVaW_root[data-phase="hero"] > .eda-hero-wafer');
      if(!canvas || !['hover','idle','dismiss'].includes(args.state))throw Error('Wafer preview unavailable');
      const detail={state:args.state,x:args.x??.5,y:args.y??.5,waves:0};
      canvas.dispatchEvent(new CustomEvent('eda-wafer-preview',{detail}));
      return detail;
    }
    if(method==='material-preview'){const result=previewLiquidGlass(args);await settleView();return result;}
    if(method==='conversation-action'){
      if(['draft-state','draft-set','file-changes'].includes(args.action)){
        const {sessionId,view}=navigation.getSnapshot();
        if(!sessionId)throw Error('Open a conversation first');
        if(args.action==='file-changes')return readTurnChange('summary',sessionId,args.seq);
        if(!['chat','trajectory'].includes(view))throw Error('Open Chat or Trajectory before editing the draft');
        const binding=ctx.sessions.binding(sessionId);
        const input=ctx.conversation.input;
        const state=()=>input.for(binding.ctx).state.getSnapshot();
        if(args.action==='draft-set'){
          const applied=input.requestDraftInitialization(binding,{prompt:args.text,whenDraftExists:args.whenDraftExists??'replace'});
          if(applied==='blocked')throw Error('The draft is busy');
          await settleView();
          return {status:applied,text:state().draft};
        }
        return {text:state().draft,phase:state().phase};
      }

      if(args.action==='model-menu'){
        const selector=[...document.querySelectorAll('[data-eda-model-selector]')].find(node=>node.getClientRects().length);
        if(!selector)throw Error('Model selector is not available in the current view');
        const expanded=args.expanded!==false;
        selector.dispatchEvent(new CustomEvent('chipgo-model-menu',{detail:expanded?'open':'close'}));
        await settleView();
        const visible=Boolean(document.querySelector('[data-eda-model-menu]'));
        if(visible!==expanded)throw Error('Model selector did not change state');
        return {expanded:visible};
      }
      if(args.action==='open-prompt-templates' || args.action==='apply-prompt-template')
        return promptTemplateAction(args.action,args.template);
      if(args.action==='tool-list'){
        await navigation.openToolCall(navigation.getSnapshot().sessionId,args.callId,'tool-list');
        const deadline=Date.now()+20000;
        do {
          await settleView();
          const panel=document.querySelector('[data-eda-tool-list]');
          if(panel?.dataset.callId!==args.callId)continue;
          if((args.source && panel.dataset.edaToolList!==args.source) || (args.query!==undefined && panel.dataset.toolQuery!==args.query)){
            selectToolCatalog(args.callId,args.source,args.query);continue;
          }
          if(panel.dataset.toolCount!==undefined)return {callId:args.callId,source:panel.dataset.edaToolList,count:Number(panel.dataset.toolCount),
            matches:Number(panel.dataset.toolMatches),query:panel.dataset.toolQuery};
          if(panel.dataset.catalogError)throw Error('Tool registry unavailable: '+panel.dataset.catalogError);
        } while(Date.now()<deadline);
        throw Error('Tool call is unavailable in this trajectory');
      }
      if(args.action==='new-task'){
        const result=await openTaskFromSurface(navigation,navigation.getSnapshot().sessionId);
        await settleView();return result;
      }
      if(args.action==='view'){
        closeWorkbenchSelect();
        const result=await navigation.select(args.view);
        await settleView();return result;
      }
      if(args.action==='open-view-menu'){
        if (!document.querySelector('.eda-surface-tabs [aria-selected="true"]')) throw Error('View tabs are not available in the selected page');
        const {view,sessionId}=navigation.getSnapshot();
        closeWorkbenchSelect();
        await settleView();
        focusSurface();
        return {control:'surface-view', value:view, layout:'tabs',
          options:surfaceViewOptions(sessionId).map(({id,label,disabled})=>({id,label,disabled:!!disabled}))};
      }
      const scroll=document.querySelector('[data-conversation-scroll]');
      if(!scroll)throw Error('Conversation is not visible');
      const target=scroll.querySelector('.Y0dWHa_tablePane') || scroll;
      const max=Math.max(0,target.scrollHeight-target.clientHeight);
      target.scrollTo({top:args.position==='top'?0:args.position==='middle'?max/2:max,behavior:'instant'});
      await settleView();return {top:target.scrollTop,max};
    }
    if(method==='set-appearance'){const result=await setAppearance(args);await settleView();return result;}
    if(method==='settings-state'){
      const sections=ctx.slots.entries('settings.section').map(entry=>entry.options.id)
        .filter(id=>id && id!=='remote-connection');
      const dialog=document.querySelector('[data-shortcut-modal="settings"]');
      const selected=dialog?.querySelector('nav button[aria-current=true]');
      return {open:!!dialog,sections,activeLabel:selected?.textContent.trim()??null};
    }
    if(method==='settings-open'){
      if(args.section){
        if(args.section==='feedback'){
          openFeedback();
          return {opened:true,section:'feedback',external:true};
        }
        if(args.section==='remote-connection'||!ctx.slots.entries('settings.section').some(entry=>entry.options.id===args.section))
          throw Error('Settings section is unavailable');
        const entry=ctx.slots.entriesOfSlot('sidebar.settings')[0];
        const shell=entry&&ctx.slots.hostFace().storeOf(entry);
        if(!shell?.actions.openSection)throw Error('Settings sections are unavailable');
        shell.actions.openSection(args.section);
        await settleView();
        if (args.editor) {
          const event = new CustomEvent('chipgo-settings-editor',{detail:args.editor,cancelable:true});
          if (window.dispatchEvent(event)) throw Error('Settings editor is unavailable');
          await settleView();
          return {opened:true,section:args.section,editor:args.editor};
        }
        return {opened:true,section:args.section};
      }
      // Pinned Harness client exposes command invocation on the owned
      // registry. Invoke the same command as its menu, never synthesize input.
      const registry=ctx.shortcuts.registry;
      if(typeof registry?.invoke!=='function')throw Error('Settings command registry is not ready');
      if(!document.querySelector('[data-shortcut-modal="settings"]'))
        registry.invoke('settings.open', {source:'menu',region:'page',modal:null,target:null});
      await settleView();return {opened:true};
    }
    if(method==='model-setup'){
      if(!modelSetup)throw Error('Model setup is unavailable');
      if(args.action==='open')await modelSetup.open();
      if(args.action==='dismiss')modelSetup.close();
      await settleView();return modelSetup.snapshot();
    }
    if(method==='pico-tutorial'){
      if(!picoTutorial)throw Error('example tutorial is unavailable');
      await picoTutorial.action(args.action);
      await settleView();
      const state=picoTutorial.getSnapshot();
      return {...state,step:tutorialHint(state).step ?? null};
    }
    if(method==='dismiss-dialog'){if(dismissPromptTemplates()){await settleView();return {closed:true};}if(selectSnapshot()){closeWorkbenchSelect();await settleView();return {closed:true};}const closed=closeTopModal(document);await settleView();return {closed:closed!==false};}
    if(method==='set-locale'){
      if(!['zh','en'].includes(args.locale))throw Error('locale must be zh or en');
      ctx.locale.setLocale(args.locale);await settleView();return {locale:ctx.locale.getLocale()};
    }
    if(method==='view-state'){
      const surface=navigation.getSnapshot();
      return {...surface,panel:ctx.layout.panelInfo.getSnapshot().activePanelId,locale:ctx.locale.getLocale(),
        workbench:surface.view==='workbench' && controller && controller.scopeId===surface.sessionId ? controller.snapshot() : null,
        workbenchPrefetch:loadData.prefetchState?.() || null};
    }
    if(method==='update-state' || method==='update-action'){
      const activeUpdate = updateController;
      if(!activeUpdate)throw Error('Update controller is not ready');
      if(method==='update-action')await activeUpdate.action(args.action);
      await settleView();return activeUpdate.snapshot();
    }
    if(method==='navigate'){
      const request=++navigationSequence;
      const revision=navigation.getRevision();
      if(args.sessionId && (!args.panel || args.panel==='chat' || args.panel==='workbench')){
        args={...args,sessionId:await navigation.resolveSessionId(args.sessionId)};
        if(disposed || request!==navigationSequence || revision!==navigation.getRevision())throw Error('Navigation was superseded by a newer selection');
      }
      closeWorkbenchDetail();
      closeWorkbenchSelect();
      if(args.panel==='chat'){
        if(args.sessionId){
          await ctx.sessions.using(args.sessionId,{source:'controllerOperation'},async ref=>{
            await ref.ready;
            if(request!==navigationSequence || revision!==navigation.getRevision())throw Error('Navigation was superseded by a newer selection');
            await navigation.select('chat',args.sessionId);
          });
        }else await navigation.select('chat',null);
        await settleView();return {panel:'chat',sessionId:args.sessionId || null};
      }
      if(args.panel && args.panel!=='workbench'){
        // The public layout service validates registered panel identities.
        ctx.layout.selectPanel(args.panel);await settleView();return {panel:ctx.layout.panelInfo.getSnapshot().activePanelId};
      }
      if (controller && args.tab && Object.keys(args).every(key=>['panel','tab'].includes(key)) && ctx.layout.panelInfo.getSnapshot().activePanelId==='eda-workbench') {
        const current=controller;
        await current.navigate(args);
        await settleView();
        return (await workbench(current.scopeId)).snapshot();
      }
      const selection={sessionId:args.sessionId,runId:args.runId};
      const cached=ctx.layout.panelInfo.getSnapshot().activePanelId!=='eda-workbench' ? loadData.peek?.(selection) : null;
      const next=cached || await loadData(selection);
      if(request!==navigationSequence || revision!==navigation.getRevision())throw Error('Navigation was superseded by a newer selection');
      if(args.sessionId && !sameSessionId(next.sessionId,args.sessionId))throw Error('Session is not visible');
      if(args.runId && next.selectedRunId!==args.runId)throw Error('Run is not owned by the selected session');
      if(!openWorkbench(next.sessionId))throw Error('Workbench navigation failed');
      const live=await workbench(next.sessionId || null);
      const surface=navigation.getSnapshot();
      if(request!==navigationSequence || surface.view!=='workbench' || surface.sessionId!==live.scopeId)throw Error('Navigation was superseded by a newer selection');
      await live.navigate(args,next,{revalidate:!!cached});await settleView();return (await workbench(live.scopeId)).snapshot();
    }
    if(method==='workbench-action'){
      if(!openWorkbench())throw Error('Workbench navigation failed');
      const live=await workbench(navigation.getSnapshot().sessionId);
      const result=await live.action(args);await settleView();return result ?? (await workbench(live.scopeId)).snapshot();
    }
    throw Error('Unknown presentation operation');
  });
  return ()=>{disposed=true;offHistory();offPresentation();};
}
