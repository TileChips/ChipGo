// Native API integration, real source Host and real Docker qualification; no LLM.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const desktop=path.resolve(__dirname,'..');

function intake(files=[]) {
  return {intent:'backend',preflight:{
    top:'arbitrary_adder', clock:'clk', period:20, sources:['adder.v'],
    support:Object.fromEntries(files.map(file=>[file,file])),
    workload:{description:'Check changing operands and wraparound at every falling edge.',tb:[
      '`timescale 1ns/1ps', 'module tb;', '`include "capture.svh"',
      'reg clk=0; reg [7:0] a=0,b=0; wire [7:0] q;',
      'arbitrary_adder dut(.clk(clk),.a(a),.b(b),.q(q));',
      'always #(`PERIOD_NS/2.0) clk=~clk;',
      'initial begin repeat(2) @(negedge clk); capture; repeat(32) begin',
      'a=a+17; b=b+5; @(negedge clk); if(q!==(a+b)) $fatal(1,"sum mismatch"); end',
      'stop_capture; $display("WORKLOAD_PASS"); $finish; end endmodule',
    ].join('\n')},
  }};
}

for(const simulator of ['iverilog','verilator']) test(`unlisted reference authoring and qualification through the native Host API (${simulator})`,async()=>{
  // On Apple Silicon the Linux amd64 tools run under translation. Keep
  // the per-stage deadlines and allow the entire multi-stage test to finish.
  test.setTimeout(process.platform==='darwin' && process.arch==='arm64' && process.env.CHIPGO_DOCKER_CONTROLLER ? 2100000 : 720000);
  const data=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'reference-api-'));
  const fixture=await require('../../engine/tests/fixtures/reference-adder.cjs').build(path.join(data,'fixture'));
  const project=path.join(data,'project');fs.mkdirSync(project);
  fs.copyFileSync(path.join(fixture.task.workFolder,'adder.v'),path.join(project,'adder.v'));
  const env={...process.env,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_TEST_DATA:data,EDA_STUDIO_ACCESS:'full-access'};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[path.join(desktop,'src/main.cjs'),'--api-only'],cwd:desktop,env});
  try{
    const dir=path.join(data,'dsh-home/eda-agent-api');
    await expect.poll(()=>fs.existsSync(path.join(dir,'connection.json')),{timeout:120000}).toBe(true);
    const connection=JSON.parse(fs.readFileSync(path.join(dir,'connection.json')));
    const token=fs.readFileSync(path.join(dir,'token'),'utf8').trim(),approval=fs.readFileSync(path.join(dir,'approval-token'),'utf8').trim();
    const req=async(route,body,extra={})=>{
      const res=await fetch(new URL('/v1/'+route,connection.url),{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'X-EDA-Operator-Token':fs.readFileSync(path.join(dir,'operator-token'),'utf8').trim(),'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID(),...extra},body:body?JSON.stringify(body):undefined});
      const value=await res.json();expect(res.ok,JSON.stringify(value)).toBe(true);return value;
    };
    const id=(await req('sessions',{cwd:project})).id;
    const tools=(await req('tools')).tools.map(t=>t.name);
    expect(tools).toContain('eda_reference_prepare');expect(tools).toContain('eda_reference_register');
    const call=(name,args={})=>req('sessions/'+id+'/tools',{name,arguments:args});
    const wait=async(op,expected='succeeded',timeout=60000)=>{
      let state;
      await expect.poll(async()=>{state=await req('operations/'+op.id);return state.status===expected || ['failed','interrupted'].includes(state.status);},{timeout}).toBe(true);
      expect(state.status,JSON.stringify(state)).toBe(expected);
      return state;
    };
    const defaults=(await wait(await call('eda_repair_policy'))).result.value;expect(defaults.taskConfirmed).toBe(false);
    await wait(await call('project_prepare',intake()));
    const proposal=await call('task_propose',{definition:{...fixture.task.definition,acceptance:'functional-and-physical',execution:{mode:'physical-only',max_attempts:3}}});
    const pending=await wait(proposal,'waiting_for_user');
    await req('operations/'+proposal.id+'/answer',{questionId:pending.question.id,humanConfirmed:true,answer:{answers:[{id:'requirements',selected:['Confirm and run']}]}},{'X-EDA-Approval-Token':approval});
    await wait(proposal);
    await wait(await call('project_read',{path:'rtl/adder.v'}));
    const rtlDenied=await wait(await call('project_edit',{path:'rtl/adder.v',old_text:'assign q=a+b;',new_text:'assign q=a-b;'}),'failed');
    expect(JSON.stringify(rtlDenied)).toContain('RTL_EDIT_FORBIDDEN');
    const mounted=(await wait(await call('project_run',{program:'python3',args:['-c',"from pathlib import Path; Path('rtl/adder.v').write_text('module changed;endmodule')"],timeout:30}))).result.value;
    expect(mounted.returncode).not.toBe(0);expect(mounted.tail).toMatch(/Read-only|read.only|Permission denied/i);
    const original=(await wait(await call('project_read',{path:'rtl/adder.v'}))).result.value;
    expect(original.text).toBe(fs.readFileSync(path.join(project,'adder.v'),'utf8'));
    const policyOp=await call('eda_repair_policy',{changes:{max_attempts:5}});
    const policyPending=await wait(policyOp,'waiting_for_user');
    await req('operations/'+policyOp.id+'/answer',{questionId:policyPending.question.id,humanConfirmed:true,answer:{answers:[{id:'repair_policy',selected:['Confirm budget']}]}},{'X-EDA-Approval-Token':approval});
    const policy=(await wait(policyOp)).result.value;expect(policy.policy.max_attempts).toBe(5);expect(policy.used).toBe(0);
    await wait(await call('project_write',{path:'config-check.json',text:JSON.stringify({DESIGN_NAME:'arbitrary_adder',CLOCK_PORT:'clk',CLOCK_PERIOD:20,ANTENNA_DIODE_CELL:'unknown',DIODE_CELL:'cell_without_pin'})}));
    const configCheck=(await wait(await call('eda_config_check',{config:'config-check.json'}))).result.value;
    expect(configCheck.checked).toBe(true);expect(configCheck.compatible).toBe(false);expect(configCheck.error).toMatch(/Unsupported ORFS configuration: ANTENNA_DIODE_CELL, DIODE_CELL/);
    const sdc=(await wait(await call('eda_sdc_prepare',{constraints:{clock:'clk',input_max:3}}))).result.value;
    expect(sdc.files).toHaveLength(1);expect(sdc.config).toMatchObject({PNR_SDC_FILE:'dir::constraints/timing.sdc',SIGNOFF_SDC_FILE:'dir::constraints/timing.sdc'});expect(sdc.parameters.period).toBe(20);
    const generated=(await wait(await call('project_read',{path:'constraints/timing.sdc'}))).result.value;
    expect(generated.text).toContain('all_inputs -no_clocks');
    await wait(await call('project_edit',{path:'constraints/timing.sdc',old_text:'# Reset remains',new_text:'# Reset still remains'}));
    const scaffold=(await wait(await call('eda_reference_prepare'))).result.value;
    expect(scaffold.ready).toBe(false);expect(scaffold.evidence_protocol.canonical.coverage).toContain('COVERAGE_HIT');
    for(const name of fs.readdirSync(fixture.ref)){
      if(name==='reference.json')continue; // Keep the real Host-confirmed specification.
      const rel='acceptance-reference/'+name;
      let hash;
      if(['reference.json','SPEC.md','model.py','acceptance.json','preflight.json','evidence-protocol.json'].includes(name))
        hash=(await wait(await call('project_read',{path:rel}))).result.value.sha256;
      let text=fs.readFileSync(path.join(fixture.ref,name),'utf8').replace('COVERAGE_HIT overflow count=1','COVERAGE_BIN overflow 1').replace('FUNCTIONAL_PASS checks=4','FUNCTIONAL_PASS\\nCHECKS=4 FAILS=0').replace('if(observed !== vectors[i][7:0]) $fatal(1,"OUTPUT_MISMATCH");','if(observed !== vectors[i][7:0]) begin $display("OUTPUT_MISMATCH"); $fatal(1,"ASSERTION_ABORT"); end');
      // Leave reference simulator unspecified to exercise design inheritance.
      await wait(await call('project_write',{path:rel,text,...(hash?{expected_sha256:hash}:{})}));
    }
    const registered=(await wait(await call('eda_reference_register',{path:'acceptance-reference'}))).result.value;
    expect(registered.registered).toBe(true);expect(registered.source).toBe('specification-reference');
    const design={simulator,sources:['rtl/adder.v'],top:'arbitrary_adder',clock:'clk',period:20,sdc:'constraints/timing.sdc'};
    const result=(await wait(await call('eda_acceptance_preflight',{design}),'succeeded',300000)).result.value;
    if(simulator==='verilator' && !result.ready){
      const logs=fs.readdirSync(path.dirname(result.evidence),{recursive:true}).filter(f=>f.endsWith('verilator.log'));
      const unsupported=logs.some(file=>fs.readFileSync(path.join(path.dirname(result.evidence),file),'utf8')
        .includes('Timed HDL testbenches require Verilator 5 or later.'));
      test.skip(unsupported,'The pinned simulator supports C++ drivers but timed HDL requires Verilator 5.');
    }
    expect(result.ready,JSON.stringify(result)).toBe(true);expect(result.evidence_protocol.schema).toBe(1);
    const evidence=(await wait(await call('eda_read',{path:result.evidence}))).result.value;
    expect(evidence.scope).toBe('session-admission');const page=(await wait(await call('eda_read',{path:result.evidence,offset:0,limit:80}))).result.value;expect(page.offset).toBe(0);expect(page.nextOffset).toBeGreaterThanOrEqual(80);expect(evidence.bytes).toBeGreaterThan(0);expect(evidence.sha256).toMatch(/^[a-f0-9]{64}$/);expect(evidence.text.length).toBeGreaterThan(0);
    expect((await req('sessions/'+id)).task.requirements).toBeNull();
    const discovery=(await wait(await call('eda_inspect'))).result.value;expect(discovery.started).toBe(false);expect(discovery.reports.length).toBeGreaterThan(0);
    const revise=await call('task_revise',{expected_version:1,changes:{period:10},reason:'Explicitly confirmed test change',user_quote:'prior option label'});
    const revisionPending=await wait(revise,'waiting_for_user');
    await req('operations/'+revise.id+'/answer',{questionId:revisionPending.question.id,humanConfirmed:true,answer:{answers:[{id:'requirements_revision',selected:['Confirm change']}]}},{'X-EDA-Approval-Token':approval});
    const revised=(await wait(revise)).result.value;expect(revised.task.version).toBe(2);expect(revised.task.definition.period).toBe(10);expect(revised.task.definition.execution.mode).toBe('physical-only');
    const record={passed:true,sourceWorkspace:path.dirname(desktop),sessionId:id,registered,sdc,policy,configCheck,revisionConfirmed:true,rtlProtected:true,containerRtlReadonly:true,preflight:result,preflightReadable:true,preflightDiscoverable:true};
    fs.mkdirSync(path.join(desktop,'../output/native-reference-api'),{recursive:true});
    fs.writeFileSync(path.join(desktop,'../output/native-reference-api/'+simulator+'.json'),JSON.stringify(record,null,2));
  }finally{await app.close();}
});

for(const fails of [false,true]) test(`simple RTL simulation gates physical synthesis (fails=${fails})`,async()=>{
  // On Apple Silicon the Linux amd64 tools run under translation. Keep
  // the per-stage deadlines and allow the entire multi-stage test to finish.
  test.setTimeout(process.platform==='darwin' && process.arch==='arm64' && process.env.CHIPGO_DOCKER_CONTROLLER ? 2100000 : 720000);
  const data=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'reference-api-'));
  const fixture=await require('../../engine/tests/fixtures/reference-adder.cjs').build(path.join(data,'fixture'));
  const project=path.join(data,'project');fs.mkdirSync(project);
  fs.copyFileSync(path.join(fixture.task.workFolder,'adder.v'),path.join(project,'adder.v'));
  let tb=fs.readFileSync(path.join(fixture.ref,'tb.v'),'utf8').replace('$display("COVERAGE_HIT overflow count=1");','').replace('FUNCTIONAL_PASS checks=4','FUNCTIONAL_PASS');
  if(fails)tb=tb.replace('observed !== vectors[i][7:0]',"observed !== (vectors[i][7:0] ^ 8'h01)");
  fs.writeFileSync(path.join(project,'tb.v'),tb);fs.copyFileSync(path.join(fixture.ref,'vectors.hex'),path.join(project,'vectors.hex'));
  fs.copyFileSync(path.join(fixture.ref,'tb.v'),path.join(project,'gate-smoke.v'));
  fs.writeFileSync(path.join(project,'chipgo-gate-smoke.json'),JSON.stringify({testbench:'gate-smoke.v',top:'tb',expected_checks:4,data_files:{'vectors.hex':'vectors.hex'}}));
  const env={...process.env,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_TEST_DATA:data,EDA_STUDIO_ACCESS:'full-access'};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[path.join(desktop,'src/main.cjs'),'--api-only'],cwd:desktop,env});
  let cleanup=async()=>{};
  try{
    const dir=path.join(data,'dsh-home/eda-agent-api');
    await expect.poll(()=>fs.existsSync(path.join(dir,'connection.json')),{timeout:120000}).toBe(true);
    const connection=JSON.parse(fs.readFileSync(path.join(dir,'connection.json')));
    const token=fs.readFileSync(path.join(dir,'token'),'utf8').trim(),approval=fs.readFileSync(path.join(dir,'approval-token'),'utf8').trim();
    const req=async(route,body,extra={})=>{
      const res=await fetch(new URL('/v1/'+route,connection.url),{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'X-EDA-Operator-Token':fs.readFileSync(path.join(dir,'operator-token'),'utf8').trim(),'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID(),...extra},body:body?JSON.stringify(body):undefined});
      const value=await res.json();expect(res.ok,JSON.stringify(value)).toBe(true);return value;
    };
    const id=(await req('sessions',{cwd:project})).id;
    const tools=(await req('tools')).tools.map(t=>t.name);
    expect(tools).toContain('eda_reference_prepare');expect(tools).toContain('eda_reference_register');
    const call=(name,args={})=>req('sessions/'+id+'/tools',{name,arguments:args});
    const wait=async(op,expected='succeeded',timeout=60000)=>{
      let state;
      await expect.poll(async()=>{state=await req('operations/'+op.id);return state.status===expected || ['failed','interrupted'].includes(state.status);},{timeout}).toBe(true);
      expect(state.status,JSON.stringify(state)).toBe(expected);
      return state;
    };
    cleanup=async()=>{await wait(await call('eda_cancel'), 'succeeded', 30000);};
    const defaults=(await wait(await call('eda_repair_policy'))).result.value;expect(defaults.taskConfirmed).toBe(false);
    await wait(await call('project_prepare',intake(['tb.v','vectors.hex','gate-smoke.v','chipgo-gate-smoke.json'])));
    const proposal=await call('task_propose',{definition:{...fixture.task.definition,acceptance:'functional-and-physical',execution:{mode:'physical-only',max_attempts:3}}});
    const pending=await wait(proposal,'waiting_for_user');
    await req('operations/'+proposal.id+'/answer',{questionId:pending.question.id,humanConfirmed:true,answer:{answers:[{id:'requirements',selected:['Confirm and run']}]}},{'X-EDA-Approval-Token':approval});
    await wait(proposal);

    const sdc=(await wait(await call('eda_sdc_prepare',{constraints:{clock:'clk',period:20,duty_cycle:50,driving_cell:'BUF_X2',driving_pin:'A'}}))).result.value;
    expect(sdc.binding.corrected).toBe(true);expect(sdc.binding.pin).toBe('Z');
    const config={DESIGN_NAME:'arbitrary_adder',CLOCK_PORT:'clk',CLOCK_PERIOD:20,VERILOG_FILES:['dir::../rtl/adder.v'],...sdc.config,PNR_SDC_FILE:'dir::../constraints/timing.sdc',SIGNOFF_SDC_FILE:'dir::../constraints/timing.sdc',DIE_AREA:[0,0,80,80],CORE_AREA:[10,10,70,70]};
    await wait(await call('project_write',{path:'pnr/config.json',text:JSON.stringify(config)}));
    const design={config:'pnr/config.json',testbench:'tb.v',pass_marker:'FUNCTIONAL_PASS'};
    const preview=(await wait(await call('eda_functional',{design,functional_timeout:300}),'succeeded',180000)).result.value;
    expect(preview.passed).toBe(!fails);expect(preview.simulation_only).toBe(true);expect(preview.requirementsFrozen).toBe(false);
    expect((await req('sessions/'+id)).currentRun).toBeFalsy();
    const begun=(await wait(await call('eda_begin',{design,minimum_memory_mib:4096,timeout:600}),'succeeded',120000)).result.value;
    expect(begun.durable,JSON.stringify(begun)).toBe(true);
    expect(begun.taskIdentity.verificationPolicy).toBe('progress-adaptive-post-route');
    expect(begun.taskIdentity.netlistVerificationStage).toBe('independent-signoff');
    expect(begun.taskIdentity.verificationBudget).toMatchObject({mode:'progress',minimumObservationSeconds:120});
    expect(begun.acceptancePreparation.required).toBe(false);
    await wait(await call('eda_plan',{steps:require('../../engine/chipgo_engine/flow-stages.json').stages}));
    const functional=(await wait(await call('eda_functional'),'succeeded',180000)).result.value;
    expect(functional.passed,JSON.stringify(functional)).toBe(!fails);
    expect(functional.observed_checks).toBeNull();
    const review=async (phase,stage,report)=>wait(await call('eda_review',{
      phase,evidence_refs:['attempt-01/'+report],findings:'Inspected current stage evidence.',
      decision:{action:'stage',stage,reason:'Advance only after a successful RTL check.'},
    }));
    const advance=async()=> (await wait(await call('eda_advance'),'succeeded',360000)).result.value;
    if(!fails)await review('input','synthesis','input-lock.json');
    const next=await advance();
    if(fails){
      expect(next.state.stage_index).toBe(0);
      expect(next.blocked).toBe(true);
      expect(next.state.next_actions).toContain('review:failure');
    }else{
      const completed=async phase=>{
        let state;
        await expect.poll(async()=>{
          state=(await req('sessions/'+id)).runState?.engineState;
          return state?.failed || state?.phase===phase;
        },{timeout:360000}).toBe(true);
        expect(state.failed,JSON.stringify(state.stage_failure)).toBeFalsy();
        return state;
      };
      const synthesis=await completed('synthesis');
      expect(synthesis.stage_index).toBe(1);expect(synthesis.functional_pass).toBe(true);
      const receipt=name=>JSON.parse(fs.readFileSync(path.join(desktop,'eda/.runtime/runs',begun.tag,'attempt-01',name+'.json')));
      expect(receipt('synthesis-execution')).toMatchObject({returncode:0,passed:true});
      expect(receipt('synthesis-admission')).toMatchObject({
        passed:true,status:'mapped-interface-checked',boundary:{top:'arbitrary_adder',status:'checked'},
      });
      const sequence=synthesis.flowSchema===2 ? require('../../engine/chipgo_engine/flow-stages.json').stages : ['synthesis','floorplan','placement','route'];
      for(let i=1;i<=sequence.indexOf('route');i++){
        const previous=sequence[i-1], stage=sequence[i];
        await review(previous,stage,previous+'-execution.json');
        const result=await advance();
        expect(result.blocked,JSON.stringify(result).slice(0,500)).not.toBe(true);
        const state=await completed(stage);
        expect(receipt(stage+'-execution')).toMatchObject({returncode:0,passed:true});
        if(stage==='route')expect(state.stage_index).toBe(2);
      }
    }
    const state=await req('sessions/'+id);
    expect(state.currentRun).toBeTruthy();
    const evidence=path.join(desktop,'../output/native-reference-api');
    fs.mkdirSync(evidence,{recursive:true});
    fs.writeFileSync(path.join(evidence,'simple-functional-'+fails+'.json'),JSON.stringify({begun,functional,next},null,2));
  }finally{await cleanup().catch(()=>{});await app.close();}
});
