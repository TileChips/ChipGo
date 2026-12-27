const {test}=require('node:test');
const assert=require('node:assert/strict');
const model=()=>import('../dsh-shell/eda-client/src/design-model.mjs');
test('navigation waits for both initial catalogs and resolves only visible session identities',async()=>{
  const {createSurfaceNavigation}=await import('../dsh-shell/eda-client/src/surface-navigation.mjs');
  const store=()=>{
    const listeners=new Set();
    let value={phase:'pending'};
    return {
      getSnapshot:()=>value, size:()=>listeners.size,
      subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn);},
      publish(snapshot){value={phase:'ready',...snapshot};for(const fn of listeners)fn();},
    };
  };
  const sessions=store(),workspaces=store(),selection=store(),panelInfo=store();
  selection.publish({sessionId:'session-kept'});
  panelInfo.publish({activePanelId:null});
  let refreshes=0;
  const refresh=async()=>{
    refreshes++;
    await Promise.resolve();
    sessions.publish({byId:{...sessions.getSnapshot().byId,fresh:{id:'fresh'},hidden:{id:'hidden',archived:true}}});
  };
  const navigation=createSurfaceNavigation({
    sessions:{list:sessions,refresh},workspaces:{list:workspaces},uiWorkspace:{selection},layout:{panelInfo},
    slots:{hostFace:()=>({scope:()=>null}),entriesOfSlot:()=>[]},locale:{bind:()=>key=>key},
  });
  const stop=navigation.start();
  const initial=navigation.getRevision();
  const subscribed=workspaces.size();
  assert.equal(navigation.getSnapshot().sessionId,null);
  const resolved=navigation.resolveSessionId('session-kept');
  const hidden=assert.rejects(navigation.resolveSessionId('archived'),/not visible/);
  sessions.publish({byId:{kept:{id:'kept'},other:{id:'other'},archived:{id:'archived'},removed:{id:'removed',deleted:true}}});
  assert.equal(workspaces.size(),subscribed+2);
  workspaces.publish({archivedSessionIds:['session-archived']});
  assert.equal(await resolved,'kept');
  assert.equal(navigation.getSnapshot().sessionId,'kept');
  assert.equal(navigation.getRevision(),initial);
  selection.publish({sessionId:'other'});
  assert.ok(navigation.getRevision()>initial);
  await hidden;
  await assert.rejects(navigation.resolveSessionId('removed'),/not visible/);
  assert.equal(refreshes,0);
  // session/create returned, but its live event hasn't reached the ready catalog.
  assert.equal(await navigation.resolveSessionId('session-fresh'),'fresh');
  assert.equal(refreshes,1);
  await assert.rejects(navigation.resolveSessionId('hidden'),/not visible/);
  assert.equal(refreshes,1);
  await assert.rejects(navigation.resolveSessionId('unknown'),/not visible/);
  assert.equal(refreshes,2);
  stop();
  assert.equal(sessions.size()+workspaces.size(),0);
});
test('task drafts follow the selected language and preserve tool calls and project data',async()=>{
  const {taskPrompt}=await model();
  const {setEdaTranslator}=await import('../dsh-shell/eda-client/src/i18n.js');
  const {enMission,zhMission}=await import('../dsh-shell/eda-client/src/locales-mission.js');
  try {
    for(const [locale,copy] of [['en',enMission],['zh',zhMission]]){
      setEdaTranslator(key=>key==='__lang'?locale:copy[key]);
      for(const mode of ['spec','rtl','repair','ppa']){
        const draft=taskPrompt(mode,{details:'USER_NOTE',spec:{top:'chip',pdk:'nangate45'},options:{period:10}});
        assert.doesNotMatch(draft,/\b(?:Harness|DSH)\b/i);
        assert.match(draft,/USER_NOTE/);
        assert.match(draft,/ChipGOTaskOptions: {"period":10}/);
        assert.match(draft,/task_propose/);
        if(locale==='en')assert.doesNotMatch(draft,/\p{Script=Han}/u);
        else assert.match(draft,/确认并执行/);
        if(['spec','rtl'].includes(mode))assert.match(draft,/eda_begin\(\{design, autonomous: true\}\)/);
      }
    }
  } finally {setEdaTranslator(null);}
});
test('Spec launcher uses the supported ORFS platform', async () => {
  const {taskPrompt}=await model();
  assert.match(taskPrompt('spec',{spec:{pdk:'nangate45'}}), /Nangate45/);
  assert.match(taskPrompt('spec'), /eda_begin/);
  assert.throws(() => taskPrompt('spec',{spec:{pdk:'unsupported-pdk'}}), /Unsupported PDK/);
});
test('workbench excludes deleted, archived and foreign-profile conversations despite retained evidence',async()=>{
  const {workbenchSessionChoices,chooseVisibleSession}=await import('../dsh-shell/eda-client/src/session-choices.mjs');
  const projected=[{id:'deleted',currentRunId:'keep-this-evidence'},{id:'archived'},{id:'other-profile'},{id:'live',title:'old title'}];
  const catalog={byId:{live:{id:'live',cwd:'D:/live',displayTitle:'Current title'},archived:{id:'archived'},fresh:{id:'fresh',cwd:'D:/fresh'},nativeDeleted:{id:'nativeDeleted'},stale:{id:'stale',status:'deleted'}}};
  const choices=workbenchSessionChoices(projected,catalog,['archived'],'fresh',['nativeDeleted']);
  assert.deepEqual(choices.map(row=>row.id),['live','fresh']);
  assert.equal(choices[0].title,'Current title');
  assert.equal(chooseVisibleSession(catalog,['archived'],'deleted','live',['nativeDeleted']),'live');
  assert.equal(chooseVisibleSession(catalog,['archived'],'archived','deleted',['nativeDeleted']),'live');
  assert.deepEqual(workbenchSessionChoices([],catalog,['archived'],'', ['nativeDeleted']).map(row=>row.id),['live','fresh']);
  assert.equal(chooseVisibleSession({byId:{}},[],'deleted','deleted'),null);
  assert.deepEqual(workbenchSessionChoices(projected,undefined,[],'deleted'),[]);
  assert.equal(projected[0].currentRunId,'keep-this-evidence');
});
test('restoring an archived conversation makes its retained workbench data selectable again',async()=>{
  const {workbenchSessionChoices}=await import('../dsh-shell/eda-client/src/session-choices.mjs');
  const catalog={byId:{a:{id:'a'}}}, projected=[{id:'a',currentRunId:'run-a'}];
  assert.deepEqual(workbenchSessionChoices(projected,catalog,['a']),[]);
  assert.equal(workbenchSessionChoices(projected,catalog,[])[0].currentRunId,'run-a');
});
test('visible catalog sessions remain selectable before the EDA projection catches up',async()=>{
  const {workbenchSessionChoices}=await import('../dsh-shell/eda-client/src/session-choices.mjs');
  const choices=workbenchSessionChoices([], {byId:{fresh:{id:'fresh',cwd:'D:/fresh',displayTitle:'Fresh design'}}});
  assert.deepEqual(choices, [{id:'fresh',cwd:'D:/fresh',title:'Fresh design'}]);
});
test('a blank draft with a selected project remains selectable while deleted rows stay hidden',async()=>{
  const {workbenchSessionChoices,chooseVisibleSession}=await import('../dsh-shell/eda-client/src/session-choices.mjs');
  const catalog={byId:{blank:{id:'blank',cwd:'D:/blank',blank:true},live:{id:'live',cwd:'D:/live',blank:false}}};
  assert.deepEqual(workbenchSessionChoices([],catalog).map(row=>row.id),['blank','live']);
  assert.equal(chooseVisibleSession(catalog,[],'blank','blank'),'blank');
});
test('bare web session ids join prefixed EDA projection rows',async()=>{
  const {workbenchSessionChoices,chooseVisibleSession}=await import('../dsh-shell/eda-client/src/session-choices.mjs');
  const catalog={byId:{'abc12345-6789-4abc-8def-0123456789ab':{id:'abc12345-6789-4abc-8def-0123456789ab',cwd:'D:/tinyODIN',title:'TinyODIN'}}};
  const projected=[{id:'session-abc12345-6789-4abc-8def-0123456789ab',sessionId:'session-abc12345-6789-4abc-8def-0123456789ab',state:'completed'}];
  const choices=workbenchSessionChoices(projected,catalog);
  assert.equal(choices.length,1);
  assert.equal(choices[0].id,'abc12345-6789-4abc-8def-0123456789ab');
  assert.equal(choices[0].state,'completed');
  assert.equal(chooseVisibleSession(catalog,[],null,'session-abc12345-6789-4abc-8def-0123456789ab'),'abc12345-6789-4abc-8def-0123456789ab');
});
test('completed runs and missing measurements cannot imply successful acceptance',async()=>{
  const {runLabel,issuesFor}=await model();
  assert.notEqual(runLabel({state:'completed'}),'验收通过');
  assert.notEqual(runLabel({state:'passed',verdictPassed:false}),'验收通过');
  assert.equal(runLabel({state:'completed',verdictPassed:true}),'验收通过');
  assert.deepEqual(issuesFor({metrics:{setup:null,hold:'0',violations:null}}).map(i=>i.id),['timing-missing','physical-missing','power-missing']);
});
test('real violations remain visible even when the aggregate is unavailable',async()=>{
  const {issuesFor}=await model();
  const issues=issuesFor({metrics:{setup:-.12,hold:0,violations:null},physicalDetails:{lvs:2,routeDrc:5},power:{totalW:0}});
  assert.deepEqual(issues.filter(i=>i.severity==='error').map(i=>i.id),['setup','routeDrc','lvs']);
  assert.ok(!issues.some(i=>i.id==='hold'||i.id==='power-missing'));
});
test('design mission retains exact run and task context without inventing a clock',async()=>{
  const {taskPrompt}=await model();
  const prompt=taskPrompt('repair',{cwd:'D:/design',details:'保持 10 ns',run:{id:'run-1',evidenceDir:'proof/run-1'},task:{version:3}});
  assert.match(prompt,/run-1/);assert.match(prompt,/proof\/run-1/);assert.match(prompt,/v3/);assert.match(prompt,/保持 10 ns/);
  assert.doesNotMatch(taskPrompt('spec'),/20 ns|50 ns/);
  assert.match(taskPrompt('spec'),/eda_begin\(\{design, autonomous: true\}\)/);
  assert.match(taskPrompt('rtl'),/eda_begin\(\{design, autonomous: true\}\)/);
  assert.match(taskPrompt('ppa'), /eda_begin\(\{design, rerun_reason\}\)/);
  assert.doesNotMatch(taskPrompt('ppa'),/autonomous: true/);
  assert.throws(()=>taskPrompt('unknown'));
});
test('mission handoff uses the selected session and preserves an existing draft',async()=>{
  const {createMissionActions}=await import('../dsh-shell/eda-client/src/mission-actions.mjs');
  const calls=[];let result='preserved';const binding={id:'chosen'};
  const ctx={conversation:{input:{requestDraftInitialization:(b,opts)=>{assert.equal(b,binding);assert.equal(opts.clearPreviousDraft,false);return result;}}},
    sessions:{using:async(id,options,fn)=>{assert.equal(id,'chosen');await fn({ready:Promise.resolve(binding)});}},uiWorkspace:{openSession:id=>calls.push(id)}};
  const actions=createMissionActions(ctx);
  await assert.rejects(actions.prepareTask({sessionId:'chosen',prompt:'repair'}),/已有未发送草稿/);
  assert.deepEqual(calls,[]);
  result='applied';await actions.prepareTask({sessionId:'chosen',prompt:'repair'});assert.deepEqual(calls,['chosen']);
});
test('new mission adopts the chosen design folder before preparing its draft',async()=>{
  const {createMissionActions}=await import('../dsh-shell/eda-client/src/mission-actions.mjs');
  const calls=[];const binding={id:'new'};
  const ctx={workspaces:{create:async v=>{calls.push(v.path);return {workspaceId:'w'};}},
    uiWorkspace:{openWorkspace:async(id,prepare)=>{calls.push(id);prepare('new');}},
    sessions:{binding:id=>id==='new'?binding:null},conversation:{input:{requestDraftInitialization:(b,o)=>{calls.push(o.prompt);return 'applied';}}}};
  await createMissionActions(ctx).prepareTask({cwd:'D:/actual-chip',prompt:'spec'});
  assert.deepEqual(calls,['D:/actual-chip','w','spec']);
});
