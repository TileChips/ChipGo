// Shared by the Host capability catalog and the desktop dispatcher.
// These are named application operations, never arbitrary IPC or JavaScript.
const descriptions = {
  'file-viewer':'Read and operate the visible file sidebar and reader',
  'trajectory-action':'Read and operate trajectory filters, timeline, records and details',
  'caption-menu':'Open the window menu or run a named menu command',
  'material-preview':'Preview a fixed Liquid Glass surface/state without activating its business action',
  'sidebar-toggle':'Toggle the application sidebar through its layout controller',
  'right-sidebar':'Read or change the current conversation right sidebar presentation',
  'refresh-brand-icon':'Refresh the application and Windows taskbar brand icon from bundled assets',
  'capture-taskbar':'Capture only the visible taskbar strip on the application display',
  'appearance-state':'Read persisted UI material, accent and density',
  'set-appearance':'Save UI accent, transparency and density without restarting the Host',
  'settings-state':'List installed settings sections and report the active section',
  'resolve-spec-sources':'Validate and expand RTL paths, glob patterns and file lists',
  'project-file-tree':'Enumerate project directories or read a file in the project reader',
  'settings-open':'Open a settings section or a general settings editor',
  'feedback-action':'Set the feedback draft or copy it for manual sharing',
  'model-setup':'Read, open or dismiss the native Models settings section',
  'pico-tutorial':'Inspect, skip or operate the one-time example walkthrough',
  'loading-preview':'Show or dismiss the themed startup surface for visual inspection',
  'reload-ui':'Reload only the renderer, keeping the Host and active EDA tasks running',
  'clear-cache':'Clear the current profile HTTP and renderer code caches',
  bootstrap:'Application identity and runtime discovery', settings:'Masked desktop preferences',
  'save-settings':'Validate and save desktop preferences', 'detect-edaworkspace':'List explicit runtime checkout candidates',
  'storage-info':'Effective profile directory and relocation capability', 'storage-set':'Relocate profile to an absolute directory', relaunch:'Restart application',
  'read-spec':'Read project specification', 'write-spec':'Validate and save project specification', 'list-design-inputs':'List design source inputs',
  'read-design-input':'Preview a listed project text input without launching an external app',
  'read-workbench-summary':'Session-scoped run and search projection', 'workbench-health':'Check actual Host readiness',
  'environment-check':'Run, read or export a scoped EDA environment check report',
  'execution-target':'Select the execution location for new built-in ORFS tasks',
  'ssh-evidence':'List or download deferred files from an owned ORFS SSH run',
  'manual-library':'Search or read tool manuals, or import user-supplied text into the desktop library',
  'restore-workbench-session':'Restore terminal session evidence from a registered previous checkout',
  'stop-workbench-run':'Stop an owned durable run', 'read-workbench-file':'Read bounded text evidence',
  'list-workbench-files':'List bounded evidence directory', 'read-workbench-bytes':'Read bounded binary evidence',
  'render-layout':'Render verified GDS preview; reuse existing result', 'open-path':'Open an allowed project path', 'reveal-path':'Reveal an allowed project path',
  'delete-session':'Permanently delete a conversation and its owned run artifacts', 'export-trajectory':'Export conversation without a file dialog',
  'restart-host':'Restart Host', 'install-update':'Validate and install a selected release asset',
  'check-update':'Fetch current stable release metadata without downloading or installing',
  'update-state':'Read the shared update dialog state', 'update-action':'Check, show, dismiss or install using the shared update controller',
  'view-state':'Read selected panel, session, run, tab and displayed report',
  'dismiss-dialog':'Cancel/dismiss the top dialog through the native modal owner; never approve',
  'delete-dialog':'Open a deletion confirmation or confirm its matching visible target',
  navigate:'Navigate workbench/chat/registered panel and select owned session/run/tab',
  'set-locale':'Set native shared locale (zh or en)', 'workbench-action':'Refresh, open/close report, focus section, or prepare a task draft',
  'window-state':'Read content size, zoom and visibility', 'set-window':'Set bounded content size, zoom and foreground focus',
  'compare-runs':'Compare two attempts in one session and report analysis conditions',
  'optimization-stage':'List evidence for an owned attempt and stage',
  'optimization-plan':'Preview or submit validated implementation parameters',
  capture:'Capture actual application pixels as PNG base64; no file picker',
};
descriptions['conversation-action']='Select Chat/Trajectory/Workbench, inspect the tool list for a trajectory call, open the model selector or task launcher, or scroll the visible conversation';
const methods=Object.keys(descriptions);
const presentationMethods=['view-state','navigate','set-locale','workbench-action','dismiss-dialog','update-state','update-action','appearance-state','set-appearance','settings-state','settings-open','feedback-action','model-setup'];
const tabs=['overview','issues','flow','ppa','spec','history'];
const str={type:'string',minLength:1,maxLength:4096};
const object=properties=>({type:'object',properties,additionalProperties:false});
const schemas={
  'conversation-action':{...object({action:{enum:['view','scroll','open-view-menu','new-task','tool-list','model-menu','open-prompt-templates','apply-prompt-template','draft-state','draft-set','file-changes']},expanded:{type:'boolean'},text:{type:'string',maxLength:1000000},whenDraftExists:{enum:['replace','keep','append']},query:{type:'string',maxLength:500},seq:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},template:str,callId:str,source:{enum:['recorded','registered']},view:{enum:['chat','trajectory','workbench']},position:{enum:['top','middle','bottom']}}),required:['action']},
  'appearance-state':object({}), 'settings-state':object({}), 'settings-open':object({editor:{enum:['directory','storage','runtime','external']},section:{type:'string',pattern:'^[a-z][a-z0-9-]{0,63}$'}}),
  'reload-ui':object({}), 'clear-cache':object({}),
  'loading-preview':{...object({visible:{type:'boolean'},stage:{enum:Object.keys(require('../startup-stages.cjs').stages)}}),required:['visible']},
  'set-appearance':object({density:{enum:require('../appearance.cjs').densities},theme:{enum:require('../appearance.cjs').themes},reduceTransparency:{type:'boolean'},colorScheme:{enum:['light','dark','system']}}),
  'update-state':object({}), 'update-action':{...object({action:{enum:['check','show','dismiss','install']}}),required:['action']},
  navigate:object({panel:{...str,maxLength:120},sessionId:str,runId:str,tab:{enum:[...tabs,'delivery']},baselineRunId:str}),
  'view-state':object({}), 'dismiss-dialog':object({}), 'set-locale':{...object({locale:{enum:['zh','en']}}),required:['locale']},
  'window-state':object({}), 'set-window':object({width:{type:'number',minimum:840,maximum:3840},height:{type:'number',minimum:640,maximum:2160},zoomFactor:{type:'number',minimum:0.5,maximum:2},state:{enum:['normal','maximized','minimized','fullscreen']},focus:{type:'boolean'}}),capture:object({target:{enum:['main','layout']}}),
  'workbench-action':{...object({action:{enum:['refresh','report-open','report-close','preview-in-sidebar','detail-open','detail-close','task-prepare','task-open','task-close','task-section','focus-section','scroll-section','set-view-options','result-summary','flow-next','flow-cancel-stop']},detail:{...str,maxLength:500},path:str,title:str,section:{enum:['top','pipeline','comparison','layout','metrics','engineering','memory','design-inputs','design-requirements','artifacts','reports','acceptance','paths','evidence','runs']},top:{type:'number',minimum:0,maximum:10000000},mode:{enum:['spec','rtl','repair','ppa']},options:object({layoutZoom:{type:'number',minimum:0.05,maximum:1000000000000},layoutPanX:{type:'number',minimum:-10000000,maximum:10000000},layoutPanY:{type:'number',minimum:-10000000,maximum:10000000},issueQuery:{type:'string',maxLength:500},issueSeverity:{enum:['all','error','pending','warn']},memoryQuery:{type:'string',maxLength:500},memoryKind:{...str,maxLength:100},attemptBaseline:{type:'number',minimum:1,maximum:100000},attemptCandidate:{type:'number',minimum:1,maximum:100000}}),task:object({cwd:str,sessionId:str,prompt:{...str,maxLength:1000000}})}),required:['action']},
  'compare-runs':{...object({sessionId:str,cwd:str,baselineRunId:str,candidateRunId:str,baselineAttempt:{type:'integer',minimum:1,maximum:100000},candidateAttempt:{type:'integer',minimum:1,maximum:100000}}),required:['sessionId','baselineRunId','candidateRunId']},
};
const bool={type:'boolean'};
presentationMethods.push('file-viewer','trajectory-action','conversation-action', 'sidebar-toggle','right-sidebar','material-preview','delete-dialog','pico-tutorial');
const {menus:captionMenus,commands:captionCommands}=require('../window-caption-menu.cjs');
schemas['caption-menu']={anyOf:[
  {...object({action:{enum:['state','close']}}),required:['action']},
  {...object({action:{enum:['open']},menu:{enum:Object.keys(captionMenus)}}),required:['action','menu']},
  {...object({action:{enum:['run']},command:{enum:captionCommands}}),required:['action','command']},
]};
schemas['sidebar-toggle']=object({});
schemas['right-sidebar']={...object({action:{enum:['state','open','close','fullscreen','restore','open-file','open-change']},
  target:{enum:['files','tools']},line:{type:'integer',minimum:1,maximum:10000000},seq:{type:'integer',minimum:0},index:{type:'integer',minimum:0},path:{type:'string',minLength:1,maxLength:2048}}),required:['action']};
schemas['material-preview']={...object({surface:{enum:['all','sidebar','header','tabs','composer','menu','dialog','primary','calibration','wafer']},state:{enum:['idle','hover','pressed','dismiss','baseline']},x:{type:'number',minimum:0,maximum:1},y:{type:'number',minimum:0,maximum:1},refraction:{type:'boolean'}}),required:['surface']};
const required=(properties,keys=Object.keys(properties))=>({...object(properties),required:keys});
const manualPage = {offset:{type:'integer',minimum:0,maximum:2147483647},locale:{enum:['zh','en']}};
schemas['manual-library']={anyOf:[
  required({action:{enum:['original']},id:str}),
  required({action:{enum:['search']},query:{type:'string',maxLength:256},tool:str,...manualPage,limit:{type:'integer',minimum:1,maximum:100}},['action']),
  required({action:{enum:['read']},id:str,section:str,...manualPage,limit:{type:'integer',minimum:1,maximum:16000}},['action','id']),
  required({action:{enum:['add']},name:{...str,maxLength:184},text:{...str,maxLength:2097152}}),
  required({action:{enum:['import-pdf']},name:{...str,pattern:'\\.[pP][dD][fF]$',maxLength:184},encoded:{...str,maxLength:16777216}}),
]};
schemas['workbench-action'].properties.action.enum.push('manual-search','manual-open','manual-close');
schemas['workbench-action'].properties.manualId=str;
schemas['workbench-action'].properties.manualSection=str;
schemas['workbench-action'].properties.manualQuery={type:'string',maxLength:256};
schemas['feedback-action']=required({action:{enum:['draft','copy']},text:{type:'string',maxLength:4000}},['action']);
schemas['model-setup']=required({action:{enum:['state','open','dismiss']}});
schemas['pico-tutorial']=required({action:{enum:['state','skip','project','templates','template','models','answer','workbench','flow','results','finish']}});
schemas['delete-dialog']=required({action:{enum:['open','confirm']},kind:{enum:['session','project']},id:str});
const jsonObject={type:'object',additionalProperties:true};
for(const method of ['refresh-brand-icon','capture-taskbar','bootstrap','settings','detect-edaworkspace','storage-info','relaunch','workbench-health','restart-host','check-update'])schemas[method]=object({});
Object.assign(schemas,{
  'save-settings':object({endpoint:str,model:str,contextWindow:{type:'integer',minimum:8000,maximum:4000000},distro:str,thinking:bool,useProjectKey:bool,apiKey:{anyOf:[{type:'string',maxLength:4096},{type:'null'}]},workspace:str,defaultWorkspace:{type:'string',maxLength:4096},externalEditor:{enum:['VS Code','GVim','Emacs','system']},appearanceDensity:{enum:require('../appearance.cjs').densities},appearanceTheme:{enum:require('../appearance.cjs').themes},reduceTransparency:bool,appearanceColorScheme:{enum:['light','dark','system']}}),
  'storage-set':required({dir:str}),
  'read-spec':required({cwd:str}), 'write-spec':required({cwd:str,spec:jsonObject}), 'list-design-inputs':required({cwd:str,sessionId:str},['cwd']),
  'read-design-input':required({cwd:str,path:str,sessionId:str},['cwd','path']),
  'resolve-spec-sources':required({cwd:str,sources:{type:'array',maxItems:512,items:str}}),
  'project-file-tree':required({cwd:str,mode:{enum:['list','read']},path:{type:'string',maxLength:4096},
    offset:{type:'integer',minimum:0,maximum:1000000}},['cwd','mode']),

  'read-workbench-summary':required({sessionId:str,cwd:str,detailRunId:{anyOf:[str,{type:'null'}]},progressOnly:{type:'boolean'}},['sessionId']),
  'optimization-stage':required({sessionId:str,cwd:str,runId:str,attempt:{type:'integer',minimum:1,maximum:100000},stage:{enum:['synthesis','floorplan','placement','cts','route','extracted_sta','signoff']}},['sessionId','runId','attempt','stage']),
  'optimization-plan':required({sessionId:str,cwd:str,runId:str,attempt:{type:'integer',minimum:1,maximum:100000},action:{enum:['catalog','preview','submit','run','status']},changes:jsonObject,reason:{type:'string',maxLength:2400},revision:{...str,maxLength:64},direct:bool,startStage:{enum:['synthesis','floorplan','placement','cts','route','extracted_sta','signoff']},operationId:{type:'string',pattern:'^[a-f0-9]{64}$'}},['sessionId','runId','attempt','action']),
  'restore-workbench-session':required({sessionId:str,cwd:str,sourceWorkspace:str}),
  'stop-workbench-run':required({sessionId:str,runId:str,cwd:str},['sessionId','runId']),
  'read-workbench-file':required({path:str,preview:bool,offset:{type:'integer',minimum:1},limit:{type:'integer',minimum:1,maximum:4000}},['path']),
  'read-workbench-bytes':required({path:str,scopeRoot:str},['path']), 'list-workbench-files':required({path:str}),
  'open-path':str, 'reveal-path':str,
  'render-layout':required({evidenceDir:str,attempt:{...str,pattern:'^attempt-[0-9]+$'},
    interactive:bool,workspace:str,stage:{enum:['floorplan','placement','cts','route']}},['evidenceDir','attempt']),
  'delete-session':required({sessionId:str}),
  'export-trajectory':required({sessionId:str,format:{enum:['jsonl','markdown']}},['sessionId']),
  'environment-check':required({action:{enum:['run','read','export']},sessionId:{...str,maxLength:128}},['action']),
  'execution-target':required({action:{enum:['read','test','save']},target:required({
    mode:{enum:['local','ssh']},host:{type:'string',maxLength:128},root:{type:'string',maxLength:1024},
  },['mode','host','root'])},['action']),
  'ssh-evidence':required({sessionId:{...str,maxLength:128},runId:{...str,maxLength:90},
    action:{enum:['list','download','checkpoint-view']},attempt:{type:'string',pattern:'^attempt-(?:0[1-9]|[1-9][0-9]*)$'},stage:{enum:['floorplan','placement','cts','route']},path:{...str,maxLength:2048},query:{...str,maxLength:2048},
    offset:{type:'integer',minimum:0},refresh:{type:'boolean'}},['sessionId','runId','action']),
  'install-update':required({name:str,url:str,version:str,sha256:{...str,pattern:'^[a-fA-F0-9]{64}$'},size:{type:'integer',minimum:1,maximum:2*1024**3},integrity:jsonObject}),
});
schemas['workbench-action'].properties.task=required({cwd:str,sessionId:{anyOf:[str,{type:'null'}]},prompt:{...str,maxLength:1000000}},['cwd','prompt']);
schemas['workbench-action'].properties.action.enum.push('mission-prepare','metric-focus');
schemas['workbench-action'].properties.action.enum.push('select-open','select-close','select-option');
schemas['workbench-action'].properties.action.enum.push('stage-open');
schemas['workbench-action'].properties.action.enum.push('environment-run','environment-export','environment-repair','ssh-evidence-open');
schemas['workbench-action'].properties.section.enum.push('environment');
schemas['workbench-action'].properties.action.enum.push('execution-event-open');
schemas['workbench-action'].properties.action.enum.push('history-filter','history-sort','history-select','history-open','history-compare','spec-sources');
schemas['workbench-action'].properties.sources={type:'array',maxItems:100,items:{type:'string',maxLength:512}};
schemas['workbench-action'].properties.sortKey={enum:['run','conversation','state','updated','attempts','setup','hold','area','power','violations']};
schemas['workbench-action'].properties.sortDirection={enum:['ascending','descending']};
schemas['workbench-action'].properties.selected=bool;
schemas['workbench-action'].properties.action.enum.push('optimization-select','optimization-pin','optimization-stage','optimization-source','optimization-expand','optimization-compare-failure');
schemas['workbench-action'].properties.action.enum.push('optimization-parameters-open','optimization-parameter-edit','optimization-parameters-reset');
schemas['workbench-action'].properties.parameterName={...str,maxLength:100};
schemas['workbench-action'].properties.action.enum.push('layout-open','layout-load-checkpoint','layout-focus','layout-layer','layout-layers','layout-heatmap','layout-clear','layout-preview');
schemas['workbench-action'].properties.action.enum.push('layout-window');
schemas['workbench-action'].properties.action.enum.push('layout-overlays','layout-layer-preset','layout-search');
schemas['workbench-action'].properties.windowAction={enum:['open','close','zoom-in','zoom-out','zoom-max','fit','state']};
schemas['workbench-action'].properties.action.enum.push('issue-locate');
schemas['workbench-action'].properties.issueId={...str,maxLength:120};
schemas['workbench-action'].properties.options.properties.issueCategory={enum:['all','timing','physical','flow','external','functional','power','acceptance']};
schemas['workbench-action'].properties.options.properties.executionUniformScale=bool;
schemas['workbench-action'].properties.options.properties.showEmptyQorMetrics=bool;
schemas['workbench-action'].properties.kind={enum:['marker','path','net','instance']};
schemas['workbench-action'].properties.index={type:'integer',minimum:0,maximum:1000};
schemas['workbench-action'].properties.visible=bool;
schemas['workbench-action'].properties.runId=str;
schemas['workbench-action'].properties.attempt={type:'integer',minimum:1,maximum:100000};
schemas['workbench-action'].properties.qorStage={enum:['synthesis','floorplan','placement','cts','route','extracted_sta','signoff']};
schemas['workbench-action'].properties.qorMetric={...str,maxLength:64};
schemas['workbench-action'].properties.eventId={...str,maxLength:180};
schemas['workbench-action'].properties.destination={enum:['evidence','call']};
schemas['workbench-action'].properties.stage={enum:['synthesis','floorplan','placement','cts','route','extracted_sta','verify']};
schemas['workbench-action'].properties.section.enum.push('timing','run-log');
schemas['workbench-action'].properties.section.enum.push('qor-stages','optimization-parameters','pareto','constraints','execution-timeline','slack-histogram');
schemas['workbench-action'].properties.expanded=bool;
schemas['workbench-action'].properties.group={enum:['targets','budget']};
schemas['workbench-action'].properties.control={anyOf:[
  {enum:['page','session','run','memoryKind','historyStatus','comparisonBaseline','attemptBaseline','attemptCandidate','specPdk','executionTargetMode','layoutHeatmap','layoutCheckpoint','layoutObjectKind','timingGrouping','optimizationRestartStage','optimizationParameterStage','paretoX','paretoY','reportSeverity','fileSeverity','constraintSource']},
  {type:'string',pattern:'^manual-chapter:[a-z][a-z0-9-]{0,63}$'},
]};
schemas['workbench-action'].properties.action.enum.push('report-filter','report-external','report-jump','report-match','report-wrap','report-copy','report-cite','report-tools','report-view-state','report-reveal','report-dismiss','source-open','file-tab');
for(const key of ['filter','caseSensitive','wholeWord','regex'])schemas['workbench-action'].properties[key]=bool;
schemas['workbench-action'].properties.tool={enum:['find','jump','outline','paths','messages','tail','tail-pause','fold','cross-probe','compare','review','accept','reject','next-change','file-menu','browse','open-sibling',
  'tree-toggle','tree-expand','tree-collapse','tree-open','tree-filter','tree-state','tree-refresh']};
schemas['workbench-action'].properties.hunkId={type:'integer',minimum:1,maximum:200};
schemas['workbench-action'].properties.symbol={type:'string',maxLength:300};
schemas['workbench-action'].properties.query={type:'string',maxLength:500};
schemas['workbench-action'].properties.anchor={type:'string',maxLength:500};
schemas['workbench-action'].properties.severity={enum:['all','error','warning']};
schemas['workbench-action'].properties.offset={type:'integer',minimum:0,maximum:10000000};
schemas['workbench-action'].properties.line={type:'integer',minimum:1,maximum:10000000};
schemas['workbench-action'].properties.endLine=schemas['workbench-action'].properties.line;
schemas['workbench-action'].properties.viewer={enum:['report','sidebar']};
schemas['workbench-action'].properties.direction={enum:['previous','next']};
schemas['workbench-action'].properties.enabled=bool;
schemas['workbench-action'].properties.copyKind={enum:['path','lines','reference']};
schemas['workbench-action'].properties.tabAction={enum:['select','close']};
schemas['workbench-action'].properties.value={type:'string',maxLength:4096};
schemas['workbench-action'].properties.action.enum.push('spec-state','spec-edit','spec-save');
schemas['workbench-action'].properties.prepare=bool;
schemas['workbench-action'].properties.fields=object(Object.fromEntries(
  ['name','top','clock','periodNs','reset','pdk','testbench','maxAreaUm2','maxPowerMw','sources','functionalSpec','interfaceSpec','acceptanceNotes','notes']
    .map(key=>[key,{type:'string',maxLength:16000}]),
));

const reportControl=schemas['workbench-action'].properties;
schemas['file-viewer']={anyOf:[
  required({action:{enum:['state','report-view-state','report-dismiss','report-reveal','report-external','report-cite']}}),
  required({action:{enum:['select-tab','close-tab']},index:reportControl.index}),
  required({action:{enum:['display']},mode:{enum:['source','preview','tree']}}),
  required({action:{enum:['document-scroll']},top:{type:'integer',minimum:0,maximum:10000000}}),
  required({action:{enum:['document-page']},page:{type:'integer',minimum:1,maximum:100000}}),
  required({action:{enum:['document-section']},section:{...str,maxLength:120},offset:reportControl.offset},['action','section']),

  required({action:{enum:['report-filter']},query:reportControl.query,severity:reportControl.severity,filter:bool,caseSensitive:bool,wholeWord:bool,regex:bool,offset:reportControl.offset},['action']),
  required({action:{enum:['report-jump']},line:reportControl.line,endLine:reportControl.endLine},['action','line']),
  required({action:{enum:['report-match']},direction:reportControl.direction},['action']),
  required({action:{enum:['report-wrap']},enabled:bool},['action']),
  required({action:{enum:['report-copy']},copyKind:reportControl.copyKind},['action']),
  required({action:{enum:['report-tools']},tool:reportControl.tool,path:str,query:reportControl.query,
    line:reportControl.line,enabled:bool,symbol:reportControl.symbol,hunkId:reportControl.hunkId},['action','tool']),
]};
const trajectoryNumber={type:'number',minimum:0,maximum:8640000000000000};
const timelineRange=required({start:trajectoryNumber,end:trajectoryNumber});
schemas['trajectory-action']={anyOf:[
  required({target:{enum:['page','timeline','inspector']},action:{enum:['state']}}),
  required({target:{enum:['page']},action:{enum:['composer']},expanded:bool}),
  required({target:{enum:['page']},action:{enum:['search']},query:{type:'string',maxLength:500}}),
  required({target:{enum:['page']},action:{enum:['mode']},mode:{enum:['sequence','duration','time','actual']}}),
  required({target:{enum:['page']},action:{enum:['turns','assistants','older']}}),
  required({target:{enum:['page']},action:{enum:['turn']},turn:{type:'integer',minimum:1,maximum:10000000},collapsed:bool}),
  required({target:{enum:['page']},action:{enum:['assistant']},id:{...str,maxLength:256},collapsed:bool}),
  required({target:{enum:['timeline']},action:{enum:['range','viewport']},range:{anyOf:[timelineRange,{type:'null'}]}}),
  required({target:{enum:['inspector']},action:{enum:['select']},index:{type:'integer',minimum:0,maximum:10000000}}),
  required({target:{enum:['inspector']},action:{enum:['tab']},tab:{type:'string',pattern:'^[a-z][a-z-]{0,32}$'}}),
  required({target:{enum:['inspector']},action:{enum:['close','wrap']},enabled:bool},['target','action']),
]};

schemas['workbench-action'].properties.metric={enum:['area','setup','hold','violations','power','all']};
schemas['workbench-action'].properties.mission=object({cwd:str,files:{type:'array',maxItems:256,items:str},details:{type:'string',maxLength:1000000},spec:object({top:{type:'string',maxLength:300},clock:{type:'string',maxLength:300},periodNs:{type:'string',maxLength:30},maxArea:{type:'string',maxLength:30}})});
schemas['workbench-action'].properties.mission.properties.spec.properties.pdk={enum:Object.keys(require('../../eda/flow-providers.json').builtin)};
Object.assign(schemas['workbench-action'].properties.mission.properties.spec.properties,{
  utilization:{type:'string',maxLength:30}, maxAttempts:{type:'string',maxLength:10}, maxMinutes:{type:'string',maxLength:30},
  maxPower:{type:'string',maxLength:30}, confirmRerun:bool, acceptance:{enum:['physical-signoff','functional-and-physical']},
});
for(const key of ['attemptBaseline','attemptCandidate'])schemas['workbench-action'].properties.options.properties[key]={anyOf:[{type:'integer',minimum:1,maximum:100000},{enum:['']}]};
function validate(method,value){
  const check=(schema,input,field)=>{
    if(schema.anyOf){for(const candidate of schema.anyOf){try{check(candidate,input,field);return;}catch{}}throw Error(`Invalid ${field}`);}
    if(schema.enum && !schema.enum.includes(input))throw Error(`Invalid ${field}`);
    if(schema.type==='object'){
      if(!input || typeof input!=='object' || Array.isArray(input))throw Error(`${field} must be an object`);
      for(const required of schema.required||[])if(input[required]===undefined)throw Error(`${field}.${required} is required`);
      for(const [key,item] of Object.entries(input)){
        if(!schema.properties?.[key]){if(schema.additionalProperties===true)continue;throw Error(`Unknown ${field}.${key}`);}
        check(schema.properties[key],item,field+'.'+key);
      }
    }
    if(schema.type==='string' && (typeof input!=='string' || input.length<(schema.minLength||0) || input.length>(schema.maxLength||Infinity)))throw Error(`Invalid ${field}`);
    if(schema.pattern && !new RegExp(schema.pattern).test(input))throw Error(`Invalid ${field}`);
    if(schema.type==='array'){if(!Array.isArray(input) || input.length>(schema.maxItems??Infinity))throw Error(`Invalid ${field}`);input.forEach((item,i)=>check(schema.items,item,field+'.'+i));}
    if(schema.type==='boolean' && typeof input!=='boolean')throw Error(`Invalid ${field}`);
    if(schema.type==='null' && input!==null)throw Error(`Invalid ${field}`);
    if(['number','integer'].includes(schema.type) && (!Number.isFinite(input) || input<schema.minimum || input>schema.maximum || schema.type==='integer' && !Number.isInteger(input)))throw Error(`Invalid ${field}`);
  };
  if(!schemas[method])throw Error('Unknown desktop method');
  check(schemas[method],value??{},'arguments');
  if(method==='conversation-action' && ['view','scroll'].includes(value.action) && !value[value.action==='view'?'view':'position'])throw Error('Missing conversation action argument');
  if(method==='conversation-action' && value.action==='draft-set' && typeof value.text!=='string')throw Error('Missing draft text');
  if(method==='conversation-action' && value.action==='file-changes' && value.seq===undefined)throw Error('Missing change sequence');
  if(method==='conversation-action' && value.action==='tool-list' && !value.callId)throw Error('Missing tool call ID');
  if(method==='conversation-action' && value.action==='apply-prompt-template' && !value.template)throw Error('Missing prompt template ID');
  if(method==='feedback-action' && value.action==='draft' && typeof value.text!=='string')throw Error('Missing feedback text');
  if(method==='right-sidebar' && value.action==='open-change' && (value.seq===undefined||value.index===undefined))throw Error('Missing change coordinates');
  if(method==='right-sidebar' && value.action==='open-file' && !value.path)throw Error('A project file path is required');
  if(method==='settings-open' && value?.editor && value.section!=='general')throw Error('Editors belong to General settings');
  if(method==='workbench-action'){
    if(value.action==='task-section' && (!value.group || value.expanded===undefined))throw Error('A task section and expanded state are required');
    if(value.action==='manual-open' && !value.manualId)throw Error('Missing manual ID');
    const fields={'spec-edit':'fields','spec-sources':'sources','detail-open':'detail','report-open':'path','report-jump':'line','file-tab':'index','task-prepare':'task','task-open':'mode','focus-section':'section','scroll-section':'section','set-view-options':'options','execution-event-open':'eventId','issue-locate':'issueId','optimization-parameter-edit':'parameterName'};
    if(fields[value.action] && value[fields[value.action]]===undefined)throw Error('Missing '+fields[value.action]);
    if(value.action==='mission-prepare' && value.mode===undefined)throw Error('Missing mode');
    if(['select-open','select-option'].includes(value.action) && value.control===undefined)throw Error('Missing control');
    if(value.action==='select-option' && value.value===undefined)throw Error('Missing value');
    if(value.action==='metric-focus' && value.metric===undefined)throw Error('Missing metric');
    if(value.action==='stage-open' && value.stage===undefined)throw Error('Missing stage');
    if(['optimization-select','optimization-pin','optimization-expand','optimization-stage','optimization-source'].includes(value.action) && (!value.runId || !value.attempt))throw Error('Missing optimization run or attempt');
    if(value.action==='optimization-parameter-edit' && value.value===undefined)throw Error('Missing parameter value');
    if(['optimization-stage','optimization-source'].includes(value.action) && !value.qorStage)throw Error('Missing optimization stage');
    if(value.action==='optimization-source' && !value.qorMetric)throw Error('Missing optimization metric');
    if(value.action==='layout-focus' && (!value.kind || (['marker','path'].includes(value.kind) ? value.index===undefined : !value.value?.trim())))
      throw Error('Missing layout focus target');
    if(value.action==='layout-layer' && (!value.value || value.visible===undefined))throw Error('Missing layer visibility');
    if(value.action==='layout-layers' && value.expanded===undefined)throw Error('Missing layer panel state');
    if(value.action==='layout-overlays' && value.expanded===undefined)throw Error('Missing overlay panel state');
    if(value.action==='layout-layer-preset' && !['all','metal','instances'].includes(value.value))throw Error('Invalid layer preset');
    if(value.action==='layout-heatmap' && !['none','density','congestion'].includes(value.value))throw Error('Invalid layout heatmap');
  }
}
const layoutExportTimeoutMs=32*60*1000;
const sshLayoutTimeoutMs=43*60*1000;
const sshEvidenceTimeoutMs=12*60*60*1000;
module.exports={methods,presentationMethods,descriptions,tabs,legacyTabs:{delivery:'overview'},schemas,validate,sshEvidenceTimeoutMs,layoutExportTimeoutMs,sshLayoutTimeoutMs};
