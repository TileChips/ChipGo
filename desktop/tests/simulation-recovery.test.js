const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const workspace=path.resolve(__dirname,'../..');
test('failed unchanged commands reuse evidence; justified retries and changed inputs still execute',require('./integration-environment').container(),async()=>{
 const {ProjectTools}=await import('../../engine/runner/project.mjs');const root=fs.mkdtempSync(path.join(workspace,'desktop/.runtime/repeat-test-')),source=path.join(root,'src'),trace=path.join(root,'trace');fs.mkdirSync(source);fs.mkdirSync(trace);fs.writeFileSync(path.join(source,'a.v'),'first');
 const taskDir=path.join(root,'vault');
  const {workFolder}= (await import('../../engine/runner/task.mjs')).createVersion(taskDir,source);
  const p=new ProjectTools({workspace,taskDir,projectFolder:workFolder,traceDir:trace,allowEda:true,provider:{distro:'Ubuntu'}});
 try{const args={program:'python3',args:['-c','raise SystemExit(7)']},first=await p.run(args),same=await p.run(args);assert.equal(first.returncode,7);assert.equal(first.containerState.OOMKilled,false);assert.ok(first.resources.memoryMiB>0);assert.equal(same.id,first.id);assert.equal(same.reusedFailure,true);const nested=await p.run({program:'python3',args:['-c','print("subtool rc=1 ERROR: elaboration failed")']});assert.equal(nested.returncode,0);assert.equal(nested.outcome.nestedFailureEvidence.length,1);const retry=await p.run({...args,retry_reason:'external prerequisite repaired'});assert.notEqual(retry.id,first.id);fs.writeFileSync(path.join(workFolder,'a.v'),'repaired');assert.notEqual((await p.run(args)).id,retry.id);}finally{p.dispose();}
});
test('implementation macro repairs preserve requirements while C++ oracle changes are rejected',async()=>{
 const {prepareDesign}=await import('../../engine/runner/design.mjs'),{createVersion,enforceRequirements}=await import('../../engine/runner/task.mjs');const root=fs.mkdtempSync(path.join(workspace,'desktop/.runtime/contract-role-')),source=path.join(root,'src');fs.mkdirSync(source);
 for(const [p,s] of Object.entries({'core.v':'module core(input clk);endmodule','model.v':'// first implementation','tb.cpp':'// fixed C++ test','oracle.py':'# fixed reference runner'}))fs.writeFileSync(path.join(source,p),s);
 fs.writeFileSync(path.join(source,'verification.json'),JSON.stringify({kind:'cpp-python',cpp_sources:['tb.cpp'],runner:'oracle.py',files:[],implementation_files:[],rtl_models:['model.v'],gate_models:['model.v'],scope:'fixed test',timeout:60,pass_marker:'PASS'}));
 const taskDir=path.join(root,'task'),task=createVersion(taskDir,source,{period:10});let i=0;const admit=()=>prepareDesign({projectFolder:task.workFolder,traceDir:path.join(root,'admit'+i++)},{sources:['core.v'],top:'core',clock:'clk',period:10,verification:'verification.json'});const first=enforceRequirements(taskDir,admit());fs.writeFileSync(path.join(task.workFolder,'model.v'),'// repaired implementation');const second=enforceRequirements(taskDir,admit());assert.equal(first.requirementHash,second.requirementHash);fs.appendFileSync(path.join(task.workFolder,'tb.cpp'),' changed oracle');assert.throws(()=>enforceRequirements(taskDir,admit()),/acceptance tests/);
});
test('frozen C++/Python oracle tests RTL and exact mapped cells; corrupt gates fail',require('./integration-environment').verifier,async()=>{
 const {prepareDesign}=await import('../../engine/runner/design.mjs');
 const root=fs.mkdtempSync(path.join(workspace,'desktop/.runtime/cpp-verifier-'));
 fs.writeFileSync(path.join(root,'core.v'),'module core(input clk,input[7:0]d,output reg[7:0]q);always @(posedge clk)q<=d;endmodule');
 fs.writeFileSync(path.join(root,'tb.cpp'),'#include "Vcore.h"\nint main(){Vcore d;for(int i=0;i<256;i++){d.clk=0;d.d=i;d.eval();d.clk=1;d.eval();if(d.q!=i)return 1;}return 0;}');
 fs.writeFileSync(path.join(root,'oracle.py'),'import argparse,subprocess\np=argparse.ArgumentParser();[p.add_argument(k) for k in ("--binary","--input","--output","--phase")];a=p.parse_args();r=subprocess.run([a.binary]);\nif r.returncode==0:print("CPP_PASS")\nraise SystemExit(r.returncode)');
 const c={kind:'cpp-python',cpp_sources:['tb.cpp'],runner:'oracle.py',files:[],scope:'256 values through sequential register',timeout:120,pass_marker:'CPP_PASS'};
 fs.writeFileSync(path.join(root,'contract.json'),JSON.stringify(c));
 const admitted=prepareDesign({projectFolder:root,traceDir:path.join(root,'trace')},{sources:['core.v'],top:'core',clock:'clk',period:10,verification:'contract.json'});
 fs.writeFileSync(path.join(admitted.dir,'task-requirements.json'),'{}');
 const {linuxPath:lp,run:runLinux}=require('./integration-environment');
 const script='import sys,json;sys.path.insert(0,sys.argv[1]);from functional import verify;v=verify(sys.argv[2],sys.argv[3],sys.argv[4] if len(sys.argv)>4 else None);print(json.dumps(v))';
 const run=(name,net)=>JSON.parse(runLinux(['python3','-c',script,lp(path.join(workspace,'engine/chipgo_engine')),lp(admitted.dir),lp(path.join(root,name)),...(net?[lp(net)]:[])],{encoding:'utf8',timeout:180000,maxBuffer:2*1024*1024}));
 const rtl=run('rtl');assert.equal(rtl.passed,true,JSON.stringify(rtl));
 const replay=run('rtl-again');assert.equal(replay.passed,true);assert.equal(replay.build_cache.hit,true);assert.equal(replay.simulation_returncode,0);assert.ok(fs.existsSync(path.join(root,'rtl-again/simulation.log')));
 const nl=path.join(root,'mapped.v');const text='module core(input clk,input[7:0]d,output[7:0]q);genvar i;generate for(i=0;i<8;i=i+1)begin DFF_X1 ff(.CK(clk),.D(d[i]),.Q(q[i]));end endgenerate endmodule';fs.writeFileSync(nl,text);
 const good=run('gate',nl);assert.equal(good.passed,true,JSON.stringify(good));assert.ok(good.netlist_sha256);assert.ok(good.cell_model.model_sha256);
 fs.writeFileSync(nl,text.replace('.D(d[i])',".D(1'b0)"));const bad=run('corrupt',nl);assert.equal(bad.passed,false);assert.equal(bad.simulation_returncode,1);
 runLinux(['python3','-c','import sys;open(sys.argv[1],"a").write("# changed")',lp(path.join(admitted.dir,'oracle.py'))],{encoding:'utf8'});const changed=run('tamper');assert.equal(changed.passed,false);assert.match(changed.error,/asset changed/);
});
