// All application actions go through the authenticated HTTP API. Playwright
// launches the selected build and observes the rendered page for assertions.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const desktop=path.resolve(__dirname,'..');

function launchChipGO(data) {
  const env={...process.env,EDA_STUDIO_TEST_DATA:data,EDA_WORKSPACE:path.dirname(desktop)};
  delete env.ELECTRON_RUN_AS_NODE;
  const target=env.EDA_TEST_EXE
    ? {executablePath:env.EDA_TEST_EXE,args:[]}
    : {args:[path.join(desktop,'src/main.cjs')]};
  return electron.launch({...target,cwd:desktop,env});
}

test('SSH execution settings use the operator API and fit the bilingual workbench',async({},testInfo)=>{
  test.setTimeout(150000);
  const data=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'chipgo-ssh-ui-'));
  const app=await launchChipGO(data);
  try {
    const page=await app.firstWindow();
    const directory=path.join(data,'dsh-home/eda-agent-api');
    const discovery=path.join(directory,'connection.json');
    await expect.poll(()=>fs.existsSync(discovery),{timeout:120000}).toBe(true);
    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    const connection=JSON.parse(fs.readFileSync(discovery));
    const request=async(route,body,operator=true)=>{
      const headers={Authorization:'Bearer '+fs.readFileSync(connection.tokenFile,'utf8').trim(),
        'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()};
      if(operator)headers['X-EDA-Operator-Token']=fs.readFileSync(path.join(directory,'operator-token'),'utf8').trim();
      const response=await fetch(new URL(route,connection.url),{method:body?'POST':'GET',headers,
        body:body?JSON.stringify(body):undefined});
      return {status:response.status,value:await response.json()};
    };
    const native=async(method,args={})=>{
      const submitted=await request('/v1/ui/desktop',{method,arguments:args});
      expect(submitted.status).toBe(202);
      let job;
      await expect.poll(async()=>{job=(await request(submitted.value.poll)).value;return job.status;}).toBe('succeeded');
      return job;
    };
    const route='/v1/ui/execution-target';
    expect((await request(route)).value.target.mode).toBe('local');
    const target={mode:'ssh',host:'eda-cloud',root:'/srv/eda/chipgo'};
    expect((await request(route,{action:'save',target},false)).status).toBe(403);
    expect((await request(route,{action:'save',target:{...target,host:'-oProxyCommand'}})).status).toBe(400);
    expect((await request(route,{action:'save',target})).value.target).toEqual(target);
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    for (const [locale,width,colorScheme,zoomFactor] of [['zh',1440,'light',1],['en',1000,'dark',1.25],['en',840,'dark',1.75]]) {
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await native('set-window',{width,height:900,zoomFactor});
      await native('navigate',{panel:'workbench',tab:'history'});
      const form=page.locator('[data-eda-execution-target=ssh]');
      const control='executionTargetMode';
      const trigger=form.locator('[data-eda-select=executionTargetMode] button[aria-haspopup=listbox]');
      await expect(trigger).toHaveText(locale==='zh'?'SSH 服务器':'SSH server');
      await native('workbench-action',{action:'select-open',control});
      const menu=form.getByRole('listbox');
      await expect(menu.getByRole('option')).toHaveText(locale==='zh'?['本机','SSH 服务器']:['Local','SSH server']);
      await expect(menu.getByRole('option',{selected:true})).toHaveText(locale==='zh'?'SSH 服务器':'SSH server');
      await expect(menu.getByRole('option',{selected:true})).toBeFocused();
      await expect.poll(()=>menu.evaluate(node=>{
        const box=node.getBoundingClientRect();
        return box.top>=0 && box.bottom<=innerHeight+1 && box.right<=innerWidth+1
          && parseFloat(getComputedStyle(node).borderTopLeftRadius)>0
          && [...node.querySelectorAll('[role=option]')].every(option=>{
            const row=option.getBoundingClientRect();
            return option.contains(document.elementFromPoint(row.left+row.width/2,row.top+row.height/2));
          });
      }),{message:'Both menu options are visible and reachable inside the scrolling panel'}).toBe(true);
      const capture=await native('capture');
      fs.writeFileSync(testInfo.outputPath(`ssh-menu-${locale}-${width}.png`),Buffer.from(capture.result.data,'base64'));
      await native('workbench-action',{action:'select-option',control,value:'local'});
      await expect(form.getByRole('textbox')).toHaveCount(0);
      await expect(trigger).toHaveText(locale==='zh'?'本机':'Local');
      await native('workbench-action',{action:'select-open',control});
      await native('workbench-action',{action:'select-option',control,value:'ssh'});
      await expect(form.getByRole('textbox').first()).toHaveValue('eda-cloud');
      await expect(form.getByRole('button',{name:locale==='zh'?'测试连接':'Test connection'})).toBeEnabled();
      expect(await form.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await native('workbench-action',{action:'focus-section',section:'environment'});
      expect(await form.locator('.eda-execution-target-fields').evaluate(group=>{
        const [host,root]=[...group.children].map(node=>node.getBoundingClientRect());
        const narrow=group.getBoundingClientRect().width<=380;
        return narrow ? root.top>host.bottom && Math.abs(host.width-root.width)<1
          : root.left>host.right && Math.abs(root.top-host.top)<1;
      })).toBe(true);
      const fields=form.locator('.eda-execution-target-fields');
      const columns=(await fields.boundingBox()).width<=380 ? 1 : 2;
      expect(await fields.evaluate(node=>getComputedStyle(node).gridTemplateColumns.split(' ').length)).toBe(columns);
      const frame=await native('capture');
      fs.writeFileSync(testInfo.outputPath(`ssh-settings-${locale}-${width}.png`),Buffer.from(frame.result.data,'base64'));
    }
    expect((await request(route,{action:'save',target:{...target,mode:'local'}})).value.target.mode).toBe('local');
  } finally {await app.close();}
});
test('SSH deferred evidence appears in the bilingual Flow workbench',async({},testInfo)=>{
  test.setTimeout(150000);
  const data=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'chipgo-ssh-evidence-ui-'));
  const project=path.join(data,'design');fs.mkdirSync(project);
  const app=await launchChipGO(data);
  const fixture=[];
  try {
    const page=await app.firstWindow();
    const dir=path.join(data,'dsh-home/eda-agent-api');
    const discovery=path.join(dir,'connection.json');
    await expect.poll(()=>fs.existsSync(discovery),{timeout:120000}).toBe(true);
    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    const connection=JSON.parse(fs.readFileSync(discovery));
    const request=async(route,body)=>{
      const response=await fetch(new URL(route,connection.url),{method:body?'POST':'GET',
        headers:{Authorization:'Bearer '+fs.readFileSync(connection.tokenFile,'utf8').trim(),
          'X-EDA-Operator-Token':fs.readFileSync(path.join(dir,'operator-token'),'utf8').trim(),
          'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()},
        body:body?JSON.stringify(body):undefined});
      return {status:response.status,value:await response.json()};
    };
    const native=async(method,args={})=>{
      const submitted=await request('/v1/ui/desktop',{method,arguments:args});
      expect(submitted.status).toBe(202);
      let job;
      await expect.poll(async()=>{job=(await request(submitted.value.poll)).value;return job.status;}).toBe('succeeded');
      return job;
    };
    const {value:session}=await request('/v1/sessions',{cwd:project});
    const suffix=crypto.randomBytes(6).toString('hex');
    const runId='run-ssh-evidence-'+suffix,tag='dsh-ssh-evidence-'+suffix,sessionId=session.id;
    const runtime=path.join(desktop,'eda/.runtime');
    const job=path.join(runtime,'runs',tag), sessionDir=path.join(runtime,'dsh',sessionId);
    fixture.push(job);
    const run=path.join(sessionDir,'runs',runId);fixture.push(run);
    const put=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};
    put(path.join(run,'run.json'),{runId,tag,sessionId,workspace:path.dirname(desktop),
      begin:{benchmark:'ssh-evidence-fixture',flowProfile:{id:'orfs',runtime:'ssh'}}});
    put(path.join(run,'state.json'),{status:'completed',tag,runId,engineState:{attempt:1}});
    put(path.join(job,'status.json'),{attempt:1,stage_index:3,failed:false});
    put(path.join(job,'ssh-status.json'),{state:'finished',target:'chipgo-test-host'});
    const sampleUsage=()=>put(path.join(job,'ssh-host-usage.json'),{observedAt:Date.now(),cpuPercent:62.4,memoryPercent:31.2});
    sampleUsage();
    const sample='attempt-01/power-fixture/window.vcd';
    const final='attempt-01/input/runs/flow/final/gds/design.gds';
    put(path.join(job,'ssh-artifacts.json'),{files:[{path:sample,kind:'waveform',bytes:16777216},
      {path:'attempt-01/verification-01/layout.lvsdb',kind:'verification',bytes:33554432}],
      deferredFinal:[{path:final,kind:'final',bytes:327923470}]});
    for (const stage of ['placement','cts']) {
      const view = {version:2,die:[0,0,10000,10000],core:[100,100,9900,9900],units:1000,
        layers:['metal1'],instances:[['cell_'+stage,100,100,4000,4000]],nets:[['clk',[[0,[200,200,9500,400]]]]]};
      const file=path.join(job,'attempt-01','ssh-layout-'+stage+'.json.gz');
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,require('node:zlib').gzipSync(JSON.stringify(view)));
    }
    const route='/v1/ui/ssh-evidence';
    const body={sessionId,runId,action:'list'};
    expect((await request(route,{...body,query:'window'})).value.files).toEqual([{path:sample,kind:'waveform',bytes:16777216}]);
    expect((await request(route,{...body,query:'design.gds'})).value.files).toEqual([{path:final,kind:'final',bytes:327923470}]);
    expect((await request(route,{...body,runId:'run-unowned'})).status).toBe(404);
    put(path.join(job,sample),{fixture:'previously downloaded'});
    expect((await request(route,{...body,action:'download',path:sample})).value).toMatchObject({path:sample,alreadyLocal:true});
    expect((await native('ssh-evidence',{...body,action:'download',path:sample})).result)
      .toMatchObject({path:sample,alreadyLocal:true});
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    for (const [locale,width] of [['zh',1440],['en',900]]) {
      await native('set-locale',{locale});
      await native('set-window',{width,height:900,zoomFactor:1});
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'flow'});
      const gauges=page.locator('.eda-wb-header [data-eda-host-usage]');
      await expect(gauges).toHaveAttribute('data-eda-host-usage','last');
      await expect(gauges).not.toContainText(/上次|Last/);
      await expect(gauges.getByRole('progressbar',{name:locale==='zh'?'服务器 CPU 占用率':'Server CPU usage'})).toHaveAttribute('aria-valuenow','62');
      await expect(gauges).toContainText(locale==='zh'?'内存 31%':'RAM 31%');
      expect(await gauges.evaluate(node=>{
        const row = node.parentElement;
        const bounds = node.getBoundingClientRect();
        const clock = row.querySelector('.eda-current-clock').getBoundingClientRect();
        return Math.abs(bounds.left-row.getBoundingClientRect().left)<=1 && bounds.right<=clock.left;
      })).toBe(true);
      await page.locator('.eda-wb-header').screenshot({path:testInfo.outputPath('ssh-host-'+locale+'.png')});
      const evidence=page.locator('[data-eda-ssh-evidence]');
      await expect(evidence.locator('summary')).toHaveText(locale==='zh'?'SSH 远端文件':'SSH remote files');
      await native('workbench-action',{action:'ssh-evidence-open'});
      await expect(evidence.getByRole('row').filter({hasText:'window.vcd'})).toBeVisible();
      expect(await evidence.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await evidence.screenshot({path:testInfo.outputPath(`ssh-deferred-${locale}.png`)});
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'overview'});
      await native('workbench-action',{action:'focus-section',section:'layout'});
      await native('workbench-action',{action:'select-option',control:'layoutCheckpoint',value:'placement'});
      await native('workbench-action',{action:'layout-focus',kind:'instance',value:'cell_placement'});
      const layout=page.locator('[data-eda-workbench-implementation]').first();
      await expect(layout.locator('[data-eda-layout-canvas]')).toHaveAttribute('data-eda-layout-focus','instance');
      await expect(layout.locator('[data-eda-select="layoutCheckpoint"]')).toContainText(locale==='zh'?'布局快照':'Placement snapshot');
      expect(await layout.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await layout.screenshot({path:testInfo.outputPath('ssh-layout-'+locale+'.png')});
    }
    put(path.join(run,'state.json'),{status:'running',tag,runId,engineState:{attempt:1}});
    put(path.join(run,'heartbeat.json'),{at:Date.now(),pid:process.pid});
    put(path.join(job,'ssh-status.json'),{state:'running',target:'chipgo-test-host'});
    sampleUsage();
    await native('workbench-action',{action:'refresh'});
    await expect(page.locator('.eda-wb-header [data-eda-host-usage]')).toHaveAttribute('data-eda-host-usage','live');
    put(path.join(job,'ssh-status.json'),{state:'reconnecting',target:'chipgo-test-host'});
    await native('workbench-action',{action:'refresh'});
    await expect(page.locator('.eda-wb-header [data-eda-host-usage]')).toHaveAttribute('data-eda-host-usage','last');
    put(path.join(run,'run.json'),{runId,tag,sessionId,begin:{flowProfile:{id:'orfs',runtime:'local'}}});
    await native('workbench-action',{action:'refresh'});
    await expect(page.locator('.eda-wb-header [data-eda-host-usage]')).toHaveCount(0);
  } finally {
    await app.close();
    for(const file of fixture)fs.rmSync(file,{recursive:true,force:true});
  }
});
test('ChipGO API covers native view, locale, reports, drafts, geometry and capture',async()=>{
  test.setTimeout(480000);
  const data=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'chipgo-api-'));
  const project=path.join(data,'design');fs.mkdirSync(project);
  fs.writeFileSync(path.join(project,'chip.v'),'module chip(input clk,output q); assign q=clk; endmodule');
  const systemVerilog='module counter(input logic clk);\n  always_ff @(posedge clk) $display("<input>");\nendmodule\n' + '// ' + 'signal_name '.repeat(100) + '\n';
  fs.writeFileSync(path.join(project,'counter.sv'),systemVerilog);
  fs.writeFileSync(path.join(project,'info.yaml'),'name: SYNTHETIC_INPUT_PREVIEW\nclock: 20\n');
  const app=await launchChipGO(data);
  try{
    const page=await app.firstWindow(),errors=[];page.on('pageerror',error=>errors.push(error.message));
    const directory=path.join(data,'dsh-home/eda-agent-api');
    await expect.poll(()=>fs.existsSync(path.join(directory,'connection.json')),{timeout:120000}).toBe(true);
    // Startup recovery can replace the Host and its API port before the workbench is ready.
    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    const connection=JSON.parse(fs.readFileSync(path.join(directory,'connection.json')));
    const headers={Authorization:'Bearer '+fs.readFileSync(connection.tokenFile,'utf8').trim(),'X-EDA-Operator-Token':fs.readFileSync(path.join(directory,'operator-token'),'utf8').trim(),'Content-Type':'application/json'};
    const request=async(route,body,operator=true)=>{
      const url=new URL(route,connection.url);
      const method=body?'POST':'GET';
      const options={method,headers:{...headers,...(!operator?{'X-EDA-Operator-Token':''}:{}),'Idempotency-Key':crypto.randomUUID()},body:body?JSON.stringify(body):undefined};
      let response;
      for(let attempt=0;;attempt++){
        try {
          response=await fetch(url,options);
          break;
        } catch(error) {
          const code=error.cause?.code;
          // A local port collision occurs before Windows sends the request.
          if(process.platform!=='win32'||code!=='EADDRINUSE'||attempt>=2){
            throw Error(`${method} ${route}: ${error.message} (${code??'unknown transport error'})`,{cause:error});
          }
          await new Promise(resolve=>setTimeout(resolve,200*(attempt+1)));
        }
      }
      const value=await response.json();return {status:response.status,value};
    };
    const native=async(method,args={},allowFailure=false)=>{
      const started=await request('/v1/ui/desktop',{method,arguments:args});expect(started.status).toBe(202);
      let job;
      await expect.poll(async()=>{job=(await request(started.value.poll)).value;return ['succeeded','failed','interrupted'].includes(job.status);},{timeout:45000}).toBe(true);
      if(!allowFailure)expect(job.status,job.error?.message||job.result?.error).toBe('succeeded');
      return job;
    };
    const rpc=async(endpoint,args)=>{
      for(let attempt=0;attempt<3;attempt++){
        const result=await request('/v1/ui/call',{endpoint,args});
        if(result.value.ok)return result.value.value;
        if(endpoint!=='workspace/create'||!result.value.error?.message?.includes('EPERM')||attempt===2)throw Error(JSON.stringify(result.value));
        await new Promise(resolve=>setTimeout(resolve,300));
      }
    };
    const catalog=(await request('/v1/ui/capabilities')).value;
    const restricted=await request('/v1/sessions',{cwd:path.dirname(desktop)});
    expect(restricted.status).toBe(403);
    expect(JSON.stringify(restricted.value)).toContain('CHIPGO_SOURCE_PROTECTED');
    expect(catalog.methods.length).toBeGreaterThan(100);
    for(const name of ['navigate','capture','compare-runs','set-locale','storage-info','install-update','dismiss-dialog'])expect(catalog.desktop.methods).toContain(name);
    expect((await request('/v1/ui/capabilities',undefined,false)).status).toBe(403);
    expect((await native('bootstrap')).result.productName).toBe('ChipGO');
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    await native('settings-open');
    const settings=page.locator('[data-shortcut-modal="settings"]');
    await expect(settings).toBeVisible();
    await native('dismiss-dialog');
    await expect(settings).toHaveCount(0);
    const workspace=(await rpc('workspace/create',{request:{path:project}})).workspace;
    const session=await rpc('session/create',{request:{workspaceId:workspace.workspaceId}});
    const sid=session.sessionId;
    await rpc('session/rename',{request:{sessionId:sid,title:'ChipGO API regression'}});
    await native('navigate',{panel:'workbench',sessionId:sid,tab:'spec'});
    expect((await native('view-state')).result.value.workbench.sessionId.replace(/^session-/,'' )).toBe(sid.replace(/^session-/,''));
    const spec={top:'chip',clock:'clk',periodNs:20,functionalSpec:'API regression only; do not execute EDA.'};
    const saved=await native('write-spec',{cwd:project,spec});expect(saved.result.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(project,'eda-spec.json'),'utf8'))).toMatchObject(spec);
    const inputPreview=await native('read-design-input',{cwd:project,path:'info.yaml'});
    expect(inputPreview.result.value.text).toContain('SYNTHETIC_INPUT_PREVIEW');
    expect((await native('read-design-input',{cwd:project,path:'../Preferences'},true)).status).toBe('failed');
    await native('workbench-action',{action:'refresh'});
    const badRun=await native('navigate',{panel:'workbench',sessionId:sid,runId:'run-not-owned',tab:'delivery'},true);expect(badRun.status).toBe('failed');
    const badZoom=await native('set-window',{zoomFactor:12},true);expect(badZoom.status).toBe('failed');
    const badField=await native('navigate',{eval:'process.exit()'},true);expect(badField.status).toBe('failed');
    await native('workbench-action',{action:'task-prepare',task:{cwd:project,sessionId:sid,prompt:'API_DRAFT_ONLY_DO_NOT_SEND'}});
    await expect(page.locator('[contenteditable=true][role=textbox]').first()).toContainText('API_DRAFT_ONLY_DO_NOT_SEND');
    await native('navigate',{panel:'workbench',sessionId:sid,tab:'overview'});
    const options=await native('workbench-action',{action:'set-view-options',options:{layoutZoom:1.5,memoryQuery:'api',issueSeverity:'pending'}});
    expect(options.result.value.viewOptions.layoutZoom).toBe(1.5);
    expect((await native('workbench-action',{action:'result-summary'})).result.value.text).toBe('');
    await expect(page.locator('[data-eda-acceptance]')).toHaveCount(0);
    await expect(page.locator('[data-eda-workbench-implementation]')).toHaveCount(0);
    // Synthetic presentation data only. Business operations still use HTTP;
    // this fixture avoids Docker/PDK/model dependencies for geometry checks.
    for(let i=0;i<40;i++)fs.writeFileSync(path.join(project,`input_${i}.v`),'// SYNTHETIC UI FIXTURE\n');
    const fixture=fs.mkdtempSync(path.join(desktop,'eda/.runtime/chipgo-ui-'));
    fs.writeFileSync(path.join(fixture,'layout.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'));
    const stateId=sid.startsWith('session-')?sid:'session-'+sid;
    const taskDir=path.join(desktop,'eda/.runtime/dsh',stateId,'task');fs.mkdirSync(taskDir,{recursive:true});
    const requirement={requirementsStatus:'confirmed',version:1,requirements:{top:'chip',clock:'clk',period:20,definition:{functionalSpec:'Latch the input on each rising clock edge.',interfaceSpec:'rst_n active-low synchronous reset; ui_in[7:0] input.'},acceptance:{source:'self-test-only',contract:{testbench:'tb/chip.v'}}}};
    requirement.sourceFolder=project;
    requirement.workFolder=path.join(taskDir,'work-v1');
    fs.mkdirSync(path.join(requirement.workFolder,'src'),{recursive:true});
    const draftVerilog=[
      '`default_nettype none',
      '// module and always in this comment are plain comment text.',
      'module draft_only(input wire clk, input wire rst_n, output reg [7:0] count);',
      '  localparam [7:0] RESET_VALUE = 8\'h00;',
      '  always @(posedge clk or negedge rst_n) begin',
      '    if (!rst_n) count <= RESET_VALUE;',
      '    else count <= count + 8\'d1;',
      '  end',
      '  initial $display("draft_only");',
      'endmodule',
      ...Array(24).fill('// Additional lines for preview scrolling.'),
      '',
    ].join('\n');
    fs.writeFileSync(path.join(requirement.workFolder,'src/generated.v'),draftVerilog);
    fs.writeFileSync(path.join(taskDir,'task.json'),JSON.stringify(requirement));
    const draftInputs=await native('list-design-inputs',{cwd:project,sessionId:sid});
    expect(draftInputs.result.entries.find(row=>row.relPath==='src/generated.v').origin).toBe('session-draft');
    expect((await native('read-design-input',{cwd:project,sessionId:sid,path:'src/generated.v'})).result.value.text).toContain('module draft_only');
    expect((await native('list-design-inputs',{cwd:project})).result.entries.some(row=>row.relPath==='src/generated.v')).toBe(false);
    fs.writeFileSync(path.join(taskDir,'memory.jsonl'),Array.from({length:64},(_,i)=>JSON.stringify({kind:i%2?'repair':'finding',taskVersion:1,run:'synthetic-ui-run',at:new Date(Date.UTC(2026,10,4,0,i)).toISOString(),text:`SYNTHETIC_MEMORY_${i}: 工程经验完整正文 / Full engineering memory. ${'Timing constraints and routing evidence. '.repeat(12)}`,evidence:['check_0.rpt']})).join('\n')+'\n');
    const row={id:'synthetic-ui-run',tag:'SYNTHETIC_UI_FIXTURE',sessionId:stateId,source:'dsh-durable',state:'completed',currentStage:'verification',verdictPassed:true,attempts:1,evidenceDir:path.relative(path.dirname(desktop),fixture).replaceAll('\\','/'),layoutPath:'layout.png',metrics:{area:100,setup:1,hold:0.1,violations:0},power:{totalW:0.001,measurementType:'vectorless'},artifacts:Object.fromEntries(['gds','def','lef','nl','odb','sdc'].map(kind=>[kind,{path:'chip.'+kind,bytes:100}]))};
    row.benchmark='SYNTHETIC_chip_with_a_long_top_module_name';row.summary={seconds:834};
    row.layoutPath=row.evidenceDir+'/layout.png';
    row.sessionStateDir='desktop/eda/.runtime/dsh/'+stateId;
    row.reportFiles=Array.from({length:28},(_,index)=>({name:`check_${index}.rpt`,relPath:`check_${index}.rpt`,bytes:64,kind:'timing'}));
    for(const report of row.reportFiles)fs.writeFileSync(path.join(fixture,report.relPath),'SYNTHETIC_REPORT_FIXTURE\n');
    const runEvidence='{"passed":true,"checkpoint":3,"exactInteger":9007199254740993}\n';
    const eventLine=JSON.stringify({kind:'checkpoint',detail:'SYNTHETIC_JSONL_EVIDENCE '.repeat(5)});
    fs.writeFileSync(path.join(fixture,'summary.json'),runEvidence);
    fs.writeFileSync(path.join(fixture,'events.jsonl'),(eventLine+'\n').repeat(25000)+'{"kind":"end"}\n');
    row.engineering={steps:[{name:'SYNTHETIC tool step',status:'output-recorded',seconds:2}],timing:[{corner:'tt',setup:1,hold:0.1}],paths:Array.from({length:20},(_,index)=>({startpoint:`u_start_${index}/Q`,endpoint:`u_end_${index}/D`,slack:1,group:'clk',reportPath:'check_0.rpt'})),markers:[]};
    for(const kind of ['def','lef','nl','sdc'])fs.writeFileSync(path.join(fixture,'chip.'+kind),'SYNTHETIC_ARTIFACT_'+kind+'\n');
    row.artifacts.nl.path='SYNTHETIC_chip_with_an_engineering_deliverable_name_that_must_remain_readable.nl.v';
    fs.writeFileSync(path.join(fixture,row.artifacts.nl.path),'SYNTHETIC_LONG_NETLIST\n');
    fs.appendFileSync(path.join(fixture,'chip.def'),'# large bounded artifact preview\n'.repeat(100000));
    const analysis={requirementHash:'SYNTHETIC_HASH',image:'SYNTHETIC_IMAGE',pdk:'nangate45',pdkRevision:'rev1',library:'NangateOpenCellLibrary',period:20,corners:['ss','tt'],activity:'default',powerMethod:'OpenSTA',powerCorner:'tt',coverage:'full'};
    fs.writeFileSync(path.join(fixture,'qor-fixture.json'),'{\n  "setup_wns": -0.12\n}\n');
    row.attemptRows=[1,2].map(n=>{
      const setup={value:n===1 ? .12 : -.12,unit:'ns',corner:'typical',source:{path:'qor-fixture.json',field:'setup_wns'}};
      const placement={status:n===1?'completed':'failed',metrics:{setup_wns:setup}};
      return {n,verdictPassed:n===1,metrics:{area:110-n*5,setup:n,hold:.1},power:{totalW:.001},violations:0,analysis,optimization:{stages:{placement}}};
    });
    const baseline={...row,id:'synthetic-baseline',tag:'SYNTHETIC_BASELINE'};
    baseline.attemptRows=[row.attemptRows[0]];baseline.attempts=1;
    row.engineering.timing=Array.from({length:30},(_,i)=>({corner:'corner-'+i,setup:1+i,hold:.1}));
    row.engineering.paths=row.engineering.paths.map((record,i)=>({...record,type:i%2?'min':'max',slack:20-i,arrival:1,required:2}));
    await app.evaluate(({ipcMain},{root,row,baseline})=>{globalThis.__edaSummaryReads=0;ipcMain.removeHandler('eda-desktop:read-workbench-summary');ipcMain.handle('eda-desktop:read-workbench-summary',()=>{globalThis.__edaSummaryReads++;return {ok:true,workspace:root,summary:{status:'ok',rows:[row,baseline],sessions:[]}};});},{root:path.dirname(desktop),row,baseline});
    await native('navigate',{panel:'workbench',sessionId:sid,runId:row.id,tab:'overview'});
    // The fixture was written outside the app after its first directory scan.
    // Read it now instead of depending on the background cache expiring.
    await native('workbench-action',{action:'refresh'});
    await native('set-window',{width:1440,height:860,zoomFactor:1});
    await native('set-locale',{locale:'zh'});
    await native('workbench-action',{action:'detail-open',detail:'input:overview:counter.sv'});
    await expect(page.getByRole('button',{name:'在右侧栏打开'})).toBeVisible();
    await native('workbench-action',{action:'preview-in-sidebar'});
    const sidebar=page.locator('[data-eda-file-sidebar]');
    const sidebarCode=sidebar.locator('.eda-file-document:visible .eda-report-line code');
    const sidebarText=()=>sidebarCode.allTextContents().then(lines=>lines.join('\n'));
    await expect(sidebar.getByRole('tab',{name:'counter.sv',exact:true,selected:true})).toBeVisible();
    await expect.poll(sidebarText).toBe(systemVerilog.replace(/\n$/,''));
    const keyword=sidebarCode.locator('span[style*="token-keyword"]').first();
    await expect(keyword).toBeVisible();
    expect(await keyword.evaluate(node=>getComputedStyle(node).color)).not.toBe(await sidebarCode.first().evaluate(node=>getComputedStyle(node).color));
    expect(await sidebarCode.first().evaluate(node=>getComputedStyle(node).fontFamily)).toContain('Cascadia');
    await expect(page.locator('.eda-detail-dialog:modal')).toHaveCount(0);
    await expect(page.locator('[data-eda-workspace-island]')).toBeVisible();
    const sidebarMode=async action=>(await native('right-sidebar',{action})).result.value.mode;
    expect(await sidebarMode('state')).toBe('push');
    await expect.poll(()=>sidebar.evaluate(node=>{
      const {left,top}=node.getBoundingClientRect();
      const body=document.querySelector('[data-eda-workspace-island]').getBoundingClientRect();
      const header=document.querySelector('.eda-wb-header').getBoundingClientRect();
      const scroll=node.querySelector('.eda-file-sidebar-scroll');
      return {
        aligned:Math.abs(header.top-top)<=1,
        separated:[body,header].every(island=>Math.abs(left-island.right-10)<=1),
        scrolls:scroll.scrollWidth>scroll.clientWidth,
      };
    })).toEqual({aligned:true,separated:true,scrolls:true});
    const captureSidebar=async name=>{
      const shot=(await native('capture')).result;
      fs.writeFileSync(path.join(data,name+'.png'),Buffer.from(shot.data,'base64'));
    };
    await captureSidebar('file-sidebar-zh');
    expect(await sidebarMode('fullscreen')).toBe('fullscreen');
    await expect(page.locator('.pI_x6G_centerCol')).toHaveAttribute('inert','');
    expect(await sidebarMode('restore')).toBe('push');
    await native('navigate',{panel:'workbench',tab:'overview'});
    await native('workbench-action',{action:'detail-open',detail:'artifact-nl'});
    await expect(page.locator('[data-eda-open-file-sidebar]')).toBeVisible();
    await native('workbench-action',{action:'preview-in-sidebar'});
    await expect(sidebar.getByRole('tab',{name:row.artifacts.nl.path,exact:true,selected:true})).toBeVisible();
    await expect(sidebarCode.first()).toHaveText('SYNTHETIC_LONG_NETLIST');
    await native('set-locale',{locale:'en'});
    await native('navigate',{panel:'workbench',tab:'issues'});
    await native('workbench-action',{action:'report-open',path:'summary.json'});
    await expect(page.getByRole('button',{name:'Open in right sidebar'})).toBeVisible();
    await native('workbench-action',{action:'preview-in-sidebar'});
    await expect.poll(sidebarText).toBe(runEvidence.replace(/\n$/,''));
    await native('set-window',{width:840,height:760,zoomFactor:1.25});
    const frame=page.locator('.pI_x6G_frame');
    await expect(frame).toHaveAttribute('data-eda-rightbar-mode','fullscreen');
    await expect(sidebar.locator('[data-eda-file-fullscreen]')).toBeHidden();
    await frame.evaluate(async node=>Promise.allSettled(node.getAnimations({subtree:true})
      .filter(animation=>animation.transitionProperty).map(animation=>animation.finished)));
    await expect.poll(()=>sidebar.evaluate(node=>{
      const {right}=node.getBoundingClientRect();
      const frameRight=node.closest('.pI_x6G_frame').getBoundingClientRect().right;
      const close=node.querySelector('button:last-child').getBoundingClientRect();
      return {fits:Math.abs(frameRight-right-10)<=1,closeVisible:close.right<frameRight};
    })).toEqual({fits:true,closeVisible:true});
    await captureSidebar('file-sidebar-en-narrow');
    expect(await sidebarMode('close')).toBe('closed');
    await expect(sidebar).toHaveCount(0);
    await native('set-window',{width:1440,height:860,zoomFactor:1});
    await native('navigate',{panel:'workbench',tab:'overview'});
    expect((await native('workbench-health')).result.ok).toBe(true);
    expect(errors).toEqual([]);
    await expect(page.locator('[data-eda-tab]')).toHaveCount(6);
    await expect(page.locator('[data-eda-tab=delivery]')).toHaveCount(0);
    await expect(page.locator('#eda-page-overview [data-eda-design-inputs]')).toHaveCount(0);
    await expect(page.locator('#eda-page-flow [data-eda-flow]')).toHaveCount(0);
    await native('navigate',{panel:'workbench',tab:'issues'});
    await expect(page.locator('[data-eda-report-files]')).toHaveCount(1);
    await native('navigate',{panel:'workbench',tab:'overview'});
    await expect(page.locator('[data-eda-acceptance-rail] [data-eda-gate]')).toHaveCount(5);
    // A global passing flag cannot fill missing per-check evidence.
    await expect(page.locator('[data-eda-gate-state=unknown]')).toHaveCount(4);
    for(const locale of ['zh','en']){
      let inputRowHeight=0;
      await native('set-window',{width:1440,height:860,zoomFactor:1});
      await native('set-locale',{locale});
      const isBeta=JSON.parse(fs.readFileSync(path.join(desktop,'package.json'),'utf8')).version.includes('-');
      const versionLabel=page.locator('.eda-workbench-status-version');
      await expect(versionLabel).toContainText(require('../package.json').version);
      if(isBeta)await expect(versionLabel).toContainText(locale==='zh'?'测试版':'Test build');
      await expect(page.locator('.eda-wb-header [data-eda-surface-tab=workbench]')).toHaveText(locale==='zh'?'工作台':'Workbench');
      await expect(page.locator('.pI_x6G_sidebarCol .eda-brand-wordmark')).toHaveAttribute('aria-label','ChipGO');
      await expect(page.locator('.eda-brand-name').first()).toHaveAttribute('alt','ChipGO');
      const brandAsset='data:image/svg+xml,'+encodeURIComponent(require('../assets/brand-mark.cjs').renderBrandMark());
      await expect(page.locator('.eda-product-mark.eda-brand-mark').first()).toHaveAttribute('src',brandAsset);
      await expect(page.locator('.eda-wb-header [data-eda-surface-tab=workbench] svg')).toBeVisible();
      await expect.poll(() => page.locator('.pI_x6G_sidebarCol .eda-brand-name').evaluate(element => {
        const rect = element.getBoundingClientRect();
        const logo = element.closest('.hHd-Xa_brandIdentity').querySelector('.eda-product-mark').getBoundingClientRect();
        const clippedBy = [];
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          const bounds = parent.getBoundingClientRect(), css = getComputedStyle(parent);
          if (['hidden', 'clip', 'auto', 'scroll'].includes(css.overflowX) && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1)) {
            clippedBy.push({element:parent.localName, className:parent.className, width:bounds.width, rightOverflow:rect.right - bounds.right});
          }
        }
        return {
          proportional: Math.abs(rect.height - logo.height) < 0.1,
          centered: Math.abs((rect.top + rect.bottom - logo.top - logo.bottom) / 2) <= 1,
          outlined: element.naturalWidth === 519 && element.naturalHeight === 140,
          clippedBy,
        };
      }), `${locale} sidebar brand after resize`).toEqual({proportional:true, centered:true, outlined:true, clippedBy:[]});
      for(const [width,zoomFactor] of [[1440,1],[1220,1],[1000,1.25],[840,1]]){
        await native('navigate',{panel:'workbench',sessionId:sid,runId:row.id,tab:'overview'});
        await native('set-window',{state:'maximized'});
        const geometry=await native('set-window',{width,height:860,zoomFactor});
        expect(geometry.result.contentBounds.width).toBe(width);
        expect(geometry.result.maximized).toBe(false);
        const headerBounds=await page.locator('.eda-wb-header').evaluate(root=>{const box=root.getBoundingClientRect();return [...root.querySelectorAll('.eda-wb-header-actions > button')].map(button=>({left:button.getBoundingClientRect().left,right:button.getBoundingClientRect().right,min:box.left,max:Math.min(box.right,innerWidth)}));});
        expect(headerBounds.every(box=>box.left>=box.min-1&&box.right<=box.max+1)).toBe(true);
        await expect(page.locator('.eda-wb-header-actions [data-eda-workbench-action=refresh]')).toHaveCount(0);
        await expect(page.locator('.eda-wb-header-actions [data-eda-runtime]')).toHaveCount(0);
        await expect(page.locator('.eda-wb-header-actions [data-eda-export-trajectory=button]')).toBeVisible();
        await expect(page.locator('[data-eda-detail-open=workbench-actions]')).toHaveCount(0);
        const resultStyle=await page.locator('[data-eda-decision]').evaluate(node=>{
          const workbench=node.closest('.eda-workbench');
          const title=getComputedStyle(node.querySelector('h3'));
          return {
            titleSize:title.fontSize,titleLeading:title.lineHeight,titleColour:title.color,
            iconBorder:getComputedStyle(node.querySelector('.eda-status-icon')).borderTopWidth,
            edge:node.closest('.eda-wb-shell').getBoundingClientRect().left-workbench.getBoundingClientRect().left,
          };
        });
        await expect(page.locator('[data-eda-decision]')).toHaveAttribute('data-eda-tone','warn');
        expect(resultStyle.titleSize).toBe('20px');
        expect(resultStyle.titleLeading).toBe('28px');
        expect(resultStyle.titleColour).toBe('rgb(20, 92, 172)');
        expect(resultStyle.iconBorder).toBe('0px');
        expect(Math.abs(resultStyle.edge)).toBeLessThan(1);
        await native('workbench-action',{action:'focus-section',section:'top'});
        await expect(page.locator('[data-eda-kpi]')).toHaveCount(6);
        await expect(page.locator('[data-eda-kpi=power] .eda-kpi-foot')).toHaveCount(0);
        await expect(page.locator('[data-eda-kpi=period] .eda-kpi-foot')).toHaveCount(0);
        const geometryFacts=await page.locator('[data-eda-workbench]').evaluate(root=>{
          const rect=node=>node.getBoundingClientRect(),middle=box=>box.y+box.height/2;
          const checks=[...root.querySelectorAll('.eda-engineering-checks > .eda-card')].map(rect);
          const delivery=[...root.querySelectorAll('.eda-delivery-pair > .eda-card')].map(rect);
          const overviewPairs=[checks,delivery].map(pair=>pair.map(({left,right})=>({left,right})));
          const summaryGap=rect(root.querySelector('.eda-kpi-grid')).top-rect(root.querySelector('#eda-page-overview .eda-status-banner')).bottom;
          const rail=root.querySelector('[data-eda-stage-rail]')||root.querySelector('.eda-stage-ledger');
          const stageRows=[...rail.querySelectorAll('[data-eda-stage]')];
          const ledgerReadable=stageRows.every(row=>{const box=rect(row);return ['.eda-stage-record-name','.eda-stage-record-state','.eda-stage-record-detail'].every(selector=>{const child=row.querySelector(selector),bounds=rect(child);return child.textContent.trim()&&bounds.left>=box.left-1&&bounds.right<=box.right+1;});});
          const kpiContentFits=[...root.querySelectorAll('[data-eda-kpi]')].every(tile=>{
            const box=rect(tile);
            return [...tile.children].every(child=>{
              const bounds=rect(child);
              return bounds.top>=box.top-1&&bounds.bottom<=box.bottom+1&&bounds.left>=box.left-1&&bounds.right<=box.right+1;
            });
          });
          const titleErrors=[...root.querySelectorAll('.eda-card-head')].filter(node=>node.getClientRects().length && node.querySelector('.eda-card-head-icon')).map(node=>Math.abs(middle(rect(node.querySelector('.eda-card-head-icon')))-middle(rect(node.querySelector('h2')))));
          return {overviewPairs,summaryGap,kpiContentFits,titleErrors,ledgerReadable,stageCount:stageRows.length,legacyDots:root.querySelectorAll('.eda-stage-dot').length,pageTitles:[...root.querySelectorAll('.eda-page-head h1')].filter(node=>node.getClientRects().length).length};
        });
        expect(geometryFacts.kpiContentFits).toBe(true);
        expect(Math.max(...geometryFacts.titleErrors)).toBeLessThan(1);
        expect(geometryFacts.ledgerReadable).toBe(true);
        expect(geometryFacts.stageCount).toBe(5);
        expect(geometryFacts.legacyDots).toBe(0);
        expect(geometryFacts.pageTitles).toBe(1);
        const [checks,delivery]=geometryFacts.overviewPairs;
        for (const [index, card] of checks.entries()) {
          expect(card.left).toBeCloseTo(delivery[index].left, 0);
          expect(card.right).toBeCloseTo(delivery[index].right, 0);
        }
        const compactHeight = await page.evaluate(() => matchMedia('(max-height: 680px)').matches);
        expect(geometryFacts.summaryGap).toBeCloseTo(compactHeight ? 8 : 12, 0);
        if (width===1440) expect(checks[1].left-checks[0].right).toBeCloseTo(12, 0);
        const successMarks=await page.locator('.eda-stage-record-row:is(.is-done,.is-pass) .eda-status-mark svg').evaluateAll(nodes=>nodes.map(node=>{const css=getComputedStyle(node),box=node.getBoundingClientRect();return {width:box.width,height:box.height,stroke:css.stroke,color:css.color};}));
        expect(successMarks.length).toBeGreaterThan(0);
        for (const mark of successMarks) {
          expect(mark.width).toBeCloseTo(12, 0);
          expect(mark.height).toBeCloseTo(12, 0);
          expect(mark.stroke).toBe(mark.color);
        }
        await native('navigate',{panel:'workbench',tab:'spec'});
        const {form,aside,inputs,constraints}=await page.locator('#eda-page-spec [data-eda-spec-studio]').evaluate(node=>{
          const bounds=selector=>node.querySelector(selector).getBoundingClientRect().toJSON();
          return {form:bounds('.eda-spec-form'),aside:bounds('.eda-spec-aside'),inputs:bounds('.eda-spec-inputs-card'),constraints:bounds('.eda-constraint-view')};
        });
        expect(Math.abs(inputs.height-constraints.height)).toBeLessThan(1);
        expect(form.width).toBeCloseTo(aside.width,0);
        if(Math.abs(form.top-aside.top)<1)expect(Math.abs(form.bottom-constraints.bottom)).toBeLessThan(1);
        await expect(page.locator('.eda-design-inputs .eda-file-row').filter({hasText:'input_39.v'})).toHaveCount(1);
        inputRowHeight=await page.locator('.eda-design-inputs .eda-file-row').first().evaluate(node=>node.getBoundingClientRect().height);
        const scroll=await native('workbench-action',{action:'scroll-section',section:'design-inputs',top:10000});
        expect(scroll.result.value.top).toBeGreaterThan(0);
        expect(scroll.result.value.scrollHeight).toBeGreaterThan(scroll.result.value.clientHeight);
        await native('workbench-action',{action:'scroll-section',section:'design-inputs',top:0});
        await native('navigate',{panel:'workbench',tab:'overview'});
        await native('dismiss-dialog');
        const capture=(await native('capture')).result;
        expect(capture.mediaType).toBe('image/png');expect(capture.width).toBeGreaterThan(0);
        fs.writeFileSync(path.join(data,`${locale}-${width}.png`),Buffer.from(capture.data,'base64'));
        expect(await page.locator('[data-eda-workbench]').evaluate(element=>element.scrollWidth<=element.clientWidth+2)).toBe(true);
        if(width===1000)await expect(page.locator('.eda-sidebar-version')).not.toBeVisible();
        const legacy=await native('navigate',{panel:'workbench',tab:'delivery'});
        expect(legacy.result.value.tab).toBe('overview');
        await expect(page.locator('.eda-layout-image')).toBeVisible();
        const artifactNames=await page.locator('[data-eda-artifact] .eda-artifact-path').evaluateAll(nodes=>nodes.map(node=>{const a=node.getBoundingClientRect(),b=node.closest('button').getBoundingClientRect();return {inside:a.left>=b.left&&a.right<=b.right+1,complete:node.scrollWidth<=node.clientWidth+1};}));
        expect(artifactNames.every(name=>name.inside&&name.complete)).toBe(true);
        await native('workbench-action',{action:'set-view-options',options:{layoutZoom:1,layoutPanX:0,layoutPanY:0}});
        const fittedWidth=await page.locator('.eda-layout-image').evaluate(image=>image.getBoundingClientRect().width);
        expect(fittedWidth).toBeGreaterThan(0);
        await native('workbench-action',{action:'set-view-options',options:{layoutZoom:1.75,layoutPanX:120,layoutPanY:-70}});
        const layoutFacts=await page.locator('[data-eda-layout-viewport]').evaluate((element,fitted)=>{
          const viewport=element.getBoundingClientRect(),image=element.querySelector('img'),bounds=image.getBoundingClientRect();
          const pair=[...document.querySelectorAll('.eda-delivery-pair > .eda-card')].map(node=>{const box=node.getBoundingClientRect();return {top:box.top,bottom:box.bottom};});
          return {x:(bounds.left+bounds.right-viewport.left-viewport.right)/2,y:(bounds.top+bounds.bottom-viewport.top-viewport.bottom)/2,zoom:bounds.width/fitted,pair};
        },fittedWidth);
        expect(layoutFacts.x).toBeCloseTo(120,0);expect(layoutFacts.y).toBeCloseTo(-70,0);expect(layoutFacts.zoom).toBeCloseTo(1.75,2);
        await expect(page.locator('[data-eda-layout-viewer]')).toHaveCSS('background-color','rgb(16, 24, 32)');
        const artifactCard=page.locator('[data-eda-workbench-artifacts]');
        await expect(artifactCard.locator('.eda-card-extra')).toHaveCount(0);
        const artifactRows=await artifactCard.locator('[data-eda-artifact]').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().toJSON()));
        expect(artifactRows).toHaveLength(6);
        expect(artifactRows.every((row,index)=>Math.abs(row.left-artifactRows[0].left)<1 &&
          Math.abs(row.width-artifactRows[0].width)<1 && (!index || row.top>=artifactRows[index-1].bottom))).toBe(true);
        if(Math.abs(layoutFacts.pair[0].top-layoutFacts.pair[1].top)<1){
          expect(Math.abs(layoutFacts.pair[0].bottom-layoutFacts.pair[1].bottom)).toBeLessThan(1);
        }else expect(layoutFacts.pair[1].top).toBeGreaterThanOrEqual(layoutFacts.pair[0].bottom);
        await native('workbench-action',{action:'set-view-options',options:{layoutZoom:1,layoutPanX:0,layoutPanY:0}});
        // Artifact tiles use real button semantics and the same named action as the API.
        await expect(page.locator('[data-eda-artifact=gds]')).toHaveAttribute('aria-haspopup','dialog');
        await native('workbench-action',{action:'detail-open',detail:'artifact-gds'});
        await expect(page.locator('[data-eda-detail=artifact-gds]')).toContainText('chip.gds');
        await expect(page.locator('[data-eda-detail=artifact-gds] img')).toBeVisible();
        expect((await native('view-state')).result.value.workbench.detail).toBe('artifact-gds');
        await native('dismiss-dialog');
        await expect(page.locator('[data-eda-detail=artifact-gds]')).toHaveCount(0);
        await native('workbench-action',{action:'detail-open',detail:'artifact-sdc'});
        await expect(page.locator('[data-eda-artifact-preview]')).toContainText('SYNTHETIC_ARTIFACT_sdc');
        expect(await page.locator('[data-eda-artifact-preview] code').evaluate(e=>getComputedStyle(e).fontFamily)).toContain('Cascadia');
        expect(await page.locator('[data-eda-artifact-preview] code').evaluate(e=>getComputedStyle(e).fontSize)).toBe('14px');
        const detailBounds=await page.locator('.eda-detail-dialog').evaluate(node=>{const b=node.getBoundingClientRect();return {left:b.left,right:b.right,top:b.top,bottom:b.bottom,w:innerWidth,h:innerHeight};});
        expect(detailBounds.left).toBeGreaterThanOrEqual(0);expect(detailBounds.right).toBeLessThanOrEqual(detailBounds.w+1);
        expect(detailBounds.top).toBeGreaterThanOrEqual(0);expect(detailBounds.bottom).toBeLessThanOrEqual(detailBounds.h+1);
        await native('workbench-action',{action:'detail-close'});
        await native('workbench-action',{action:'detail-open',detail:'artifact-def'});
        await expect(page.locator('[data-eda-artifact-preview]')).toContainText('SYNTHETIC_ARTIFACT_def');
        await native('workbench-action',{action:'detail-close'});
        await expect.poll(async ()=>(await native('view-state')).result.value.workbench?.availableDetails.map(item=>item.id) ?? []).toContain('artifact-sdc');
        const corners=await page.locator('[data-eda-workbench]').evaluate(root=>{
          return [...root.querySelectorAll('.eda-card,.eda-btn,.eda-kpi,.eda-pill,.eda-input')]
            .filter(node=>node.getClientRects().length)
            .map(node=>({
              className:node.className,
              radius:getComputedStyle(node).borderTopLeftRadius,
              expected:node.matches('.eda-kpi,.eda-input-preview-trigger')?'0px':node.matches('.eda-card')?'16px':'8px',
            }));
        });
        expect(corners.filter(item=>item.radius!==item.expected)).toEqual([]);
      }
      for (const tab of ['overview','issues','flow','ppa','spec','history']) {
        await native('navigate',{panel:'workbench',sessionId:sid,tab});
        await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready');
        const typography = await page.locator('[data-eda-workbench]').evaluate(element => {
          const visible = node => node.getClientRects().length > 0;
          const sizes = selector => [...element.querySelectorAll(selector)].filter(visible).map(node => parseFloat(getComputedStyle(node).fontSize));
          const buttons=[...element.querySelectorAll('.eda-btn:not(.eda-input-preview-trigger)')].filter(visible).map(node=>({height:node.getBoundingClientRect().height,y:parseFloat(getComputedStyle(node).paddingTop),x:parseFloat(getComputedStyle(node).paddingLeft)}));
          const headings=[...element.querySelectorAll('.eda-card-head')].filter(node=>visible(node) && node.querySelector('h2') && !node.closest('.eda-card .eda-card'));
          const alignments=[...element.querySelectorAll('.eda-table th,.eda-table td')].filter(node=>visible(node) && !node.closest('.eda-opt')).map(node=>({actual:getComputedStyle(node).textAlign,numeric:node.matches('.is-num')}));
          const tags=[...element.querySelectorAll('.eda-pill')].filter(visible).map(node=>({height:node.getBoundingClientRect().height,expected:node.matches('.eda-file-list > .eda-file-row > .eda-pill, .eda-spec-form > .eda-card-head .eda-pill')?20:36}));
          const recordAlignments=[...element.querySelectorAll('.eda-file-name,.eda-file-row > div,.eda-stage-columns,.eda-stage-record-name,.eda-stage-record-detail')].filter(visible).map(node=>getComputedStyle(node).textAlign);
          return {cells:sizes('.eda-table td'),body:sizes('.eda-file-name,.eda-artifact-path'),columnHeaders:sizes('.eda-table thead th'),rowHeaders:sizes('.eda-table tbody th'),headings:sizes('.eda-card-head h2'),overflow:element.scrollWidth > element.clientWidth + 2,buttons,alignments,tags,recordAlignments,missingIcons:headings.filter(node=>!node.querySelector('svg')).length};
        });
        expect(typography.cells.every(size => size === 13), `${locale}/${tab} table data`).toBe(true);
        expect(typography.body.every(size => size >= 14), `${locale}/${tab} body`).toBe(true);
        expect(typography.columnHeaders.every(size => size === 12), `${locale}/${tab} column headings`).toBe(true);
        expect(typography.rowHeaders.every(size => size === 13), `${locale}/${tab} row headings`).toBe(true);
        expect(typography.headings.every(size => size === 16), `${locale}/${tab} headings`).toBe(true);
        expect(typography.overflow, `${locale}/${tab} overflow`).toBe(false);
        expect(typography.buttons.every(button=>button.height>=35.99 && button.y>=7 && button.x===2*button.y),`${locale}/${tab} control insets: ${JSON.stringify(typography.buttons)}`).toBe(true);
        expect(typography.missingIcons).toBe(0);
        expect(typography.alignments.filter(cell=>cell.numeric).every(cell=>['right','end'].includes(cell.actual)),`${locale}/${tab} numeric columns`).toBe(true);
        expect(typography.alignments.filter(cell=>!cell.numeric).every(cell=>['left','start'].includes(cell.actual)),`${locale}/${tab} text columns`).toBe(true);
        expect(typography.tags.every(tag=>Math.abs(tag.height-tag.expected)<1),`${locale}/${tab} status and compact file-type heights`).toBe(true);
        expect(typography.recordAlignments.every(value=>value==='left'),`${locale}/${tab} left-aligned engineering records`).toBe(true);
        if(tab==='spec'){
          await expect(page.locator('.eda-input-preview-trigger').filter({hasText:'generated.v'}).locator('.eda-meta-pill')).toHaveText(locale==='zh'?'会话草稿':'Session draft');
          await native('workbench-action',{action:'detail-open',detail:'input:spec:src/generated.v'});
          const codePreview=page.locator('[data-eda-input-preview]');
          await expect(codePreview).toContainText('module draft_only');
          expect(await codePreview.textContent()).toBe(draftVerilog);
          const keyword=codePreview.getByText('module',{exact:true});
          const comment=codePreview.getByText('// module and always in this comment are plain comment text.',{exact:true});
          await expect(keyword).toHaveCSS('color','rgb(99, 52, 164)');
          await expect(comment).toHaveCSS('color','rgb(82, 103, 118)');
          const codeGeometry=await codePreview.evaluate(node=>{const rect=node.getBoundingClientRect();return {scrolls:node.scrollHeight>node.clientHeight, fits:rect.left>=0&&rect.right<=innerWidth+1,overflowX:getComputedStyle(node).overflowX,whiteSpace:getComputedStyle(node.querySelector('code')).whiteSpace,font:getComputedStyle(node.querySelector('code')).fontFamily};});
          expect(codeGeometry).toMatchObject({scrolls:true,fits:true,overflowX:'auto',whiteSpace:'pre',font:expect.stringContaining('Consolas')});
          const draftCapture=(await native('capture')).result;
          fs.writeFileSync(path.join(data,`draft-preview-${locale}.png`),Buffer.from(draftCapture.data,'base64'));
          await native('dismiss-dialog');
          await native('workbench-action',{action:'detail-open',detail:'input:spec:counter.sv'});
          await expect(codePreview.getByText('always_ff',{exact:true})).toHaveCSS('color','rgb(99, 52, 164)');
          expect(await codePreview.textContent()).toBe(systemVerilog);
          await expect(codePreview.locator('input')).toHaveCount(0);
          await native('dismiss-dialog');
          await native('workbench-action',{action:'detail-open',detail:'input:spec:info.yaml'});
          await expect(codePreview).toContainText('SYNTHETIC_INPUT_PREVIEW');
          await expect(codePreview.locator('span')).toHaveCount(0);
          await native('dismiss-dialog');
        }
        if(tab==='overview'){
          await expect(page.locator('#eda-page-overview [data-eda-workbench-evidence]')).toHaveCount(0);
          const summaryPreview=await native('workbench-action',{action:'report-open',path:'summary.json'});
          expect(summaryPreview.result.value).toMatchObject({text:runEvidence,truncated:false});
          await expect(page.locator('[data-eda-report-text] code')).toHaveText(runEvidence.replace(/\n$/,''));
          await native('workbench-action',{action:'report-close'});
          const eventsPreview=await native('workbench-action',{action:'report-open',path:'events.jsonl'});
          expect(eventsPreview.result.value.truncated).toBe(true);
          expect(eventsPreview.result.value.text.split('\n')[0]).toBe(eventLine);
          expect(Buffer.byteLength(eventsPreview.result.value.text)).toBeLessThanOrEqual(256*1024);
          expect(eventsPreview.result.value.text).not.toContain('{"kind":"end"}');
          await expect(page.locator('[data-eda-report-text] [data-file-line="1"]')).toBeVisible();
          const lastLine=await native('workbench-action',{action:'report-jump',line:25001});
          expect(lastLine.result.value).toMatchObject({first:25001,last:25001,total:25001});
          await expect(page.locator('[data-eda-report-text] [data-file-line="25001"] code')).toHaveText('{"kind":"end"}');
          expect(await page.locator('dialog.eda-modal').evaluate(el=>getComputedStyle(el.querySelector('.cm-liquid-reading-backing')||el).backgroundColor),
            'report text must have an opaque reading surface').not.toMatch(/rgba|transparent/);
          const evidenceShot=(await native('capture')).result;
          fs.writeFileSync(path.join(data,`jsonl-evidence-${locale}.png`),Buffer.from(evidenceShot.data,'base64'));
          await native('workbench-action',{action:'report-close'});
        }
        if(tab==='ppa'){
          await expect(page.locator('[data-eda-run-comparison]')).toBeVisible();
          await expect(page.locator('[data-eda-opt-targets]')).toBeVisible();
          await expect(page.locator('[data-eda-opt-attempt="2"]')).toContainText(locale==='zh'?'未通过':'Fail');
          await expect(page.locator('#eda-page-ppa')).not.toContainText(locale==='zh'?'先核对候选约束，再准备':'Check candidate constraints before preparing');
          await expect(page.locator('#eda-page-ppa')).not.toContainText(locale==='zh'?'仅同条件且不同尝试才计算变化':'Changes require different attempts with matched conditions');
          await expect(page.locator('[data-eda-opt-matrix]')).toBeVisible();
          await expect(page.locator('[data-eda-opt-pareto]')).toBeVisible();
          await expect(page.locator('[data-eda-opt-matrix] thead th')).toHaveCount(8);
          const numericHeading=await page.locator('.eda-opt-matrix th').nth(1).evaluate(node=>{
            const {textAlign,direction}=getComputedStyle(node);
            return textAlign==='right'||(textAlign==='end'&&direction==='ltr');
          });
          expect(numericHeading).toBe(true);
          await expect(page.locator('#eda-page-ppa')).not.toContainText(/screening.only/i);
          const order = await page.locator('#eda-page-ppa').evaluate(root =>
            !!(root.querySelector('[data-eda-run-comparison]').compareDocumentPosition(root.querySelector('[data-eda-opt-matrix]')) & Node.DOCUMENT_POSITION_FOLLOWING));
          expect(order).toBe(true);
          await native('workbench-action',{action:'optimization-pin',runId:row.id,attempt:1});
          await expect(page.locator('[data-eda-opt-metric=setup_wns] [data-eda-opt-regression]')).toHaveCount(1);
          await expect(page.locator('[data-eda-opt-metric=setup_wns] [data-eda-opt-regression]')).toContainText('-0.24');
          await native('workbench-action',{action:'optimization-source',runId:row.id,attempt:2,qorStage:'placement',qorMetric:'setup_wns'});
          await expect(page.locator('[data-eda-opt-source-field]')).toContainText('setup_wns');
          await native('workbench-action',{action:'report-close'});
          await native('workbench-action',{action:'focus-section',section:'top'});
          const ppaShot=(await native('capture')).result;fs.writeFileSync(path.join(data,`ppa-decisions-${locale}.png`),Buffer.from(ppaShot.data,'base64'));
          const removed=await native('workbench-action',{action:'detail-open',detail:'run-context'},true);
          expect(removed.status).toBe('failed');
          const hidden=await native('workbench-action',{action:'detail-open',detail:'artifact-gds'},true);
          expect(hidden.status).toBe('failed');
          const unknown=await native('workbench-action',{action:'detail-open',detail:'unknown'},true);
          expect(unknown.status).toBe('failed');
          await native('navigate',{panel:'workbench',tab:'overview'});
          await native('workbench-action',{action:'detail-open',detail:'artifact-gds'});
          await expect(page.locator('[data-eda-detail="artifact-gds"]')).toBeVisible();
          await native('navigate',{panel:'workbench',tab:'overview',runId:baseline.id});
          expect((await native('view-state')).result.value.workbench.detail).toBe(null);
          await expect(page.locator('.eda-detail-dialog')).toHaveCount(0);
          await native('navigate',{panel:'workbench',tab:'ppa'});
          await expect(page.locator('[data-eda-opt-attempt]')).toHaveCount(3);
          await expect(page.locator('#eda-page-ppa')).not.toContainText(locale==='zh'?'请选择两个不同的尝试':'Select two different attempts');
          await native('navigate',{panel:'workbench',tab:'ppa',runId:row.id});
        }
        if(tab==='issues'){
          const reportRowHeight=await page.locator('[data-eda-report-files] > .eda-file-row').first().evaluate(node=>node.getBoundingClientRect().height);
          expect(Math.abs(reportRowHeight-inputRowHeight)).toBeLessThan(1);
          await expect(page.locator('#eda-page-issues .eda-status-banner')).toHaveCount(0);
          await expect(page.locator('[data-eda-issue-acceptance]')).toBeVisible();
          await expect(page.locator('#eda-page-issues [data-eda-physical-locations]')).toHaveCount(1);
          await native('workbench-action',{action:'scroll-section',section:'timing',top:300});
          const timingHeader=await page.locator('[data-eda-scroll=timing]').evaluate(region=>{const r=region.getBoundingClientRect(),h=region.querySelector('th').getBoundingClientRect();return {scroll:region.scrollTop,top:h.top-r.top};});
          expect(timingHeader.scroll).toBeGreaterThan(0);expect(Math.abs(timingHeader.top)).toBeLessThan(3);
          const paths=await page.locator('[data-eda-path-kind=setup]').evaluateAll(nodes=>nodes.map(node=>Number(node.dataset.edaPathSlack)));
          expect(paths[0]).toBe(Math.min(...paths));
          const worstSlack=page.locator('[data-eda-path-kind=setup] .eda-location-slack').first();
          await expect(worstSlack.locator('span')).toHaveText(locale==='zh'?'最差裕量':'Worst slack');
          await expect(worstSlack.locator('strong')).toHaveText(`${paths[0].toFixed(3)} ns`);
          await expect(page.locator('[data-eda-physical-locations] details')).toHaveCount(0);
          for(const section of ['paths','reports']){
            const scrolled=await native('workbench-action',{action:'scroll-section',section,top:10000});
            expect(scrolled.result.value.top).toBeGreaterThan(0);
          }
          const opened=await native('workbench-action',{action:'report-open',path:'check_0.rpt'});
          expect(opened.result.value.text).toContain('SYNTHETIC_REPORT_FIXTURE');
          await native('workbench-action',{action:'report-close'});
        }
        if(tab==='flow'){
          await expect(page.locator('#eda-page-flow .eda-status-banner')).toHaveCount(0);
          await expect(page.locator('[data-eda-flow] > [data-eda-execution-timeline]:first-child')).toBeVisible();
          const flowGaps=await page.locator('[data-eda-flow]').evaluate(node=>{
            const cards=[...node.children];
            return cards.slice(1).map((card,index)=>card.getBoundingClientRect().top-cards[index].getBoundingClientRect().bottom);
          });
          // Fractional device pixels can differ by <0.0001 CSS px after zoom.
          expect(flowGaps.length).toBeGreaterThan(0);
          for(const gap of flowGaps)expect(gap).toBeCloseTo(12,2);
          await expect(page.locator('#eda-page-flow [data-eda-physical-locations]')).toHaveCount(0);
          await native('workbench-action',{action:'set-view-options',options:{memoryQuery:'',memoryKind:'all'}});
          await expect(page.locator('#eda-page-flow [data-eda-decision-memory]')).toContainText('SYNTHETIC_MEMORY_63');
          await expect(page.locator('#eda-page-flow [data-eda-engineering-mode=flow]')).toHaveCount(0);
          await expect(page.locator('#eda-page-flow')).not.toContainText('u_start_0/Q');
          await expect(page.locator('[data-eda-flow-next=delivery]')).toBeVisible();
          await expect(page.locator('[data-eda-flow]')).not.toContainText(locale==='zh'?'审查并准备恢复':'Review and prepare recovery');
          expect((await native('view-state')).result.value.workbench.flow.action).toBe('delivery');
          const delivered=await native('workbench-action',{action:'flow-next'});
          expect(delivered.result.value.submitted).toBe(false);
          expect((await native('view-state')).result.value.workbench.tab).toBe('overview');
          await native('navigate',{panel:'workbench',sessionId:sid,runId:row.id,tab:'flow'});
          await native('workbench-action',{action:'focus-section',section:'top'});
          const flowCapture=(await native('capture')).result;fs.writeFileSync(path.join(data,`flow-controls-${locale}.png`),Buffer.from(flowCapture.data,'base64'));
          await expect(page.locator('#eda-page-flow [data-eda-decision-memory]')).toBeVisible();
        }
        if(tab==='spec'){
          await expect(page.locator('[data-eda-task-summary]')).toHaveCount(0);
          const confirmed=page.locator('[data-eda-confirmed-spec]');
          await expect(confirmed).toBeVisible();
          await expect(confirmed.locator('[data-eda-spec-field=functionalSpec]')).toHaveValue(requirement.requirements.definition.functionalSpec);
          await expect(confirmed.locator('[data-eda-spec-field=testbench]')).toHaveValue('tb/chip.v');
          await expect(confirmed.locator('[data-eda-spec-field=functionalSpec]')).toHaveAttribute('readonly','');
          await expect(confirmed.locator('[data-eda-spec-field=pdk]')).toHaveValue('Nangate45');
          const formGaps=await page.locator('.eda-spec-form').evaluate(node=>[...node.children].slice(1).map(child=>child.getBoundingClientRect().top-child.previousElementSibling.getBoundingClientRect().bottom));
          expect(formGaps.every(gap=>Math.abs(gap-12)<1)).toBe(true);
          const directoryCenters=await page.locator('.eda-spec-directory > *').evaluateAll(nodes=>nodes.map(node=>{const box=node.getBoundingClientRect();return box.top+box.height/2;}));
          expect(Math.max(...directoryCenters)-Math.min(...directoryCenters)).toBeLessThan(1);
          const directoryLabelFits=await page.locator('.eda-spec-directory > .eda-hint').evaluate(node=>node.getBoundingClientRect().height<=parseFloat(getComputedStyle(node).lineHeight)+1);
          expect(directoryLabelFits).toBe(true);
          const specCapture=(await native('capture')).result;fs.writeFileSync(path.join(data,`spec-spacing-${locale}.png`),Buffer.from(specCapture.data,'base64'));
        }
        if(tab==='history'){
          await expect(page.locator('#eda-page-history [data-eda-engineering-mode=flow]')).toContainText('SYNTHETIC tool step');
          await native('workbench-action',{action:'set-view-options',options:{memoryQuery:'',memoryKind:'all'}});
          await expect(page.locator('#eda-page-history [data-eda-workbench-runs]')).toHaveCount(0);
          await expect(page.locator('#eda-page-history [data-eda-environment-check]')).toBeVisible();
          await expect(page.locator('#eda-page-history [data-eda-decision-memory]')).toHaveCount(0);
          await native('navigate',{panel:'workbench',tab:'flow'});
          await expect(page.locator('[data-eda-scroll=memory] [data-eda-detail-open]')).toHaveCount(64);
          for(const [width,zoomFactor] of [[1440,1],[1000,1.25]]){
            await native('set-window',{width,height:860,zoomFactor});
            await native('workbench-action',{action:'focus-section',section:'top'});
            await native('workbench-action',{action:'select-open',control:'run'});
            const runMenu=await page.locator('[data-eda-select=run] [role=listbox]').evaluate(node=>({radius:getComputedStyle(node).borderRadius,padding:getComputedStyle(node).padding}));
            await native('dismiss-dialog');
            await native('workbench-action',{action:'focus-section',section:'memory'});
            const openedKind=await native('workbench-action',{action:'select-open',control:'memoryKind'});
            expect(openedKind.result.value.options.map(option=>option.id).sort()).toEqual(['all','finding','repair']);
            const popup=page.locator('[data-eda-select=memoryKind] [role=listbox]');
            await expect(popup).toBeVisible();
            const menu=await popup.evaluate(node=>{const b=node.getBoundingClientRect(),css=getComputedStyle(node);return {radius:css.borderRadius,padding:css.padding,top:b.top,bottom:b.bottom,left:b.left,right:b.right,width:innerWidth,height:innerHeight};});
            expect(menu.radius).toBe(runMenu.radius);expect(menu.padding).toBe(runMenu.padding);
            expect(menu.top).toBeGreaterThanOrEqual(0);expect(menu.bottom).toBeLessThanOrEqual(menu.height+1);
            expect(menu.left).toBeGreaterThanOrEqual(0);expect(menu.right).toBeLessThanOrEqual(menu.width+1);
            const capture=(await native('capture')).result;fs.writeFileSync(path.join(data,`history-menu-${locale}-${width}.png`),Buffer.from(capture.data,'base64'));
            const invalid=await native('workbench-action',{action:'select-option',control:'memoryKind',value:'not-a-kind'},true);expect(invalid.status).toBe('failed');
            await native('workbench-action',{action:'select-option',control:'memoryKind',value:'repair'});
            await expect(page.locator('[data-eda-scroll=memory] [data-eda-detail-open]')).toHaveCount(32);
            await native('workbench-action',{action:'select-option',control:'memoryKind',value:'all'});
            const scrolled=await native('workbench-action',{action:'scroll-section',section:'memory',top:10000});expect(scrolled.result.value.top).toBeGreaterThan(0);
            await native('workbench-action',{action:'scroll-section',section:'memory',top:0});
            const detail=(await native('view-state')).result.value.workbench.availableDetails.find(entry=>entry.id.startsWith('memory:')).id;
            await native('workbench-action',{action:'select-open',control:'memoryKind'});
            await native('workbench-action',{action:'detail-open',detail});
            expect((await native('view-state')).result.value.workbench.select).toBe(null);
            await expect(page.locator('[data-eda-select=memoryKind] [role=listbox]')).toHaveCount(0);
            await expect(page.locator('.eda-detail-dialog')).toContainText('SYNTHETIC_MEMORY_63');
            await expect(page.locator('.eda-detail-dialog')).toContainText('check_0.rpt');
            const shot=(await native('capture')).result;fs.writeFileSync(path.join(data,`history-detail-${locale}-${width}.png`),Buffer.from(shot.data,'base64'));
            await native('dismiss-dialog');
            await expect(page.locator('.eda-detail-dialog')).toHaveCount(0);
          }
          await expect(page.locator('[data-eda-select=historyScope]')).toHaveCount(0);
          expect((await native('view-state')).result.value.workbench.viewOptions).not.toHaveProperty('historyScope');
        }
      }
      await native('set-window',{width:1000,height:900,zoomFactor:1.25});
      await native('workbench-action',{action:'task-open',mode:'spec'});
      const taskActions=await page.locator('.eda-task-dialog').evaluate(dialog=>{
        const d=dialog.getBoundingClientRect();
        const buttons=Array.from(dialog.querySelectorAll('footer button'));
        const inside=buttons.every(button=>{
          const b=button.getBoundingClientRect();
          return b.top>=d.top && b.bottom<=Math.min(d.bottom,innerHeight) && b.left>=d.left && b.right<=d.right;
        });
        return {inside,weights:buttons.map(button=>getComputedStyle(button).fontWeight),
          scrollBody:getComputedStyle(dialog.querySelector('.eda-launch-body')).overflowY};
      });
      expect(taskActions.weights).toEqual(['600','600']);
      expect(taskActions.inside).toBe(true);expect(taskActions.scrollBody).toBe('auto');
      const taskCapture=(await native('capture')).result;fs.writeFileSync(path.join(data,`task-zoom-${locale}.png`),Buffer.from(taskCapture.data,'base64'));
      await native('workbench-action',{action:'task-close'});
    }
    // Tab-only API navigation follows the same retained page switch as a human.
    // It must neither rescan evidence for each press nor discard form/scroll state.
    await native('navigate',{panel:'workbench',sessionId:sid,runId:row.id,tab:'spec'});
    const retainedInput=await page.locator('#eda-page-spec input').first().elementHandle();
    await native('navigate',{panel:'workbench',tab:'flow'});
    await native('workbench-action',{action:'set-view-options',options:{memoryQuery:'',memoryKind:'all'}});
    const retainedScroll=await native('workbench-action',{action:'scroll-section',section:'memory',top:200});
    expect(retainedScroll.result.value.top).toBeGreaterThan(0);
    const beforeReads=await app.evaluate(()=>globalThis.__edaSummaryReads);
    const burstStarted=performance.now();
    const rapid=[];
    for(const tab of ['flow','ppa','issues','spec','overview','history','flow','ppa','spec','history']){
      const started=Date.now();const navigation=await native('navigate',{panel:'workbench',tab});
      rapid.push({tab,ms:Date.now()-started});expect(navigation.result.value.tab).toBe(tab);
    }
    const afterReads=await app.evaluate(()=>globalThis.__edaSummaryReads);
    const burstElapsed=performance.now()-burstStarted;
    // Completed runs poll every three seconds. A refresh can already be due
    // when the first navigation starts, including on a slower hosted runner.
    expect(afterReads-beforeReads).toBeLessThanOrEqual(1+Math.floor(burstElapsed/3000));
    expect(await retainedInput.evaluate(node=>node.isConnected)).toBe(true);
    await native('navigate',{panel:'workbench',tab:'flow'});
    await expect.poll(()=>page.locator('#eda-page-flow [data-eda-scroll=memory]').evaluate(node=>node.scrollTop)).toBe(retainedScroll.result.value.top);
    fs.writeFileSync(path.join(data,'rapid-navigation.json'),JSON.stringify({rapid,burstElapsed,summaryReads:afterReads-beforeReads},null,2));
    const beforeRefresh=await app.evaluate(()=>globalThis.__edaSummaryReads);
    const refreshBurst=await Promise.all(Array.from({length:4},()=>native('workbench-action',{action:'refresh'})));
    expect(refreshBurst.every(job=>job.result.value.refreshed&&job.result.value.runId===row.id)).toBe(true);
    // Native jobs are deliberately serialized. Each explicit refresh must stay
    // fresh; overlapping scan deduplication is covered at the worker boundary.
    const refreshReads=(await app.evaluate(()=>globalThis.__edaSummaryReads))-beforeRefresh;
    expect(refreshReads).toBeGreaterThanOrEqual(4);
    expect(refreshReads).toBeLessThanOrEqual(5);
    const seedDecision=async(sessionId,presentRow=row)=>{
      const owner=sessionId.startsWith('session-')?sessionId:'session-'+sessionId;
      await app.evaluate(({ipcMain},{root,row,baseline})=>{ipcMain.removeHandler('eda-desktop:read-workbench-summary');ipcMain.handle('eda-desktop:read-workbench-summary',()=>({ok:true,workspace:root,summary:{status:'ok',rows:[row,baseline],sessions:[]}}));},{root:path.dirname(desktop),row:{...presentRow,sessionId:owner},baseline:{...baseline,sessionId:owner}});
    };
    const optimizationSession=await rpc('session/create',{request:{workspaceId:workspace.workspaceId}});
    await seedDecision(optimizationSession.sessionId);
    await native('navigate',{panel:'workbench',sessionId:optimizationSession.sessionId,runId:row.id,tab:'ppa'});
    const ppaDraft=await native('workbench-action',{action:'mission-prepare',mode:'ppa'});
    expect(ppaDraft.result.value).toMatchObject({prepared:true,submitted:false,mode:'ppa'});
    await expect(page.locator('[contenteditable=true][role=textbox]').first()).toContainText('rerun_reason');
    // Clearly synthetic state fixtures, never live EDA operations. Product actions stay on HTTP.
    for(const locale of ['zh','en']){
      const recoverySession=await rpc('session/create',{request:{workspaceId:workspace.workspaceId}});
      await native('set-locale',{locale});
      await native('set-window',{width:1000,height:860,zoomFactor:1.25});
      for(const [state,action] of [['running','stop'],['blocked','conversation'],['failed','review'],['timed-out','review']]){
        const testRow={...row,state,live:state==='running',verdictPassed:false,currentStage:'route',stageProgress:state==='running'?{route:{completed:6,total:10}}:{},routingProgress:{current_step:'OpenROAD.DetailedRouting',last_completed_iteration:{iteration:5,violations:4,elapsed_seconds:364}},lifecycleNote:`SYNTHETIC_${state.toUpperCase()}: ${locale==='zh'?'等待本测试状态对应条件':'Waiting for this test condition'}`};
        await seedDecision(recoverySession.sessionId,testRow);
        await native('set-window',{width:1440,height:960,zoomFactor:1});
        await native('navigate',{panel:'workbench',sessionId:recoverySession.sessionId,runId:row.id,tab:'overview'});
        await native('workbench-action',{action:'focus-section',section:'acceptance'});
        const phase=page.locator('[data-eda-stage=route]');
        await expect(phase).toHaveAttribute('data-eda-stage-state',['failed','timed-out'].includes(state)?'failed':state==='blocked'?'blocked':'active');
        const phaseStatus=phase.locator('.eda-status-badge');
        await expect(phaseStatus).toHaveAttribute('data-eda-badge-state',state==='running'?'active':state==='blocked'?'todo':'fail');
        if(state==='running'){
          const badge=page.locator('[data-eda-pipeline-progress]');
          await expect(page.locator('#eda-page-overview .eda-progress-card h2 .eda-heading-progress').first()).toHaveAttribute('aria-valuenow','52');
          await expect(badge.locator('.eda-pipeline-progress-step')).toHaveText(locale==='zh'?'详细布线':'Detailed routing');
          await expect(badge.locator('.eda-pipeline-progress-time')).toHaveText(/^06:\d\d$/);
          const clock=badge.locator('.eda-pipeline-progress-time');
          const initialTime=await clock.textContent();
          await expect(clock).not.toHaveText(initialTime,{timeout:2500});
          await expect(phase).toHaveAttribute('aria-current','step');
          await expect(phase.getByRole('progressbar')).toHaveAttribute('aria-valuenow','60');
          await expect(phase).toContainText('60%');
          await expect(phase.locator('.eda-stage-progress-fill')).toBeVisible();
          await seedDecision(recoverySession.sessionId,{...testRow,stageProgress:{route:{completed:8,total:10}}});
          await native('workbench-action',{action:'refresh'});
          await expect(phase.getByRole('progressbar')).toHaveAttribute('aria-valuenow','80');

          const startedAt=Date.now()-65000;
          await seedDecision(recoverySession.sessionId,{...testRow,routingProgress:{
            current_step:'OpenROAD.DetailedRouting',started_at_ms:startedAt,last_completed_iteration:null,
          }});
          await native('workbench-action',{action:'refresh'});
          await expect(badge.locator('.eda-pipeline-progress-step')).toHaveText(locale==='zh'?'详细布线':'Detailed routing');
          await expect(badge.locator('.eda-pipeline-progress-time')).toHaveText(/^01:\d\d$/);
          const routingShot=(await native('capture')).result;
          fs.writeFileSync(path.join(data,`pipeline-first-iteration-${locale}.png`),Buffer.from(routingShot.data,'base64'));

          await seedDecision(recoverySession.sessionId,{...testRow,currentStage:'verify',
            stageStartedAt:startedAt,verificationProgress:null,completedStages:['functional','synthesis','route','signoff']});
          await native('workbench-action',{action:'refresh'});
          await expect(badge.locator('.eda-pipeline-progress-step')).toHaveText(locale==='zh'?'独立验收':'Independent acceptance');
          await expect(badge.locator('.eda-pipeline-progress-time')).toHaveText(/^01:\d\d$/);
          const acceptanceShot=(await native('capture')).result;
          fs.writeFileSync(path.join(data,`pipeline-verification-start-${locale}.png`),Buffer.from(acceptanceShot.data,'base64'));
          await seedDecision(recoverySession.sessionId,testRow);
          await native('workbench-action',{action:'refresh'});
        }
        if(state==='blocked'){
          await expect(phase.getByRole('progressbar')).toHaveCount(0);
          await expect(phaseStatus).toHaveText(locale==='zh'?'待执行':'Pending');
        }
        await expect(page.locator('[data-eda-stage-state=todo]')).toHaveCount(2);
        await expect(page.locator('[data-eda-gate-state=unknown]')).toHaveCount(5);
        await expect(page.locator('[data-eda-gate=acceptance]')).toHaveAttribute('data-eda-gate-state','unknown');
        const stateMarks=await page.locator('[data-eda-pipeline] .eda-status-badge > :first-child').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().left));
        expect(stateMarks).toHaveLength(5);
        expect(Math.max(...stateMarks)-Math.min(...stateMarks)).toBeLessThan(1);
        const pipelineShot=(await native('capture')).result;fs.writeFileSync(path.join(data,`pipeline-state-${state}-${locale}.png`),Buffer.from(pipelineShot.data,'base64'));
        await native('set-window',{width:1000,height:860,zoomFactor:1.25});
        await native('navigate',{panel:'workbench',sessionId:recoverySession.sessionId,runId:row.id,tab:'flow'});
        await native('workbench-action',{action:'focus-section',section:'top'});
        expect((await native('view-state')).result.value.workbench.flow.action).toBe(action);
        await expect(page.locator(`[data-eda-flow-next=${action}]`)).toBeVisible();
        await expect(page.locator('#eda-page-flow .eda-status-banner')).toHaveCount(0);
        if(state!=='running'){
          const note=page.locator('[data-eda-flow] [data-eda-lifecycle-note]');
          await expect(note).toContainText(`SYNTHETIC_${state.toUpperCase()}`);
          expect(await note.evaluate(copy=>copy.scrollWidth<=copy.clientWidth+1)).toBe(true);
        }
        const shot=(await native('capture')).result;fs.writeFileSync(path.join(data,`flow-state-${state}-${locale}.png`),Buffer.from(shot.data,'base64'));
        if(state==='running'){
          const pending=await native('workbench-action',{action:'flow-next'});
          expect(pending.result.value.confirmationRequired).toBe(true);
          expect((await native('view-state')).result.value.workbench.flow.stopConfirmation).toBe(true);
          const stopButtons=page.locator('#eda-page-flow .eda-card[role=alert] > .eda-row > button');
          await expect(stopButtons).toHaveCount(2);
          const stopGap=await stopButtons.evaluateAll(([back,confirm])=>confirm.getBoundingClientRect().left-back.getBoundingClientRect().right);
          expect(stopGap).toBeCloseTo(8,0);
          await native('workbench-action',{action:'flow-cancel-stop'});
          expect((await native('view-state')).result.value.workbench.flow.stopConfirmation).toBe(false);
        }
        if(state==='failed'){
          const recovery=await native('workbench-action',{action:'flow-next'});expect(recovery.result.value.submitted).toBe(false);
          await expect(page.locator('[contenteditable=true][role=textbox]').first()).toContainText(row.id);
        }
      }
      await seedDecision(recoverySession.sessionId,{...row,metrics:{...row.metrics,setup:-0.1},verdictPassed:true});
      await native('navigate',{panel:'workbench',sessionId:recoverySession.sessionId,runId:row.id,tab:'issues'});
      await native('workbench-action',{action:'refresh'});
      await expect(page.locator('[data-eda-issue=setup]')).toBeVisible();
      await expect(page.locator('#eda-page-issues .eda-status-banner')).toHaveCount(0);
    }
    await app.evaluate(({ipcMain},{root,row,baseline})=>{ipcMain.removeHandler('eda-desktop:read-workbench-summary');ipcMain.handle('eda-desktop:read-workbench-summary',()=>({ok:true,workspace:root,summary:{status:'ok',rows:[row,baseline],sessions:[]}}));},{root:path.dirname(desktop),row,baseline});
    await native('navigate',{panel:'workbench',sessionId:sid,runId:row.id,tab:'overview'});
    fs.unlinkSync(path.join(fixture,'chip.lef'));
    await native('workbench-action',{action:'detail-open',detail:'artifact-lef'});
    await expect(page.locator('[data-eda-detail=artifact-lef] [role=alert]')).toBeVisible();
    await expect(page.locator('[data-eda-detail=artifact-lef]')).toContainText('chip.lef');
    await native('dismiss-dialog');
    const preservedMission=await native('workbench-action',{action:'mission-prepare',mode:'rtl',mission:{cwd:project,details:'DO_NOT_OVERWRITE_DRAFT'}},true);
    expect(preservedMission.status).toBe('failed');
    const missionProject=path.join(data,'mission-project');fs.mkdirSync(missionProject);fs.copyFileSync(path.join(project,'chip.v'),path.join(missionProject,'chip.v'));
    const preparedMission=await native('workbench-action',{action:'mission-prepare',mode:'rtl',mission:{cwd:missionProject,files:[path.join(missionProject,'chip.v')],details:'API_MISSION_DRAFT_ONLY'}});
    expect(preparedMission.result.value.submitted).toBe(false);
    await expect(page.locator('[contenteditable=true][role=textbox]').first()).toContainText('API_MISSION_DRAFT_ONLY');
    await expect(page.locator('[contenteditable=true][role=textbox]').first()).toContainText('task_propose');
    expect(errors).toEqual([]);
    console.log('ChipGO API visual evidence:',data);
  }finally{await app.close();}
});

test('task contract and budget work through the Host API',async()=>{
  test.setTimeout(process.env.CHIPGO_TEST_REAL_ORFS === '1' ? 900000 : 240000);
  const data=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'chipgo-contract-api-'));
  const project=path.join(data,'design');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project,'chip.v'),'module chip(input clk, output q); assign q=clk; endmodule\n');
  const origin={source:'D:\\benchmark\\clock-mirror',revision:'sha256:fixture'};
  fs.writeFileSync(path.join(project,'chipgo-evaluation-input.json'),JSON.stringify(origin));
  const app=await launchChipGO(data);
  try {
    const page=await app.firstWindow();
    const directory=path.join(data,'dsh-home/eda-agent-api'), discovery=path.join(directory,'connection.json');
    await expect.poll(()=>fs.existsSync(discovery),{timeout:120000}).toBe(true);
    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    const connection=JSON.parse(fs.readFileSync(discovery));
    const credential=name=>fs.readFileSync(path.join(directory,name),'utf8').trim();
    const request=async(route,body,headers={})=>{
      const response=await fetch(new URL(route,connection.url),{method:body?'POST':'GET',
        headers:{Authorization:'Bearer '+credential('token'),'Content-Type':'application/json',
          'X-EDA-Operator-Token':credential('operator-token'),'Idempotency-Key':crypto.randomUUID(),...headers},
        body:body?JSON.stringify(body):undefined});
      const value=await response.json();
      expect(response.ok,route+' '+JSON.stringify(value)).toBe(true);
      return value;
    };
    const poll=async(route,status)=>{
      let operation;
      await expect.poll(async()=>{operation=await request(route);return operation.status;},{timeout:90000}).toBe(status);
      return operation;
    };
    const created=await request('/v1/sessions',{cwd:project});
    const removedTools = ['eda_platforms','eda_platform_experiment','eda_platform_start', ...['environment','start','status','read','cancel','resume','apply'].map(action => 'eda_optimize_'+action)];
    const inventory=(await request('/v1/tools')).tools.map(tool=>tool.name);
    expect(inventory).toContain('eda_begin');
    for (const name of removedTools) expect(inventory).not.toContain(name);
    const removed=await fetch(new URL('/v1/sessions/'+created.id+'/tools',connection.url),{
      method:'POST',headers:{Authorization:'Bearer '+credential('token'),'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()},
      body:JSON.stringify({name:removedTools[1],arguments:{}}),
    });
    expect(removed.status).toBe(404);
    expect(JSON.stringify(await removed.json())).toContain('UNKNOWN_TOOL');
    const start=async(name,args={},sessionId=created.id)=>{
      const operation=await request('/v1/sessions/'+sessionId+'/tools',{name,arguments:args});
      return {...operation,poll:'/v1/operations/'+operation.id};
    };
    const call=async(name,args,sessionId)=>(await poll((await start(name,args,sessionId)).poll,'succeeded')).result.value;
    expect((await call('eda_hello')).availableTools).toContain('task_source');
    expect((await call('eda_hello')).availableTools).not.toContain('eda_begin');
    const rejected=await start('task_propose',{definition:{functionalSpec:'Clock passthrough',period:10,pdk:'unsupported-test-process'}});
    expect(JSON.stringify(await poll(rejected.poll,'failed'))).toContain('Unsupported PDK for ORFS');
    const source=await call('task_source',{project_path:'.'});
    const backendCheck=await start('project_prepare',{intent:'backend'});
    expect(JSON.stringify(await poll(backendCheck.poll,'failed'))).toContain('PROJECT_PREFLIGHT_REQUIRED');
    const adapted=await call('project_prepare',{intent:'backend',preflight:{
      top:'chip',clock:'clk',period:10,sources:['chip.v'],support:{'chipgo-evaluation-input.json':'chipgo-evaluation-input.json'},
      workload:{description:'Check the clock passthrough across eight cycles',tb:[
        '`timescale 1ns/1ps','module tb;', '`include "capture.svh"',
        'reg clk=0; wire q; chip dut(clk,q); always #(`PERIOD_NS/2.0) clk=~clk;',
        'initial begin @(negedge clk); capture; repeat(8) begin @(posedge clk); #0; if(q!==clk) $fatal; end',
        '$display("WORKLOAD_PASS"); $finish; end endmodule',
      ].join('\n')},
    }});
    expect(fs.existsSync(path.join(adapted.workFolder,'tests/power/tb.sv'))).toBe(true);
    const boundary={kind:'integration',ports:[{name:'clk',direction:'input',width:1,role:'integration'},
      {name:'q',direction:'output',width:1,role:'debug'}]};
    const proposal=await start('task_propose',{project_path:'.',definition:{functionalSpec:'Clock passthrough',interfaceSpec:'clk → q',period:10,
      pdk:'nangate45',sdcPolicy:'fixed',acceptance:{policy:'functional-and-physical'},limits:{max_area:1000},benchmark:{...source.benchmark,...origin,boundary},
      execution:{cost_budget:{limits:{wallSeconds:600,edaCoreHours:2},reserve:{wallSeconds:60,edaCoreHours:.5}}}}});
    const waiting=await poll(proposal.poll,'waiting_for_user');
    expect(JSON.stringify(waiting.question)).toContain('Functional regression and physical checks');
    expect(waiting.question.questions[0].detail).toContain('Execution location: Local');
    expect(waiting.question.questions[0].options.map(option=>option.label)).toEqual(['Confirm and run','Request changes']);
    await request(proposal.poll+'/answer',{questionId:waiting.question.id,humanConfirmed:true,
      answer:{answers:[{id:'requirements',selected:['Confirm and run']}]}},{'X-EDA-Approval-Token':credential('approval-token')});
    const completed=await poll(proposal.poll,'succeeded');
    const confirmed=completed.result.value;
    expect(completed.harness.id).toBe(confirmed.operationId);
    const receipt=await call('eda_operation',{operation_id:confirmed.operationId});
    expect(receipt.executionStatus).toBe('succeeded');
    expect(receipt.deliveryStatus).toBe('available');
    expect(confirmed.task.acceptanceContract.functionalRequired).toBe(true);
    expect(confirmed.task.definition.benchmark.sha256).toBe(source.sha256);
    expect(confirmed.task.definition.benchmark.boundary).toEqual(boundary);
    expect(confirmed.benchmarkOrigin).toMatchObject(origin);
    // Human confirmation alone does not produce the immutable admission hash.
    const early=await start('design_summary',{input:{owner:created.id,approved:true}});
    expect(JSON.stringify(await poll(early.poll,'failed'))).toContain('A confirmed, admitted design is required');
    expect((await call('eda_hello')).availableTools).toContain('eda_begin');
    const configured=await call('eda_configure',{timeout:120,idempotency_key:'configure-once'});
    expect(await call('eda_configure',{timeout:120,idempotency_key:'configure-once'})).toEqual(configured);
    for(const locale of ['zh','en']){
      const language=await request('/v1/ui/desktop',{method:'set-locale',arguments:{locale}});
      await poll(language.poll,'succeeded');
      const budget=await call('task_budget');
      expect(budget.reserve.edaCoreHours).toBe(.5);
      expect(budget.workRemaining.edaCoreHours).toBe(1.5);
      expect(budget.attemptBudget.used).toBe(0);
      expect(budget.byPhase.preparation.wallSeconds).toBeGreaterThan(0);
      const policy=await call('eda_repair_policy',{parameters:['CLOCK_PERIOD','PLACE_DENSITY','SIGNOFF_SDC_FILE',
        'MACRO_PLACEMENTS','IO_PIN_GROUPS']});
      expect(policy.plan.frozen).toEqual(['CLOCK_PERIOD']);
      expect(policy.plan.readmission).toEqual(['SIGNOFF_SDC_FILE']);
      expect(policy.parameters.PLACE_DENSITY.stage).toBe('placement');
      expect(policy.parameters.MACRO_PLACEMENTS).toMatchObject({stage:'floorplan',example:[{instance:'u_sram'}]});
      expect(policy.parameters.IO_PIN_GROUPS).toMatchObject({stage:'placement',example:[{edge:'bottom'}]});
      const ledger=await call('task_attempts');
      expect(ledger.total).toBe(0);
      expect(ledger.budget.attempts.used).toBe(0);
      const recovery=await call('eda_recover');
      expect(recovery.attemptLedger.taskVersion).toBe(confirmed.task.version);
      const evaluation=await call('task_evaluation',{limit:20});
      expect(evaluation.totals.manualAnswers).toBe(1);
      expect(evaluation.totals.automaticAnswers).toBe(0);
      expect(evaluation.bySource['external-api']['tool-call']).toBeGreaterThan(0);
      expect(evaluation.actions.some(row=>row.kind==='question-answer'&&row.assurance==='human-attested')).toBe(true);
    }
    if (process.env.CHIPGO_TEST_REAL_ORFS === '1') {
      const target=path.join(data,'counter');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target,'counter.v'),
        'module counter(input clk,input rst_n,output reg [7:0] q); always @(posedge clk) if(!rst_n) q<=0; else q<=q+1; endmodule\n');
      fs.writeFileSync(path.join(target,'config.json'),JSON.stringify({
        DESIGN_NAME:'counter',CLOCK_PORT:'clk',CLOCK_PERIOD:40,VERILOG_FILES:['dir::counter.v'],
        DIE_AREA:[0,0,90,90],CORE_AREA:[22,22,68,68],PLACE_DENSITY:.5,
      }));
      const counter=await request('/v1/sessions',{cwd:target});
      const snapshot=await call('task_source',{},counter.id);
      await call('project_prepare',{intent:'backend',preflight:{
        top:'counter',clock:'clk',period:40,sources:['counter.v'],
        config:JSON.parse(fs.readFileSync(path.join(target,'config.json'),'utf8')),
        workload:{description:'Release reset and count eight rising edges',tb:[
          '`timescale 1ns/1ps','module tb;', '`include "capture.svh"',
          'reg clk=0,rst_n=0; wire [7:0] q; counter dut(clk,rst_n,q); always #(`PERIOD_NS/2.0) clk=~clk;',
          'initial begin @(negedge clk); rst_n=1; capture; repeat(8) @(negedge clk);',
          'if(q!==8) $fatal; $display("WORKLOAD_PASS"); $finish; end endmodule',
        ].join('\n')},
      }},counter.id);
      const offer=await start('task_propose',{definition:{functionalSpec:'8-bit counter',period:40,
        pdk:'nangate45',acceptance:'physical-signoff',physical:{die_area_um:[0,0,90,90]},
        benchmark:{kind:snapshot.kind,sha256:snapshot.sha256,boundary:{kind:'compute-core',ports:[
          {name:'clk',direction:'input',width:1,role:'integration'},
          {name:'rst_n',direction:'input',width:1,role:'integration'},
          {name:'q',direction:'output',width:8,role:'compute'}]}}}},counter.id);
      const pending=await poll(offer.poll,'waiting_for_user');
      await request(offer.poll+'/answer',{questionId:pending.question.id,humanConfirmed:true,
        answer:{answers:[{id:'requirements',selected:['Confirm and run']}]}},{'X-EDA-Approval-Token':credential('approval-token')});
      await poll(offer.poll,'succeeded');
      const operation=await start('eda_begin',{design:{config:'orfs.json'},timeout:240,minimum_memory_mib:8192,autonomous:true},counter.id);
      let result;
      await expect.poll(async()=>{
        result=await request(operation.poll);
        return ['succeeded','failed','interrupted','cancelled'].includes(result.status);
      },{timeout:720000,intervals:[1000,3000,5000]}).toBe(true);
      fs.writeFileSync(path.join(data,'real-orfs.json'),JSON.stringify(result,null,2));
      expect(result.status,JSON.stringify(result.error)).toBe('succeeded');
      const run=result.result.value;
      expect(run.runId,JSON.stringify(run)).toBeTruthy();
      const summary=await call('design_summary',{input:{limit:1}},counter.id);
      expect(summary.scope.hash).toBeTruthy();
      expect(summary.budget.attempts.used).toBeGreaterThan(0);
      expect(summary.snapshots[0].runId).toBe(run.runId);
      const reservations=await call('design_summary',{input:{section:'reservation',limit:1}},counter.id);
      expect(reservations.scope).toEqual(summary.scope);
      const invalidRange=await start('design_summary',{input:{limit:31}},counter.id);
      expect(JSON.stringify(await poll(invalidRange.poll,'failed'))).toContain('Invalid SDS range');
      const job=path.join(desktop,'eda/.runtime/runs',run.tag);
      const attempts=await call('task_attempts',{},counter.id);
      const attempt=attempts.attempts[0];
      expect(attempt.status,JSON.stringify(attempt)).toBe('accepted');
      const receipt=await call('eda_read',{evidence_id:attempt.designBoundary.evidenceId},counter.id);
      expect(JSON.parse(receipt.text)).toMatchObject({passed:true,signal_pins:10,pins_by_role:{compute:8,debug:0,integration:2}});
      const verdict=JSON.parse(fs.readFileSync(path.join(job,'attempt-'+String(attempt.attempt).padStart(2,'0'),'verdict.json'),'utf8'));
      expect(verdict).toMatchObject({passed:true,physical_pass:true,timing_pass:true,lvs_pass:null,
        layout_verification:{tool:'KLayout',violations:0,stream:{top:'counter'}},lvs_mode:'skipped_non_native',lvs_verification:null});
      expect(fs.readdirSync(path.join(job,'attempt-'+String(attempt.attempt).padStart(2,'0'),'input/runs/flow/final/gds')).some(file=>file.endsWith('.gds'))).toBe(true);
    }
  }finally{await app.close();}
});

test('physical signoff stages and scope in both languages',async()=>{
  test.setTimeout(300000);
  const data=fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'chipgo-physical-ui-')));
  const project=path.join(data,'design');fs.mkdirSync(project);
  fs.writeFileSync(path.join(project,'fixture.v'),'module ui_fixture(input clk); endmodule');
  const app=await launchChipGO(data);
  try{
    const page=await app.firstWindow();
    const directory=path.join(data,'dsh-home/eda-agent-api');
    const discovery=path.join(directory,'connection.json');
    await expect.poll(()=>fs.existsSync(discovery),{timeout:120000}).toBe(true);
    const request=async(route,body)=>{
      const key=crypto.randomUUID();
      let response;
      await expect.poll(async()=>{
        try {
          const connection=JSON.parse(fs.readFileSync(discovery));
          const headers={Authorization:'Bearer '+fs.readFileSync(connection.tokenFile,'utf8').trim(),
            'X-EDA-Operator-Token':fs.readFileSync(path.join(directory,'operator-token'),'utf8').trim(),
            'Content-Type':'application/json','Idempotency-Key':key};
          response=await fetch(new URL(route,connection.url),{method:body?'POST':'GET',
            headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});
          return true;
        } catch(error) {
          if(error.code==='ENOENT'||error.cause?.code==='ECONNREFUSED')return false;
          throw error;
        }
      },{timeout:85000}).toBe(true);
      const value=await response.json();
      expect(response.ok,JSON.stringify(value)).toBe(true);
      return value;
    };
    const native=async(method,arguments_={})=>{
      const started=await request('/v1/ui/desktop',{method,arguments:arguments_});
      let job;
      await expect.poll(async()=>{job=await request(started.poll);return ['succeeded','failed','interrupted','cancelled'].includes(job.status);},{timeout:45000}).toBe(true);
      expect(job.status,`${method} ${JSON.stringify(job.error)}`).toBe('succeeded');
      return job.result;
    };
    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    expect((await request('/v1/health')).hostPid).toBeGreaterThan(0);
    const boot=await native('bootstrap');
    expect(boot.version).toBe(require('../package.json').version);
    // Use the pinned DSH notice receipt in this isolated presentation fixture.
    const notice=await request('/v1/ui/call',{endpoint:'settings/update',args:{
      ns:'ui-settings-general',patch:{welcomeNoticeVersion:'2026-09-28.1'},
    }});
    expect(notice.value?.value?.welcomeNoticeVersion,JSON.stringify(notice.error)).toBe('2026-09-28.1');
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    const created=await request('/v1/ui/call',{endpoint:'workspace/create',args:{request:{path:project}}});
    expect(created.ok,JSON.stringify(created.error)).toBe(true);
    const session=await request('/v1/ui/call',{endpoint:'session/create',args:{request:{workspaceId:created.value.workspace.workspaceId}}});
    expect(session.ok,JSON.stringify(session.error)).toBe(true);
    const {sessionId}=session.value;
    const owner=sessionId.startsWith('session-')?sessionId:'session-'+sessionId;
    const root=path.dirname(desktop);
    const runId='run-ui-log-'+crypto.randomUUID();
    const tag='dsh-ui-log-'+crypto.randomUUID();
    const runtime=path.join(desktop,'eda/.runtime');
    const stateDir=path.join(runtime,'dsh',owner);
    const runDir=path.join(stateDir,'runs',runId);
    const runRoot=path.join(runtime,'runs',tag);
    const attempt=path.join(runRoot,'attempt-01');
    const receipt='verification-01/physical-checks.json';
    const logPath='attempt-01/verification-01/klayout-drc.log';
    const writeJson=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));
    fs.mkdirSync(runDir,{recursive:true});
    fs.mkdirSync(path.join(attempt,'verification-01'),{recursive:true});
    // Model an in-flight run without relying on the filesystem clock matching Date.now().
    const sampledAt=new Date();
    const now=new Date(sampledAt.getTime()-1000).toISOString();
    writeJson(path.join(stateDir,'session.json'),{sessionId:owner,workspace:root,cwd:project,currentRunId:runId,updatedAt:now});
    writeJson(path.join(runDir,'run.json'),{runId,tag,sessionId:owner,workspace:root,cwd:project,createdAt:now});
    writeJson(path.join(runDir,'heartbeat.json'),{pid:app.process().pid,at:Date.now()});
    writeJson(path.join(runDir,'state.json'),{status:'running',action:'verify',actionStarted:now,updatedAt:now,
      engineState:{attempt:1,verificationPolicy:'physical-signoff'}});
    const progressFile=path.join(attempt,'verification-progress.json');
    writeJson(progressFile,{stage:'drc',status:'running',receipt});
    fs.utimesSync(progressFile,sampledAt,sampledAt);
    writeJson(path.join(attempt,receipt),{checks:{drc:{status:'running'}}});
    fs.writeFileSync(path.join(runRoot,logPath),'SYNTHETIC: independent DRC started\n');
    try {
      await native('navigate',{panel:'workbench',sessionId,runId,tab:'flow'});
      await native('workbench-action',{action:'refresh'});
      const log=page.locator('[data-eda-run-log]');
      await expect(log.locator('[data-eda-log-tail]')).toContainText('independent DRC started',{timeout:15000});
      fs.appendFileSync(path.join(runRoot,logPath),'SYNTHETIC: checked layout geometry\n');
      await expect(log.locator('[data-eda-log-tail]')).toContainText('checked layout geometry',{timeout:15000});
      for (const [locale,width] of [['zh',1440],['en',1000]]) {
        await native('set-locale',{locale});
        await native('set-window',{width,height:860,zoomFactor:1});
        await native('workbench-action',{action:'focus-section',section:'run-log'});
        await expect(log.locator('code')).toHaveText('klayout-drc.log');
        await expect(log.getByRole('button',{name:locale==='zh'?'查看日志':'Open log',exact:true})).toBeInViewport();
        const shot=await native('capture');
        fs.writeFileSync(path.join(data,'physical-run-log-'+locale+'.png'),Buffer.from(shot.data,'base64'));
      }
      await native('workbench-action',{action:'report-open',path:logPath});
      await expect(page.getByText('SYNTHETIC: checked layout geometry',{exact:false}).last()).toBeVisible();
      await native('workbench-action',{action:'report-close'});
      // Mimic a renderer reload while the desktop projection worker is still
      // running the old code that only selects the empty verifier wrapper.
      await app.evaluate(({ipcMain},{root,runId,owner,tag,receipt})=>{
        ipcMain.removeHandler('eda-desktop:read-workbench-summary');
        ipcMain.handle('eda-desktop:read-workbench-summary',()=>({ok:true,workspace:root,summary:{status:'ok',sessions:[],rows:[{
          id:runId,tag,sessionId:owner,source:'dsh-durable',state:'running',live:true,currentStage:'verify',attempts:1,
          evidenceDir:`desktop/eda/.runtime/runs/${tag}`,verificationProgress:{stage:'drc',status:'running',receipt},
          logTailPath:'attempt-01/verifier.log',logTail:{path:'attempt-01/verifier.log',bytes:0,text:''},
        }]}}));
      }, {root,runId,owner,tag,receipt});
      fs.appendFileSync(path.join(runRoot,logPath),'SYNTHETIC: log restored with retained worker\n');
      await native('workbench-action',{action:'refresh'});
      await expect(log.locator('[data-eda-log-tail]')).toContainText('log restored with retained worker');
    } finally {
      fs.rmSync(stateDir,{recursive:true,force:true});
      fs.rmSync(runRoot,{recursive:true,force:true});
    }
    const stepKeys = ['synthesis','floorplan','placement','cts','route','extracted_sta','verify'];
    const stageDirectories = Object.fromEntries(stepKeys.map(key=>{
      const folder=path.join(project,key);
      fs.mkdirSync(folder);
      return [key,folder];
    }));
    const base={id:'physical-fixture',tag:'PHYSICAL_UI_FIXTURE',sessionId:owner,source:'dsh-durable',benchmark:'ui_fixture',
      stageDirectories,
      stageTools:{synthesis:['Yosys'],floorplan:['OpenROAD'],placement:['OpenROAD'],cts:['OpenROAD'],route:['OpenROAD'],
        extracted_sta:['OpenROAD'],signoff:['KLayout']},
      verificationPolicy:'physical-signoff',implementationPlatform:'nangate45',functionalStatus:'benchmark-assumed',attempts:1,
      summary:{rtl2gdsComplete:true,physicalPass:true,timingPass:true},
      metrics:{area:100,setup:1,hold:.2,violations:0},physicalDetails:{routeDrc:0,klayoutDrc:0},
      tokenUsage:{total:2358744,partial:false},modelCalls:42,
      overviewMetrics:{standardCellCount:26577,coreUtilization:.352178,hpwlUm:17171.3,routingUsagePct:10.71,
        routingOverflow:0,routedWirelengthUm:349675,fmaxHz:111892000},
      power:{totalW:0.00020128,corner:'typical',corners:[{corner:'typical',internalW:0.0000884363,switchingW:0.0000392921}]},checkpoint:{stage:'placement'}};
    const seed=row=>app.evaluate(({ipcMain},{root,row})=>{
      ipcMain.removeHandler('eda-desktop:read-workbench-summary');
      ipcMain.handle('eda-desktop:read-workbench-summary',()=>({ok:true,workspace:root,summary:{status:'ok',rows:[row],sessions:[]}}));
    },{root:path.dirname(desktop),row});
    for(const [locale,width] of [['zh',1440],['en',1000]]){
      await native('set-locale',{locale});
      await native('set-window',{width,height:860,zoomFactor:1});
      await seed({...base,state:'blocked',verdictPassed:false,currentStage:'route',
        completedStages:['synthesis','floorplan','placement'],lifecycleNote:'Physical recovery fixture'});
      await native('navigate',{panel:'workbench',sessionId,runId:base.id,tab:'overview'});
      await native('workbench-action',{action:'refresh'});
      const completion=page.locator('.eda-progress-card:not([data-eda-acceptance]) .eda-heading-progress');
      const pipeline = page.locator('[data-eda-pipeline] [data-eda-stage]');
      const expectedKeys = ['synthesis','floorplan','placement','cts','route','extracted_sta','verify'];
      expect(await pipeline.evaluateAll(rows => rows.map(row => row.dataset.edaStage))).toEqual(expectedKeys);
      const labels = locale === 'zh'
        ? ['逻辑综合','平面规划与电源网络','布局与合法化','时钟树综合','全局与详细布线','寄生提取与GDS生成','交付整理与独立验收']
        : ['Logic synthesis','Floorplanning and power distribution','Placement and legalization','Clock tree synthesis','Global and detailed routing','Parasitic extraction and GDS generation','Deliverables and independent acceptance'];
      for (const [index, label] of labels.entries()) await expect(pipeline.nth(index)).toContainText(label);
      const workDescriptions = locale === 'zh'
        ? ['将 RTL 映射为门级网表','确定芯片边界与电源网络','放置标准单元并完成合法化','构建时钟树并优化偏斜','生成布线引导与详细走线','提取寄生参数并分析时序','核验版图并整理交付产物']
        : ['Map RTL to a gate-level netlist','Define die bounds and power grid','Place and legalize standard cells','Build and balance the clock tree','Create guides and route the nets','Extract parasitics and check timing','Verify layout and package outputs'];
      await expect(pipeline.locator('.eda-stage-record-detail')).toHaveText(workDescriptions);
      const stageLayout=()=>page.locator('.eda-engineering-checks .eda-stage-record').evaluateAll(records=>records.map(record=>{
        const rows=[...record.querySelectorAll('.eda-stage-record-row')];
        const header=record.querySelector('.eda-stage-columns');
        const edges=node=>[...node.children].map(cell=>cell.getBoundingClientRect().left-record.getBoundingClientRect().left);
        const columnStarts=edges(header.getClientRects().length?header:rows[0]);
        const compact=!header.getClientRects().length;
        const columnWidths=[...rows[0].children].map(cell=>cell.getBoundingClientRect().width);
        return {
          compact,columnStarts,
          columnsEven:Math.max(...columnWidths)-Math.min(...columnWidths)<=1,
          aligned:rows.every(row=>edges(row).every((left,index)=>Math.abs(left-columnStarts[index])<=1)),
          scopePlaced:rows.every(row=>{
            const [phase,state,scope]=[...row.children].map(cell=>cell.getBoundingClientRect());
            return compact ? Math.abs(scope.x-phase.x)<=1 && scope.y>=Math.max(phase.bottom,state.bottom)-1
              : Math.abs((scope.y+scope.height/2)-(phase.y+phase.height/2))<=1;
          }),
          oneLine:rows.every(row=>[...row.children].every(cell=>cell.getBoundingClientRect().height<=parseFloat(getComputedStyle(cell).lineHeight)+1)),
          localOverflow:record.scrollWidth>record.clientWidth+1 || rows.some(row=>[...row.children].some(cell=>cell.scrollWidth>cell.clientWidth+1)),
          pageOverflow:document.documentElement.scrollWidth>innerWidth+1,
        };
      }));
      await native('set-window',{width:1800,height:860,zoomFactor:0.8});
      await native('workbench-action',{action:'focus-section',section:'pipeline'});
      const wideExpected={compact:false,columnsEven:true,aligned:true,oneLine:true,scopePlaced:true,localOverflow:false,pageOverflow:false};
      await expect.poll(stageLayout).toMatchObject([wideExpected,wideExpected]);
      const wideLayout=await stageLayout();
      expect(wideLayout[0].columnStarts.every((start,index)=>Math.abs(start-wideLayout[1].columnStarts[index])<=1)).toBe(true);
      const wide=await native('capture');
      fs.writeFileSync(path.join(data,`pipeline-wide-${locale}.png`),Buffer.from(wide.data,'base64'));
      await native('set-window',{width:840,height:760,zoomFactor:1.5});
      await page.locator('.pI_x6G_frame').evaluate(async frame=>
        Promise.allSettled(frame.getAnimations().filter(animation=>animation.transitionProperty==='grid-template-columns').map(animation=>animation.finished)));
      await native('workbench-action',{action:'focus-section',section:'pipeline'});
      const narrowExpected={compact:true,aligned:true,scopePlaced:true,localOverflow:false,pageOverflow:false};
      await expect.poll(stageLayout).toMatchObject([narrowExpected,narrowExpected]);
      const narrowLayout=await stageLayout();
      expect(narrowLayout[0].columnStarts.every((start,index)=>Math.abs(start-narrowLayout[1].columnStarts[index])<=1)).toBe(true);
      const narrow=await native('capture');
      fs.writeFileSync(path.join(data,`pipeline-narrow-${locale}.png`),Buffer.from(narrow.data,'base64'));
      await native('workbench-action',{action:'focus-section',section:'acceptance'});
      const narrowAcceptance=await native('capture');
      fs.writeFileSync(path.join(data,`acceptance-narrow-${locale}.png`),Buffer.from(narrowAcceptance.data,'base64'));
      await native('set-window',{width,height:860,zoomFactor:1});
      await expect(completion).toHaveAttribute('title',locale==='zh'?'已完成 3/7 个阶段':'3/7 stages complete');
      await expect(completion).toHaveAttribute('aria-valuenow','42');
      await native('dismiss-dialog');
      await expect(page.getByText(/^(Preview Notice|预览版说明)$/)).toHaveCount(0);
      await native('workbench-action',{action:'focus-section',section:'pipeline'});
      await expect(pipeline.getByRole('button')).toHaveCount(7);
      const first = pipeline.first();
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send('DOM.enable');
        await cdp.send('CSS.enable');
        const {root}=await cdp.send('DOM.getDocument');
        const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:root.nodeId,selector:'[data-eda-pipeline] [data-eda-stage="synthesis"]'});
        await cdp.send('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:['hover']});
        await expect.poll(()=>first.evaluate(row=>getComputedStyle(row).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
        // The grid keeps the wider workbench clipped during the sidebar transition.
        // Hit-test the directory at its final position after restoring 100% zoom.
        await expect(page.locator('[data-eda-frame-resizing]')).toHaveCount(0);
        expect(await first.evaluate(row=>{
          const rect=row.getBoundingClientRect();
          return document.elementFromPoint(rect.right-10,rect.top+rect.height/2)?.matches('.eda-stage-directory');
        })).toBe(true);
        const hover=await native('capture');
        fs.writeFileSync(path.join(data,'pipeline-hover-'+locale+'.png'),Buffer.from(hover.data,'base64'));
        await cdp.send('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:[]});
      } finally { await cdp.detach(); }
      const paused=await native('capture');
      fs.writeFileSync(path.join(data,'physical-recovery-'+locale+'.png'),Buffer.from(paused.data,'base64'));
      const physicalSteps = [...stepKeys.slice(0,-1), 'signoff'];
      const badge = page.locator('[data-eda-pipeline-progress]');
      const clock = badge.locator('.eda-pipeline-progress-time');
      for (const [index, stage] of physicalSteps.entries()) {
        await seed({
          ...base, flowSchema:2, state:'running', live:true, verdictPassed:null,
          currentStage:stage === 'signoff' ? 'verify' : stage,
          stageStartedAt:Date.now() - 6000, completedStages:physicalSteps.slice(0,index),
          stageProgress:index ? {[stage]:{completed:2,total:5}} : {},
        });
        await native('workbench-action',{action:'refresh'});
        const row = page.locator(`[data-eda-pipeline] [data-eda-stage="${stage}"]`);
        await expect(row.getByRole('progressbar')).toHaveAttribute('aria-valuenow',index ? '40' : '0');
        await expect(row.locator('.eda-stage-progress-value')).toHaveText(index ? '40%' : '0%');
        await expect(clock).toHaveText(/^(?:[1-9]\d*:)?[0-5]\d:[0-5]\d$/);
        expect(await page.locator('[data-eda-pipeline] .eda-stage-progress-value').count()).toBe(1);
      }
      const initialClock = await clock.textContent();
      await expect(clock).not.toHaveText(initialClock, {timeout:8000});
      const timed = await native('capture');
      fs.writeFileSync(path.join(data,`pipeline-active-${locale}.png`),Buffer.from(timed.data,'base64'));
      await seed({...base,state:'running',live:true,verdictPassed:null,currentStage:'placement',
        metrics:{area:125,setup:-1,hold:null},tokenUsage:{total:2400010}});
      await expect(page.locator('[data-eda-overview-metric="tokens"]')).toContainText('2,400,010',{timeout:7000});
      await expect(page.locator('[data-eda-kpi="area"]')).toContainText('125');
      await seed({...base,state:'running',live:true,verdictPassed:null,currentStage:'extracted_sta',
        metrics:{area:136,setup:0.42,hold:0.14},tokenUsage:{total:2400020}});
      await expect(page.locator('[data-eda-overview-metric="tokens"]')).toContainText('2,400,020',{timeout:5500});
      await expect(page.locator('[data-eda-kpi="setup"]')).toContainText('0.42');
      const acceptanceMetrics={setup:1,hold:0.2,routeDrc:0,antenna:'passed',layoutDrc:0,lvsPass:true,
        wellReview:{status:'PASS_VERIFIED',native:20,unsplit:0,width:0,separation:0},
        drv:{passed:true,maxSlew:{status:'passed',count:0},maxCap:{status:'passed',count:0},
          maxFanout:{status:'not_applicable',count:0}}};
      await seed({...base,state:'completed',verdictPassed:true,lvsPass:true,currentStage:'verify',resultStatus:'PASS',acceptanceMetrics});
      await native('workbench-action',{action:'refresh'});
      const card=page.locator('[data-eda-acceptance]');
      await expect(card).toContainText(locale==='zh'?'物理验收':'Physical acceptance');
      await expect(card).toContainText(locale==='zh'?'版图 DRC':'Layout DRC');
      await expect(card).toContainText(locale==='zh'?'版图 LVS':'Layout LVS');
      await expect(card.locator('[data-eda-gate]')).toHaveCount(7);
      await expect(card.locator('[data-eda-gate-state="pass"]')).toHaveCount(7);
      expect(await card.locator('[data-eda-gate]').evaluateAll(rows=>rows.map(row=>row.dataset.edaGate)))
        .toEqual(['complete','sta','routing-drc','drv','klayout-drc','lvs','acceptance']);
      for(const [id,description,values] of [
        ['sta',locale==='zh'?'建立与保持裕量均 ≥ 0':'Setup and hold slack ≥ 0',['1.000 ns','0.200 ns']],
        ['routing-drc',locale==='zh'?'详细布线 DRC 与天线效应':'Routing DRC and antenna effects',locale==='zh'?['0 条违例','通过']:['0 violations','Pass']],
        ['klayout-drc',locale==='zh'?'最终版图 DRC 报告':'Final layout DRC report',
          ['20',...Array(4).fill(locale==='zh'?'0 条违例':'0 violations')]],
        ['drv',locale==='zh'?'最大转换时间、最大电容与最大扇出':'Maximum slew, capacitance and fanout',
          locale==='zh'?['0 条违例','0 条违例','不适用']:['0 violations','0 violations','N/A']],
      ]){
        const row=card.locator('[data-eda-gate='+id+']');
        await expect(row.locator('.eda-stage-record-detail')).toHaveText(description);
        const details=row.locator('.eda-check-results');
        await expect(details).toBeHidden();
        await row.getByRole('button').click();
        await expect(details).toBeInViewport({ratio:1});
        await expect(details.locator('strong')).toHaveText(values);
        await page.keyboard.press('Escape');
        await expect(details).toBeHidden();
      }
      await expect(card.locator('[data-eda-gate=klayout-drc] .eda-stage-record-detail')).toHaveText(locale==='zh'?'最终版图 DRC 报告':'Final layout DRC report');
      await expect(card.locator('[data-eda-gate=lvs] .eda-stage-record-detail')).toHaveText(locale==='zh'?'最终版图与参考网表比对':'Final layout vs. reference netlist');
      const gateStatus=card.locator('[data-eda-badge-state=pass]');
      await expect(card.locator('[data-eda-badge-state=pass].is-pill')).toHaveCount(7);
      await expect(gateStatus.first()).toHaveCSS('font-weight','600');
      await expect(gateStatus.first().locator('.eda-status-mark svg')).toHaveCSS('stroke-width','3.5px');
      await expect(card.locator('.eda-heading-progress')).toHaveAttribute('aria-valuenow','100');
      await expect(page.locator('[data-eda-overview-metric="tokens"]')).toContainText(locale==='zh'?'Token 消耗':'Token usage');
      await expect(page.locator('[data-eda-overview-metric="tokens"]')).toContainText('2,358,744');
      await expect(page.locator('[data-eda-kpi="tokens"]')).toHaveCount(0);
      const metrics=page.locator('[data-eda-overview-metrics]');
      await expect(metrics.locator('h2')).toHaveText(locale==='zh'?'后端与智能体指标':'Backend and agent metrics');
      const columns = await metrics.locator('.eda-overview-metric-group').evaluateAll(groups => groups.map(group => ({
        width: group.getBoundingClientRect().width,
        rowTops: [...group.querySelectorAll('dl > div')].map(row => row.getBoundingClientRect().top),
      })));
      expect(columns).toHaveLength(2);
      expect(columns.map(column => column.rowTops.length)).toEqual([9, 9]);
      expect(Math.abs(columns[0].width - columns[1].width)).toBeLessThan(1);
      expect(columns[0].rowTops.every((top, index) => Math.abs(top - columns[1].rowTops[index]) < 1)).toBe(true);
      await expect(metrics.locator('[data-eda-overview-metric="standard-cells"] dt')).toHaveText(locale==='zh'?'标准单元数量':'Standard cell count');
      await expect(metrics.locator('[data-eda-overview-metric="routed-wirelength"] dt')).toHaveText(locale==='zh'?'详细布线总线长':'Detailed routing wirelength');
      for (const [id,value] of Object.entries({'standard-cells':'26,577','routed-wirelength':'349,675.0 μm',
        'dynamic-power':'0.13 mW', utilization:'35.2%', hpwl:'17,171.3 μm',
        'routing-usage':'10.7%', 'routing-overflow':'0', fmax:'111.892 MHz', 'model-calls':'42'})) {
        await expect(metrics.locator('[data-eda-overview-metric="'+id+'"] dd')).toHaveText(value);
      }
      const visuals=await card.evaluate(element=>{
        const left=element.parentElement.querySelectorAll('[data-eda-stage]');
        const right=element.querySelectorAll('[data-eda-gate]');
        return {
          check:getComputedStyle(right[0].querySelector('.eda-status-mark svg')).stroke,
          passColor:getComputedStyle(right[0].querySelector('.eda-status-badge')).color,
          aligned:[...right].every((row,index)=>Math.abs(row.getBoundingClientRect().top-left[index].getBoundingClientRect().top)<1),
        };
      });
      expect(visuals.check).toBe(visuals.passColor);
      if(width===1440)expect(visuals.aligned).toBe(true);
      await expect(card.locator('[data-eda-gate="lvs"]')).toHaveAttribute('data-eda-gate-state','pass');
      await expect(card.locator('.eda-card-note')).toHaveCount(0);
      await expect(page.locator('[data-eda-metrics] .eda-kpi-foot, [data-eda-decision] p')).toHaveCount(0);
      await expect(card).not.toContainText(locale==='zh'?/功能未验证|功能按基准来源采信/:/Functional verification was not performed/);
      await expect(card).not.toContainText(locale==='zh'?'功能回归':'Functional regression');
      await native('dismiss-dialog');
      await expect(page.getByText(/^(Preview Notice|预览版说明)$/)).toHaveCount(0);
      await native('workbench-action',{action:'focus-section',section:'top'});
      const overview=await native('capture');
      fs.writeFileSync(path.join(data,'physical-overview-'+locale+'.png'),Buffer.from(overview.data,'base64'));
      await native('workbench-action',{action:'focus-section',section:'acceptance'});
      const shot=await native('capture');
      fs.writeFileSync(path.join(data,'physical-signoff-'+locale+'.png'),Buffer.from(shot.data,'base64'));
      await native('workbench-action',{action:'focus-section',section:'metrics'});
      const metricsShot=await native('capture');
      fs.writeFileSync(path.join(data,'overview-metrics-'+locale+'.png'),Buffer.from(metricsShot.data,'base64'));
      for (const [lvsMode,zh,en] of [['full','完整 LVS','Full LVS'],['macro_blackbox','宏黑盒 LVS','Macro black-box LVS'],
        ['skipped_non_native','版图 LVS','Layout LVS']]) {
        const skipped=lvsMode==='skipped_non_native';
        await seed({...base,state:'completed',verdictPassed:true,currentStage:'verify',resultStatus:'PASS',
          acceptanceMetrics:{...acceptanceMetrics,lvsMode,lvsPass:skipped ? null : true},lvsMode});
        await native('workbench-action',{action:'refresh'});
        await native('workbench-action',{action:'focus-section',section:'acceptance'});
        const lvs=card.locator('[data-eda-gate=lvs]');
        await expect(lvs.locator('.eda-stage-record-name')).toHaveText(locale==='zh'?zh:en);
        await expect(lvs).toHaveAttribute('data-eda-gate-state',skipped?'skipped':'pass');
        if (skipped) {
          await expect(lvs.locator('[data-eda-badge-state=skipped]')).toHaveText(
            locale==='zh'?'已跳过':'Skipped');
          await expect(lvs.locator('svg')).toHaveCount(0);
        }
        if (lvsMode==='macro_blackbox') await expect(lvs).toContainText(locale==='zh'?'不比对内部电路':'internals excluded');
        expect(await lvs.evaluate(row=>[...row.children].every(cell=>cell.scrollWidth<=cell.clientWidth+1))).toBe(true);
        const capture=await native('capture');
        fs.writeFileSync(path.join(data,'physical-lvs-'+lvsMode+'-'+locale+'.png'),Buffer.from(capture.data,'base64'));
      }
    }
    console.log('Physical signoff API visual evidence:',data);
  }finally{await app.close();}
});
