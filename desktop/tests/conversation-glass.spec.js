// Product operations use the built-in API. The motion probe also samples
// the browser's CSS interpolation before observing normal playback.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const flowDefinition=require('../../engine/chipgo_engine/flow-stages.json');
const desktop=path.resolve(__dirname,'..');
const sampleSidebarMotion=require('./helpers/sidebar-motion.cjs');

test('Left and right sidebar motion moves the shared boundary without gaps',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,data})=>{
    const measurements=[];
    for(const [view,locale,width] of [['chat','zh',1440],['workbench','en',1000]]){
      await native('set-locale',{locale});
      await native('set-appearance',locale==='zh'?{theme:'glacier',colorScheme:'light'}:{theme:'jade',colorScheme:'dark'});
      await native('set-window',{width,height:860,zoomFactor:1});
      await native('conversation-action',{action:'view',view});
      await expect(page.locator(view==='chat'?'[data-conversation-scroll]:visible':'.eda-wb-scroll:visible')).toBeVisible();
      for(const [side,change] of [
        ['left',()=>native('sidebar-toggle')],
        ['left',()=>native('sidebar-toggle')],
        ['right',()=>native('right-sidebar',{action:'open'})],
        ['right',()=>native('right-sidebar',{action:'close'})],
      ]){
        const {samples,checkpoints,duration}=await sampleSidebarMotion(page,change,side);
        const geometry=[...samples,...checkpoints];
        expect(geometry.every(sample=>Math.abs(sample.gap)<=1)).toBe(true);
        expect(geometry.every(sample=>sample.leftGap>=-1)).toBe(true);
        expect(checkpoints.every(row=>row.resizing && row.contentWidth>0)).toBe(true);
        const frozen=new Set(geometry.filter(row=>row.resizing).map(row=>row.contentWidth));
        expect(frozen.size).toBe(1);
        const moving=samples.filter((row,index)=>index>0 && Math.abs(row[side]-samples[index-1][side])>.1);
        const gaps=moving.slice(1).map((row,index)=>row.at-moving[index].at).sort((a,b)=>a-b);
        measurements.push({view,side,duration,checkpoints:checkpoints.map(row=>row[side]),frames:moving.length,p95FrameMs:gaps[Math.floor(gaps.length*.95)]});
      }
    }
    const frame=page.locator('.pI_x6G_frame');
    await expect(frame).not.toHaveAttribute('data-eda-frame-resizing','');
    await page.emulateMedia({reducedMotion:'reduce'});
    await native('sidebar-toggle');
    await native('right-sidebar',{action:'open'});
    expect(await frame.evaluate(node=>node.getAnimations().some(animation=>animation.transitionProperty==='grid-template-columns'))).toBe(false);
    await native('right-sidebar',{action:'close'});
    await expect(frame).toHaveAttribute('data-eda-rightbar-mode','closed');
    fs.writeFileSync(path.join(data,'sidebar-motion.json'),JSON.stringify(measurements,null,2));
    console.log('Sidebar motion '+JSON.stringify(measurements));
  });
});

async function verifyRightSidebar(page, native, api, data) {
  const frame=page.locator('.pI_x6G_frame');
  const center=frame.locator('.pI_x6G_centerCol');
  const pane=frame.locator('[data-sidebar-right-panel][data-sidebar-right-open]:visible');
  const resize=async(width,height,zoomFactor=1)=>{
    await native('set-window',{width,height,zoomFactor});
    // Electron acknowledges the resize before Chromium applies the new zoom.
    // Measure the side panel only after the requested viewport reaches layout.
    await expect.poll(()=>page.evaluate(()=>innerWidth)).toBe(Math.round(width/zoomFactor));
  };
  const bounds=async()=>{
    const [left,right]=await Promise.all([center.boundingBox(),pane.boundingBox()]);
    return {left,right};
  };
  const change=async(action,mode)=>{
    // Observe the grid transition itself. The native call can finish before
    // the first frame, and a simultaneous zoom can replace the transition.
    const {samples,checkpoints}=await sampleSidebarMotion(page,()=>native('right-sidebar',{action}),'right');
    await expect(frame).toHaveAttribute('data-eda-rightbar-mode',mode);
    expect([...samples,...checkpoints].every(row=>Math.abs(row.gap)<1),action+' keeps the columns adjacent').toBe(true);
    const width=await center.evaluate(node=>node.getBoundingClientRect().width);
    expect(await native('right-sidebar',{action:'state'})).toEqual({mode,expanded:mode!=='closed'});
    return width;
  };
  for(const [view,locale,theme,width] of [['chat','zh','glacier',1440],['trajectory','en','jade',1000]]){
    await native('conversation-action',{action:'view',view});
    await native('set-locale',{locale});
    await native('set-appearance',{theme,colorScheme:theme==='jade'?'dark':'light'});
    await resize(width,900);
    const initial=await center.evaluate(node=>node.getBoundingClientRect().width);
    const docked=await change('open','push');
    expect(docked).toBeLessThan(initial);
    await expect(pane).toHaveAttribute('data-eda-file-sidebar','true');
    await expect(pane.locator('.eda-rightbar-start')).toHaveCount(0);
    const {left,right}=await bounds();
    expect(right.width).toBeGreaterThan(250);
    expect(Math.abs(left.x+left.width-right.x)).toBeLessThan(1);
    const islands=await center.locator('.wSkVaW_header, .wSkVaW_body').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().right));
    expect(islands.every(edge=>Math.abs(edge-(right.x-10))<1)).toBe(true);
    const shot=await api.native('capture');fs.writeFileSync(path.join(data,`right-sidebar-${view}.png`),Buffer.from(shot.data,'base64'));
    expect(await change('fullscreen','fullscreen')).toBeLessThan(1);
    expect(await center.evaluate(node=>node.inert)).toBe(true);
    const full=await api.native('capture');fs.writeFileSync(path.join(data,`right-sidebar-fullscreen-${view}.png`),Buffer.from(full.data,'base64'));
    expect(Math.abs(await change('restore','push')-docked)).toBeLessThan(1);
    expect(await center.evaluate(node=>node.inert)).toBe(false);
    expect(await change('close','closed')).toBeGreaterThan(docked);
  }
  await resize(840,760,1.25);
  expect(await change('open','fullscreen')).toBeLessThan(1);
  await change('restore','closed');
  await resize(1440,940);
  await page.emulateMedia({reducedMotion:'reduce'});
  await native('right-sidebar',{action:'open'});
  await expect(frame).toHaveAttribute('data-eda-rightbar-mode','push');
  expect(await frame.evaluate(node=>node.getAnimations().some(animation=>animation.transitionProperty==='grid-template-columns'))).toBe(false);
  await native('right-sidebar',{action:'close'});
  await expect(frame).toHaveAttribute('data-eda-rightbar-mode','closed');
  await page.emulateMedia({reducedMotion:'no-preference'});
}

async function verifySurfaceHeaders(page,native,api,data,sessionId) {
  await expect(page.locator('#eda-boot-overlay')).toBeHidden();
  for(const [locale,width,zoomFactor] of [['zh',1440,1],['en',1000,1.25]]){
    await native('set-locale',{locale});
    await native('set-appearance',locale==='zh'?{theme:'glacier',colorScheme:'light'}:{theme:'jade',colorScheme:'dark'});
    await native('set-window',{width,height:860,zoomFactor});
    let positions;
    for(const panel of ['chat','trajectory','workbench']){
      await native('conversation-action',{action:'view',view:panel});
      const header=page.locator(panel==='workbench'?'.eda-wb-header':'.wSkVaW_header').filter({visible:true});
      const status=header.locator('[data-eda-runtime]');
      expect((await native('workbench-health')).ok).toBe(true);
      await expect(status).toHaveCount(0);
      const toggle=header.locator('[data-eda-sidebar-toggle]:visible');
      await expect(toggle).toBeVisible();
      await expect(toggle).toBeEnabled();
      await expect(header.locator('[data-sidebar-right-expand], [data-open-target], .nL4_yW_moreButton').filter({visible:true})).toHaveCount(0);
      const exportButton=header.locator('[data-eda-export-trajectory]');
      await expect(exportButton).toBeEnabled();
      await header.evaluate(async node=>{
        const frame=node.closest('.pI_x6G_frame');
        const transitions=frame?.getAnimations().filter(animation=>animation.transitionProperty) ?? [];
        await Promise.allSettled(transitions.map(animation=>animation.finished));
      });
      const facts=await header.evaluate(node=>{
        const bounds=node.getBoundingClientRect();
        const controls=Array.from(node.querySelectorAll('[data-eda-shared-header-actions] > .eda-surface-control'));
        return controls.filter(control=>control.getClientRects().length).map(control=>{
          const rect=control.getBoundingClientRect(),style=getComputedStyle(control);
          return {
            action:control.hasAttribute('data-eda-export-trajectory')?'export':control.hasAttribute('data-eda-sidebar-toggle')?'sidebar':control.dataset.edaWorkbenchAction,
            height:Math.round(rect.height),
            radius:style.borderTopLeftRadius,
            contained:rect.left>=bounds.left && rect.right<=bounds.right && rect.bottom<=bounds.bottom,
          };
        });
      });
      expect(facts).toEqual(['export','new-task','sidebar'].map(action=>({action,height:36,radius:'12px',contained:true})));
      const offsets=await header.locator('[data-eda-shared-header-actions] > button').evaluateAll(buttons=>{
        const edge=buttons.at(-1).getBoundingClientRect().right;
        return buttons.map(button=>edge-button.getBoundingClientRect().left);
      });
      if(positions) offsets.forEach((offset,index)=>expect(Math.abs(offset-positions[index])).toBeLessThanOrEqual(1));
      else positions=offsets;
      const shot=await api.native('capture');
      fs.writeFileSync(path.join(data,'header-'+panel+'-'+locale+'.png'),Buffer.from(shot.data,'base64'));
      await native('right-sidebar',{action:'open'});
      await expect(page.locator('[data-eda-file-sidebar]')).toBeVisible();
      if(await toggle.isVisible()) await expect(toggle).toHaveAttribute('aria-expanded','true');
      await native('right-sidebar',{action:'close'});
      await expect(toggle).toHaveAttribute('aria-expanded','false');
      expect(await native('conversation-action',{action:'new-task'})).toMatchObject({opened:true});
      await expect(page.locator('dialog.eda-task-dialog')).toBeVisible();
      await native('workbench-action',{action:'task-close'});
    }
  }
  const exported=await native('export-trajectory',{sessionId,format:'jsonl'});
  expect(exported.content).toContain('session/title');
}

async function loadTrajectoryHistory(native) {
  // Focusing the start of a range can page in older rows and renumber every
  // record. Finish loading the fixture before checking numeric positions.
  const page = action => native('trajectory-action', {target: 'page', action});
  await expect.poll(async () => (await page('older')).loaded, {timeout: 15000}).toBe(false);
  const state = await page('state');
  expect(state.hasOlderHistory).toBe(false);
  return state;
}

async function verifyTimelineKeyboard(page, native, api, data, sessionId) {
  const timeline = page.locator('[data-chipgo-trajectory-keyboard]');
  for (const locale of ['en', 'zh']) {
    await native('set-locale', {locale});
    await native('navigate', {panel: 'chat', sessionId});
    await native('conversation-action', {action: 'view', view: 'trajectory'});
    await expect(timeline).toHaveAccessibleName(locale === 'zh' ? '时间线概览' : 'Timeline overview');
    await expect(timeline).toHaveAccessibleDescription(locale === 'zh' ? /左右方向键/ : /Left and Right/);
    await timeline.focus();
    const spans = timeline.locator('[data-timeline-record-index]');
    const selection = timeline.locator('[data-selected="true"]');
    // Prepending history renumbers the rows. Both the keyboard cursor and
    // the Shift selection must stay on the same events across that change.
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Shift+ArrowRight');
    await expect(selection).toHaveCount(2);
    await loadTrajectoryHistory(native);
    await expect(spans.last()).toHaveAttribute('data-keyboard-current', 'true');
    await expect(spans.last()).toHaveAttribute('data-selected', 'true');
    await expect(selection).toHaveCount(2);
    await page.keyboard.press('Escape');
    await expect(selection).toHaveCount(0);
    await page.keyboard.press('Space');
    await expect(spans.last()).toHaveAttribute('data-current', 'true');
    await page.keyboard.press('Home');
    await expect(spans.first()).toHaveAttribute('data-keyboard-current', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(spans.nth(1)).toHaveAttribute('data-keyboard-current', 'true');
    await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(() => selection.count()).toBeGreaterThan(1);
    const shot = await api.native('capture');
    fs.writeFileSync(path.join(data, `timeline-keyboard-${locale}.png`), Buffer.from(shot.data, 'base64'));
    await page.keyboard.press('Enter');
    await expect.poll(() => selection.count()).toBeGreaterThan(1);
    await expect(timeline.locator('[data-dragging=true]')).toHaveCount(0);
    await expect.poll(() => page.locator('tr[data-timeline-focus=inside]').count()).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(selection).toHaveCount(0);
    await expect(page.locator('tr[data-timeline-focus=inside]')).toHaveCount(0);
    const domain = timeline.locator('[data-timeline-domain]');
    const dimension = key => domain.evaluate((element, name) => parseFloat(element.style.getPropertyValue(name)), key);
    await page.keyboard.press('Home');
    await expect(spans.first()).toHaveAttribute('data-keyboard-current', 'true');
    await page.keyboard.press('Equal');
    await expect.poll(() => dimension('--trajectory-domain-width')).toBeGreaterThan(100);
    const left = await dimension('--trajectory-domain-left');
    await page.keyboard.press('PageDown');
    await expect.poll(() => dimension('--trajectory-domain-left')).toBeLessThan(left);
    await page.keyboard.press('0');
    await expect.poll(() => dimension('--trajectory-domain-width')).toBe(100);
    await page.keyboard.press('End');
    await expect(spans.last()).toHaveAttribute('data-keyboard-current', 'true');
    const last = await spans.last().getAttribute('data-timeline-record-index');
    await page.keyboard.press('Space');
    await expect(timeline.locator('[data-current=true]')).toHaveAttribute('data-timeline-record-index', last);
  }
}

test('wide conversations leave no environment card or unused panel gutter', async()=>{
  await withConversationFixture(async ({page,native,sessionId})=>{
    await native('set-window',{width:1440,height:860,zoomFactor:0.75});
    for(const locale of ['zh','en']){
      await native('set-locale',{locale});
      await native('navigate',{panel:'chat',sessionId});
      const content=page.locator('[data-conversation-content]');
      await expect(content).toHaveCount(1);
      await expect(content.locator('[data-session-panel-section="environment"]')).toHaveCount(0);
      await expect(content.locator('[data-session-panel-reserve], [data-session-panel]')).toHaveCount(0);
    }
  });
});

test('interrupted history uses ChipGO branding in both locales', async ({}, info)=>{
  await withConversationFixture(async ({page,native,sessionId})=>{
    for(const [locale,width,copy] of [['zh',940,'ChipGO 进程在本轮完成前退出'],['en',1300,'The ChipGO process exited before this turn finished']]){
      await native('set-window',{width,height:850,zoomFactor:1});
      await native('set-locale',{locale});
      await native('navigate',{panel:'chat',sessionId});
      const failure=page.getByText(copy,{exact:false}).last();
      await expect(failure).toBeVisible();
      await expect(page.locator('body')).not.toContainText(/\bDSH\b|DeepSeek Harness/);
      await failure.screenshot({path:info.outputPath('interrupted-'+locale+'.png')});
    }
  },{interrupted:true});
});

async function withConversationFixture(run, {secondSession = false, execution = false, interrupted = false, layoutPng, layoutMetadata, recordedTools} = {}) {
  const data=fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'conversation-glass-')));
  const project=path.join(data,'SYNTHETIC_UI_FIXTURE');fs.mkdirSync(project);
  const sessionId='session-'+crypto.randomUUID();
  // DSH strips the leading path separator before adding the project delimiters.
  const projectKey='--'+project.replace(/[:\\/]+/g,'-').replace(/^-+/,'')+'--';
  const dir=path.join(data,'dsh-home/sessions',projectKey,sessionId);fs.mkdirSync(dir,{recursive:true});
  const events=[{type:'session',version:4,id:sessionId,cwd:project,isSeeded:false,delegationDepth:0}];
  const event=(type,value,extra={})=>events.push({type,seq:events.length-1,time:events.length*100,data:value,...extra});
  event('session/title',{title:'SYNTHETIC · 长对话布局 / Long conversation',messageSeqs:[],source:{kind:'user'}});
  const executionTools = [
    {name:'eda_advance',args:{}, action:'advance', stage:'placement', attempt:1, result:{state:{attempt:1},executed:{action:'stage',arguments:{name:'placement'}},result:{stage:'placement',returncode:0,wns_ns:-.42}}},
    {name:'eda_stage',args:{name:'route'}, action:'stage', stage:'route', attempt:1, result:{stage:'route',attempt:1,returncode:1,drc_violations:18,error:'Routing congestion exceeded capacity'}},
    {name:'eda_review',args:{phase:'route'}, action:'review', stage:'route', attempt:1, result:{phase:'route',attempt:1,decision:{action:'route_probe',reason:'Congestion 12%'}}},
    {name:'eda_route_probe',args:{}, action:'route_probe', stage:'route', attempt:1, result:{attempt:1,probe:{sample:{markers:6},evidence:{path:'attempt-01/route-probe.log'}}}},
    {name:'eda_review',args:{phase:'route'}, action:'review', stage:'route', attempt:1, result:{phase:'route',attempt:1,decision:{action:'restart',reason:'Routing probe reduced congestion to 6%'}}},
    {name:'eda_restart',args:{reason:'Retry from placement'}, action:'restart', stage:null, attempt:2, result:{state:{attempt:2}}},
    {name:'eda_advance',args:{}, action:'advance', stage:'route', attempt:2, result:{running:true,executionStatus:'running'}},
  ];
  const observed = [];
  for(let turn=1;turn<=(interrupted?1:execution?executionTools.length:24);turn++){
    const step=1;
    const item=execution?executionTools[turn-1]:null;
    const toolCall={type:'tool-call',id:crypto.randomUUID(),name:item?.name ?? 'project_read',arguments:JSON.stringify(item?.args ?? {})};
    event('turn/start',{turn});
    event('user/message',{role:'user',id:crypto.randomUUID(),source:{kind:'user'},content:[{type:'text',text:'SYNTHETIC UI FIXTURE — 检查长对话与输入区边界，不运行模型或 EDA 工具。'}]},{surfaceOp:'append'});
    event('step/start',{turn,step});
    if(recordedTools&&turn===2)event('request/header',{reason:'initial',header:{config:{provider:'fixture',model:'fixture'},tools:recordedTools}});
    event('assistant/message',{turn,step,stream:[],message:{role:'assistant',id:crypto.randomUUID(),content:[{type:'reasoning',text:`检查阶段 ${step} · Inspect timing evidence and preserve the frozen constraints.`},{type:'text',text:`Record ${turn} — 合成与布局检查记录。\n\nSetup 3.6594 ns · Hold 0.2204 ns · Area 43,050 µm². This is synthetic display content for testing scrolling, wrapping and composer occlusion.\n\nNext: inspect the independent verification report.`}],source:{kind:'model',provider:'fixture',model:'fixture'}},usage:{inputTokens:100,outputTokens:40,totalTokens:140}},{surfaceOp:'append'});
    events.at(-1).data.message.content.push(toolCall);
    const callId=toolCall.id;
    const callSeq=events.length-1;
    event('tool/call',{turn,step,callId,name:toolCall.name,arguments:toolCall.arguments});
    const start=events.at(-1).time;
    event('tool/result',{turn,step,message:{role:'tool',id:crypto.randomUUID(),source:{kind:'tool',callId},toolCallId:callId,content:[{type:'text',text:item?JSON.stringify(item.result):'SYNTHETIC TOOL RESULT'}],isError:item?item.result.returncode===1:turn%2===0}},{surfaceOp:'append',sourceEventSeqs:[callSeq]});
    if(item)observed.push({...item,callId,start,end:events.at(-1).time});
    event('step/end',{turn,step});
    event('turn/end',{turn,reason:{kind:interrupted?'interrupted':'completed'}});
  }
  // End the synthetic timeline before writing any progress receipts. A fast
  // startup must not make the current stage appear newer than its own files.
  const time=Date.now()-events.at(-1).time;
  events[0].createdAt=time;
  for(const row of events.slice(1))row.time+=time;
  for(const item of observed){item.start+=time;item.end+=time;}
  const {sessionFormatCatalog}=await import('@deepseek-ai/dsh-session-format-catalog');
  const restored=sessionFormatCatalog.createRestore(events[0],{validation:'current'});
  for(const row of events.slice(1))restored.decodeRow(row);
  restored.finish();
  const compress=rows=>require('node:zlib').zstdCompressSync(Buffer.from(rows.map(row=>JSON.stringify(row)).join('\n')+'\n'));
  fs.writeFileSync(path.join(dir,'session.v4.jsonl.zstd'),Buffer.concat([compress(events.slice(0,1)),compress(events.slice(1))]));
  let secondId;
  if (secondSession && !execution) {
    secondId = 'session-' + crypto.randomUUID();
    const alternate = structuredClone(events.slice(0, 10));
    alternate[0].id = secondId;
    alternate[1].data.title = 'Second keyboard conversation';
    const alternateDir = path.join(path.dirname(dir), secondId);
    fs.mkdirSync(alternateDir);
    fs.writeFileSync(path.join(alternateDir,'session.v4.jsonl.zstd'), Buffer.concat([
      compress(alternate.slice(0,1)), compress(alternate.slice(1)),
    ]));
  }
  const env={...process.env,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_TEST_DATA:data};delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[path.join(desktop,'src/main.cjs')],cwd:desktop,env,timeout:120000});
  const runId='run-'+crypto.randomUUID();
  const tag='SYNTHETIC-EXECUTION-'+crypto.randomUUID();
  const runtime=path.join(desktop,'eda','.runtime');
  const sessionDir=path.join(runtime,'dsh',sessionId);
  const engineDir=path.join(runtime,'runs',tag);
  let api, heartbeat;
  try{
    const page=await app.firstWindow(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    if(execution)page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
    await expect.poll(()=>fs.existsSync(path.join(data,'dsh-home/eda-agent-api/connection.json')),{timeout:120000}).toBe(true);
    api=await require('./helpers/native-api.cjs')(data);
    const native=async(method,args={})=>{const r=await api.native(method,args);return r.value??r;};
    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    // The first model check starts when the startup overlay is detached.
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0,{timeout:15000});
    await expect.poll(async()=> (await native('model-setup',{action:'state'})).readiness,{timeout:15000})
      .toMatch(/^(configured|unconfigured|unavailable)$/);
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    const workspace=await api.request('/v1/ui/call',{endpoint:'workspace/create',args:{request:{path:project}}});
    if(execution && secondSession){
      const renamed=await api.request('/v1/ui/call',{endpoint:'session/rename',args:{request:{sessionId,title:'SYNTHETIC · RTL execution'}}});
      expect(renamed.ok,JSON.stringify(renamed.error)).toBe(true);
      const details=await api.request('/v1/ui/call',{endpoint:'settings/update',args:{ns:'ui-chat',patch:{transcriptView:'verbose'}}});
      expect(details.ok,JSON.stringify(details.error)).toBe(true);
      const other=await api.request('/v1/ui/call',{endpoint:'session/create',args:{request:{workspaceId:workspace.value.workspace.workspaceId}}});
      secondId=other.value.sessionId;
    }
    if(execution){
      const iso=at=>new Date(at).toISOString();
      const file=(folder,name,value)=>{fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,name),JSON.stringify(value));};
      const runDir=path.join(sessionDir,'runs',runId);
      file(sessionDir,'session.json',{sessionId,workspace:path.dirname(desktop),cwd:project,currentRunId:runId,createdAt:iso(time)});
      file(runDir,'run.json',{runId,sessionId,tag,createdAt:iso(time),begin:{flowSchema:2,model_supervised:true,verificationPolicy:'physical-signoff'}});
      const {hostPid}=await api.request('/v1/health');
      const receipts=[];
      for(const [index,item] of observed.entries()){
        item.requestId='req-'+(index+1);
        const active=item.result.running===true;
        const op='op-'+crypto.createHash('sha256').update(item.callId).digest('hex');
        file(path.join(runDir,'requests'),String(index+1).padStart(6,'0')+'-'+item.requestId+'.json',{
          id:item.requestId, action:item.action, arguments:item.args, at:iso(item.start),
        });
        file(path.join(sessionDir,'operations',op),'operation.json',{id:op,callId:item.callId,links:[{runId,requestId:item.requestId}]});
        if(!active){
          file(path.join(runDir,'responses'),item.requestId+'.json',{id:item.requestId,ok:true,at:iso(item.end),result:item.result});
          receipts.push({kind:'executor-action',runId,requestId:item.requestId,action:item.action==='advance'?'stage':item.action,stage:item.stage,
            attempt:item.attempt,startedAt:iso(item.start),seconds:(item.end-item.start)/1000,
            ...(item.result.returncode===1?{failureClass:'design_nonclosure',failureCategory:'routing_stagnation'}:{})});
        }
        if(['placement','route'].includes(item.stage) && !['review','route_probe'].includes(item.action)){
          file(path.join(engineDir,'attempt-0'+item.attempt),item.stage+'-execution.json',{
            ...item.result, stage:item.stage, started_at_ms:item.start,
            status:active?'running':item.result.returncode===1?'failed':'completed',...(active?{}:{seconds:(item.end-item.start)/1000}),
          });
        }
      }
      const active=observed.at(-1);
      fs.writeFileSync(path.join(engineDir,'attempt-01','route-probe.log'),'Synthetic route probe: six markers.\n');
      fs.writeFileSync(path.join(engineDir,'attempt-02','layout.png'),layoutPng ||
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'));
      if (layoutMetadata) file(path.join(engineDir,'attempt-02'),'layout-preview.json',layoutMetadata);
      fs.mkdirSync(path.join(sessionDir,'task'),{recursive:true});
      fs.writeFileSync(path.join(sessionDir,'task','memory.jsonl'),JSON.stringify({
        kind:'review',taskVersion:1,run:runId,at:iso(time),text:'Synthetic routing review',evidence:['attempt-02/route-execution.json'],
      })+'\n');
      file(path.join(engineDir,'attempt-02'),'route-progress.json',{completed:3,total:4});
      file(path.join(engineDir,'attempt-02'),'routing-progress.json',{
        current_step:'detailed_route',checked_at:Date.now()/1000,step_started_at_ms:active.start,
      });
      file(runDir,'state.json',{status:'running',tag,action:'advance',actionId:active.requestId,
        actionStarted:iso(active.start),startedAt:iso(time),updatedAt:iso(Date.now()),
        engineState:{flowSchema:flowDefinition.schema,verificationPolicy:'physical-signoff',phase:'route',attempt:2,physical_stage_index:4,
          model_decision:{phase:'route',decision:{action:'stage',stage:'route',reason:'Retry routing'}}}});
      const beat=()=>file(runDir,'heartbeat.json',{at:Date.now(),pid:hostPid});
      beat();
      heartbeat=setInterval(beat,4000);
      fs.writeFileSync(path.join(runDir,'evaluation-events.jsonl'),receipts.map(row=>JSON.stringify(row)).join('\n')+'\n');
    }
    await native('navigate',{panel:'chat',sessionId});
    await expect(page.locator('[data-phase=active]')).toBeVisible();
    await run({app,page,native,api,data,sessionId,secondId,runId,observed,engineDir,project,sessionDir,workspaceId:workspace.value.workspace.workspaceId});
    expect(errors).toEqual([]);
    console.log('Populated conversation evidence: '+data);
  }finally{
    clearInterval(heartbeat);
    api?.close();
    await app.close();
    if(execution) for(const target of [sessionDir, engineDir]){
      const inside=path.relative(runtime,path.resolve(target));
      if(inside && !inside.startsWith('..') && !path.isAbsolute(inside))fs.rmSync(target,{recursive:true,force:true});
    }
  }
}

test('Project and conversation deletion share a confirmation dialog',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async({native,page,data,sessionId,workspaceId,project,api})=>{
    const dialog=page.getByRole('dialog').filter({has:page.locator('[data-eda-delete-kind]')});
    for(const [locale,colorScheme,width] of [['zh','light',1440],['en','dark',840]]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await native('set-window',{width,height:840});
      let previous;
      for(const [kind,id] of [['session',sessionId],['project',workspaceId]]){
        await native('delete-dialog',{action:'open',kind,id});
        const title=locale==='zh'?(kind==='project'?'删除项目':'删除对话'):(kind==='project'?'Delete project':'Delete conversation');
        await expect(dialog).toHaveAccessibleName(title);
        await expect(dialog).toHaveAttribute('data-cm-liquid','dialog');
        await expect(dialog.locator('.eda-session-delete-confirm')).toHaveText(title);
        const surface=await dialog.evaluate(node=>{
          const styles=getComputedStyle(node),button=getComputedStyle(node.querySelector('.eda-session-delete-confirm'));
          return [styles.width,styles.borderRadius,styles.backgroundColor,button.backgroundColor,button.height];
        });
        if(previous)expect(surface).toEqual(previous);
        previous=surface;
        const shot=await native('capture');fs.writeFileSync(path.join(data,'delete-'+kind+'-'+locale+'.png'),Buffer.from(shot.data,'base64'));
        await native('dismiss-dialog');
        await expect(dialog).toHaveCount(0);
      }
    }
    const disposable=await api.request('/v1/ui/call',{endpoint:'session/create',args:{request:{workspaceId}}});
    const id=disposable.value.sessionId;
    await native('delete-dialog',{action:'open',kind:'session',id});
    // The controller stays in "deleted" until the native session reload.
    // A hidden dialog alone does not mean another confirmation can open.
    await Promise.all([
      page.waitForEvent('load',{timeout:30000}),
      native('delete-dialog',{action:'confirm',kind:'session',id}),
    ]);
    await require('./helpers/surfaces.cjs').home(page);
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    await expect(dialog).toHaveCount(0,{timeout:15000});
    await expect.poll(async()=>(await native('view-state')).locale?.active,{timeout:20000}).toBe('en');
    expect((await api.request('/v1/sessions')).sessions.some(row=>row.id===id)).toBe(false);
    const source=path.join(project,'source.v');
    fs.writeFileSync(source,'module source; endmodule');
    await native('delete-dialog',{action:'open',kind:'project',id:workspaceId});
    await native('delete-dialog',{action:'confirm',kind:'project',id:workspaceId});
    await expect(dialog).toHaveCount(0);
    expect((await api.request('/v1/projects')).projects.some(row=>row.id===workspaceId)).toBe(false);
    expect(fs.readFileSync(source,'utf8')).toBe('module source; endmodule');
  });
});

function seedLayoutGeometry(attemptDir, verdict, chunked=false, die=[0,0,20000,20000], fineNet=false) {
  const file=name=>path.join(attemptDir,name);
  const odb=file('layout.odb');
  fs.writeFileSync(odb,'Synthetic geometry identity used by the cached native view');
  const sha=target=>crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
  fs.writeFileSync(file('verdict.json'),JSON.stringify({...verdict,artifacts:{odb:{path:'layout.odb',sha256:sha(odb)}}}));
  const model={
    version:1,units:1000,die,core:die,layers:['metal2'],
    nets:[['data_net',[[0,[1000,1000,9000,1100]]]]],
    instances:[['launch_reg',1000,1000,2000,2000],['capture_reg',9000,1000,10000,2000]],congestion:[],
  };
  const identity={
    geometry:'layout.odb',sha256:sha(odb),congestion:null,congestionSha256:null,overflow:null,overflowSha256:null,
    exporter:sha(path.join(desktop,'../engine/chipgo_engine/export_layout_view.py')),image:JSON.parse(fs.readFileSync(path.join(desktop,'../engine/chipgo_engine/orfs-lock.json'),'utf8')).image,
  };
  const gzip=(target,data)=>fs.writeFileSync(target,require('node:zlib').gzipSync(JSON.stringify(data)));
  if (chunked) {
    const ordered=Object.fromEntries(Object.keys(identity).sort().map(key=>[key,identity[key]]));
    const key=crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex').slice(0,24);
    const directory='layout-data-'+key;
    fs.mkdirSync(file(directory),{recursive:true});
    const {nets,instances,...summary}=model;
    const write=(name,data)=>fs.writeFileSync(file(directory+'/'+name),JSON.stringify(data));
    const chunks=[{file:'nets-0.json',bounds:[1000,1000,9000,1100]}];
    const names=[['data_net',0]];
    if(fineNet){
      const x=(die[0]+die[2])/2,y=(die[1]+die[3])/2;
      const bounds=[x-50,y-1,x+50,y+1];
      chunks.push({file:'nets-1.json',bounds});
      names.push(['fine_net',1]);
      write('nets-1.json',[['fine_net',[[0,bounds]]]]);
    }
    write('instances-0.json',instances);
    write('names-0.json',names);
    write('summary.json',{...summary,version:2,instancePages:1,namePages:1,chunks,lod:[[0,[1000,1000,9000,1100]]]});
    write('nets-0.json',nets);
    fs.writeFileSync(file('layout-view-source.json'),JSON.stringify({...identity,directory,format:'json'}));
  } else {
    gzip(file('layout-view.json.gz'),model);
    fs.writeFileSync(file('layout-view-source.json'),JSON.stringify(identity));
  }
}

test('large layout opens before the name index is needed and can locate the last instance',async()=>{
  test.setTimeout(180000);
  await withConversationFixture(async ({page,native,sessionId,runId,engineDir})=>{
    const attempt=path.join(engineDir,'attempt-02');
    seedLayoutGeometry(attempt,{passed:false,result_status:'FAIL'},true);
    const directory=JSON.parse(fs.readFileSync(path.join(attempt,'layout-view-source.json'))).directory;
    const file=name=>path.join(attempt,directory,name);
    const summary=JSON.parse(fs.readFileSync(file('summary.json')));
    const cells=130366,pageSize=4096;
    summary.instancePages=Math.ceil(cells/pageSize);
    summary.placementTruncated=true;
    for(let start=0;start<cells;start+=pageSize){
      const rows=Array.from({length:Math.min(pageSize,cells-start)},(_,offset)=>{
        const i=start+offset,x=i%400*40,y=Math.floor(i/400)*40;
        return ['cell_'+i,x,y,x+10,y+10,false];
      });
      fs.writeFileSync(file('instances-'+start/pageSize+'.json'),JSON.stringify(rows));
    }
    fs.writeFileSync(file('summary.json'),JSON.stringify(summary));
    fs.renameSync(file('names-0.json'),file('names.pending'));
    const cdp=await page.context().newCDPSession(page);
    const heap=async()=>Math.round((await cdp.send('Runtime.getHeapUsage')).usedSize/1048576);
    const before=await heap(),start=Date.now();
    let peak=before,stopped=false;
    async function sampleMemory(){
      while (!stopped) {
        peak=Math.max(peak,await heap());
        await new Promise(resolve=>setTimeout(resolve,200));
      }
    }
    const sampling=sampleMemory();
    try {
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
      await native('workbench-action',{action:'layout-open'});
      await expect(page.locator('[data-eda-layout-canvas]').first()).toBeVisible();
      const openMs=Date.now()-start,openHeap=await heap();
      fs.renameSync(file('names.pending'),file('names-0.json'));
      const searchStart=Date.now();
      expect(await native('workbench-action',{action:'layout-search',value:'inst:cell_130365'})).toContainEqual({kind:'instance',name:'cell_130365'});
      const searchMs=Date.now()-searchStart;
      await expect(native('workbench-action',{action:'layout-heatmap',value:'density'})).rejects.toThrow();
      const afterSearch=await heap();
      console.log(JSON.stringify({cells,openMs,searchMs,heapMiB:{before,afterOpen:openHeap,afterSearch,sampledPeak:Math.max(peak,afterSearch)}}));
    } finally {
      stopped=true;
      await sampling;
      await cdp.detach();
    }
  },{execution:true});
});

test('A compact layout preview fits its viewport and opens a dedicated viewer',async()=>{
  test.setTimeout(120000);
  const previewPath=process.env.CHIPGO_VISUAL_LAYOUT_PNG;
  const layoutPng=previewPath && fs.readFileSync(previewPath);
  const receiptPath=previewPath && path.join(path.dirname(previewPath),'layout-preview.json');
  const layoutMetadata=receiptPath && fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath,'utf8')) : null;
  await withConversationFixture(async ({app,page,native,api,data,sessionId,runId,engineDir})=>{
    seedLayoutGeometry(path.join(engineDir,'attempt-02'),{passed:false,result_status:'FAIL',verification_policy:'physical-signoff'},
      true,layoutMetadata?.die_bbox_um?.map(value=>value*1000),true);
    await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
    const image=page.locator('[data-eda-layout-viewport] img');
    await expect(image).toBeVisible();
    const original=await image.getAttribute('src');
    await native('workbench-action',{action:'focus-section',section:'layout'});
    const viewer=page.locator('[data-eda-layout-viewer]');
    if (layoutMetadata) await expect(viewer.locator('.eda-layout-ruler')).toBeVisible();
    await expect.poll(()=>viewer.evaluate(node=>{
      const viewport=node.querySelector('[data-eda-layout-viewport]').getBoundingClientRect();
      const image=node.querySelector('img').getBoundingClientRect();
      const zoom=node.querySelector('.eda-layout-zoom').getBoundingClientRect();
      return viewport.height>=285 && image.width>0 && image.width<=viewport.width+1 && image.height<=viewport.height+1 &&
        zoom.right<=viewport.right && zoom.left>viewport.left+viewport.width/2 && zoom.top>viewport.top+viewport.height/2;
    })).toBe(true);
    await native('workbench-action',{action:'set-view-options',options:{layoutZoom:1.25}});
    await expect(viewer.locator('[data-eda-layout-scale]')).toHaveText('125%');
    await native('workbench-action',{action:'set-view-options',options:{layoutZoom:1,layoutPanX:0,layoutPanY:0}});
    const layoutShot=await api.native('capture');
    fs.writeFileSync(path.join(data,'layout-preview-alignment.png'),Buffer.from(layoutShot.data,'base64'));
    await native('workbench-action',{action:'refresh'});
    await expect(image).toHaveAttribute('src',original);
    expect((await native('view-state')).workbench.layout.status).toBe('idle');
    const popupAction=windowAction=>native('workbench-action',{action:'layout-window',windowAction});
    for(const [locale,width] of [['zh',1440],['en',840]]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme:locale==='zh'?'light':'dark'});
      await native('set-window',{width,height:860,zoomFactor:1});
      await native('workbench-action',{action:'focus-section',section:'layout'});
      await expect(page.getByRole('button',{name:locale==='zh'?'放大查看':'Enlarge layout'})).toBeEnabled();
      expect(await viewer.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await viewer.screenshot({path:path.join(data,`layout-card-${locale}.png`)});
      const opening=app.waitForEvent('window');
      expect(await popupAction('open')).toMatchObject({open:true});
      const popup=await opening;
      await expect(popup.locator('#preview')).toBeVisible();
      await expect(popup.locator('html')).toHaveAttribute('lang',locale==='zh'?'zh-CN':'en');
      expect(await popup.locator('html').getAttribute('data-dark')!==null).toBe(locale==='en');
      await expect(popup.locator('#title')).toHaveText(locale==='zh'?'版图':'Layout');
      await expect(popup.locator('#viewport')).toBeVisible();
      expect(await popup.locator('#viewport').evaluate(node=>node.clientHeight)).toBeGreaterThan(500);
      const scale=popup.locator('#scale');
      await expect(scale).toHaveText('100%');
      await popup.locator('#viewport').hover();
      await popup.mouse.wheel(0,100);
      await expect.poll(async()=>parseInt(await scale.innerText(),10)).toBeLessThan(100);
      await popupAction('fit');
      await expect(scale).toHaveText('100%');
      await popupAction('zoom-in');
      await expect(scale).toHaveText('125%');
      await popup.locator('#zoom-out').click();
      await expect(scale).toHaveText('100%');
      await popup.locator('#zoom-in').click();
      await expect(scale).toHaveText('125%');
      await popupAction('fit');
      await expect(scale).toHaveText('100%');
      await popup.screenshot({path:path.join(data,`layout-window-${locale}.png`)});
      await popupAction('close');
      await expect.poll(()=>popup.isClosed()).toBe(true);
      await expect(image).toHaveAttribute('src',original);

      const originalHeight=await viewer.evaluate(node=>node.clientHeight);
      await native('workbench-action',{action:'set-view-options',options:{layoutZoom:1.25}});
      await native('workbench-action',{action:'layout-open'});
      await expect.poll(async()=>(await native('view-state')).workbench.layout.status).toBe('ready');
      await expect(viewer.locator('[data-eda-layout-scale]')).toHaveText('125%');
      await expect(page.getByRole('button',{name:locale==='zh'?'交互':'Interactive',exact:true})).toHaveAttribute('aria-pressed','true');
      await native('workbench-action',{action:'layout-layers',expanded:true});
      await expect(viewer.getByRole('checkbox',{name:'metal2'})).toBeChecked();
      await native('workbench-action',{action:'layout-layer-preset',value:'instances'});
      await expect(viewer.getByRole('checkbox',{name:'metal2'})).not.toBeChecked();
      expect(await viewer.evaluate(node=>node.clientHeight)).toBe(originalHeight);
      await native('workbench-action',{action:'layout-overlays',expanded:true});
      const heatmap=viewer.getByRole('radiogroup',{name:locale==='zh'?'热力图':'Heatmap'});
      await expect(heatmap.getByRole('radio',{name:locale==='zh'?'关闭':'Off',exact:true})).toBeChecked();
      expect(await heatmap.evaluate(menu=>{
        const title=menu.querySelector('.eda-layout-heatmap-title');
        const box=menu.getBoundingClientRect(), heading=title.getBoundingClientRect();
        const first=menu.querySelector('input').getBoundingClientRect();
        return heading.top>box.top && heading.bottom<=first.top &&
          Math.abs(heading.left+parseFloat(getComputedStyle(title).paddingLeft)-first.left)<=1;
      })).toBe(true);
      await viewer.screenshot({path:path.join(data,`layout-interactive-${locale}.png`)});
      await native('workbench-action',{action:'layout-overlays',expanded:false});
      await native('workbench-action',{action:'layout-layer-preset',value:'all'});
      await native('workbench-action',{action:'set-view-options',options:{layoutZoom:1e9,layoutPanX:0,layoutPanY:0}});
      const isMetalPixel=canvas=>canvas.evaluate(node=>{
        const ctx=node.getContext('2d');
        const [r,g,b]=ctx.getImageData(Math.floor(node.width/2),Math.floor(node.height/2),1,1).data;
        return r<120 && g>100 && b>160;
      });
      await expect.poll(()=>isMetalPixel(viewer.locator('canvas'))).toBe(true);
      await expect(viewer.locator('.eda-layout-ruler')).toContainText('nm');
      await viewer.screenshot({path:path.join(data,`layout-metal-${locale}.png`)});
      const openingDetailed=app.waitForEvent('window');
      await popupAction('open');
      const detailed=await openingDetailed;
      await popupAction('zoom-max');
      await expect(detailed.locator('#ruler')).toHaveText('0.5 nm/px');
      await expect.poll(()=>isMetalPixel(detailed.locator('#geometry'))).toBe(true);
      await popupAction('close');
      await native('workbench-action',{action:'set-view-options',options:{layoutZoom:1.25,layoutPanX:0,layoutPanY:0}});
      const result=await native('workbench-action',{action:'layout-search',value:'net:dtn'});
      expect(result).toContainEqual({kind:'net',name:'data_net'});
      await native('workbench-action',{action:'layout-focus',kind:'net',value:'data_net'});
      await expect(viewer.locator('[data-eda-layout-canvas]')).toHaveAttribute('data-eda-layout-focus','net');
      const openingGeometry=app.waitForEvent('window');
      await popupAction('open');
      const geometryWindow=await openingGeometry;
      const canvas=geometryWindow.locator('#geometry');
      await expect(canvas).toBeVisible();
      await expect.poll(()=>canvas.evaluate(node=>{
        const [red,green,blue]=node.getContext('2d').getImageData(Math.floor(node.width/2),Math.floor(node.height/2),1,1).data;
        return red>230 && green>220 && blue<180;
      })).toBe(true);
      await geometryWindow.screenshot({path:path.join(data,`layout-geometry-${locale}.png`)});
      await popupAction('close');
      await native('workbench-action',{action:'layout-preview'});
      await expect(image).toHaveAttribute('src',original);
      if (layoutMetadata) await expect(viewer.locator('[data-eda-layout-focus]')).toHaveAttribute('data-eda-layout-focus','net');
      expect(await viewer.evaluate(node=>node.clientHeight)).toBe(originalHeight);
      await native('workbench-action',{action:'layout-clear'});
      await native('workbench-action',{action:'layout-layer-preset',value:'all'});
      await native('workbench-action',{action:'set-view-options',options:{layoutZoom:1,layoutPanX:0,layoutPanY:0}});
    }
  },{execution:true,layoutPng,layoutMetadata});
});

test('Workbench keeps its layout preview stable across reads and shares the review filename font',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,api,data,sessionId,runId})=>{
    await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
    const image=page.locator('[data-eda-layout-viewport] img');
    await expect(image).toBeVisible();
    const original=await image.getAttribute('src');
    await native('workbench-action',{action:'refresh'});
    await expect(image).toHaveAttribute('src',original);
    await native('navigate',{panel:'workbench',sessionId,runId,tab:'flow'});
    for(const locale of ['en','zh']){
      await native('set-locale',{locale});
      const trigger=page.locator('[data-eda-decision-memory] button[data-eda-detail-open]');
      await expect(trigger).toBeVisible();
      const detail=await trigger.getAttribute('data-eda-detail-open');
      await native('workbench-action',{action:'detail-open',detail});
      const filename=page.locator('.eda-memory-files code');
      await expect(filename).toHaveText('attempt-02/route-execution.json');
      expect(await filename.evaluate(node=>getComputedStyle(node).fontFamily)).toContain('Cascadia Mono');
      const shot=await api.native('capture');
      fs.writeFileSync(path.join(data,`review-evidence-${locale}.png`),Buffer.from(shot.data,'base64'));
      await native('dismiss-dialog');
    }
  },{secondSession:true,execution:true});
});

test('Trajectory tool tab lists unused tools, recorded schemas and the host registry',async()=>{
  test.setTimeout(120000);
  const recordedTools=[
    {name:'eda_stage',description:'Continue from a checkpoint',parameters:{type:'object',properties:{stageName:{type:'string'}},required:['stageName']}},
    {name:'unused_tool',description:'Never invoked in this fixture',parameters:{type:'object',properties:{}}},
  ];
  await withConversationFixture(async({native,page,api,sessionId,observed,data})=>{
    const live=await api.request('/v1/ui/tool-catalog?sessionId='+encodeURIComponent(sessionId));
    expect(live.tools.map(tool=>tool.name)).toEqual(expect.arrayContaining(['eda_stage','eda_status','eda_host']));
    for(const [locale,width] of [['zh',1440],['en',1000]]){
      await native('set-locale',{locale});
      await native('set-window',{width,height:900});
      await native('set-appearance',{theme:'glacier',colorScheme:locale==='zh'?'light':'dark'});
      for(const i of [0,1]){
        const opened=await native('conversation-action',{action:'tool-list',callId:observed[i].callId});
        expect(opened).toMatchObject({source:'registered',count:live.tools.length});
        const tab=page.locator('#trajectory-detail-tool-list');
        await expect(tab).toHaveAttribute('aria-selected','true');
        await expect(tab).toHaveText(locale==='zh'?'工具列表':'Tool list');
        expect(await tab.evaluate(node=>node.previousElementSibling.id)).toBe('trajectory-detail-timing');
        await expect.poll(()=>tab.evaluate(node=>node.getBoundingClientRect().right<=node.closest('[role=tablist]').getBoundingClientRect().right+1)).toBe(true);
        const panel=page.locator('[data-eda-tool-list=registered]');
        await expect(panel.locator('details')).toHaveCount(live.tools.length);
        await expect(panel.locator('details[open] summary')).toContainText(observed[i].name);
        expect(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
        if(i===1){
          const shot=await native('capture');fs.writeFileSync(path.join(data,'trajectory-tools-'+locale+'.png'),Buffer.from(shot.data,'base64'));
          const switched=await native('conversation-action',{action:'tool-list',callId:observed[i].callId,source:'recorded'});
          expect(switched).toMatchObject({source:'recorded',count:recordedTools.length});
          const filtered=await native('conversation-action',{action:'tool-list',callId:observed[i].callId,source:'recorded',query:'unused_tool'});
          expect(filtered).toMatchObject({query:'unused_tool',matches:1});
          await native('conversation-action',{action:'tool-list',callId:observed[i].callId,source:'recorded',query:''});
          const snapshot=page.locator('[data-eda-tool-list=recorded]');
          await expect(snapshot.locator('details[open]')).toContainText('stageName');
          await expect(snapshot.locator('details').last()).toContainText('unused_tool');
        }
      }
    }
  },{execution:true,recordedTools});
});

test('Flow latest log plots completed routing samples and keeps other logs readable', async ({}, testInfo) => {
  test.setTimeout(120000);
  await withConversationFixture(async ({page, native, engineDir, sessionId, runId}) => {
    const attempt = path.join(engineDir, 'attempt-02');
    const routeLog = path.join(attempt, 'route.log');
    const write = (relative, text) => {
      const file = path.join(attempt, relative);
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.writeFileSync(file, text);
    };
    const progress = current_step => write('routing-progress.json', JSON.stringify({current_step, checked_at:Date.now()/1000}));
    const go = () => native('navigate',{panel:'workbench',sessionId,runId,tab:'flow'});
    const capture = async name => {
      await native('workbench-action',{action:'focus-section',section:'run-log'});
      await expect(page.locator('[data-eda-run-log] figure').first()).toBeInViewport({ratio:.95});
      const shot = await native('capture');
      fs.writeFileSync(testInfo.outputPath(name), Buffer.from(shot.data,'base64'));
    };
    await native('set-locale',{locale:'zh'});
    await native('set-appearance',{theme:'glacier',colorScheme:'light'});
    await native('set-window',{width:1440,height:900,zoomFactor:1});
    write('input/config.json', JSON.stringify({PDK:'nangate45',DESIGN_NAME:'top'}));
    for (const [iteration,value] of [[5,217],[10,128],[15,79],[20,99]]) {
      write(`implementation/reports/nangate45/top/base/congestion-${iteration}.rpt`,
        `violation type: Horizontal congestion\n\tcomment: capacity:20 usage:${20+value} congestion:${value}\n`);
    }
    progress('congestion');
    write('route.log', 'flow.sh 5_1_grt global_route\n[INFO GRT-0102] Start extra iteration 20/30\n' +
      '[INFO GRT-0096] Final congestion report:\nTotal 1519325 736891 48.50% 10 / 3 / 92\n');
    await go();
    const card = page.locator('[data-eda-run-log]');
    const global = card.locator('[data-eda-routing-convergence="global"]');
    const marks = '[data-eda-chart-mark]';
    await expect(global.locator('figure')).toHaveCount(1);
    await expect(global.locator(marks)).toHaveCount(4);
    await expect(global).toContainText('报告标记溢出量');
    await expect(global).toContainText('最终总溢出量 92');
    await capture('routing-global-zh.png');

    await native('set-locale',{locale:'en'});
    await expect(global).toContainText('Global routing / Reported marker overflow');
    await expect(global).toContainText('Final total overflow 92');
    await native('set-appearance',{theme:'glacier',colorScheme:'dark'});
    await native('set-window',{width:1000,height:900,zoomFactor:1.25});
    progress('detailed_route');
    fs.appendFileSync(routeLog, 'flow.sh 5_2_route detail_route\n' +
      [178758,104739,95314].map((count,index) => `[INFO DRT-0195] Start ${index}${['th','st','nd'][index]} optimization iteration.\n` +
        `[INFO DRT-0199] Number of violations = ${count}.\n`).join('') +
      '[INFO DRT-0195] Start 3rd optimization iteration.\n');
    const detailed = card.locator('[data-eda-routing-convergence="detailed"]');
    await expect(detailed.locator(marks)).toHaveCount(3, {timeout:20000});
    await expect(detailed).toContainText('Detailed routing / Routing violations');
    fs.appendFileSync(routeLog, '[INFO DRT-0199] Number of violations = 0.\n');
    await expect(detailed.locator(marks)).toHaveCount(4, {timeout:20000});
    await expect(detailed.locator(marks).last()).toHaveAttribute('aria-label', /Routing violations 0$/);
    await expect(card.getByRole('button',{name:'Open log',exact:true})).toBeVisible();
    await capture('routing-detailed-en.png');
    await native('workbench-action',{action:'report-open',path:'attempt-02/route.log'});
    await expect(page.locator('dialog .eda-reader-scroll')).toBeVisible();
    await native('workbench-action',{action:'report-close'});
    await native('set-locale',{locale:'zh'});
    await expect(detailed).toContainText('详细布线 / 布线违例数');

    // Fill and the next stage continue to use the unmodified text presentation.
    progress('fill');
    fs.appendFileSync(routeLog, 'flow.sh 5_3_fillcell fillcell\nFiller insertion complete\n');
    await expect(card.locator('[data-eda-log-tail]')).toContainText('Filler insertion complete', {timeout:20000});
    await expect(card.locator('[data-eda-routing-convergence]')).toHaveCount(0);
    write('signoff.log','Signoff log stays in its original text format.\n');
    await expect(card.locator('[data-eda-log-tail]')).toContainText('Signoff log stays in its original text format.', {timeout:20000});
  }, {execution:true});
});

test('Visible sidebar logs stay pinned across appends, pause for navigation and resume at the end',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async({page,native,data,project,sessionId,runId,engineDir})=>{
    const tool=(action,args={})=>native('workbench-action',{action,viewer:'sidebar',...args});
    for(const [surface,locale,width] of [['chat','zh',1440],['workbench','en',1000]]){
      const relative=surface==='chat'?'session.log':'attempt-02/route.log';
      const log=path.join(surface==='chat'?project:engineDir,relative);
      fs.writeFileSync(log,Array.from({length:360},(_,i)=>'record '+(i+1)+'\n').join(''));
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme:locale==='zh'?'light':'dark'});
      await native('set-window',{width,height:840});
      if(surface==='chat'){
        await native('right-sidebar',{action:'open-file',path:relative});
      }else{
        await native('navigate',{panel:'workbench',sessionId,runId,tab:'flow'});
        await tool('report-open',{path:relative});
        await expect(page.locator('dialog .eda-reader-status')).toContainText('Following');
        await tool('preview-in-sidebar');
      }
      const reader=page.locator('[data-eda-file-sidebar]:visible .eda-file-document:visible');
      const status=reader.locator('.eda-reader-status');
      const scroll=reader.locator('.eda-reader-scroll');
      const end=async text=>{
        const line=reader.locator('[data-report-current] code');
        await expect(line).toHaveText(text);
        await expect(line).toBeInViewport();
        await expect.poll(()=>scroll.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThanOrEqual(2);
      };
      await end('record 360');
      for(const entry of ['first append','second append']){
        fs.appendFileSync(log,entry+'\n');await end(entry);
      }
      if(surface==='workbench'){
        await tool('report-jump',{line:10});
        await expect(status).toContainText('Jump to latest');
        const previousUpdate=await status.locator('time').getAttribute('datetime');
        fs.appendFileSync(log,'appended while paused\n');
        await expect(status.locator('time')).not.toHaveAttribute('datetime',previousUpdate);
        await expect(reader.locator('[data-report-current] code')).toHaveText('record 10');
        await tool('report-tools',{tool:'tail'});
        await end('appended while paused');
        fs.writeFileSync(log,'rotated log\n');await end('rotated log');
      }
      const shot=await native('capture');
      fs.writeFileSync(path.join(data,'sidebar-tail-'+locale+'.png'),Buffer.from(shot.data,'base64'));
      await native('right-sidebar',{action:'close'});
    }
  },{execution:true});
});

test('File viewer navigates long evidence, keeps file tabs and adds a source chip to the chat draft', async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,data,sessionId,runId,engineDir,project,sessionDir})=>{
    const file='rtl.sv';
    fs.writeFileSync(path.join(project,file),['module rtl(input logic clk);',...Array.from({length:2200},(_,i)=>`// RTL source ${i+2}`),'endmodule'].join('\n'));
    const report='attempt-02/timing.rpt';
    fs.writeFileSync(path.join(engineDir,report),Array.from({length:480},(_,i)=>i===5||i===300?`WARNING: CLOCK_MATCH at line ${i+1} ${'time '.repeat(60)}`:`Timing sample ${i+1}`).join('\n'));
    const physical='attempt-02/post-route.rpt';
    fs.writeFileSync(path.join(engineDir,physical),[
      'Startpoint: rtl (input port)', 'Endpoint: rtl (output port)', 'Path Group: clk', 'slack (VIOLATED) -0.125',
      'Startpoint: clk (input port)', 'Endpoint: clk (output port)', 'Path Group: clk', 'slack (MET) 0.250',
      'Warning [Synth 8-327] sample warning', 'Warning [Synth 8-327] repeated warning',
    ].join('\n'));
    await native('workbench-action',{action:'task-prepare',task:{cwd:project,sessionId,prompt:'Keep this existing draft.'}});
    await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
    const fileAction=(action,args={})=>native('workbench-action',{action,...args});
    const boot=await native('bootstrap');
    expect(boot.version).toBe(require('../package.json').version);
    await native('set-window',{width:1440,height:900,zoomFactor:1});
    await native('set-locale',{locale:'en'});
    await fileAction('detail-open',{detail:`input:overview:${file}`});
    await expect(page.getByRole('button',{name:'Open in right sidebar'})).toBeVisible();
    await fileAction('preview-in-sidebar');
    const sidebar=page.locator('[data-eda-file-sidebar]');
    const visibleViewer=sidebar.locator('.eda-file-document:visible');
    await expect(visibleViewer.locator('.eda-report-line code').first()).toContainText('module rtl');
    await fileAction('report-jump',{viewer:'sidebar',line:2106,endLine:2107});
    await expect(visibleViewer.locator('[data-report-selected] code')).toHaveText(['// RTL source 2106','// RTL source 2107']);

    await fileAction('report-open',{path:report});
    const localPrefs=path.join(data,'settings.json');
    const initialPrefs=fs.existsSync(localPrefs)?JSON.parse(fs.readFileSync(localPrefs,'utf8')):{};
    fs.writeFileSync(localPrefs,JSON.stringify({...initialPrefs,externalEditor:'GVim'}));
    await fileAction('report-tools',{tool:'file-menu'});
    await expect(page.getByRole('button',{name:'Open in GVim'})).toBeVisible();
    await fileAction('report-tools',{tool:'find'});
    expect((await fileAction('report-filter',{query:'CLOCK_MATCH',severity:'warning'})).total).toBe(2);
    expect((await fileAction('report-match',{direction:'next'})).line).toBe(301);
    await expect(page.locator('dialog [data-report-current] code')).toContainText('line 301');
    await expect(page.locator('dialog mark[data-current]')).toHaveText('CLOCK_MATCH');
    const directory=await fileAction('report-tools',{tool:'browse',path:'attempt-02'});
    expect(directory.rows).toEqual(expect.arrayContaining([{name:'timing.rpt',path:report},{name:'post-route.rpt',path:physical}]));
    await fileAction('report-tools',{tool:'open-sibling',path:physical});
    await expect(page.locator('dialog .eda-reader-lens[data-slack=VIOLATED]')).toBeVisible();
    await fileAction('report-open',{path:report});
    await fileAction('report-filter',{query:'CLOCK_MATCH',severity:'warning'});
    await fileAction('report-match',{direction:'next'});
    await expect(page.locator('dialog mark[data-current]')).toHaveText('CLOCK_MATCH');
    await expect(page.locator('dialog .eda-reader-status')).toBeInViewport();
    const reportShot=await native('capture');
    fs.writeFileSync(path.join(data,'file-reader-report-en.png'),Buffer.from(reportShot.data,'base64'));
    await fileAction('preview-in-sidebar');
    await expect(sidebar.getByRole('tab',{name:'timing.rpt'})).toHaveAttribute('aria-selected','true');
    await expect(visibleViewer.locator('.eda-reader-absolute')).toHaveText(path.join(engineDir,report));
    await expect(visibleViewer.locator('[data-report-current] code')).toContainText('line 301');
    await expect(visibleViewer.locator('.eda-report-line code').filter({hasText:'Timing sample 300'})).toBeVisible();
    await fileAction('report-wrap',{viewer:'sidebar',enabled:true});
    await expect(visibleViewer.locator('[data-eda-file-viewer]')).toHaveAttribute('data-eda-wrap','true');
    await fileAction('file-tab',{index:0,tabAction:'select'});
    await expect(visibleViewer.locator('[data-report-selected] code')).toHaveText(['// RTL source 2106','// RTL source 2107']);
    await native('set-locale',{locale:'zh'});
    await native('set-appearance',{theme:'glacier',colorScheme:'dark'});
    await native('set-window',{width:1000,height:860,zoomFactor:1.25});
    await expect(visibleViewer.locator('.eda-reader-status')).toBeInViewport();
    await fileAction('report-jump',{viewer:'sidebar',line:2106,endLine:2107});
    await expect(visibleViewer.getByRole('button',{name:'加入对话'})).toBeInViewport();
    const codeShot=await native('capture');
    fs.writeFileSync(path.join(data,'file-reader-code-zh.png'),Buffer.from(codeShot.data,'base64'));
    await sidebar.getByRole('tab',{name:'timing.rpt'}).click({button:'middle'});
    await expect(sidebar.getByRole('tab')).toHaveCount(1);
    await expect(sidebar.getByRole('tab',{name:file})).toHaveAttribute('aria-selected','true');
    const result=await fileAction('report-cite',{viewer:'sidebar'});
    expect(result.reference).toMatch(/rtl\.sv:2106-2107$/);
    const draft=page.locator('[contenteditable=true][role=textbox]').first();
    await expect(draft).toContainText('Keep this existing draft.');
    await expect(draft).toContainText('rtl.sv:2106-2107');
    await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
    await fileAction('source-open',{path:file,line:42,endLine:43});
    await expect(visibleViewer.locator('[data-report-selected] code')).toHaveText(['// RTL source 42','// RTL source 43']);
    await fileAction('report-open',{path:physical});
    await expect(page.locator('dialog .eda-reader-lens[data-slack=VIOLATED] strong')).toHaveText('-0.125 (VIOLATED)');
    await fileAction('report-tools',{tool:'paths'});
    await expect(page.locator('dialog .eda-reader-path')).toHaveCount(2);
    await fileAction('report-tools',{tool:'find'});
    const geometry=await page.locator('dialog .eda-reader').evaluate(node=>{
      const find=node.querySelector('[role=search]').getBoundingClientRect();
      const title=node.querySelector('.eda-reader-inspector-head').getBoundingClientRect();
      return {findBottom:find.bottom,titleTop:title.top};
    });
    expect(geometry.findBottom).toBeLessThanOrEqual(geometry.titleTop);
    const pathShot=await native('capture');
    fs.writeFileSync(path.join(data,'file-reader-paths.png'),Buffer.from(pathShot.data,'base64'));
    await fileAction('report-tools',{tool:'messages'});
    await expect(page.locator('dialog .eda-reader-inspector-scroll')).toContainText('[Synth 8-327] ×2');
    await fileAction('report-tools',{tool:'cross-probe',symbol:'rtl'});
    await expect(visibleViewer.locator('[data-report-current] code')).toContainText('module rtl');
    await expect(visibleViewer.locator('[data-report-selected]')).toHaveCount(0);
    const taskDir=path.join(sessionDir,'task'),workFolder=path.join(taskDir,'work-v1');
    fs.mkdirSync(workFolder,{recursive:true});
    fs.writeFileSync(path.join(taskDir,'task.json'),JSON.stringify({version:1,sourceFolder:project,workFolder}));
    const {ProjectTools,digest}=await import('../../engine/runner/project.mjs');
    const workingFile=path.join(workFolder,file);
    fs.copyFileSync(path.join(project,file),workingFile);
    const modified=fs.readFileSync(workingFile,'utf8').replace('// RTL source 2106','logic added_by_agent;');
    new ProjectTools({projectFolder:workFolder,taskDir,traceDir:path.join(sessionDir,'trace'),allowEda:true})
      .write({path:file,text:modified,expected_sha256:digest(workingFile)});
    expect((await fileAction('report-tools',{viewer:'sidebar',tool:'review'})).hunks).toHaveLength(1);
    await expect(visibleViewer.locator('.eda-report-line[data-diff=added] > code')).toContainText('logic added_by_agent;');
    await expect(visibleViewer.locator('.eda-reader-inline-change [data-diff=removed]')).toContainText('// RTL source 2106');
    const reviewShot=await native('capture');
    fs.writeFileSync(path.join(data,'file-reader-inline-review.png'),Buffer.from(reviewShot.data,'base64'));
    await expect(fileAction('report-tools',{viewer:'sidebar',tool:'reject',hunkId:1})).rejects.toThrow(/结束|wait|finish/i);
    const log='attempt-02/follow.log',logFile=path.join(engineDir,log);
    fs.writeFileSync(logFile,'First entry\n[06:48] ERROR: routing message\n[06:49] WARNING: routing message\n');
    await fileAction('report-open',{path:log});
    await expect(page.locator('dialog .eda-report-line[data-severity=error] > code')).toHaveText('[06:48] ERROR: routing message');
    await expect(page.locator('dialog .eda-report-line code span')).toHaveCount(0);
    await expect(page.locator('dialog .eda-reader-status button').last()).toHaveText('正在跟随');
    fs.appendFileSync(logFile,'Updated while running\n');
    await expect(page.locator('dialog .eda-report-line[data-report-current] code')).toHaveText('Updated while running');
    await fileAction('report-tools',{tool:'tail-pause'});
    await expect(page.locator('dialog .eda-reader-status button').last()).toHaveText('跳到最新');

    const nestedReport='attempt-02/reports/area.rpt';
    fs.mkdirSync(path.dirname(path.join(engineDir,nestedReport)),{recursive:true});
    fs.writeFileSync(path.join(engineDir,nestedReport),'Cell area: 147.8 µm²\n');
    await native('set-locale',{locale:'en'});
    await native('set-appearance',{theme:'glacier',colorScheme:'light'});
    await native('set-window',{width:1440,height:900,zoomFactor:1});
    await fileAction('report-open',{path:physical});
    await fileAction('report-tools',{tool:'tree-toggle',enabled:true});
    const reportTree=page.locator('dialog [data-eda-file-tree]');
    await expect(reportTree.getByRole('treeitem',{name:'reports',exact:true})).toHaveAttribute('aria-expanded','false');
    await fileAction('report-tools',{tool:'tree-expand',path:'attempt-02/reports'});
    await expect(reportTree.getByRole('treeitem',{name:'area.rpt',exact:true})).toBeVisible();
    await fileAction('report-tools',{tool:'tree-filter',query:'area.rpt'});
    await expect(reportTree.getByRole('treeitem',{name:'timing.rpt',exact:true})).toHaveCount(0);
    await expect(reportTree.getByRole('treeitem',{name:'attempt-02',exact:true})).toBeVisible();
    await expect(fileAction('report-tools',{tool:'tree-open',path:'../other/area.rpt'})).rejects.toThrow(/unavailable/i);
    await fileAction('report-tools',{tool:'tree-open',path:nestedReport});
    await expect(page.locator('dialog [data-eda-report-text] code')).toContainText('147.8');
    await expect(reportTree.getByRole('treeitem',{name:'area.rpt',exact:true})).toHaveAttribute('aria-current','true');
    const reportCrumbs=page.locator('dialog .eda-reader-crumb');
    await expect(reportCrumbs.locator('.eda-reader-root')).toHaveText(path.basename(project));
    await expect(reportCrumbs.locator('[aria-current=page]')).toHaveCSS('font-weight','600');
    const wide=await page.locator('dialog .eda-reader-split').evaluate(node=>{
      const code=node.querySelector('.eda-reader-editor').getBoundingClientRect();
      const tree=node.querySelector('.eda-file-tree').getBoundingClientRect();
      return {codeRight:code.right,treeLeft:tree.left,top:tree.top,codeTop:code.top,treeWidth:tree.width};
    });
    expect(Math.abs(wide.codeRight-wide.treeLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(wide.top-wide.codeTop)).toBeLessThanOrEqual(1);
    expect(wide.treeWidth).toBeGreaterThan(322);
    const treeShot=await native('capture');
    fs.writeFileSync(path.join(data,'file-tree-report-en.png'),Buffer.from(treeShot.data,'base64'));

    const nestedSource='src/units/core.sv';
    fs.mkdirSync(path.dirname(path.join(project,nestedSource)),{recursive:true});
    fs.writeFileSync(path.join(project,nestedSource),'module core;\nendmodule\n');
    const supportFile='support/licenses/LICENSE';
    fs.mkdirSync(path.dirname(path.join(project,supportFile)),{recursive:true});
    fs.writeFileSync(path.join(project,supportFile),'Fixture support license\n');
    fs.writeFileSync(path.join(project,'support','layout.png'),Buffer.from([0,137,80,78]));
    fs.writeFileSync(path.join(project,'README.md'),'# Fixture project\n');
    await fileAction('report-close');
    await fileAction('refresh');
    await fileAction('source-open',{path:file,line:1});
    await native('set-locale',{locale:'zh'});
    await native('set-appearance',{theme:'glacier',colorScheme:'dark'});
    await native('set-window',{width:1000,height:860,zoomFactor:1.25});
    await fileAction('report-tools',{viewer:'sidebar',tool:'tree-toggle',enabled:true});
    const sourceTree=visibleViewer.locator('[data-eda-file-tree]');
    await expect(sourceTree.getByRole('treeitem',{name:'src',exact:true})).toBeVisible();
    await expect(sourceTree.getByRole('treeitem',{name:'README.md',exact:true})).toBeVisible();
    await expect(sourceTree.getByRole('treeitem',{name:'support',exact:true})).toBeVisible();
    await fileAction('report-tools',{viewer:'sidebar',tool:'tree-expand',path:'support'});
    await expect(sourceTree.getByRole('treeitem',{name:'layout.png',exact:true})).toHaveAttribute('aria-disabled','true');
    await fileAction('report-tools',{viewer:'sidebar',tool:'tree-expand',path:'support/licenses'});
    await fileAction('report-tools',{viewer:'sidebar',tool:'tree-open',path:supportFile});
    await expect(visibleViewer.locator('[data-eda-report-text] code').first()).toHaveText('Fixture support license');
    await fileAction('source-open',{path:file,line:1});
    await fileAction('report-tools',{viewer:'sidebar',tool:'tree-expand',path:'src'});
    await expect(sourceTree.getByRole('treeitem',{name:'units',exact:true})).toBeVisible();
    await fileAction('report-tools',{viewer:'sidebar',tool:'tree-expand',path:'src/units'});
    await expect(sourceTree.getByRole('treeitem',{name:'core.sv',exact:true})).toBeVisible();
    await fileAction('report-tools',{viewer:'sidebar',tool:'tree-open',path:nestedSource});
    await expect(sidebar.getByRole('tab',{name:'core.sv'})).toHaveAttribute('aria-selected','true');
    await expect(visibleViewer.locator('[data-eda-report-text] code').first()).toHaveText('module core;');
    await expect(sourceTree.getByRole('treeitem',{name:'core.sv',exact:true})).toHaveAttribute('aria-current','true');
    const rounded=await sidebar.locator('.eda-reader-tab[data-active]').evaluate(node=>({
      tab:getComputedStyle(node).borderTopLeftRadius,
      close:getComputedStyle(node.querySelector('.eda-reader-icon')).borderTopLeftRadius,
      inset:node.getBoundingClientRect().left-node.closest('[data-eda-file-sidebar]').getBoundingClientRect().left,
    }));
    expect(rounded.tab).toBe(rounded.close);
    expect(rounded.inset).toBeGreaterThanOrEqual(8);
    const sourceCrumbs=visibleViewer.locator('.eda-reader-crumb');
    await expect(sourceCrumbs.locator('.eda-reader-absolute')).toHaveText(path.join(project,nestedSource));
    await expect(sourceCrumbs.locator('[aria-current=page]')).toHaveText('core.sv');
    await expect(sourceCrumbs.locator('[aria-current=page]')).toHaveCSS('font-weight','600');
    await expect(sourceCrumbs.locator('.eda-reader-parts')).toHaveCSS('font-size','13px');
    await expect(sourceCrumbs.getByRole('button',{name:'文件树'}).locator('svg')).toHaveAttribute('width','16');
    const toolbar=await visibleViewer.locator('.eda-reader-crumb').evaluate(node=>{
      const bar=node.getBoundingClientRect(),path=node.querySelector('.eda-reader-parts').getBoundingClientRect();
      const toggle=node.querySelector('.eda-reader-crumb-actions button').getBoundingClientRect();
      return {height:bar.height,pathHeight:path.height,offset:Math.abs(path.top+path.height/2-toggle.top-toggle.height/2)};
    });
    expect(toolbar.height).toBeGreaterThanOrEqual(40);
    expect(toolbar.pathHeight).toBeGreaterThanOrEqual(28);
    expect(toolbar.offset).toBeLessThanOrEqual(1);
    const sidebarTreeShot=await native('capture');
    fs.writeFileSync(path.join(data,'file-tree-sidebar-zh.png'),Buffer.from(sidebarTreeShot.data,'base64'));
    await fileAction('source-open',{path:nestedSource,line:2});
    await expect(visibleViewer.locator('[data-report-current] > code')).toHaveText('endmodule');
    await fileAction('report-tools',{viewer:'sidebar',tool:'tree-toggle',enabled:false});
    await expect(sourceTree).toHaveCount(0);
    const openTabs=await sidebar.getByRole('tab').count();
    await sidebar.getByRole('tab',{name:'core.sv'}).click({button:'middle'});
    await expect(sidebar.getByRole('tab')).toHaveCount(openTabs-1);
    await expect(sidebar.getByRole('tab',{name:'core.sv'})).toHaveCount(0);
    await expect(sidebar.getByRole('tab',{selected:true})).toHaveCount(1);
  }, {execution:true,secondSession:true});
});

test('The file tree distinguishes EDA and general file types in light and dark mode', async ({}, info)=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,project,sessionId})=>{
    const examples={
      'chip.SV':'rtl','orfs.yaml':'config','route-execution.json':'data','events.jsonl':'data',
      'ssh-live.LOG.TXT':'log','timing.rpt':'report','pnr.sdc':'timing','chip.gds':'layout',
      'Makefile':'script','metrics.csv':'table','layout.png':'image','manual.pdf':'pdf',
      'README.md':'document','outputs.tar.gz':'archive','LICENSE':'file',
    };
    for(const name of Object.keys(examples))fs.writeFileSync(path.join(project,name),'synthetic fixture\n');
    await native('navigate',{panel:'workbench',sessionId,tab:'overview'});
    await native('workbench-action',{action:'source-open',path:'chip.SV',line:1});
    await native('workbench-action',{action:'report-tools',viewer:'sidebar',tool:'tree-toggle',enabled:true});
    for(const [locale,colorScheme,width,zoomFactor] of [['zh','light',1440,1],['en','dark',1000,1.25]]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await native('set-window',{width,height:900,zoomFactor});
      const tree=page.getByRole('complementary',{name:locale==='zh'?'文件树':'File tree',exact:true});
      for(const [name,type] of Object.entries(examples)){
        const icon=tree.getByRole('treeitem',{name,exact:true}).locator('svg');
        await expect(icon).toHaveAttribute('data-file-type',type);
        await expect(icon).toHaveAttribute('aria-hidden','true');
      }
      await expect(tree.getByRole('treeitem',{name:'chip.SV',exact:true})).toHaveAttribute('aria-current','true');
      await expect(tree.getByRole('treeitem',{name:'chip.gds',exact:true})).toHaveAttribute('aria-disabled','true');
      const capture=await native('capture');
      fs.writeFileSync(info.outputPath(`file-tree-icons-${locale}.png`),Buffer.from(capture.data,'base64'));
    }
  });
});

test('Independent acceptance stays consistent across the pipeline, verdict and recorded checks',async()=>{
  test.setTimeout(150000);
  await withConversationFixture(async ({page,native,data,sessionId,runId,engineDir,sessionDir})=>{
    const runDir=path.join(sessionDir,'runs',runId);
    const runFile=path.join(runDir,'run.json');
    const stateFile=path.join(runDir,'state.json');
    const verifierFile=path.join(engineDir,'attempt-02','verdict.json');
    const run=JSON.parse(fs.readFileSync(runFile,'utf8'));
    fs.writeFileSync(runFile,JSON.stringify({...run,begin:{}}));
    const seed=async({state,action,verdict,legacy})=>{
      if(verdict) fs.writeFileSync(verifierFile,JSON.stringify(verdict));
      else if(fs.existsSync(verifierFile)) fs.unlinkSync(verifierFile);
      fs.writeFileSync(stateFile,JSON.stringify({status:state,tag:run.tag,updatedAt:new Date().toISOString(),
        action,actionStarted:new Date().toISOString(),engineState:{stage_index:1,attempt:2},verdict:legacy}));
      await native('workbench-action',{action:'refresh'});
    };
    await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
    const step=page.locator('[data-eda-stage=verify] .eda-stage-record-state');
    const result=page.locator('[data-eda-acceptance-rail] [data-eda-gate=acceptance] .eda-stage-record-state');
    const checks=page.locator('[data-eda-acceptance-rail] [data-eda-gate-state=unknown]:not([data-eda-gate=acceptance])');
    const banner=page.locator('#eda-page-overview [data-eda-decision]');
    const cases=[
      ['upstream',{state:'failed',action:'route',legacy:{passed:false}},'待执行','Pending'],
      ['verifying',{state:'running',action:'verify'},'进行中','Running'],
      ['interrupted',{state:'interrupted',action:'verify'},'验收未完成','Acceptance incomplete'],
      ['rejected',{state:'failed',action:'route',verdict:{passed:false,result_status:'FAIL'}},'未通过','Failed'],
      ['legacy-pass',{state:'completed',action:'route',verdict:{passed:true}},'通过','Passed'],
      ['verdict-only',{state:'completed',action:'route',verdict:{passed:true,result_status:'PASS',
        functional_pass:true,timing_pass:true,physical_pass:true,rtl2gds_complete:true}},'通过','Passed'],
    ];
    for(const [locale,width,zoomFactor] of [['zh',1440,1],['en',1000,1.25]]){
      await native('set-locale',{locale});
      await native('set-window',{width,height:950,zoomFactor});
      for(const [name,row,zh,en] of cases){
        await seed(row);
        const label=locale==='zh'?zh:en;
        const badge=result.locator('[data-eda-badge-state]');
        const state=name==='rejected'?'fail':['legacy-pass','verdict-only'].includes(name)?'pass':'unknown';
        await expect(badge).toHaveAttribute('data-eda-badge-state',state);
        const displayedStatus=locator=>locator.evaluate(node=>node.title||node.textContent.trim());
        if(name==='verifying'){
          await expect(step).toContainText(locale==='zh'?'运行中':label);
          await expect(step.getByRole('progressbar')).toBeVisible();
        }else {
          const phase=step.locator('[data-eda-badge-state]');
          await expect.poll(()=>displayedStatus(phase)).toBe(label);
        }
        await expect.poll(()=>displayedStatus(badge)).toBe(label);
        if(name==='upstream') await expect(page.locator('[data-eda-pipeline] [data-eda-stage=route]')).toHaveAttribute('data-eda-stage-state','failed');
        if(name==='legacy-pass'){
          await expect(banner).toContainText(locale==='zh'?'验收通过 (明细不全)':'Accepted (Check details incomplete)');
          await expect(page.locator('[data-eda-acceptance] [role=progressbar]')).toHaveAttribute('aria-valuetext',
            locale==='zh'?'已记录 1/5 项检查结果':'1/5 check results recorded');
          await expect(checks).toHaveCount(4);
          await expect(checks.locator('.eda-stage-record-state')).toHaveText(Array(4).fill(locale==='zh'?'未评估':'Not evaluated'));
        }
        if(name==='verdict-only'){
          await expect(checks).toHaveCount(0);
          await expect(page.locator('[data-eda-acceptance-rail] [data-eda-gate-state=pass]')).toHaveCount(5);
        }
        expect(await page.locator('.eda-engineering-checks .eda-stage-record-state').evaluateAll(cells=>
          cells.every(cell=>cell.scrollWidth<=cell.clientWidth+1))).toBe(true);
        if(['upstream','legacy-pass','verdict-only'].includes(name)){
          await native('workbench-action',{action:'focus-section',section:locale==='zh'?'pipeline':'acceptance'});
          const shot=await native('capture');
          fs.writeFileSync(path.join(data,`acceptance-${name}-${locale}.png`),Buffer.from(shot.data,'base64'));
        }
      }
    }
  },{execution:true});
});

test('Gate VCD power uses the power label in both workbench languages',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,data,sessionId,runId,engineDir})=>{
    const report={status:'estimated',measurement_type:'gate_vcd',method:'OpenSTA report_power / VCD',
      corner:'typical',total_w:.001,activity_assumption:'CRC workload',scope:'tb/dut',
      window:{duration_ns:13},annotation:{vcd:100,unannotated:0},
      corners:[{corner:'typical',internal_w:.0005,switching_w:.0004,leakage_w:.0001,total_w:.001}]};
    fs.writeFileSync(path.join(engineDir,'attempt-02','power-estimate.json'),JSON.stringify(report));
    for(const [locale,width] of [['zh',1440],['en',980]]){
      await native('set-locale',{locale});
      await native('set-window',{width,height:900,zoomFactor:1});
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
      await native('workbench-action',{action:'refresh'});
      const power=page.locator('[data-eda-kpi=power]');
      await expect(power).toContainText(locale==='zh'?'功耗':'Power');
      await expect(power).not.toContainText(/估算|estimated/i);
      await expect(page.locator('[data-eda-overview-metric=power] dt')).toHaveText(locale==='zh'?'功耗':'Power');
      const capture=await native('capture');
      fs.writeFileSync(path.join(data,'power-'+locale+'.png'),Buffer.from(capture.data,'base64'));
    }
  },{execution:true});
});

test('Workbench distinguishes physical violation totals from issue groups', async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,data,sessionId,runId,engineDir,sessionDir})=>{
    const runDir=path.join(sessionDir,'runs',runId);
    const runFile=path.join(runDir,'run.json');
    const run=JSON.parse(fs.readFileSync(runFile,'utf8'));
    fs.writeFileSync(runFile,JSON.stringify({...run,begin:{}}));
    const attempt=path.join(engineDir,'attempt-02');
    const setRunStatus=status=>fs.writeFileSync(path.join(runDir,'state.json'),JSON.stringify({status,tag:run.tag,
      updatedAt:new Date().toISOString(),action:'route',engineState:{stage_index:1,attempt:2}}));
    const verdict=path.join(attempt,'verdict.json');
    fs.writeFileSync(path.join(attempt,'power-estimate.json'),JSON.stringify({total_w:0.001}));
    fs.writeFileSync(path.join(attempt,'route.log'),'Synthetic routing report\n');
    const full={timing__setup__ws:-0.18,timing__hold__ws:0.04,route__drc_errors:5,
      magic__drc_error__count:0,klayout__drc_error__count:0,design__lvs_error__count:0,
      route__antenna_violation__count:2,design__xor_difference__count:0};
    const publish=async metrics=>{
      fs.writeFileSync(path.join(attempt,'metrics.json'),JSON.stringify(metrics));
      await native('workbench-action',{action:'refresh'});
    };
    const tab=page.locator('#eda-tab-issues');
    const badge=tab.locator('.eda-wb-tab-count');
    const kpi=page.locator('[data-eda-kpi=violations] .eda-kpi-value');
    const banner=page.locator('#eda-page-overview [data-eda-decision]');
    const center=page.locator('#eda-page-issues [data-eda-issues]');
    const save=async name=>{
      const shot=await native('capture');
      fs.writeFileSync(path.join(data,`violation-count-${name}.png`),Buffer.from(shot.data,'base64'));
    };
    for(const [locale,width,zoomFactor] of [['zh',1440,1],['en',1000,1.25]]){
      setRunStatus('failed');
      if(fs.existsSync(verdict)) fs.unlinkSync(verdict);
      await native('set-locale',{locale});
      await native('set-window',{width,height:930,zoomFactor});
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
      await publish(full);
      await expect(badge).toHaveText('7');
      await expect(tab).toHaveAccessibleDescription(locale==='zh'?'7 条物理违例':'7 physical violations');
      await expect(kpi).toHaveText('7');
      await expect(banner).toContainText(locale==='zh'?'需修复 7 条物理违例，另有 1 组待处理':'Fix 7 physical violations, plus 1 other issue group');
      await save(`overview-${locale}`);
      await native('workbench-action',{action:'metric-focus',metric:'violations'});
      await expect(page.locator('#eda-page-issues .eda-status-banner')).toHaveCount(0);
      await expect(center.locator('[data-eda-issue]')).toHaveCount(2);
      await expect(center.locator('[data-eda-issue=routeDrc] .eda-issue-title')).toContainText(locale==='zh'?'5 条违例':'5 violations');
      await expect(center.locator('[data-eda-issue=antenna] .eda-issue-title')).toContainText(locale==='zh'?'2 条违例':'2 violations');
      await native('workbench-action',{action:'metric-focus',metric:'all'});
      await expect(center.locator('[data-eda-issue]')).toHaveCount(3);
      await expect(center.locator('.eda-card-head .eda-card-extra')).toHaveCount(0);
      const physical=center.locator('[data-eda-issue-filter=physical]');
      await expect(physical.locator('small')).toHaveText(locale==='zh'?'7 条违例 (2 组)':'7 violations (2 groups)');
      await native('workbench-action',{action:'set-view-options',options:{issueCategory:'physical'}});
      await expect(physical).toHaveAttribute('aria-pressed','true');
      await expect(center.locator('[data-eda-issue]')).toHaveCount(2);
      await expect(center.getByRole('button',{name:locale==='zh'?'全部 3 组':'All 3 groups'})).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await save(`groups-${locale}`);
      await native('workbench-action',{action:'focus-section',section:'reports'});
      const reports=page.locator('#eda-page-issues .eda-card').filter({has:page.getByRole('heading',{name:locale==='zh'?'产物与报告':'Artifacts and reports',exact:true})});
      await expect(reports.locator('.eda-card-head')).toBeInViewport();
      await expect(reports.locator('.eda-card-head .eda-card-extra')).toHaveCount(0);
      await expect(reports.locator('[data-eda-report-files]')).toContainText('route.log');
      await save(`reports-${locale}`);
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'flow'});
      await native('workbench-action',{action:'focus-section',section:'memory'});
      const memory=page.locator('[data-eda-decision-memory]');
      await expect(memory.getByRole('heading',{name:locale==='zh'?'智能体记忆':'Agent memory',exact:true})).toBeInViewport();
      await expect(memory.locator('.eda-card-head .eda-card-extra')).toHaveCount(0);
      await expect(memory.locator('.eda-memory-excerpt')).toContainText('Synthetic routing review');
      await save(`memory-${locale}`);
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
      await publish({...full,design__xor_difference__count:null});
      await expect(kpi).toHaveText('—');
      await expect(badge).toHaveText('•');
      await publish({...full,route__drc_errors:0,route__antenna_violation__count:0});
      await expect(kpi).toHaveText('0');
      await expect(badge).toHaveText('•');
      await expect(banner).toContainText(locale==='zh'?'需处理 1 个问题分组':'Resolve 1 issue group');
      setRunStatus('completed');
      fs.writeFileSync(verdict,JSON.stringify({passed:true,result_status:'PASS'}));
      await publish({...full,timing__setup__ws:0.18,route__drc_errors:0,route__antenna_violation__count:0});
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'issues'});
      await expect(page.locator('#eda-page-issues .eda-status-banner')).toHaveCount(0);
      await expect(center).toContainText(locale==='zh'?'没有待处理的违例':'No open violations');
      await expect(center.locator('[data-eda-issue-acceptance]')).toBeVisible();
      await native('workbench-action',{action:'focus-section',section:'top'});
      await save(`accepted-${locale}`);
    }
  },{execution:true});
});

test('Runtime tool JSON uses the code viewer typeface in both languages',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async({page,native,data,engineDir,sessionId,runId})=>{
    const tool_identity={image_id:require('../../engine/chipgo_engine/orfs-lock.json').image_id,platform:'nangate45',library:'NangateOpenCellLibrary'};
    fs.writeFileSync(path.join(engineDir,'manifest.json'),JSON.stringify({tool_identity}));
    const inputs=path.join(engineDir,'attempt-02','input');
    fs.mkdirSync(inputs,{recursive:true});
    fs.writeFileSync(path.join(inputs,'config.json'),JSON.stringify({PDK:tool_identity.platform}));
    for(const [locale,width,zoom] of [['zh',1440,1],['en',1000,1.25]]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme:locale==='zh'?'light':'dark'});
      await native('set-window',{width,height:900,zoomFactor:zoom});
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'history'});
      await native('workbench-action',{action:'detail-open',detail:'runtime-tools'});
      const identity=page.locator('[data-eda-detail="runtime-tools"] pre');
      await expect(identity).toHaveText(JSON.stringify(tool_identity,null,2));
      await expect(identity).toHaveCSS('font-family',/Cascadia Mono.*Consolas/);
      await expect(identity).toHaveCSS('font-variant-ligatures','none');
      const shot=await native('capture');
      fs.writeFileSync(path.join(data,'runtime-tools-font-'+locale+'.png'),Buffer.from(shot.data,'base64'));
      await native('workbench-action',{action:'detail-close'});
    }
  },{execution:true});
});

test('Violations and optimization expose actionable timing and experiment evidence', async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,data,sessionId,runId,engineDir,sessionDir})=>{
    const put=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};
    const attempt=(n,file)=>path.join(engineDir,'attempt-0'+n,file);
    const accepted={passed:false,result_status:'FAIL',verification_policy:'physical-signoff'};
    const task={id:'task-optimization',version:1,requirementsStatus:'confirmed',requirementHash:'test-frozen',
      requirements:{definition:{limits:{max_area:130,max_power:2.5}}}};
    put(path.join(sessionDir,'task/task.json'),task);
    put(path.join(engineDir,'manifest.json'),{flowProfile:{id:'orfs'},tool_identity:{platform:'nangate45',image_id:'pinned-image'},
      pins:{PDK:'nangate45',OPEN_PDKS_REV:'pinned-pdk',STD_CELL_LIBRARY:'NangateOpenCellLibrary'}});
    const stateFile=path.join(sessionDir,'runs',runId,'state.json');
    const state=JSON.parse(fs.readFileSync(stateFile,'utf8'));
    const finishedState={...state,status:'failed',action:null,engineState:{...state.engineState,current_verdict:accepted,failed:true}};
    put(stateFile,finishedState);
    const library='NangateOpenCellLibrary';
    for(const n of [1,2]){
      put(attempt(n,'input/config.json'),{PDK:'nangate45',STD_CELL_LIBRARY:library,DESIGN_NAME:'counter',CLOCK_PORT:'clk',CLOCK_PERIOD:2,PLACE_DENSITY:.35,STA_CORNERS:['tt_25C']});
      put(attempt(n,'input/task-requirements.json'),task);
      put(attempt(n,'metrics.json'),{design__instance__area:100+10*n,timing__setup__ws:n===1?-.3:-.2,timing__hold__ws:.1,
        timing__setup__tns:-n/2,timing__setup__violating__endpoints:3*n,route__drc_errors:n,klayout__drc_error__count:0});
      put(attempt(n,'implementation/logs/nangate45/counter/base/6_report.json'),{finish__design__instance__utilization__stdcell:.51+n/100,finish__timing__setup__ws:-n/10,finish__timing__setup__tns:-n/2});
      const chartEvidence=(stage,folder,values)=>put(attempt(n,'stages/'+folder+'/metrics.json'),{stage,status:'completed',
        metrics:values.map(([key,value,unit])=>({key,value,unit,status:'measured',corner:'tt_25C'}))});
      chartEvidence('synthesis','01-synthesis',[['area',95+10*n,'um2']]);
      chartEvidence('placement','03-placement',[['area',98+10*n,'um2'],['setup_wns',.15,'ns'],['setup_tns',0,'ns']]);
      chartEvidence('route','05-routing',[['area',100+10*n,'um2'],['setup_wns',n===1?-.3:-.2,'ns'],
        ['setup_tns',-n/2,'ns'],['routing_drc_errors',n,'count'],['fmax',400000000+n*20000000,'Hz']]);
      put(attempt(n,'power-estimate.json'),{status:'estimated',measurement_type:'vectorless',corner:'tt_25C',total_w:n*.001,corners:[{corner:'tt_25C',total_w:n*.001}]});
      put(attempt(n,'verdict.json'),accepted);
    }
    const report=attempt(2,'implementation/reports/nangate45/counter/base/6_finish.rpt');
    fs.mkdirSync(path.dirname(report),{recursive:true});
    fs.writeFileSync(report,[
      'Startpoint: launch_reg (rising edge-triggered flip-flop clocked by clk)',
      'Endpoint: capture_reg (rising edge-triggered flip-flop clocked by clk)',
      'Path Group: clk','Path Type: max','  Delay   Time Description',
      '   0.03   0.03 ^ launch_reg/Q (DFF_X1)','               data_net (net)',
      '   0.20   0.23 ^ capture_reg/D (DFF_X1)','          0.23 data arrival time','          0.03 data required time','         -0.20 slack (VIOLATED)','',
    ].join('\n'));
    seedLayoutGeometry(path.join(engineDir,'attempt-02'),accepted);
    put(attempt(2,'route-drc.json'),[{rule:'testSpacing',layer:'metal2',net:'data_net'}]);
    const capture=async name=>{const shot=await native('capture');fs.writeFileSync(path.join(data,name+'.png'),Buffer.from(shot.data,'base64'));};

    for(const [locale,width,zoom] of [['zh',1440,1],['en',1000,1.25]]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme:locale==='zh'?'light':'dark'});
      await native('set-window',{width,height:900,zoomFactor:zoom});
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'issues'});
      await native('workbench-action',{action:'refresh'});
      await native('workbench-action',{action:'set-view-options',options:{issueCategory:'all'}});
      const setup=page.locator('[data-eda-issue=setup]');
      await expect(setup.locator('[data-eda-issue-timing] dd')).toHaveText(['-0.200 ns','-1.000 ns','6','clk','launch_reg','capture_reg']);
      await expect(setup.locator('[data-eda-issue-locate]')).toBeVisible();
      const histogram=page.locator('[data-eda-slack-histogram]');
      await expect(histogram.locator('[data-eda-chart-reference="0"]')).toHaveCount(1);
      expect(await histogram.locator('[data-eda-slack-bin]').count()).toBeGreaterThanOrEqual(3);
      await native('workbench-action',{action:'focus-section',section:'slack-histogram'});
      await expect(histogram.locator('svg')).toBeInViewport({ratio:.8});
      await capture('slack-histogram-'+locale);
      await native('workbench-action',{action:'focus-section',section:'paths'});
      const pathList=page.locator('[data-eda-scroll="paths"]:visible');
      const endpoints=pathList.locator('.eda-location-endpoints').first();
      await expect(endpoints.locator('dd')).toHaveText(['launch_reg','capture_reg']);
      await expect(pathList.locator('.eda-location-slack').first()).toContainText('-0.200 ns');
      await expect(pathList.getByRole('heading',{name:locale==='zh'?'物理标记':'Physical markers'})).toHaveCount(1);
      expect(await pathList.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      const inline=page.locator('#eda-page-issues [data-eda-path-layout]');
      const focus=await native('workbench-action',{action:'layout-focus',kind:'path',index:0});
      expect(focus.focus.kind).toBe('path');
      await expect(inline.locator('canvas')).toHaveAttribute('data-eda-layout-focus','path');
      await expect(pathList.locator('[data-eda-layout-selected=true]').first()).toContainText('launch_reg');
      await expect(inline.locator('canvas')).toBeInViewport({ratio:.8});
      const plotBox=await histogram.boundingBox(), mapBox=await inline.boundingBox(), listBox=await pathList.boundingBox();
      expect(mapBox.y).toBeGreaterThanOrEqual(plotBox.y+plotBox.height-1);
      if(locale==='zh') expect(mapBox.x+mapBox.width).toBeLessThanOrEqual(listBox.x);
      else expect(listBox.y).toBeGreaterThanOrEqual(mapBox.y+mapBox.height);
      await capture('critical-paths-'+locale);
      await native('workbench-action',{action:'detail-open',detail:'issue-path:setup'});
      await expect(page.getByRole('dialog').locator('.eda-path-names')).toContainText('launch_reg');
      await expect(page.getByRole('dialog').locator('[data-eda-timing-trace]')).toBeVisible();
      const timingDialog=page.getByRole('dialog');
      expect(await timingDialog.evaluate(node=>{
        const bodyFont=getComputedStyle(node.querySelector('.eda-timing-summary dt')).fontFamily;
        const labels=node.querySelectorAll('.eda-path-names, [data-eda-timing-trace] tbody :is(th,td,small,code)');
        return [...labels].every(label=>getComputedStyle(label).fontFamily===bodyFont);
      })).toBe(true);
      await capture('timing-path-font-'+locale);
      await native('workbench-action',{action:'detail-close'});
      await native('workbench-action',{action:'set-view-options',options:{issueCategory:'physical'}});
      await expect(setup).toHaveCount(0);
      const route=page.locator('[data-eda-issue=routeDrc]');
      await expect(route.locator('[data-eda-issue-locate]')).toBeVisible();
      const located=await native('workbench-action',{action:'issue-locate',issueId:'routeDrc'});
      expect(located.focus).toMatchObject({kind:'net',label:'data_net'});
      await expect(inline.locator('canvas')).toHaveAttribute('data-eda-layout-focus','net');
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'ppa'});
      const ledger=page.locator('.eda-opt-ledger');
      await expect(page.locator('#eda-page-ppa .eda-opt > :first-child')).toHaveAttribute('data-eda-opt-targets','true');
      await native('workbench-action',{action:'focus-section',section:'comparison'});
      await expect(ledger).toBeInViewport();
      await expect(ledger.locator('tbody tr[aria-selected="true"] .eda-table-check').first()).toBeChecked();
      await expect(ledger.locator('[data-eda-opt-attempt]')).toHaveCount(2);
      expect(await ledger.locator('[data-eda-opt-attempt]').evaluateAll(rows=>rows.map(row=>row.dataset.edaOptAttempt))).toEqual(['2','1']);
      await expect(ledger.locator('.eda-opt-result-cell').nth(1)).toHaveText(locale==='zh'?'未通过':'Fail');
      const ledgerLayout=await ledger.evaluate(node=>({table:node.clientWidth,region:node.parentElement.clientWidth,
        overflow:getComputedStyle(node.parentElement).overflowX,pageFits:document.documentElement.scrollWidth<=innerWidth}));
      expect(ledgerLayout.pageFits).toBe(true);
      if(locale==='zh')expect(ledgerLayout.table).toBeLessThanOrEqual(ledgerLayout.region+1);
      else expect(ledgerLayout.overflow).toBe('auto');
      expect(await ledger.evaluate(table=>[...table.querySelectorAll('thead .is-num > span')].every(span=>{
        const cell=span.parentElement.getBoundingClientRect();
        const content=span.getBoundingClientRect();
        return content.left>=cell.left-1 && content.right<=cell.right+1;
      }))).toBe(true);
      const prior=ledger.locator('[data-eda-opt-attempt="1"]');
      if(await prior.locator('.eda-opt-pin').getAttribute('aria-pressed')==='true')await native('workbench-action',{action:'optimization-pin',runId,attempt:1});
      if(await prior.locator('.eda-table-check').isChecked())await native('workbench-action',{action:'optimization-select',runId,attempt:1});
      await capture('ledger-'+locale);
      const compare=await native('workbench-action',{action:'optimization-compare-failure'});
      expect(compare.attempt).toBe(1);
      await expect(page.locator('[data-eda-opt-baseline]')).toHaveAttribute('data-eda-opt-baseline','1');
      const matrix=page.locator('[data-eda-opt-matrix]');
      const headerStyle=locator=>locator.evaluate(cell=>{
        const style=getComputedStyle(cell);
        const surface=getComputedStyle(cell.closest('.eda-table-region'));
        return [style.position,style.backgroundColor,style.fontSize,style.paddingInlineStart,surface.borderTopWidth,surface.borderTopLeftRadius];
      });
      const ledgerStyle=await headerStyle(ledger.locator('thead th').first());
      expect(ledgerStyle.slice(0,3)).toEqual(['sticky',expect.any(String),'12px']);
      expect(await headerStyle(matrix.locator('thead th').first())).toEqual(ledgerStyle);
      expect(await headerStyle(page.locator('[data-eda-analysis-basis] thead th').first())).toEqual(ledgerStyle);
      await expect(matrix.locator('.eda-qor-trends [data-eda-chart]')).toHaveCount(4);
      expect(await matrix.locator('.eda-qor-trends svg.eda-chart-svg').first().getAttribute('viewBox')).toBeNull();
      expect(await matrix.locator('.eda-chart-tick').first().evaluate(tick=>getComputedStyle(tick).fontSize)).toBe('11px');
      await expect(matrix.locator('.eda-opt-stage-action')).toHaveText(['SYN','FP','PL','CTS','RTE','STA','SGN']);
      await expect(matrix.locator('.eda-qor-trends [data-eda-chart-reference="130"]')).toHaveCount(1);
      await expect(matrix.locator('[data-eda-opt-metric="clock_skew_hold"]')).toHaveCount(0);
      const comparisonCell=matrix.locator('[data-eda-opt-metric="setup_wns"] [data-eda-opt-stage="route"]');
      await expect(comparisonCell.locator('.eda-opt-cell')).toContainText('Δ +0.100');
      await expect(comparisonCell).not.toContainText('-0.300');
      await native('workbench-action',{action:'set-view-options',options:{showEmptyQorMetrics:true}});
      await expect(matrix.locator('[data-eda-opt-metric="clock_skew_hold"]')).toHaveCount(1);
      const scroll=await native('workbench-action',{action:'scroll-section',section:'qor-stages',top:150});
      expect(scroll.top).toBeGreaterThan(0);
      const headerOffset=await matrix.locator('thead th').first().evaluate(cell=>{
        const region=cell.closest('.eda-table-region');
        return cell.getBoundingClientRect().top-region.getBoundingClientRect().top;
      });
      expect(Math.abs(headerOffset-1)).toBeLessThanOrEqual(1);
      await native('workbench-action',{action:'scroll-section',section:'qor-stages',top:0});
      await native('workbench-action',{action:'set-view-options',options:{showEmptyQorMetrics:false}});
      await native('workbench-action',{action:'focus-section',section:'qor-stages'});
      await expect(matrix.locator('.eda-qor-trend').first()).toBeInViewport({ratio:.9});
      await capture('stage-charts-'+locale);
      if(locale==='zh'){
        await native('set-window',{width,height:900,zoomFactor:.8});
        await native('workbench-action',{action:'focus-section',section:'qor-stages'});
        await expect(matrix.locator('thead')).toBeInViewport();
        await capture('stage-table-zh');
        await native('set-window',{width,height:900,zoomFactor:zoom});
      }
      await native('workbench-action',{action:'optimization-expand',runId,attempt:2,expanded:true});
      await expect(ledger.locator('[data-eda-opt-attempt-details]')).toBeVisible();
      await native('workbench-action',{action:'focus-section',section:'pareto'});
      const chart=page.locator('[data-eda-opt-pareto]');
      await expect(chart).toBeInViewport();
      await native('workbench-action',{action:'select-option',control:'paretoX',value:'area'});
      await native('workbench-action',{action:'select-option',control:'paretoY',value:'setup'});
      const ticks=await chart.locator('[data-eda-chart-x-tick]').count();
      expect(ticks).toBeGreaterThanOrEqual(4);
      expect(ticks).toBeLessThanOrEqual(6);
      await expect(chart.locator('.eda-opt-point-label')).toHaveText(['#2','#1']);
      await expect(chart.locator('[data-eda-chart-reference="0"]')).toHaveCount(1);
      await native('workbench-action',{action:'select-option',control:'paretoX',value:'powerW'});
      await expect(chart.locator('[data-eda-chart-reference="2.5"]')).toHaveCount(1);
      await native('workbench-action',{action:'select-option',control:'paretoX',value:'periodNs'});
      await expect(chart.locator('[data-eda-chart-reference="2"]')).toHaveCount(1);
      await native('workbench-action',{action:'select-option',control:'paretoX',value:'area'});
      await expect(chart.locator('[data-eda-chart-reference="130"]')).toHaveCount(1);
      await capture('pareto-'+locale);
      await native('workbench-action',{action:'select-option',control:'paretoX',value:'utilization'});
      await native('workbench-action',{action:'select-option',control:'paretoY',value:'setupTns'});
      await expect(chart.locator('.eda-opt-point').first()).toHaveAccessibleName(/53\.0%/);
      await expect(page.locator('[data-eda-analysis-basis] .eda-condition-summary')).toContainText(locale==='zh'?'激励来源：无（向量无关估算）':'Activity source: None (vectorless estimate)');
      await expect(page.locator('[data-eda-analysis-basis] thead th')).toHaveCount(2);
      await native('workbench-action',{action:'focus-section',section:'optimization-parameters'});
      const parameters=page.locator('[data-eda-opt-parameters]');
      await expect(page.locator('#eda-page-ppa .eda-opt > :last-child')).toHaveAttribute('data-eda-opt-parameters','true');
      await expect(parameters.getByText(locale==='zh'?'查看与调整':'View and edit',{exact:true})).toHaveCount(0);
      await expect(parameters.getByRole('columnheader')).toHaveText(locale==='zh'
        ? ['参数','当前值','新值','默认值与范围'] : ['Parameter','Current','New value','Default and range']);
      await native('workbench-action',{action:'select-option',control:'optimizationParameterStage',value:''});
      const labels=await parameters.locator('[data-eda-opt-parameter]').evaluateAll(rows=>rows.map(row=>({
        name:row.dataset.edaOptParameter,
        title:row.querySelector('.eda-opt-param-title')?.textContent,
        code:row.querySelector('.eda-opt-param-name code')?.textContent,
      })));
      expect(labels.length).toBeGreaterThan(0);
      expect(labels.every(({name,title,code})=>code===name && title && title!==name && !/^(自定义参数|Custom parameter)$/.test(title))).toBe(true);
      expect(labels.every(({title})=>/\p{Script=Han}/u.test(title)===(locale==='zh'))).toBe(true);
      await native('workbench-action',{action:'select-option',control:'optimizationParameterStage',value:'synthesis'});
      await expect(parameters.locator('[data-eda-opt-parameter=SYNTH_HIERARCHICAL] .eda-opt-param-title'))
        .toHaveText(locale==='zh'?'启用分层综合':'Enable hierarchical synthesis');
      await capture('parameter-names-'+locale);
      await native('workbench-action',{action:'select-option',control:'optimizationParameterStage',value:'locked'});
      const locked=parameters.locator('[data-eda-opt-parameter=CLOCK_PERIOD]');
      await expect(locked.locator('.eda-meta-pill')).toHaveText(locale==='zh'?'只读':'Read-only');
      await expect(locked.locator('input')).toHaveCount(0);
      await native('workbench-action',{action:'select-option',control:'optimizationParameterStage',value:'placement'});
      const density=page.locator('[data-eda-opt-parameter=PLACE_DENSITY]');
      await expect(density.locator('input')).toBeEditable();
      await expect(locked).toHaveCount(0);
      await expect(density.locator('.eda-opt-param-value')).toHaveText('0.35');
      await expect(density.locator('input')).toHaveValue('');
      await native('workbench-action',{action:'optimization-parameter-edit',parameterName:'PLACE_DENSITY',value:'0.35'});
      await expect(density.locator('input')).toHaveValue('0.35');
      await expect(density.locator('.eda-opt-param-limits')).toContainText('0.55');
      await expect(density).not.toHaveAttribute('data-changed');
      await native('workbench-action',{action:'optimization-parameter-edit',parameterName:'PLACE_DENSITY',value:'0.42'});
      await expect(density).toHaveAttribute('data-changed','');
      await expect(density.locator('input')).toHaveValue('0.42');
      await expect(density.locator('input')).toBeInViewport();
      await expect(page.locator('[data-eda-opt-restart]')).toBeVisible();
      const applyPlan=parameters.getByRole('button',{name:locale==='zh'?'按方案重跑':'Run implementation'});
      await expect(applyPlan).toBeEnabled();
      await expect(applyPlan).toHaveCSS('color','rgb(255, 255, 255)');
      expect(await parameters.locator('.eda-opt-param-scroll').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await capture('parameter-diff-'+locale);
      await native('workbench-action',{action:'select-option',control:'optimizationParameterStage',value:'floorplan'});
      await expect(density).toHaveCount(0);
      await expect(parameters.getByRole('status').filter({hasText:locale==='zh'?'已修改 1 项':'1 changed'})).toBeVisible();
      await native('workbench-action',{action:'select-option',control:'optimizationParameterStage',value:'placement'});
      await expect(density.locator('input')).toHaveValue('0.42');
      await native('workbench-action',{action:'optimization-parameters-reset'});
      await expect(density.locator('input')).toHaveValue('');
      await expect(page.locator('[data-eda-opt-restart]')).toHaveCount(0);
      put(stateFile,state);
      await native('workbench-action',{action:'refresh'});
      const frozenBadge=parameters.locator('.eda-card-head .eda-pill-good');
      await expect(frozenBadge).toHaveText(locale==='zh'?'已冻结':'Frozen');
      await expect(density.locator('input')).toHaveCount(0);
      await expect(parameters).not.toContainText(/当前尝试正在执行|The attempt is still active/);
      await native('workbench-action',{action:'focus-section',section:'optimization-parameters'});
      await expect(frozenBadge).toBeInViewport();
      await capture('parameters-frozen-'+locale);
      put(stateFile,finishedState);
      await native('workbench-action',{action:'refresh'});
      await expect(frozenBadge).toHaveCount(0);
      await expect(density.locator('input')).toBeEditable();
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'flow'});
      const timeline=page.locator('[data-eda-execution-timeline]');
      const scale=timeline.locator('.eda-execution-chart-scroll');
      await expect(scale).toHaveAttribute('data-execution-scale','shared');
      await expect(timeline.locator('[data-eda-execution-lane="route"] th')).toHaveText(locale==='zh'?'布线':'Routing');
      await expect(timeline.locator('[data-eda-execution-attempt="2"] .eda-execution-attempt-title')).toContainText('WNS');
      await expect(timeline.getByRole('checkbox')).toHaveCount(0);
      const shared=await timeline.locator('[data-eda-execution-attempt="1"] .eda-execution-axis, [data-eda-execution-attempt="2"] .eda-execution-axis')
        .evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().width));
      expect(Math.abs(shared[0]-shared[1])).toBeGreaterThan(1);
      await native('workbench-action',{action:'focus-section',section:'execution-timeline'});
      await expect(scale.locator('thead')).toBeInViewport();
      await capture('shared-time-'+locale);
    }
  },{execution:true});
});

test('Flow details use one time scale, pill actions and a single decision divider', async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,data,sessionId,runId,sessionDir})=>{
    const reply=path.join(sessionDir,'runs',runId,'responses/req-5.json');
    const eventId='req-5/0';
    const response=JSON.parse(fs.readFileSync(reply,'utf8'));
    response.result.evidence=[{path:'attempt-01/route-probe.log'}];
    fs.writeFileSync(reply,JSON.stringify(response));
    for(const [locale,width,zoomFactor,colorScheme] of [['zh',1440,.9,'light'],['en',1000,1.25,'dark']]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await native('set-window',{width,height:920,zoomFactor});
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'flow'});
      await native('workbench-action',{action:'refresh'});
      await native('workbench-action',{action:'focus-section',section:'execution-timeline'});
      const timeline=page.locator('[data-eda-execution-timeline]');
      const flow=page.locator('#eda-page-flow');
      await expect(flow.locator('.eda-status-banner')).toHaveCount(0);
      await expect(flow.locator('[data-eda-flow] > [data-eda-execution-timeline]:first-child')).toBeInViewport();
      const startTime=timeline.locator('header time.eda-meta-pill');
      await expect(startTime).toHaveText(locale==='zh'?/^开始于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/:/^Started \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
      expect(await startTime.evaluate(node=>getComputedStyle(node).borderRadius)).toBe('999px');
      await expect(flow.locator('[data-eda-flow-next=stop]')).toBeVisible();
      const scale=await native('workbench-action',{action:'set-view-options',options:{executionUniformScale:false}});
      expect(scale.viewOptions.executionUniformScale).toBe(true);
      await expect(timeline.getByRole('checkbox')).toHaveCount(0);
      await expect(timeline.locator('[data-execution-scale="shared"]')).toBeVisible();
      const labels=timeline.locator('.eda-execution-lane .eda-execution-lane-label');
      await expect(labels).toHaveText(locale==='zh'
        ? ['运行操作','逻辑综合','平面规划','布局','时钟树综合','布线','寄生提取后静态时序分析','签核']
        : ['Run activity','Logic synthesis','Floorplan','Placement','Clock tree synthesis','Routing','Post-extraction static timing analysis','Signoff']);
      expect(await labels.evaluateAll(nodes=>nodes.every(node=>node.scrollWidth<=node.clientWidth+1))).toBe(true);
      // Inspect the probe and its subsequent review as separate events.
      await timeline.locator('button[data-eda-execution-event][data-mark=probe]').hover();
      await expect(timeline.locator('.eda-execution-legend [aria-current=true]')).toHaveAttribute('data-mark','probe');
      await expect(timeline.locator('.eda-execution-inspection-head > strong')).toHaveText(locale==='zh'?'运行布线探针':'Run route probe');
      await timeline.locator(`button[data-eda-execution-event="${eventId}"]`).hover();
      const inspection=timeline.locator(`[data-eda-execution-inspection="${eventId}"]`);
      await expect(timeline.locator('.eda-execution-legend [aria-current=true]')).toHaveAttribute('data-mark','decision');
      await expect(inspection.locator('[data-eda-badge-state="pass"].is-pill')).toHaveText(locale==='zh'?'通过':'Pass');
      const buttons=inspection.locator('.eda-execution-call-actions button');
      await expect(buttons).toHaveText(locale==='zh'?['打开报告','定位工具调用']:['Open report','Locate tool call']);
      expect(await buttons.evaluateAll(items=>items.map(item=>getComputedStyle(item).borderRadius))).toEqual(['999px','999px']);
      const decision=page.locator('[data-eda-stage-decision]');
      const borders=await decision.evaluate(card=>({header:getComputedStyle(card.querySelector('header')).borderBottomWidth,
        timeline:getComputedStyle(card.previousElementSibling.querySelector('header')).borderBottomWidth,
        source:getComputedStyle(card.querySelector('.eda-flow-decision-source')).borderTopWidth}));
      expect(parseFloat(borders.header)).toBeGreaterThan(0);
      expect(borders.header).toBe(borders.timeline);
      expect(borders.source).toBe('0px');
      const shot=await native('capture');
      fs.writeFileSync(path.join(data,`flow-pills-${locale}.png`),Buffer.from(shot.data,'base64'));
      expect(await native('workbench-action',{action:'flow-next'})).toMatchObject({confirmationRequired:true,submitted:false});
      await expect(flow.locator('[data-eda-flow] > [role=alert]')).toBeVisible();
      await native('workbench-action',{action:'flow-cancel-stop'});
    }
    const evidence=await native('workbench-action',{action:'execution-event-open',eventId,destination:'evidence'});
    expect(evidence.event.evidencePath).toBe('attempt-01/route-probe.log');
    await expect.poll(async()=> (await native('view-state')).workbench.report?.status).toBe('ok');
    await native('workbench-action',{action:'report-close'});
    await native('workbench-action',{action:'execution-event-open',eventId,destination:'call'});
    await expect.poll(async()=> (await native('view-state')).view).toBe('trajectory');
  },{execution:true});
});

test('Runtime environment check runs on the Host and exports the repair evidence', async()=>{
  test.setTimeout(180000);
  await withConversationFixture(async ({app,page,native,data,sessionId,secondId,sessionDir})=>{
    expect((await native('workbench-health')).ok).toBe(true);
    const card=page.locator('[data-eda-environment-check]');
    const capture=async name=>{const shot=await native('capture');fs.writeFileSync(path.join(data,name+'.png'),Buffer.from(shot.data,'base64'));};
    await native('set-locale',{locale:'zh'});
    await native('set-appearance',{theme:'glacier',colorScheme:'light'});
    await native('set-window',{width:1440,height:920,zoomFactor:1});
    await native('navigate',{panel:'workbench',sessionId,tab:'history'});
    await native('workbench-action',{action:'focus-section',section:'environment'});
    await expect(card.getByRole('button',{name:'运行自检',exact:true})).toBeVisible();
    expect((await native('environment-check',{action:'read',sessionId})).report).toBeNull();
    const {report}=await native('workbench-action',{action:'environment-run'});
    expect(report.kind).toBe('chipgo-environment-check');
    expect(report.checks.map(row=>row.id)).toEqual(['workspace-files','docker-engine','docker-image','tool-chain','pdk-rules']);
    await expect(card).toHaveAttribute('data-eda-environment-check',report.status);
    await expect(card.getByRole('button',{name:'导出报告'})).toBeEnabled();
    await expect.poll(async()=>{
      const [manuals,environment]=await Promise.all([
        page.locator('[data-eda-manual-library] > .eda-card').boundingBox(),card.boundingBox(),
      ]);
      return manuals&&environment&&Math.abs(manuals.y+manuals.height-environment.y-environment.height)<=1;
    }).toBe(true);
    await capture('environment-check-zh');
    const exported=await native('environment-check',{action:'export',sessionId});
    expect(exported.name).toMatch(/^ChipGO-environment-\d{4}-\d{2}-\d{2}\.json$/);
    expect(JSON.parse(exported.content)).toEqual(report);
    const savedPath=path.join(data,'saved-environment-check.json');
    await app.evaluate(({dialog},filePath)=>{
      dialog.showSaveDialog=async()=>({canceled:false,filePath});
    },savedPath);
    const saved=await native('workbench-action',{action:'environment-export'});
    expect(saved.path).toBe(savedPath);
    expect(fs.readFileSync(savedPath,'utf8')).toBe(exported.content);
    expect((await native('environment-check',{action:'read',sessionId:secondId})).report).toBeNull();
    const {environmentReport}=await import('../../plugins/dsh/agent/src/environment-report.mjs');
    const healthyChecks=report.checks.map(row=>({...row,status:'pass',detail:'Synthetic check passed',remediation:undefined}));
    const publishChecks=async checks=>{
      const fixture=environmentReport({at:new Date().toISOString(),checks},{...report.runtime,flow:{id:report.runtime.flowProfile}});
      fs.writeFileSync(path.join(sessionDir,'environment-check.json'),JSON.stringify(fixture));
      await native('navigate',{panel:'workbench',sessionId:secondId,tab:'history'});
      await expect(card).toHaveAttribute('data-eda-environment-check','empty');
      await native('navigate',{panel:'workbench',sessionId,tab:'history'});
      await native('workbench-action',{action:'focus-section',section:'environment'});
      await expect(card).toHaveAttribute('data-eda-environment-check',fixture.status);
      return fixture;
    };
    await publishChecks(healthyChecks);
    for(const [locale,width,zoomFactor,colorScheme] of [['zh',1440,1,'light'],['en',1000,1.25,'dark']]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await native('set-window',{width,height:920,zoomFactor});
      await expect(card).toContainText(locale==='zh'?'环境就绪':'Environment ready');
      await expect(card.locator('[data-eda-environment-action=repair]')).toHaveCount(0);
      await expect(card.getByRole('button',{name:locale==='zh'?'导出报告':'Export report',exact:true})).toBeEnabled();
      await expect(native('workbench-action',{action:'environment-repair'})).rejects.toThrow(
        locale==='zh'?'自检没有发现需要修复的问题':'The environment check found nothing to repair');
      await native('workbench-action',{action:'focus-section',section:'environment'});
      await expect(card.getByRole('heading',{name:locale==='zh'?'运行环境自检':'Runtime environment check'})).toBeInViewport();
      const table=card.locator('.eda-environment-table');
      expect(await table.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await capture(`environment-check-ready-${locale}`);
    }
    const blocked=await publishChecks(healthyChecks.map((row,index)=>index===0
      ? {...row,status:'fail',detail:'Synthetic engine files check failed'} : row));
    await native('set-locale',{locale:'zh'});
    await expect(card.getByRole('button',{name:'交给 ChipGO 修复',exact:true})).toBeEnabled();
    await capture('environment-check-repair-zh');
    await native('set-locale',{locale:'en'});
    await expect(card.getByRole('button',{name:'Repair with ChipGO'})).toBeEnabled();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await capture('environment-check-en');
    const prepared=await native('workbench-action',{action:'environment-repair'});
    expect(prepared).toMatchObject({prepared:true,submitted:false,checkedAt:blocked.checkedAt});
    await expect.poll(async()=> (await native('view-state')).view).toBe('chat');
    await expect(page.locator('[contenteditable=true][role=textbox]').filter({visible:true}).first()).toContainText(blocked.checkedAt);
    expect((await native('view-state')).sessionId).not.toBe(sessionId);
  },{execution:true,secondSession:true});
});

test('Configuration keeps environment checks and run details without a project history card', async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,data,sessionId,runId})=>{
    for(const [locale,width,zoomFactor,colorScheme] of [['zh',1440,1,'light'],['en',1000,1.25,'dark']]){
      const title=locale==='zh'?'配置':'Configuration';
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await native('set-window',{width,height:920,zoomFactor});
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'history'});
      await native('workbench-action',{action:'focus-section',section:'top'});
      const configuration=page.locator('#eda-page-history');
      const tab=page.getByRole('tab',{name:title,exact:true});
      await expect(tab).toHaveAttribute('aria-selected','true');
      await expect(tab.locator('svg circle')).toHaveCount(2);
      expect(await tab.evaluate(button=>{
        const bounds=button.getBoundingClientRect(), rail=button.parentElement.getBoundingClientRect();
        return bounds.left>=rail.left-1 && bounds.right<=rail.right+1;
      })).toBe(true);
      await expect(configuration.getByRole('heading',{level:1,name:title,exact:true})).toBeVisible();
      await expect(configuration.locator('[data-eda-workbench-runs]')).toHaveCount(0);
      const manuals=configuration.locator('[data-eda-manual-library] > .eda-card');
      const environment=configuration.locator('[data-eda-environment-check]');
      const runCheck=environment.getByRole('button',{name:locale==='zh'?'运行自检':'Run check',exact:true});
      const addManual=manuals.getByRole('button',{name:locale==='zh'?'添加手册':'Add manual',exact:true});
      await expect(runCheck).toBeVisible();
      await expect.poll(async()=>{
        const [left,right]=await Promise.all([environment.boundingBox(),manuals.boundingBox()]);
        if(!left || !right)return false;
        return locale==='zh'
          ? Math.abs(left.y-right.y)<=1&&Math.abs(left.height-right.height)<=1&&left.x+left.width<right.x&&Math.abs(left.width-right.width)<=1
          : Math.abs(left.x-right.x)<=1&&left.y+left.height<right.y&&Math.abs(left.width-right.width)<=1;
      }).toBe(true);
      await expect(addManual).toBeVisible();
      // Compare both computed materials in one frame after changing theme.
      const buttons=runCheck.or(addManual);
      await expect.poll(()=>buttons.evaluateAll(nodes=>nodes.length===2 &&
        nodes.every(node=>!node.getAnimations().some(animation=>animation.transitionProperty)))).toBe(true);
      const [first,second]=await buttons.evaluateAll(nodes=>nodes.map(node=>{
        const css=getComputedStyle(node);
        return [css.backgroundColor,css.backgroundImage,css.color];
      }));
      expect(first).toEqual(second);
      await expect(configuration.locator('[data-eda-engineering]')).toBeVisible();
      await expect(configuration.locator('[data-eda-run-sources]')).toContainText(runId);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      if(locale==='en'){
        await native('workbench-action',{action:'focus-section',section:'environment'});
        await expect(runCheck).toBeInViewport();
      }
      const shot=await native('capture');
      fs.writeFileSync(path.join(data,`configuration-${locale}.png`),Buffer.from(shot.data,'base64'));
    }
    await expect(native('workbench-action',{action:'history-open',runId})).rejects.toThrow('Project run history controls have been removed');
    await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
    expect((await native('view-state')).workbench.runId).toBe(runId);
  },{execution:true});
});

test('The specification and task launcher share persisted project context', async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,data,sessionId,secondId,runId,sessionDir,project})=>{
    const other=path.join(path.dirname(sessionDir),secondId);
    const otherId='run-'+crypto.randomUUID();
    const current=JSON.parse(fs.readFileSync(path.join(sessionDir,'runs',runId,'run.json'),'utf8'));
    const write=(filename,value)=>{fs.mkdirSync(path.dirname(filename),{recursive:true});fs.writeFileSync(filename,JSON.stringify(value));};
    const moment='2025-02-09T03:00:00.000Z';
    write(path.join(other,'session.json'),{sessionId:secondId,cwd:project,currentRunId:otherId,createdAt:moment});
    write(path.join(other,'runs',otherId,'run.json'),{runId:otherId,sessionId:secondId,tag:current.tag,createdAt:moment,begin:{benchmark:'Second run'}});
    write(path.join(other,'runs',otherId,'state.json'),{status:'closed',updatedAt:moment,engineState:{attempt:2}});
    try {
      fs.mkdirSync(path.join(project,'rtl'),{recursive:true});
      fs.writeFileSync(path.join(project,'rtl/core.sv'),'module core; endmodule');
      fs.writeFileSync(path.join(project,'rtl/sources.f'),'core.sv\n');
      fs.writeFileSync(path.join(project,'timing.sdc'),'create_clock -name sysclk -period 16 [get_ports sysclk]\n');
      write(path.join(project,'eda-spec.json'),{top:'core',clock:'sysclk',pdk:'nangate45',periodNs:16,targets:{maxAreaUm2:350,coreUtilization:56},
        functionalSpec:'Count until reset.',sources:['rtl/**/*.sv'],acceptance:'functional-and-physical',execution:{max_attempts:4,confirm_physical_reruns:true,cost_budget:{limits:{wallSeconds:900}}}});
      for(const [locale,width,zoomFactor] of [['zh',1440,1],['en',1000,1.25]]){
        const capture=async name=>{const shot=await native('capture');fs.writeFileSync(path.join(data,`${name}-${locale}.png`),Buffer.from(shot.data,'base64'));};
        await native('set-locale',{locale});
        await native('set-window',{width,height:920,zoomFactor});
        await native('navigate',{panel:'workbench',sessionId,runId,tab:'spec'});
        await expect(page.locator('.eda-spec-form [data-eda-spec-field=top]')).toHaveValue('core');
        await expect(page.locator('[data-eda-spec-action=save-task]')).toHaveClass(/eda-btn-primary/);
        await expect(page.locator('[data-eda-spec-action=save]')).not.toHaveClass(/eda-btn-primary/);
        const found=await native('workbench-action',{action:'spec-sources',sources:['rtl/**/*.sv','rtl/sources.f']});
        expect(found.files).toEqual(['rtl/core.sv']);
        await expect(page.locator('[data-eda-source-validation]')).toContainText(locale==='zh'?'已找到 1 个文件':'Found 1');
        await native('workbench-action',{action:'spec-sources',sources:['missing.v']});
        await expect(page.locator('[data-eda-source-validation]')).toContainText(locale==='zh'?'文件不存在':'File not found');
        await native('workbench-action',{action:'spec-sources',sources:['rtl/sources.f']});
        await expect(page.locator('[data-eda-source-validation]')).toContainText(locale==='zh'?'已找到 1 个文件':'Found 1');
        const studio=page.locator('[data-eda-spec-studio]');
        const form=studio.locator('.eda-spec-form');
        const aside=studio.locator('.eda-spec-aside');
        const constraints=studio.locator('[data-eda-constraint-view]');
        await expect(constraints).toBeVisible();
        await expect(constraints).not.toContainText(locale==='zh'?'端点':'Endpoint');
        await expect(studio.locator(':scope > .eda-spec-form')).toHaveCount(1);
        await expect(aside.locator(':scope > .eda-card')).toHaveCount(2);
        await expect(studio.getByRole('heading',{name:locale==='zh'?'规格文件':'Spec file',exact:true})).toHaveCount(0);
        const [left,right]=await Promise.all([form.boundingBox(),aside.boundingBox()]);
        expect(Math.abs(left.width-right.width)).toBeLessThanOrEqual(1);
        if(width===1440){
          expect(Math.abs(left.y-right.y)).toBeLessThanOrEqual(1);
          expect(right.x).toBeGreaterThan(left.x+left.width);
          expect(Math.abs(left.y+left.height-right.y-right.height)).toBeLessThanOrEqual(1);
        } else {
          expect(Math.abs(left.x-right.x)).toBeLessThanOrEqual(1);
          expect(right.y).toBeGreaterThan(left.y+left.height);
        }
        await capture('spec-editing');
        if(width!==1440){
          await native('workbench-action',{action:'focus-section',section:'constraints'});
          await expect(constraints).toBeInViewport();
          await capture('spec-constraints');
        }
        await native('workbench-action',{action:'task-open',mode:'spec'});
        const launch=page.locator('dialog.eda-task-dialog');
        for(const [field,value] of [['top','core'],['clock','sysclk'],['pdk','nangate45'],['periodNs','16'],['utilization','56'],['maxAttempts','4'],['maxMinutes','15'],['acceptance','functional-and-physical']])
          await expect(launch.locator(`[data-eda-launch-field=${field}]`)).toHaveValue(value);
        await expect(launch.locator('[data-eda-launch-field=confirmRerun]')).toBeChecked();
        await expect(launch.locator('#eda-mission-details')).toHaveValue('Count until reset.');
        await capture('task-prefill');
        await native('workbench-action',{action:'task-close'});
        await native('navigate',{panel:'chat',sessionId});
        await expect(page.locator('[data-composer-placeholder]').filter({visible:true})).toHaveText(locale==='zh'?
          '发消息或创建任务，/ 调用指令，@ 文件或对话':'Message or run a task, / commands, @ files or sessions');
      }
      await native('navigate',{panel:'workbench',sessionId:secondId,runId:otherId,tab:'overview'});
      expect((await native('view-state')).workbench.runId).toBe(otherId);
      write(path.join(sessionDir,'task','task.json'),{version:2,sourceFolder:project,requirementsStatus:'confirmed',
        requirements:{top:'core',clock:'sysclk',period:16,definition:{functionalSpec:'Frozen behavior.',pdk:'nangate45'}}});
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'spec'});
      await native('workbench-action',{action:'refresh'});
      const frozen=page.locator('[data-eda-confirmed-spec]');
      await expect(frozen.locator('[data-eda-spec-field=functionalSpec]')).toHaveValue('Frozen behavior.');
      await expect(frozen.locator('[data-eda-spec-field=functionalSpec]')).toHaveAttribute('readonly','');
      await expect(frozen.locator('[data-eda-spec-action=save-task]')).toHaveCount(0);
      for(const [locale,width,zoomFactor,colorScheme] of [['zh',1440,1,'light'],['en',1000,1.25,'dark']]){
        await native('set-locale',{locale});
        await native('set-appearance',{theme:'glacier',colorScheme});
        await native('set-window',{width,height:920,zoomFactor});
        await native('workbench-action',{action:'focus-section',section:'design-requirements'});
        const headers=page.locator('[data-eda-spec-studio] .eda-card > .eda-card-head');
        await expect(headers).toHaveCount(3);
        const offsets=await headers.evaluateAll(nodes=>nodes.map(head=>head.getBoundingClientRect().bottom-head.parentElement.getBoundingClientRect().top));
        expect(Math.max(...offsets)-Math.min(...offsets)).toBeLessThanOrEqual(1);
        const screenshot=await native('capture');
        fs.writeFileSync(path.join(data,`spec-frozen-${locale}.png`),Buffer.from(screenshot.data,'base64'));
      }
    } finally {
      const scope=path.relative(path.dirname(sessionDir),path.resolve(other));
      if(scope && !scope.startsWith('..') && !path.isAbsolute(scope))fs.rmSync(other,{recursive:true,force:true});
    }
  },{execution:true,secondSession:true});
});

test('Workbench SDC stays mounted and optimization reasons open outside the ledger', async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,data,sessionId,runId,engineDir})=>{
    const attempt=path.join(engineDir,'attempt-02');
    const source='create_clock -name clk -period 20 [get_ports clk]\n'+'# Scrollable SDC fixture\n'.repeat(120);
    const reason='Adjust routing based on the measured post-route capacitance. '.repeat(32)+'Complete change reason.';
    fs.writeFileSync(path.join(attempt,'design.sdc'),source);
    fs.writeFileSync(path.join(attempt,'verdict.json'),JSON.stringify({artifacts:{sdc:{path:'design.sdc',
      bytes:Buffer.byteLength(source),sha256:crypto.createHash('sha256').update(source).digest('hex')}}}));
    fs.writeFileSync(path.join(attempt,'attempt-change.json'),JSON.stringify({reason,diff:{GRT_DESIGN_REPAIR_MAX_CAP_PCT:5},
      evidence_refs:[{path:'attempt-02/route-execution.json'}]}));
    fs.writeFileSync(path.join(attempt,'checkpoint-reuse.json'),JSON.stringify({source_attempt:1,stage:'cts',completed:4}));
    const capture=async name=>{
      const shot=await native('capture');
      fs.writeFileSync(path.join(data,name+'.png'),Buffer.from(shot.data,'base64'));
    };
    for(const [locale,width,zoomFactor] of [['en',1440,1],['zh',1000,1.25]]){
      await native('set-locale',{locale});
      await native('set-window',{width,height:860,zoomFactor});
      await native('set-appearance',{theme:'glacier',colorScheme:locale==='zh'?'dark':'light'});
      const palette=()=>page.locator('body').evaluate(body=>{
        const css=getComputedStyle(body);
        return {fill:css.getPropertyValue('--cm-action-fill'),background:css.backgroundImage};
      });
      const originalPalette=await palette();
      await native('set-appearance',{theme:'jade'});
      expect((await palette()).background).not.toBe(originalPalette.background);
      expect((await palette()).fill).not.toBe(originalPalette.fill);
      await native('settings-open');
      const appearance=page.locator('[data-eda-appearance-settings]');
      await expect(appearance.locator('[data-eda-theme]')).toHaveCount(2);
      await expect(appearance.locator('[data-eda-accent]')).toHaveCount(4);
      await capture(`audit-appearance-${locale}`);
      await native('dismiss-dialog');
      for(const [tab,zh,en] of [
        ['overview','总览','Overview'], ['flow','流程','Flow'],
        ['issues','违例','Violations'], ['ppa','优化','Optimization'],
        ['history','配置','Configuration'], ['spec','规格','Spec'],
      ]){
        await native('navigate',{panel:'workbench',sessionId,runId,tab});
        const heading=page.locator(`#eda-page-${tab} .eda-page-head`);
        await expect(heading.getByRole('heading',{level:1,name:locale==='zh'?zh:en,exact:true})).toBeVisible();
        await expect(heading.locator('button, a, [role=button]')).toHaveCount(0);
        const compact=await page.locator('.eda-wb-page-select').isVisible();
        if(compact) {
          await expect(page.locator('.eda-wb-page-select')).toContainText(locale==='zh'?zh:en);
          await expect(page.locator('.eda-workbench-tabs')).toBeHidden();
        } else await expect.poll(()=>page.locator('.eda-workbench-tabs').evaluate(tabs=>{
          const lens=tabs.querySelector('.cm-selection-lens');
          if(!lens)return Infinity;
          const selected=tabs.querySelector('[aria-selected=true]').getBoundingClientRect();
          const box=lens.getBoundingClientRect();
          return Math.max(...['left','top','width','height'].map(key=>Math.abs(box[key]-selected[key])));
        })).toBeLessThanOrEqual(1);
        if(tab==='issues'){
          const issue=page.locator('#eda-page-issues [data-eda-issue]').first();
          await expect(issue.locator('.eda-issue-title')).toHaveCSS('font-size','14px');
          await expect(issue.locator('.eda-issue-detail')).toHaveCSS('font-size','13px');
          await expect(issue.locator('.eda-pill').first()).toHaveCSS('font-size','12px');
          await expect(page.locator('#eda-page-issues [data-eda-evidence-empty]')).toHaveCount(2);
          await expect(page.locator('#eda-page-issues .eda-card').first()).not.toContainText(runId);
          if(locale==='zh')await expect(page.locator('#eda-page-issues .eda-btn-primary')).toHaveCSS('background-color','rgb(18, 106, 96)');
          await capture(`audit-issues-${locale}`);
        }
        if(tab==='ppa'){
          const ledger=page.locator('.eda-opt-ledger');
          await expect(ledger.locator('tbody .is-num').first()).toHaveCSS('text-align',/^(right|end)$/);
          await expect(ledger.locator('tbody .is-num').first()).toHaveCSS('font-variant-numeric','tabular-nums');
          await expect(ledger.locator('thead th').nth(1)).toHaveCSS('text-align',/^(left|start)$/);
        }
        if(tab==='overview'){
          const newTask=page.locator('[data-eda-workbench-action=new-task]');
          await expect(newTask).toHaveCSS('background-image','none');
          await expect(newTask).toHaveCSS('background-color','rgb(18, 106, 96)');
          await expect(page.locator('.hHd-Xa_panelList > .hHd-Xa_moreAnchor')).toBeHidden();
          await expect(page.locator('.hHd-Xa_settingsArea button[aria-haspopup=dialog]')).toBeVisible();
        }
        if(tab==='overview')await capture(`workbench-page-heading-${locale}`);
      }
      const tabs=await page.locator('.eda-workbench').evaluate(node=>['.eda-surface-tabs','.eda-workbench-tabs'].map(selector=>{
        const strip=node.querySelector(selector);
        const {height,width}=strip.getBoundingClientRect();
        return {height,width,button:strip.querySelector('button').getBoundingClientRect().height};
      }));
      if(tabs[1].width){
        expect(Math.abs(tabs[0].height-tabs[1].height)).toBeLessThanOrEqual(1);
        expect(Math.abs(tabs[0].button-tabs[1].button)).toBeLessThanOrEqual(1);
        expect(tabs[0].width).toBeLessThan(tabs[1].width);
      } else await expect(page.locator('.eda-wb-page-select')).toBeVisible();
      const toolbar=page.locator('[data-eda-workbench-scope]');
      await expect(toolbar.locator('[data-eda-project-context], [data-eda-detail-open="run-context"]')).toHaveCount(0);
      await expect(native('workbench-action',{action:'detail-open',detail:'run-context'})).rejects.toThrow(/not available/);
      await expect(toolbar.getByRole('button',{name:locale==='zh'?'运行':'Run',exact:true})).toBeVisible();
      const runLayout=await toolbar.evaluate(node=>{
        const tabs=node.querySelector('[role=tablist]');
        const [navigation,picker]=[...node.children].filter(item=>item.getClientRects().length);
        const track=navigation.getBoundingClientRect(), dropdown=picker.getBoundingClientRect();
        return {lastTab:[...tabs.querySelectorAll('[role=tab]')].at(-1)?.dataset.edaTab, afterTabs:picker.dataset.edaSelect,
          minimumGap:parseFloat(getComputedStyle(node).columnGap),
          gap:dropdown.left-track.right, centerOffset:Math.abs((track.top+track.bottom-dropdown.top-dropdown.bottom)/2),
          fits:dropdown.right<=node.getBoundingClientRect().right};
      });
      expect(runLayout).toMatchObject({lastTab:'history',afterTabs:'run',fits:true});
      // The run selector is right-aligned and takes the remaining margin on wide screens.
      expect(runLayout.gap).toBeGreaterThanOrEqual(runLayout.minimumGap-1);
      expect(runLayout.centerOffset).toBeLessThanOrEqual(1);
      const selection=await native('workbench-action',{action:'select-open',control:'run'});
      expect(selection.value).toBe(runId);
      await expect(toolbar.getByRole('listbox')).toBeInViewport();
      await capture(`workbench-run-picker-${locale}`);
      await native('workbench-action',{action:'select-close'});
      const sdc=page.locator('[data-eda-constraint-view]');
      const listing=sdc.locator('.eda-sdc-lines');
      await expect(listing).toContainText('create_clock');
      const insets=await listing.evaluate(node=>{
        const {left}=node.getBoundingClientRect();
        const style=getComputedStyle(node);
        return {left:style.paddingLeft,right:style.paddingRight,
          code:node.querySelector('code').getBoundingClientRect().left-left};
      });
      expect(insets.left).toBe('8px');
      expect(insets.right).toBe(insets.left);
      expect(insets.code).toBeLessThan(46);
      const vertical=await sdc.evaluate(card=>{
        const frame=card.getBoundingClientRect();
        const preview=card.querySelector('.eda-sdc-lines');
        const bounds=preview.getBoundingClientRect();
        const form=card.closest('[data-eda-spec-studio]').querySelector('.eda-spec-form').getBoundingClientRect();
        const inputs=card.parentElement.querySelector('.eda-spec-inputs-card').getBoundingClientRect();
        const style=getComputedStyle(card);
        return {gap:frame.bottom-bounds.bottom,bottomInset:parseFloat(style.paddingBottom)+parseFloat(style.borderBottomWidth),
          rowDifference:Math.abs(frame.bottom-form.bottom),height:bounds.height,cardHeight:frame.height,inputsHeight:inputs.height,
          scrollable:preview.scrollHeight>preview.clientHeight};
      });
      expect(vertical.gap).toBeCloseTo(vertical.bottomInset,0);
      expect(vertical.scrollable).toBe(true);
      expect(vertical.height).toBeGreaterThan(0);
      expect(vertical.cardHeight).toBeCloseTo(vertical.inputsHeight,0);
      if(width===1440){
        expect(vertical.rowDifference).toBeLessThanOrEqual(1);
        expect(vertical.cardHeight).toBeGreaterThanOrEqual(300);
      } else expect(vertical.height).toBeLessThanOrEqual(360);
      await native('workbench-action',{action:'focus-section',section:'constraints'});
      const scroll=await native('workbench-action',{action:'scroll-section',section:'constraints',top:450});
      expect(scroll.top).toBeGreaterThan(0);
      await sdc.evaluate(node=>{
        const listing=node.querySelector('.eda-sdc-lines');
        const trace={removed:false};
        trace.observer=new MutationObserver(records=>{
          trace.removed ||= records.some(record=>[...record.removedNodes].some(removed=>removed===listing || removed.contains(listing)));
        });
        trace.observer.observe(node,{childList:true,subtree:true});
        node.sdcRefreshTrace=trace;
      });
      await native('workbench-action',{action:'refresh'});
      await native('workbench-action',{action:'refresh'});
      const beforeAfter=await sdc.evaluate(node=>{
        node.sdcRefreshTrace.observer.disconnect();
        return {removed:node.sdcRefreshTrace.removed,top:node.querySelector('.eda-sdc-lines')?.scrollTop};
      });
      expect(beforeAfter).toEqual({removed:false,top:scroll.top});
      if(width===1440){
        await native('set-window',{width,height:1400,zoomFactor});
        await native('workbench-action',{action:'focus-section',section:'constraints'});
      }
      await capture(`spec-sdc-${locale}`);
      if(width===1440)await native('set-window',{width,height:860,zoomFactor});

      await native('navigate',{panel:'workbench',sessionId,runId,tab:'ppa'});
      const ledger=page.locator('[data-eda-run-comparison]');
      const row=ledger.locator('[data-eda-opt-attempt="2"]');
      const controller=await native('workbench-action',{action:'optimization-expand',runId,attempt:2,expanded:true});
      expect(controller.attempt).toBe(2);
      await expect(row.locator('.eda-opt-expand')).toHaveAttribute('aria-expanded','true');
      await expect(ledger.locator('[data-eda-opt-attempt-details]').getByRole('button',{name:locale==='zh'?'查看原因':'View reason'})).toBeVisible();
      await expect(row).not.toContainText('Complete change reason.');
      const geometry=()=>row.evaluate(node=>[node.offsetWidth,node.offsetHeight,node.closest('table').offsetWidth]);
      const before=await geometry();
      expect(before[1]).toBeLessThan(112);
      await capture(`optimization-ledger-${locale}`);
      const id=(await native('view-state')).workbench.availableDetails.find(entry=>entry.id.startsWith('optimization-reason:')).id;
      await native('workbench-action',{action:'detail-open',detail:id});
      const detail=page.getByRole('dialog').locator('[data-eda-opt-reason]');
      await expect(detail).toHaveText(reason);
      expect(await geometry()).toEqual(before);
      await capture(`optimization-reason-${locale}`);
      await native('workbench-action',{action:'detail-close'});

      await native('navigate',{panel:'workbench',sessionId,runId,tab:'flow'});
      const swimlane=page.locator('[data-eda-execution-timeline]');
      const legendTag=swimlane.locator('.eda-execution-legend svg.eda-execution-tag-icon');
      await expect(legendTag.locator('..')).toHaveText(locale==='zh'?'检查点复用':'Checkpoint reuse');
      const checkpoint=swimlane.locator('button[data-mark="reuse"]');
      await expect(checkpoint.locator('svg.eda-execution-tag-icon circle')).toHaveCount(1);
      await expect(checkpoint).toHaveText('');
      expect(await checkpoint.evaluate(node=>node.offsetWidth)).toBe(22);
      const failure=swimlane.locator('button[data-mark="failure"][data-interval] > i');
      await expect(failure).toHaveCount(1);
      expect(await failure.evaluate(node=>{
        const style=getComputedStyle(node);
        return {clipPath:style.clipPath,usesSmallRadius:style.borderRadius===style.getPropertyValue('--eda-radius-sm').trim()};
      })).toEqual({clipPath:'none',usesSmallRadius:true});
      await capture(`checkpoint-reuse-${locale}`);
      const evidence=await native('workbench-action',{action:'execution-event-open',eventId:'attempt-02/checkpoint-reuse.json#cts'});
      expect(evidence.event.evidencePath).toBe('attempt-02/checkpoint-reuse.json');
      await native('workbench-action',{action:'report-close'});

      await native('conversation-action',{action:'view',view:'trajectory'});
      const bands=page.locator('[data-eda-trajectory-stage-bands]');
      await expect(bands).toBeVisible();
      expect(await bands.locator(':scope > span > span').evaluateAll(labels=>labels.every(label=>{
        const style=getComputedStyle(label);
        return style.textAlign==='center' && style.paddingLeft===style.paddingRight;
      }))).toBe(true);
      await capture(`trajectory-centered-${locale}`);
    }
  }, {execution:true,secondSession:true});
});

test('Unfilled progress arcs breathe in phase with the header in the workbench',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,api,data,sessionId,runId,sessionDir})=>{
    await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
    const overview=page.locator('#eda-page-overview');
    const stage=overview.locator('[data-eda-stage=route] [role=progressbar]');
    const arc=stage.locator('.eda-stage-progress-breath');
    const aligned=()=>overview.evaluate(panel=>{
      const header=panel.closest('[data-eda-workbench]').querySelector('.eda-current-progress');
      if(!header)return false;
      const breath=node=>node.getAnimations({subtree:true}).find(animation=>animation.animationName==='eda-progress-breathe');
      const clock=breath(header.querySelector('.eda-current-track'));
      const dot=breath(header.querySelector('.eda-current-pulse'));
      const rings=[...panel.querySelectorAll('.eda-stage-progress-breath')];
      return clock?.currentTime != null && rings.length === 2 && [dot,...rings.map(breath)]
        .every(animation=>animation?.currentTime != null && Math.abs(animation.currentTime-clock.currentTime)<1);
    });
    for(const [locale,colorScheme,width] of [['zh','light',1440],['en','dark',1000]]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await native('set-window',{width,height:900,zoomFactor:1});
      await expect(arc).toHaveCSS('animation-duration','1.8s');
      // Three of four tool steps plus the final phase receipt.
      const percent=60;
      await expect(stage).toHaveAttribute('aria-valuenow',String(percent));
      await expect(arc).toHaveAttribute('stroke-dasharray',`${100-percent} 100`);
      await expect(arc).toHaveAttribute('stroke-dashoffset',String(-percent));
      await expect(stage.locator('.eda-stage-progress-fill')).toHaveCSS('animation-name','none');
      await expect.poll(aligned).toBe(true);
      const opacity=()=>arc.evaluate(node=>Number(getComputedStyle(node).opacity));
      if(locale==='zh'){
        await native('workbench-action',{action:'focus-section',section:'pipeline'});
        for(const [phase,threshold] of [['low', .03],['high', .50]]){
          await expect.poll(async()=>phase==='low' ? await opacity()<threshold : await opacity()>threshold,{intervals:[60]}).toBe(true);
          const shot=await api.native('capture');
          fs.writeFileSync(path.join(data,`progress-breathe-${phase}.png`),Buffer.from(shot.data,'base64'));
        }
      }
      await page.emulateMedia({reducedMotion:'reduce'});
      await expect(arc).toHaveCSS('animation-name','none');
      await expect(arc).toHaveCSS('opacity','0');
      await page.emulateMedia({reducedMotion:'no-preference'});
      await native('navigate',{panel:'workbench',tab:'flow'});
      await expect(overview).toBeHidden();
      await native('navigate',{panel:'workbench',tab:'overview'});
      await expect.poll(aligned).toBe(true);
    }
    const statePath=path.join(sessionDir,'runs',runId,'state.json');
    const state=JSON.parse(fs.readFileSync(statePath,'utf8'));
    fs.writeFileSync(statePath,JSON.stringify({...state,action:'verify',engineState:{...state.engineState,phase:'verify',physical_stage_index:6}}));
    await native('workbench-action',{action:'refresh'});
    await expect(overview.locator('[data-eda-acceptance] .eda-heading-progress .eda-stage-progress-breath')).toHaveCSS('animation-name','eda-progress-breathe');
    fs.writeFileSync(statePath,JSON.stringify({...state,status:'blocked'}));
    await native('workbench-action',{action:'refresh'});
    await expect(overview.locator('.eda-stage-progress-breath')).toHaveCount(0);
  },{execution:true});
});

test('EDA execution cards, progress, workbench swimlanes and phase bands share the observed run',async()=>{
  test.setTimeout(190000);
  await withConversationFixture(async ({page,native,api,data,sessionId,secondId,runId,observed}) => {
    const query=id=>`/v1/ui/execution-timeline?sessionId=${encodeURIComponent(id)}&runId=${encodeURIComponent(runId)}`;
    const model=await api.request(query(sessionId));
    expect(model.events).toHaveLength(7);
    expect(model.events.map(row=>row.startedAt)).toEqual([...model.events].map(row=>row.startedAt).sort((a,b)=>a-b));
    expect(model.latestDecision).toMatchObject({action:'restart',reason:'Routing probe reduced congestion to 6%'});
    await expect(api.request(query(secondId))).rejects.toThrow(/RUN_NOT_FOUND/);
    const expectLiveMarker=async locator=>{
      await expect(locator).toBeVisible();
      expect(await locator.evaluate(node=>({
        image:getComputedStyle(node).backgroundImage,
        marker:getComputedStyle(node,'::after').content,
      }))).toEqual({image:'none',marker:'""'});
    };
    const composer=page.locator('[data-composer-seat] .uV2eYG_card');
    const expectRail=async(locator,label,expected)=>{
      await expect(locator,label).toBeAttached();
      const target=await locator.boundingBox();
      expect(target,label).not.toBeNull();
      expect(Math.abs(target.x-expected.x),label+' left edge').toBeLessThanOrEqual(1);
      expect(Math.abs(target.x+target.width-expected.x-expected.width),label+' right edge').toBeLessThanOrEqual(1);
    };
    for(const [locale,theme,colorScheme,width,zoomFactor] of [['en','glacier','light',1440,1],['zh','jade','dark',1000,1.25]]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme,colorScheme});
      await native('set-window',{width,height:860,zoomFactor});
      if((await native('view-state')).sessionId!==sessionId)await native('navigate',{panel:'chat',sessionId});
      await native('conversation-action',{action:'view',view:'chat'});
      const progress=page.locator('[data-eda-current-progress]');
      const expectHeaderProgress=async view=>{
        const header=page.locator(view==='workbench'?'.eda-wb-header':'.wSkVaW_header').filter({visible:true});
        const active=header.locator(`[data-eda-surface-tab="${view}"][aria-selected="true"]`);
        const strip=header.locator('[data-eda-current-progress]');
        await expect(active).toBeVisible();
        await expect(active).toHaveCSS('color',colorScheme==='dark'?'rgb(238, 243, 247)':'rgb(12, 13, 16)');
        const accent=await active.evaluate(node=>{
          const sample=document.createElement('span');
          sample.style.color='var(--cm-accent)';
          node.append(sample);
          const color=getComputedStyle(sample).color;
          sample.remove();
          return color;
        });
        expect(accent).not.toBe(await active.evaluate(node=>getComputedStyle(node).color));
        await expect(active.locator('svg')).toHaveCSS('color',accent);
        await expect(strip).toHaveAttribute('data-eda-current-progress',runId);
        const substep=strip.locator('.eda-current-substep');
        const decision=strip.locator('.eda-current-decision');
        await expect(substep.locator('small')).toHaveText('3/5');
        await expect(decision.locator('strong')).toHaveText(locale==='zh'?'重启':'Restart');
        await expect(decision).toHaveAttribute('title',locale==='zh'?'重启':'Restart');
        await expect(strip).not.toContainText(/阶段\s+\d+\/\d+|Stage\s+\d+\/\d+|Routing probe reduced congestion/);
        await expect(strip.getByRole('progressbar')).toHaveAttribute('aria-valuetext',locale==='zh'?'详细布线, 3/5':'Detailed routing, 3/5');
        let geometry;
        await expect.poll(async()=>{
          geometry=await header.evaluate((node,view)=>{
            const bounds=element=>{
              if(!element?.getClientRects().length)return null;
              const {x,y,width,height}=element.getBoundingClientRect();
              return {x,y,width,height};
            };
            return [bounds(node),bounds(node.querySelector(`[data-eda-surface-tab="${view}"][aria-selected="true"]`)),
              ...['.eda-current-progress','.eda-current-progress .eda-execution-time','.eda-current-substep','.eda-current-decision']
                .map(selector=>bounds(node.querySelector(selector)))];
          },view);
          return geometry.every(Boolean);
        }).toBe(true);
        const [h,t,p,c,s,d]=geometry;
        expect(p.y).toBeGreaterThanOrEqual(t.y+t.height);
        expect(p.y+p.height).toBeLessThanOrEqual(h.y+h.height);
        expect(p.x).toBeGreaterThan(h.x);
        expect(p.x+p.width).toBeLessThan(h.x+h.width);
        expect(c.x+c.width).toBeLessThan(s.x);
        expect(s.x+s.width).toBeLessThan(d.x);
        expect(d.x+d.width).toBeLessThanOrEqual(p.x+p.width);
        return {top:p.y-h.y,height:p.height,width:p.width};
      };
      const chatProgress=await expectHeaderProgress('chat');
      await expect(progress).toHaveAttribute('data-progress-breathing','');
      const track=progress.locator('.eda-current-track');
      const dot=progress.locator('.eda-current-pulse');
      const breath=locator=>locator.evaluate(node=>{
        const style=getComputedStyle(node,'::after');
        return [style.animationName,style.animationDuration,style.animationTimingFunction];
      });
      const pulse=await breath(track);
      expect(pulse[0]).toBe('eda-progress-breathe');
      expect(await breath(dot)).toEqual(pulse);
      expect((await breath(progress.locator('[data-stage-state="done"]').first()))[0]).toBe('none');
      await page.emulateMedia({reducedMotion:'reduce'});
      await expect.poll(async()=>(await breath(track))[0]).toBe('none');
      await expect.poll(async()=>(await breath(dot))[0]).toBe('none');
      await page.emulateMedia({reducedMotion:'no-preference'});
      await expect(progress).toContainText(locale==='zh'?'当前进度':'Current progress');
      await expect(progress).toContainText(locale==='zh'?'重启':'Restart');
      await expect(progress).toContainText(locale==='zh'?'详细布线':'Detailed routing');
      await expect(progress.locator('.eda-current-substep small')).toHaveText('3/5');
      const clock=progress.locator('.eda-execution-time');
      const first=await clock.textContent();
      await expect(clock).not.toHaveText(first,{timeout:3000});
      const card=page.locator(`[data-chat-call-id="${observed[0].callId}"] [data-eda-execution-call]`);
      await expect(card).toBeVisible();
      const rail=await composer.boundingBox();
      expect(rail).not.toBeNull();
      const transcript=await page.locator('.EvIC1a_column').first().boundingBox();
      await expectRail(page.locator('.EvIC1a_column').getByText(/^Setup 3\.6594 ns/).first(),'Assistant text',transcript);
      await expectRail(card,'Tool card',transcript);
      const bubble=await page.locator('[data-message-bubble]').first().boundingBox();
      expect(bubble.width).toBeLessThan(transcript.width);
      expect(Math.abs(bubble.x+bubble.width-transcript.x-transcript.width)).toBeLessThanOrEqual(1);
      await expect(card).toHaveAttribute('data-execution-status','succeeded');
      await expect(card.locator('.eda-status-badge.is-pill')).toHaveAttribute('data-eda-badge-state','pass');
      await expect(card.locator('.eda-execution-stage-tag')).toHaveCSS('border-radius','999px');
      await expect(card).toContainText('WNS -0.420 ns');
      const raw=card.getByRole('button',{name:locale==='zh'?'原始输出':'Raw output'});
      await expect(raw).toHaveAttribute('aria-expanded','false');
      // Exercise keyboard accessibility of the disclosure independently of
      // the native navigation and action contract used by the rest of this test.
      await raw.focus();
      await page.keyboard.press('Enter');
      await expect(raw).toHaveAttribute('aria-expanded','true');
      await expect(card.locator('pre').last()).toContainText('wns_ns');
      await page.keyboard.press('Enter');
      const failure=page.locator(`[data-chat-call-id="${observed[1].callId}"] [data-eda-execution-call]`);
      await expect(failure).toHaveAttribute('data-execution-status','failed');
      await expect(failure.locator('.eda-status-badge.is-pill')).toHaveAttribute('data-eda-badge-state','fail');
      await expect(failure).toContainText('DRC 18');
      expect(await failure.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      const capture=async name=>{
        const selector={ 'execution-chat':'[data-eda-current-progress]', 'execution-bands':'[data-eda-trajectory-stage-bands]', 'execution-swimlane':'[data-eda-execution-timeline]'}[name];
        await page.locator(selector).evaluate(async node=>{
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          const effects=[];
          for(let part=node;part;part=part.parentElement)effects.push(...part.getAnimations().filter(animation=>animation.effect?.getTiming().iterations!==Infinity));
          await Promise.allSettled(effects.map(animation=>animation.finished));
        });
        const shot=await native('capture');
        fs.writeFileSync(path.join(data,`${name}-${locale}.png`),Buffer.from(shot.data,'base64'));
      };
      await capture('execution-chat');
      const before=await progress.boundingBox();
      await native('conversation-action',{action:'scroll',position:'bottom'});
      const after=await progress.boundingBox();
      expect(Math.abs(before.y-after.y)).toBeLessThan(1);
      await native('conversation-action',{action:'view',view:'trajectory'});
      const trajectoryProgress=await expectHeaderProgress('trajectory');
      expect(trajectoryProgress).toEqual(chatProgress);
      const bands=page.locator('[data-eda-trajectory-stage-bands]');
      await expect(bands).toHaveAttribute('data-eda-trajectory-stage-bands',runId);
      const stageLabel=page.locator('[data-eda-trajectory-stage-label]');
      await expect(stageLabel).toBeVisible();
      await expect(stageLabel).toHaveText(locale==='zh'?'阶段':'Stage');
      expect(await stageLabel.evaluate(label=>label.previousElementSibling.textContent)).toBe(locale==='zh'?'工具':'Tools');
      const labelBounds=await stageLabel.boundingBox(), bandBounds=await bands.boundingBox();
      expect(Math.abs((labelBounds.y+labelBounds.height/2)-(bandBounds.y+bandBounds.height/2))).toBeLessThanOrEqual(1);
      await expectRail(composer,'Composer across views',rail);
      await expectRail(page.locator('.qBU-ya_root'),'Trajectory panel',rail);
      await expect(bands.locator('[data-execution-phase="route"][data-execution-status="failed"]')).toHaveCount(1);
      await expect(bands.locator('[data-execution-phase="placement"]')).toHaveCount(1);
      await expectLiveMarker(bands.locator('[data-execution-status="running"]'));
      expect(await bands.evaluate(node=>getComputedStyle(node).pointerEvents)).toBe('none');
      await capture('execution-bands');
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'issues'});
      const workbenchProgress=await expectHeaderProgress('workbench');
      expect(workbenchProgress.width).toBeCloseTo(chatProgress.width,0);
      const corners=locator=>locator.evaluate(node=>{
        const style=getComputedStyle(node);
        return [style.borderRadius,style.cornerShape];
      });
      expect(await corners(page.locator('.eda-wb-header .eda-surface-tabs')))
        .toEqual(await corners(page.locator('.eda-workbench-tabs')));
      expect(await corners(page.locator('[data-eda-surface-tab=workbench]')))
        .toEqual(await corners(page.locator('.eda-wb-tab[aria-selected="true"]')));
      const tabs=page.locator('.eda-workbench-tabs [role="tab"]');
      await expect(tabs.nth(1).locator('span')).toHaveText(locale==='zh'?'规格':'Spec');
      await expect(tabs.nth(2).locator('span')).toHaveText(locale==='zh'?'流程':'Flow');
      await expect(tabs.nth(3).locator('span')).toHaveText(locale==='zh'?'违例':'Violations');
      await expect(tabs.nth(1)).toHaveAttribute('aria-keyshortcuts','Alt+2');
      await expect(tabs.nth(2)).toHaveAttribute('aria-keyshortcuts','Alt+3');
      await expect(tabs.nth(3)).toHaveAttribute('aria-keyshortcuts','Alt+4');
      await expect(tabs.nth(3)).toHaveAttribute('aria-selected','true');
      await expect(page.locator('#eda-page-issues')).toBeVisible();
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'flow'});
      await expect(tabs.nth(2)).toHaveAttribute('aria-selected','true');
      const lane=page.locator('[data-eda-execution-timeline]');
      await expect(lane).toHaveAttribute('data-eda-execution-timeline',runId);
      const legend=lane.getByRole('list',{name:locale==='zh'?'执行轨迹图例':'Execution timeline legend'});
      const keys=legend.getByRole('listitem');
      await expect(keys).toHaveText(locale==='zh'
        ? ['执行阶段','运行操作','审阅决策','探针','修复与重启','检查点复用','失败','无记录']
        : ['Stage','Operation','Review decision','Probe','Repair and restart','Checkpoint reuse','Failure','Unrecorded']);
      const symbols=await keys.evaluateAll(items=>items.map(item=>item.querySelector('svg').innerHTML));
      expect(new Set(symbols).size).toBe(8);
      const expectMark=async mark=>{
        const key=legend.locator('[aria-current="true"]');
        await expect(key).toHaveAttribute('data-mark',mark);
        const inspected=lane.locator('.eda-execution-inspection-glyph');
        await expect(inspected).toHaveAttribute('data-mark',mark);
        expect(await inspected.locator('svg').innerHTML()).toBe(await key.locator('svg').innerHTML());
      };
      await expect.poll(()=>lane.locator('[data-eda-execution-lane]').evaluateAll(rows=>rows.map(row=>row.dataset.edaExecutionLane)))
        .toEqual(['run', ...flowDefinition.stages]);
      await expect(lane.locator('tr[data-eda-execution-lane="synthesis"] button[data-eda-execution-event]')).toHaveCount(0);
      const firstAttempt=lane.locator('[data-eda-execution-attempt="1"]');
      const secondAttempt=lane.locator('[data-eda-execution-attempt="2"]');
      await expect(firstAttempt).toBeVisible();
      await expect(secondAttempt).toBeVisible();
      const expectAlignedAttempts=async()=>{
        const columns=await lane.evaluate(panel=>{
          const tracks=panel.querySelectorAll('.eda-execution-overview .eda-execution-track');
          return [...panel.querySelectorAll('[data-eda-execution-attempt]')].map((header,index)=>{
            const axis=header.querySelector('.eda-execution-axis');
            const ticks=[...axis.children].map(tick=>tick.getBoundingClientRect());
            const {x,y}=axis.getBoundingClientRect();
            return {x,y,titleY:header.querySelector('.eda-execution-attempt-title').getBoundingClientRect().y,
              trackX:tracks[index].getBoundingClientRect().x,
              overlap:ticks.some((tick,i)=>i>0 && ticks[i-1].right>tick.left)};
          });
        });
        expect(columns[1].x).toBeGreaterThan(columns[0].x);
        for(const column of columns){
          expect(Math.abs(column.titleY-columns[0].titleY)).toBeLessThanOrEqual(1);
          expect(Math.abs(column.y-columns[0].y)).toBeLessThanOrEqual(1);
          expect(Math.abs(column.x-column.trackX)).toBeLessThanOrEqual(1);
          expect(column.overlap).toBe(false);
        }
      };
      await expectAlignedAttempts();
      const routing=lane.locator('tr[data-eda-execution-lane="route"]');
      await expect(routing.locator('td').nth(0).locator('[data-execution-status="failed"]')).toHaveCount(1);
      await expect(routing.locator('td').nth(1).locator('[data-execution-status="running"]')).toHaveCount(1);
      expect(await firstAttempt.locator('.eda-execution-axis > span').last().textContent())
        .not.toBe(await secondAttempt.locator('.eda-execution-axis > span').last().textContent());
      await expect(lane.locator('[data-mark="probe"] button, button[data-mark="probe"]')).toHaveCount(1);
      await expectLiveMarker(lane.locator('[data-interval][data-execution-status="running"] > i'));
      const placement=lane.locator('[data-eda-execution-lane="placement"] button[data-eda-execution-event]');
      await placement.hover();
      await expect(lane.locator('[data-eda-execution-inspection]')).toHaveAttribute('data-eda-execution-inspection','req-1/0');
      await expectMark('stage');
      await expect(lane.locator('[data-eda-execution-lane="placement"] .eda-execution-lane-label')).toHaveCSS('box-shadow','none');
      const uncovered=lane.locator('.eda-execution-overview td').first().locator('button[data-mark="gap"]').first();
      await uncovered.hover();
      await expect(lane.locator('[data-eda-execution-inspection]')).toHaveAttribute('data-eda-execution-inspection','gap');
      await expectMark('gap');
      await lane.locator('button[data-eda-execution-event="req-5/0"]').hover();
      await expect(lane.locator('[data-eda-execution-inspection]')).toHaveAttribute('data-eda-execution-inspection','req-5/0');
      await capture('execution-swimlane');
      const runMenu=await native('workbench-action',{action:'select-open',control:'run'});
      expect(runMenu.value).toBe(runId);
      const selectedRun=page.locator('[data-eda-select="run"] [role="option"][aria-selected="true"]');
      await expect(selectedRun).toBeVisible();
      await expect(selectedRun.locator('.eda-context-select-check')).toBeVisible();
      const runMenuShot=await native('capture');
      fs.writeFileSync(path.join(data,`execution-run-menu-${locale}.png`),Buffer.from(runMenuShot.data,'base64'));
      await native('dismiss-dialog');
      const chart=lane.locator('.eda-execution-chart-scroll');
      await expect(chart).toHaveAttribute('data-execution-scale','shared');
      const zoom=lane.locator('.eda-execution-zoom');
      const enlarge=zoom.getByRole('button',{name:locale==='zh'?'放大时间轴':'Zoom in'});
      for(let i=0;i<3;i++)await enlarge.click();
      await expect(zoom).toContainText('200%');
      await expectAlignedAttempts();
      expect(await chart.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeGreaterThan(1);
      await chart.evaluate(node=>{node.scrollLeft=0;});
      const label=routing.getByRole('rowheader');
      const leftBefore=(await label.boundingBox()).x;
      await chart.focus();
      await page.keyboard.press('ArrowRight');
      await expect.poll(()=>chart.evaluate(node=>node.scrollLeft)).toBeGreaterThan(0);
      expect(Math.abs((await label.boundingBox()).x-leftBefore)).toBeLessThanOrEqual(1);
      await zoom.getByText('200%').click();
      await expect(zoom).toContainText('100%');
      expect(await chart.evaluate(node=>node.scrollLeft)).toBe(0);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      const evidence=await native('workbench-action',{action:'execution-event-open',eventId:'req-1/0',destination:'evidence'});
      expect(evidence.event.evidencePath).toBe('attempt-01/placement-execution.json');
      await expect.poll(async()=> (await native('view-state')).workbench.report?.status).toBe('ok');
      await native('workbench-action',{action:'report-close'});
      await native('workbench-action',{action:'execution-event-open',eventId:'req-4/0',destination:'call'});
      await expect.poll(async()=> (await native('view-state')).view).toBe('trajectory');
      const selectedTool=page.locator('tr[data-selected="true"] .Y0dWHa_resultPreview');
      await expect(selectedTool.locator('.Y0dWHa_toolCallNameTypeface')).toHaveText('eda_route_probe');
      await expect(selectedTool).toContainText('→');
      const inspector=page.locator('.Y0dWHa_detailBodySummary');
      const sections=inspector.locator('.Y0dWHa_overviewSection');
      await expect(sections.locator('h3')).toHaveText(locale==='zh'?['参数','结果','Schema','计时']:['Payload','Result','Schema','Timing']);
      await expect(sections.nth(1)).toContainText('markers');
      const inspectorShot=await native('capture');
      fs.writeFileSync(path.join(data,`trajectory-default-tool-${locale}.png`),Buffer.from(inspectorShot.data,'base64'));
      const transitions=async()=>{
        await page.evaluate(()=>{
          window.surfaceEntryAnimations=[];
          if(window.observeSurfaceEntry)return;
          window.observeSurfaceEntry=event=>{
            if(event.animationName!=='eda-page-enter')return;
            const target=event.target;
            if(target.matches('.EvIC1a_scroll'))window.surfaceEntryAnimations.push('chat');
            if(target.matches('.qBU-ya_root'))window.surfaceEntryAnimations.push('trajectory');
            if(target.id==='eda-page-overview')window.surfaceEntryAnimations.push('workbench');
          };
          document.addEventListener('animationstart',window.observeSurfaceEntry);
        });
      };
      await transitions();
      for(const view of ['chat','trajectory','workbench']){
        await native('conversation-action',{action:'view',view});
        await expect.poll(()=>page.evaluate(()=>window.surfaceEntryAnimations)).toContain(view);
      }
      await native('conversation-action',{action:'view',view:'trajectory'});
      await page.evaluate(()=>{
        const gaps=[];
        const sample=()=>{
          if(window.headerProgressGaps!==gaps)return;
          const selected=document.querySelector('.eda-surface-tabs [aria-selected="true"]');
          if(selected?.getClientRects().length && !selected.closest('header')?.querySelector('[data-eda-current-progress]'))
            gaps.push(selected.dataset.edaSurfaceTab);
          requestAnimationFrame(sample);
        };
        window.headerProgressGaps=gaps;
        requestAnimationFrame(sample);
      });
      const viewTabs=page.locator('.eda-surface-tabs');
      const trajectoryTab=viewTabs.locator('[data-eda-surface-tab=trajectory]');
      const workbenchTab=viewTabs.locator('[data-eda-surface-tab=workbench]');
      await trajectoryTab.focus();
      await page.keyboard.press('End');
      await expect(workbenchTab).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(workbenchTab).toHaveAttribute('aria-selected','true');
      await expect(workbenchTab).toBeFocused();
      await page.keyboard.press('ArrowLeft');
      await expect(trajectoryTab).toBeFocused();
      await page.keyboard.press('Space');
      await expect(trajectoryTab).toHaveAttribute('aria-selected','true');
      await expect(trajectoryTab).toBeFocused();
      expect(await page.evaluate(()=>{
        const gaps=window.headerProgressGaps;
        delete window.headerProgressGaps;
        return gaps;
      })).toEqual([]);
    }
    await native('navigate',{panel:'chat',sessionId:secondId});
    await expect(page.locator('[data-eda-current-progress]')).toHaveCount(0);
  }, {secondSession:true,execution:true});
});

test('Native API operates trajectory, project file reader and settings',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async({native,data,project,sessionId})=>{
    fs.mkdirSync(path.join(project,'rtl'),{recursive:true});
    fs.writeFileSync(path.join(project,'rtl','design.v'),'module design; endmodule\n');
    fs.writeFileSync(path.join(project,'report.txt'),'first line\nTIMING PASSED\nlast line\n');
    fs.writeFileSync(path.join(project,'notes.md'),'# Design notes\n');
    const initial=await native('settings-state');
    expect(initial.sections).toEqual(expect.arrayContaining(['general','models','agent-presets','account','feedback']));
    for(const hidden of ['remote-connection','loaded-components','plugins'])expect(initial.sections).not.toContain(hidden);
    for(const section of ['models','general','agent-presets']){
      await native('settings-open',{section});
      expect((await native('settings-state')).open).toBe(true);
    }
    await native('dismiss-dialog');
    expect(await native('navigate',{panel:'plugins'})).toMatchObject({panel:'plugins'});
    expect((await native('settings-state')).open).toBe(false);
    expect((await native('view-state')).panel).toBe('plugins');
    expect((await native('save-settings',{externalEditor:'Emacs'})).settings.externalEditor).toBe('Emacs');
    await native('navigate',{panel:'chat',sessionId});
    await native('conversation-action',{action:'draft-set',text:'Inspect post-route timing.'});
    expect((await native('conversation-action',{action:'draft-state'})).text).toBe('Inspect post-route timing.');
    const tree=await native('project-file-tree',{cwd:project,mode:'list',path:''});
    expect(tree.entries.map(item=>item.name)).toContain('notes.md');
    const resolve=await native('resolve-spec-sources',{cwd:project,sources:['rtl/*.v']});
    expect(resolve).toMatchObject({ok:true,files:['rtl/design.v']});

    const viewer=(action,options={})=>native('file-viewer',{action,...options});
    await native('right-sidebar',{action:'open'});
    await expect.poll(async()=> (await viewer('report-tools',{tool:'tree-state'})).rows.map(item=>item.name)).toContain('report.txt');
    await viewer('report-tools',{tool:'tree-filter',query:'report'});
    await viewer('report-tools',{tool:'tree-open',path:'report.txt'});
    await expect.poll(async()=> (await viewer('state')).files.map(item=>item.path)).toContain('report.txt');
    const hits=await viewer('report-filter',{query:'TIMING PASSED',caseSensitive:true});
    expect(hits.occurrences).toBe(1);
    await viewer('report-jump',{line:3});
    await expect.poll(async()=> (await viewer('state')).reader.line).toBe(3);
    await viewer('report-dismiss');
    await native('right-sidebar',{action:'open-file',path:'notes.md'});
    expect((await viewer('state')).display).toBe('preview');
    await expect.poll(async()=> (await viewer('state')).document?.ready).toBe(true);
    expect(await viewer('document-scroll',{top:0})).toEqual({top:0});
    await viewer('display',{mode:'source'});
    expect((await viewer('state')).display).toBe('source');
    await viewer('close-tab',{index:1});
    expect((await viewer('state')).files).toHaveLength(1);
    await native('right-sidebar',{action:'close'});
    expect((await viewer('state')).open).toBe(false);

    await native('conversation-action',{action:'view',view:'trajectory'});
    const trajectory=(target,action,options={})=>native('trajectory-action',{target,action,...options});
    for (const [locale,scheme,theme,width] of [['zh','light','glacier',1440],['en','dark','iris',1000]]) {
      await native('set-locale',{locale});
      await native('set-appearance',{theme,colorScheme:scheme});
      await native('set-window',{width,height:850});
      await trajectory('page','search',{query:'SYNTHETIC'});
      await expect.poll(async()=> (await trajectory('page','state')).matches).toBeGreaterThan(0);
      await trajectory('page','mode',{mode:'sequence'});
      const {turns}=await loadTrajectoryHistory(native);
      const turn=turns.find(item=>!item.collapsed).turn;
      await trajectory('page','turn',{turn,collapsed:true});
      expect((await trajectory('page','state')).turns).toContainEqual({turn,collapsed:true});
      await trajectory('page','turn',{turn,collapsed:false});
      const {bounds,records}=await trajectory('timeline','state');
      expect(records.length).toBeGreaterThan(2);
      await trajectory('timeline','viewport',{range:{start:bounds.start,end:(bounds.start+bounds.end)/2}});
      expect((await trajectory('timeline','state')).viewport.end).toBeLessThan(bounds.end);
      await trajectory('timeline','range',{range:{start:bounds.start,end:bounds.end}});
      expect((await trajectory('timeline','state')).range).toEqual(bounds);
      const tool=records.find(row=>row.kind==='tool');
      await trajectory('inspector','select',{index:tool.index});
      const inspector=await trajectory('inspector','state');
      expect(inspector.index).toBe(tool.index);
      expect(inspector.tabs).toContain('timing');
      await trajectory('inspector','tab',{tab:'timing'});
      expect((await trajectory('inspector','state')).tab).toBe('timing');
      const shot=await native('capture');
      fs.writeFileSync(path.join(data,'api-trajectory-'+locale+'.png'),Buffer.from(shot.data,'base64'));
      await trajectory('inspector','close');
      await trajectory('timeline','range',{range:null});
      await trajectory('timeline','viewport',{range:null});
      await trajectory('page','search',{query:''});
    }
    await native('navigate',{panel:'workbench',sessionId,tab:'spec'});
    const spec=(action,options={})=>native('workbench-action',{action,...options});
    const specFields={top:'design',clock:'clk',functionalSpec:'Check the test fixture design.',sources:'rtl/design.v',periodNs:'20'};
    await spec('spec-edit',{fields:specFields});
    expect((await spec('spec-state')).fields).toMatchObject(specFields);
    expect(await spec('spec-save')).toMatchObject({saved:true,prepared:false});
    expect((await native('read-spec',{cwd:project})).spec.top).toBe('design');
    await native('navigate',{panel:'workbench',sessionId,tab:'history'});
    await native('workbench-action',{action:'manual-open',manualId:'orfs'});
    await expect.poll(async()=> (await viewer('state')).document?.ready).toBe(true);
    const {contents}= (await viewer('state')).document;
    expect(contents.length).toBeGreaterThan(1);
    await viewer('document-section',{section:contents[1].id});
    await expect.poll(async()=> (await viewer('state')).document?.section).toBe(contents[1].id);
  });
});

test('Trajectory range, event, zoom and pan are operable from the keyboard in both languages',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,api,data,sessionId}) => {
    await verifyTimelineKeyboard(page,native,api,data,sessionId);
    expect((await native('workbench-health')).ok).toBe(true);
  });
});

test('Keyboard reorders saved conversations in the flat workspace list', async () => {
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,secondId}) => {
    await native('set-locale', {locale: 'en'});
    await native('set-window', {focus: true});
    await page.getByRole('button', {name: 'View options'}).focus();
    await page.keyboard.press('Enter');
    const flatItem = page.getByRole('menuitem', {name: 'In one list'});
    await flatItem.focus();
    await page.keyboard.press('Enter');
    const flat = page.locator('.bhn1Oq_flatList');
    const other = flat.locator(`[data-row-key="session:${secondId}"]`);
    const order = () => flat.locator('[draggable=true][data-row-key^="session:"]').evaluateAll(rows => rows.map(row => row.dataset.rowKey));
    await expect(other).toBeVisible();
    await expect(other).toHaveAttribute('tabindex', /^(0|-1)$/);
    await expect.poll(async () => (await order()).length).toBe(2);
    const initial = (await order()).indexOf(`session:${secondId}`);
    await other.focus();
    await expect(other).toBeFocused();
    await page.keyboard.press(initial === 0 ? 'Alt+Shift+ArrowDown' : 'Alt+Shift+ArrowUp');
    await expect.poll(async () => (await order()).indexOf(`session:${secondId}`)).toBe(1 - initial);
    await expect(other).toBeFocused();
  }, {secondSession: true});
});

test('Legacy tools address opens the ChipGO file sidebar in both languages',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async({page,native,project,sessionId})=>{
    fs.writeFileSync(path.join(project,'example.v'),'module example; endmodule');
    await native('navigate',{panel:'chat',sessionId});
    for(const locale of ['zh','en']){
      await native('set-locale',{locale});
      await native('right-sidebar',{action:'open',target:'tools'});
      const reader=page.locator('[data-eda-file-sidebar]');
      await expect(reader).toBeVisible();
      await expect(page.locator('[data-dockkit-strip],[data-dockkit-add-tab]')).toHaveCount(0);
      await native('right-sidebar',{action:'open-file',target:'tools',path:'example.v'});
      await expect(reader.getByRole('tab',{name:/example.v/})).toHaveAttribute('aria-selected','true');
      await native('right-sidebar',{action:'fullscreen',target:'tools'});
      await expect(reader).toHaveAttribute('data-sidebar-right-panel','fullscreen');
      await native('right-sidebar',{action:'close',target:'tools'});
      await expect(reader).toHaveCount(0);
    }
  });
});

test('Message widths and composer follow the pinned client in light and dark modes',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,api,data})=>{
    await native('conversation-action',{action:'view',view:'chat'});
    const bubble=page.locator('[data-message-bubble]').last();
    const themes=['glacier','jade','amber','iris','classic'];
    for(const theme of themes) for(const [locale,colorScheme] of [['zh','light'],['en','dark']]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme,colorScheme});
      await native('set-window',{width:locale==='zh'?1440:1000,height:860,zoomFactor:1});
      await expect(bubble).toBeVisible();
      await expect(bubble).toHaveCSS('background-image','none');
      const {background,foreground}=await bubble.evaluate(node=>{
        const style=getComputedStyle(node);
        const canvas=document.createElement('canvas');
        canvas.width=2;canvas.height=1;
        const ctx=canvas.getContext('2d');
        ctx.fillStyle=style.backgroundColor;ctx.fillRect(0,0,1,1);
        ctx.fillStyle=style.color;ctx.fillRect(1,0,1,1);
        const pixels=ctx.getImageData(0,0,2,1).data;
        return {background:[...pixels.slice(0,4)],foreground:[...pixels.slice(4)]};
      });
      expect(background[3]).toBe(255);
      if(colorScheme==='dark'){
        expect(Math.max(...background.slice(0,3))).toBeLessThan(80);
        expect(Math.min(...foreground.slice(0,3))).toBeGreaterThan(215);
      }else{
        expect(background).toEqual([255,255,255,255]);
        expect(foreground).toEqual([15,17,21,255]);
      }
      const seat=page.locator('[data-conversation-scroll] > [data-composer-seat]');
      if(theme!=='classic'){
        await expect(seat).toHaveCSS('background-image','none');
        await expect(page.locator('[data-composer-card]')).toHaveAttribute('data-cm-liquid','composer');
        // A native resize can start the grid transition after set-window
        // returns. Sample motion and the pseudo-element in the same frame.
        await expect.poll(()=>seat.evaluate(node=>{
          const before=getComputedStyle(node,'::before');
          return {
            moving:!!node.closest('[data-eda-frame-resizing],[data-dragging]'),
            filter:before.backdropFilter,mask:before.maskImage,
          };
        })).toEqual({
          moving:false,filter:expect.stringContaining('blur('),
          mask:expect.stringContaining('linear-gradient'),
        });
      }
      if(theme==='classic'){
        await expect(page.locator('[data-cm-liquid]')).toHaveCount(0);
        await expect(seat).toHaveCSS('background-image', /linear-gradient/);
      }
      await expect(page.locator('.pI_x6G_frame[data-eda-frame-resizing],.hHd-Xa_fading')).toHaveCount(0);
      const newTask=page.locator('[data-eda-workbench-action=new-task]');
      const fill=await newTask.evaluate((button,token)=>{
        const style=document.createElement('span').style;
        style.color=getComputedStyle(button).getPropertyValue(token);
        return style.color;
      },theme==='classic'?'--eda-palette-blue-700':'--cm-action-fill');
      expect(fill).toBeTruthy();
      await expect(newTask).toHaveCSS('background-color',fill);
      await expect(newTask).toHaveCSS('color','rgb(255, 255, 255)');
      await expect(page.locator('[data-composer-card]')).toBeInViewport();
      const geometry=await page.locator('.EvIC1a_column').first().evaluate(column=>{
        const card=document.querySelector('[data-composer-card]');
        const user=column.querySelector('[data-message-bubble]');
        return {user:user.clientWidth,reply:column.clientWidth,composer:card.clientWidth,
          overflow:column.scrollWidth-column.clientWidth};
      });
      expect(geometry.user).toBeLessThan(geometry.reply);
      expect(geometry.reply).toBeLessThan(geometry.composer);
      expect(geometry.overflow).toBeLessThanOrEqual(1);
      const shot=await api.native('capture');
      fs.writeFileSync(path.join(data,`message-bubble-${locale}-${theme}-${colorScheme}.png`),Buffer.from(shot.data,'base64'));
      // Disabling the plugin sheet for comparison can restart CSS transitions.
      await require('./helpers/conversation-styles.cjs')(page,{chat:true});
    }
    console.log('MESSAGE_BUBBLE_ARTIFACTS='+data);
  });
});

test('New conversation opens the ChipGO project file sidebar in both languages',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page, native, api, data, project, sessionId})=>{
    const files = path.join(project, 'rtl');
    fs.mkdirSync(files);
    fs.writeFileSync(path.join(files, 'dut.v'), 'module sidebar_dut;\nendmodule\n');
    const registered = await api.request('/v1/ui/call', {endpoint:'workspace/create', args:{request:{path:project}}});
    const blank = await api.request('/v1/ui/call', {endpoint:'session/create',
      args:{request:{workspaceId:registered.value.workspace.workspaceId}}});
    expect(blank.ok, JSON.stringify(blank.error)).toBe(true);
    await native('navigate', {panel:'chat', sessionId:blank.value.sessionId});
    const hero = page.locator('.wSkVaW_root[data-phase="hero"]');
    const toggle = hero.locator('[data-eda-sidebar-toggle]:visible');
    const fileSidebar = page.locator('[data-eda-file-sidebar]:visible');
    await expect(hero).toBeVisible();
    for (const [locale, width, colorScheme, name] of [
      ['zh',1440,'light','打开右侧栏'],
      ['en',1000,'dark','Open right sidebar'],
    ]) {
      await native('set-locale', {locale});
      await native('set-appearance', {theme:'glacier',colorScheme});
      await native('set-window', {width,height:860,zoomFactor:1});
      await expect(toggle).toHaveAccessibleName(name);
      await expect(hero.locator('[data-sidebar-right-expand]:visible')).toHaveCount(0);
      expect(await native('right-sidebar',{action:'open'})).toMatchObject({mode:'push',expanded:true});
      await expect(toggle).toHaveAttribute('aria-expanded','true');
      await expect(fileSidebar.getByRole('treeitem',{name:'rtl'})).toBeVisible();
      await expect(page.locator('.eda-rightbar-start:visible')).toHaveCount(0);
      const treeShot=await api.native('capture');
      fs.writeFileSync(path.join(data,`new-conversation-files-${locale}.png`),Buffer.from(treeShot.data,'base64'));
      const opened = await native('right-sidebar',{action:'open-file',path:'rtl/dut.v'});
      expect(opened).toMatchObject({path:'rtl/dut.v',expanded:true});
      await expect(fileSidebar.getByRole('tab',{name:'dut.v'})).toHaveAttribute('aria-selected','true');
      const actualPath=fileSidebar.locator('.eda-reader-absolute');
      await expect(actualPath).toHaveText(path.join(files,'dut.v'));
      await expect(actualPath).toHaveAttribute('title',path.join(files,'dut.v'));
      expect(await actualPath.locator('..').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await expect(fileSidebar.locator('.eda-report-scroll')).toContainText('sidebar_dut');
      const fileShot=await api.native('capture');
      fs.writeFileSync(path.join(data,`new-conversation-reader-${locale}.png`),Buffer.from(fileShot.data,'base64'));
      await native('right-sidebar',{action:'close'});
      await expect(toggle).toHaveAttribute('aria-expanded','false');
    }
    await native('navigate',{panel:'chat',sessionId});
    await native('right-sidebar',{action:'open'});
    await expect(fileSidebar.getByRole('tab',{name:'dut.v'})).toHaveCount(0);
    await expect(fileSidebar.getByRole('treeitem',{name:'rtl'})).toBeVisible();
    await native('conversation-action',{action:'view',view:'trajectory'});
    await expect(fileSidebar.getByRole('treeitem',{name:'rtl'})).toBeVisible();
  });
});

test('Chat, Trajectory and Workbench share title controls and one sidebar launcher',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,api,data,sessionId}) => {
    await verifySurfaceHeaders(page,native,api,data,sessionId);
  });
});

test('Wheel input over chat messages scrolls the transcript in both directions', async () => {
  test.setTimeout(120000);
  await withConversationFixture(async ({page}) => {
    const pane = page.locator('[data-conversation-scroll]');
    const position = () => pane.evaluate(node => node.scrollTop);
    await expect(pane).toBeVisible();
    await expect.poll(position).toBeGreaterThan(500);
    const box = await pane.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    // Sending scrollTo directly bypasses Chromium's wheel hit testing and scroll chaining.
    await page.mouse.move(x, y);
    expect(await page.evaluate(({x, y}) => !!document.elementFromPoint(x, y)?.closest('[data-chat-flow]'), {x, y})).toBe(true);
    const start = await position();
    await page.mouse.wheel(0, -420);
    await expect.poll(position).toBeLessThan(start - 300);
    const above = await position();
    await page.mouse.wheel(0, 250);
    await expect.poll(position).toBeGreaterThan(above + 150);
    await expect(pane.locator('[data-composer-seat]')).toBeInViewport();
  });
});

test('Chat, Trajectory and Workbench share two Islands and retain their own scroll areas',async()=>{
  test.setTimeout(600000);
  await withConversationFixture(async ({page,native,api,data,sessionId}) => {
    await verifyRightSidebar(page,native,api,data);
    const results=[];
    for(const locale of ['zh','en'])for(const colorScheme of ['light','dark']){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:colorScheme==='light'?'glacier':'jade',colorScheme});
      for(const [width,height,zoomFactor] of [[1440,940,1],[1000,860,1],[840,760,1],[1000,860,1.25]]){
        await native('set-window',{width,height,zoomFactor});
        if(zoomFactor===1.25)await native('sidebar-toggle');
        await page.locator('.pI_x6G_frame').evaluate(frame=>Promise.allSettled(frame.getAnimations()
          .filter(animation=>animation.transitionProperty==='grid-template-columns').map(animation=>animation.finished)));
        const captureLayout=width===1440 || zoomFactor===1.25 || (locale==='en' && colorScheme==='dark');
        let reference, chatComposer;
        for(const view of ['chat','trajectory','workbench']){
          await native('conversation-action',{action:'view',view});
          const header=page.locator(view==='workbench'?'.eda-wb-header':'.wSkVaW_root .wSkVaW_header');
          const content=page.locator(view==='workbench'?'.eda-wb-workspace':'.wSkVaW_root .wSkVaW_body');
          const tabs=header.getByRole('tablist');
          await expect(tabs).toBeVisible();
          const title=header.locator('.eda-surface-title');
          await expect(title).toHaveAttribute('title','SYNTHETIC · 长对话布局 / Long conversation');
          await expect(tabs.getByRole('tab')).toHaveText(locale==='zh'?['对话','轨迹','工作台']:['Chat','Trajectory','Workbench']);
          await expect(tabs.getByRole('tab',{selected:true})).toHaveAttribute('data-eda-surface-tab',view);
          await expect(page.locator('[data-conversation-tabs]:visible, [data-eda-select=session]:visible, [data-eda-select=surface-view]')).toHaveCount(0);
          const {h,c,side,fullTitle,viewport}=await header.evaluate((node,bodySelector)=>{
            const rect=element=>element.getBoundingClientRect().toJSON();
            const surface=node.closest('.eda-workbench, .wSkVaW_root');
            const frame=node.closest('.pI_x6G_frame');
            return {h:rect(node),c:rect(surface.querySelector(bodySelector)),side:rect(frame.querySelector('.pI_x6G_sidebarCol')),
              fullTitle:rect(node.querySelector('.eda-surface-title')),viewport:{width:innerWidth,height:innerHeight}};
          },view==='workbench'?'.eda-wb-workspace':'.wSkVaW_body');
          if(width===1440){
            const material=locator=>locator.evaluate(node=>{
              const fill=getComputedStyle(node,'::before'),edge=getComputedStyle(node,'::after');
              return {fill:fill.backgroundColor,mask:edge.maskImage,composite:edge.maskComposite,
                radius:edge.borderRadius,shadow:getComputedStyle(node).boxShadow};
            });
            const lower=await material(content);
            expect(lower.fill).not.toBe('rgba(0, 0, 0, 0)');
            expect(lower.composite).toContain('exclude');
            expect(lower).toEqual(await material(header));
            expect(lower).toEqual(await material(page.locator('.pI_x6G_sidebarCol')));
          }
          expect(fullTitle.x+fullTitle.width).toBeLessThanOrEqual(h.x+h.width);
          const near=(a,b,description)=>expect(Math.abs(a-b),description).toBeLessThanOrEqual(1);
          near(h.x,c.x,'Island left edges');near(h.width,c.width,'Island right edges');
          near(h.x-side.x-side.width,10,'sidebar gutter');near(h.y,side.y,'sidebar top');
          near(c.y-h.y-h.height,10,'Island gutter');near(c.y+c.height,side.y+side.height,'sidebar bottom');
          near(viewport.width-h.x-h.width,10,'window right gutter');
          if(reference){near(h.height,reference.h.height,'shared title height');near(c.y,reference.c.y,'shared content start');}
          else reference={h,c};
          const state=await native('view-state');
          expect(state.view).toBe(view);expect(state.sessionId).toBe(sessionId);
          const buttons=await tabs.getByRole('tab').evaluateAll(nodes=>nodes.map(node=>{
            const {left,right,top,bottom}=node.getBoundingClientRect();
            const hit=node.contains(document.elementFromPoint((left+right)/2,(top+bottom)/2));
            return {left,right,top,bottom,hit,fits:node.scrollWidth<=node.clientWidth+1};
          }));
          for(const [index,button] of buttons.entries()){
            expect(button.left).toBeGreaterThanOrEqual(index?buttons[index-1].right:h.x);
            expect(button.right).toBeLessThanOrEqual(h.x+h.width);
            near(button.top,buttons[0].top,'view tabs share a row');
            expect(button.hit && button.fits).toBe(true);
          }
          if(view==='workbench'){
            await expect.poll(async()=> (await native('view-state')).workbench?.sessionId).toBe(sessionId);
            if(captureLayout){
              const shot=await api.native('capture');fs.writeFileSync(path.join(data,`${locale}-${colorScheme}-${width}-${zoomFactor}-${view}.png`),Buffer.from(shot.data,'base64'));
            }
            continue;
          }
          if(view==='trajectory'){
            await expect(page.locator('[data-eda-export-trajectory="header"]')).toBeVisible();
            const tools=page.locator('[data-timeline-span="tool"]');
            const failed=page.locator('[data-timeline-span="tool"][data-error="true"]');
            await expect(failed.first()).toBeVisible();
            const fills=await tools.evaluateAll(spans=>spans.map(span=>({error:span.dataset.error==='true',image:getComputedStyle(span).backgroundImage})));
            expect(fills.some(fill=>!fill.error)).toBe(true);
            expect(fills.every(fill=>fill.image==='none')).toBe(true);
          }
          for(const position of ['middle','bottom']){
            const scrolled=await native('conversation-action',{action:'scroll',position});
            expect(scrolled.max,'fixture must really scroll').toBeGreaterThan(500);
            await page.waitForTimeout(180);
            const facts=await page.evaluate(()=>{
              const rect=e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};
              const seat=document.querySelector('[data-composer-seat]'),editor=seat.querySelector('[contenteditable=true]');
              const scroll=document.querySelector('[data-conversation-scroll]');
              const css=getComputedStyle(seat);
              const card=seat.querySelector('.uV2eYG_card');
              return {seat:rect(seat),card:rect(card),editor:rect(editor),scroll:rect(scroll),scrollClientWidth:scroll.clientWidth,trajectory:(()=>{const q=document.querySelector('.qBU-ya_root'),c=document.querySelector('.uV2eYG_card');return q?{frame:rect(q),card:rect(c)}:null;})(),background:css.backgroundColor,overflow:document.documentElement.scrollWidth>innerWidth,viewport:{width:innerWidth,height:innerHeight},text:document.querySelector('[data-phase=active]').textContent.length};
            });
            results.push({locale,colorScheme,width,zoomFactor,view,position,...facts});
            fs.writeFileSync(path.join(data,'geometry.json'),JSON.stringify(results,null,2));
            if(view==='chat'){
              near(facts.scroll.bottom,facts.seat.bottom,'native sticky composer stays at the bottom');
              chatComposer=facts.card;
            }else{
              near(facts.card.width,chatComposer.width,'composer width across views');
              near(facts.card.x,chatComposer.x,'composer position across views');
            }
            expect(facts.seat.bottom).toBeLessThanOrEqual(facts.viewport.height+1);
            expect(facts.editor.bottom).toBeLessThanOrEqual(facts.seat.bottom);
            expect(facts.seat.width).toBeGreaterThanOrEqual(facts.scrollClientWidth-1);
            expect(facts.text).toBeGreaterThan(1000);
            expect(facts.overflow).toBe(false);
            if(facts.trajectory){
              expect(facts.trajectory.frame.bottom).toBeLessThan(facts.trajectory.card.y);
            }
            if(position==='middle' && captureLayout){
              const shot=await api.native('capture');fs.writeFileSync(path.join(data,`${locale}-${colorScheme}-${width}-${zoomFactor}-${view}.png`),Buffer.from(shot.data,'base64'));
            }
          }
        }
        if(zoomFactor===1.25)await native('sidebar-toggle');
      }
    }
    const workbench=await native('navigate',{panel:'workbench',sessionId,tab:'overview'});
    expect(workbench.sessionId).toBe(sessionId);
    await expect(page.locator('#eda-page-overview')).toBeVisible();
    expect((await native('workbench-health')).ok).toBe(true);
  });
});

test('registered layout view opens in the workbench without an OpenDB file',async()=>{
  test.setTimeout(120000);
  await withConversationFixture(async ({page,native,sessionId,runId,engineDir})=>{
    const content=require('node:zlib').gzipSync(JSON.stringify({
      version:1, units:1000, die:[0,0,5000,5000], core:[0,0,5000,5000],layers:['L2'],
      nets:[['probe_wire',[[0,[10,10,20,120]]]]],instances:[['adapter_cell',10,10,20,40]],congestion:[],
    }));
    const sha256=crypto.createHash('sha256').update(content).digest('hex');
    const view='steps/route/0-external/layout-data-'+sha256.slice(0,24)+'/summary.json.gz';
    const attempt=path.join(engineDir,'attempt-02');
    fs.mkdirSync(path.dirname(path.join(attempt,view)),{recursive:true});
    fs.writeFileSync(path.join(attempt,view),content);
    fs.writeFileSync(path.join(engineDir,'manifest.json'),JSON.stringify({flowProfile:{
      stages:{route:['external']},adapters:{external:{}},technology:{pdk:'demo',library:'library',corners:['tt']},
    }}));
    fs.writeFileSync(path.join(attempt,'route-execution.json'),JSON.stringify({
      passed:true,steps:[{adapter:'external',returncode:0,layoutView:{format:'chipgo-v1',path:view,sha256}}],
    }));
    await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
    await expect(page.locator('[data-eda-layout-canvas]').first()).toBeVisible({timeout:20000});
    for(const [kind,name] of [['instance','adapter_cell'],['net','probe_wire']]){
      expect(await native('workbench-action',{action:'layout-search',value:name})).toContainEqual({kind,name});
    }
  },{execution:true});
});
