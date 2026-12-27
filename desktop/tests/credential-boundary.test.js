const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{pathToFileURL}=require('node:url');
const moduleUrl=rel=>pathToFileURL(path.join(__dirname,'..',rel)).href;
test('EDA child processes inherit tool configuration without Host model credentials',async t=>{
  const {toolEnvironment}=require('../../engine/runner/environment-command.cjs');
  const {runVerifierCommand}=await import(moduleUrl('../engine/runner/run-verifier.mjs'));
  const keys=['EDA_LLM_API_KEY','DEEPSEEK_API_KEY','OPENAI_API_KEY','EDA_HARNESS_KEY','DSH_SYSTEM_PROMPT'];
  const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  t.after(()=>{for(const key of keys)if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];});
  for(const key of keys)process.env[key]='fixture';
  assert.deepEqual(toolEnvironment({Path:'tool-bin',eda_llm_api_key:'fixture'}),{Path:'tool-bin'});
  const result=await runVerifierCommand({executable:process.execPath,args:['-e',
    'process.exit(JSON.parse(process.argv[1]).some(key=>Object.hasOwn(process.env,key)) ? 1 : 0)',JSON.stringify(keys)]},{});
  assert.equal(result.returncode,0);
});
const credentials=['.env','.env.local','settings.json','.npmrc','.netrc','_netrc','.git-credentials','.gitconfig','credentials','id_rsa','id_ed25519','id_rsa.pub','key.pem','cert.key','store.p12','auth.pfx','keystore.jks','.ssh','.aws','.docker','.kube'];
const allowed=['SKILL.md','reference.txt','design.sv','constraints.sdc','index.json','config.json','README.md','run.log'];

test('project file policy blocks credential names in every path segment',async()=>{
  const {blocked}=await import(moduleUrl('../engine/runner/project.mjs'));
  for(const name of credentials)assert.equal(blocked(name),true,'blocked: '+name);
  for(const name of allowed)assert.equal(blocked(name),false,'allowed: '+name);
});

test('work-copy inventory classifies credential names as excluded credentials',async()=>{
  const {exclusion}=await import(moduleUrl('../engine/runner/inputs.mjs'));
  for(const name of credentials)assert.equal(exclusion(name),'credentials','credential classification: '+name);
  for(const name of allowed)assert.equal(exclusion(name),null,'allowed: '+name);
});

test('project views and the source resolver apply the same private path rules', t=>{
  const {projectFileTree,listDesignInputs,resolveSpecSources}=require('../../plugins/dsh/shared/project-files.cjs');
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'eda-private-tree-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  fs.mkdirSync(path.join(cwd,'.aws'));
  for(const file of ['chip.sv','.aws/sample.sv','settings.json','credentials.json'])
    fs.writeFileSync(path.join(cwd,file),file.endsWith('.sv')?'module chip; endmodule':'{}');
  const tree=projectFileTree({cwd}).value.entries.map(e=>e.name);
  assert.deepEqual(tree,['chip.sv']);
  assert.throws(()=>projectFileTree({cwd,mode:'read',path:'.aws/sample.sv'}));
  fs.writeFileSync(path.join(cwd,'eda-spec.json'),JSON.stringify({sources:[null, {unused:true}, '.aws/sample.sv','chip.sv']}));
  const listing=listDesignInputs({cwd});
  assert.ok(listing.ok);
  assert.equal(listing.entries.find(e=>e.name==='chip.sv').participation,'declared');
  assert.ok(!listing.entries.some(e=>e.relPath.startsWith('.aws/')||['settings.json','credentials.json'].includes(e.name)));
  assert.deepEqual(resolveSpecSources({cwd,sources:['**/*.sv']}).files,['chip.sv']);
  assert.equal(resolveSpecSources({cwd,sources:['.aws/sample.sv']}).ok,false);
});

test('search limits content reads and edit guards track the bytes actually read',async t=>{
  const {ProjectTools,digest}=await import(moduleUrl('../engine/runner/project.mjs'));
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-search-limits-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const projectFolder=path.join(dir,'design'),traceDir=path.join(dir,'trace');
  fs.mkdirSync(projectFolder);fs.mkdirSync(traceDir);
  const tools=new ProjectTools({projectFolder,traceDir,allowEda:true});
  const file=path.join(projectFolder,'fixture.txt');
  fs.writeFileSync(file,'a'.repeat(512000));
  const originalRead=fs.readFileSync;
  const contentReads=t.mock.method(fs,'readFileSync',function(target,...args){
    assert.notEqual(target,file,'oversized search inputs must be skipped before a whole-file read');
    return originalRead.call(this,target,...args);
  });
  assert.deepEqual(tools.search({query:'a',path:'fixture.txt'}).results,[]);
  assert.deepEqual(tools.search({query:'fixture',filenames:true}).results,[{path:'fixture.txt'}]);
  contentReads.mock.restore();
  assert.equal(digest(file),require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  const original='hit\n'.repeat(101)+'end';
  fs.writeFileSync(file,original);
  const read=tools.read({path:'fixture.txt'});
  assert.equal(read.sha256,digest(file));
  assert.equal(read.text,original);
  const direct=tools.search({query:'hit',path:'fixture.txt'});
  assert.equal(direct.results.length,100);
  assert.equal(direct.truncated,true);
  assert.deepEqual(tools.search({query:'hit'}).results,direct.results);
  fs.appendFileSync(file,' change');
  assert.throws(()=>tools.edit({path:'fixture.txt',old_text:'end',new_text:'done'}),/changed/);
  assert.equal(fs.readFileSync(file,'utf8'),original+' change');
  tools.read({path:'fixture.txt'});
  tools.edit({path:'fixture.txt',old_text:'end',new_text:'done'});
  assert.equal(fs.readFileSync(file,'utf8'),original.replace('end','done')+' change');
});

test('the scoped glob stops within the current listing at its result limit',async t=>{
  const {fileAliases}=await import(moduleUrl('../plugins/dsh/agent/src/scoped-files.mjs'));
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-glob-limit-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const entries=Array.from({length:230},(_,i)=>({name:`design-${i}.sv`,directory:false}));
  const glob=fileAliases({projectOrThrow:()=>({root,list:()=>({entries})})}).find(tool=>tool.name==='glob');
  const result=glob.run({pattern:'*.sv'});
  assert.equal(result.files.length,200);
  assert.equal(result.truncated,true);
});

test('project edits preserve both snapshots after an external change', async (t) => {
  const {ProjectTools, digest} = await import('../../engine/runner/project.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-edit-'));
  const project = new ProjectTools({
    projectFolder: root,
    traceDir: path.join(root, 'session'),
    allowEda: true,
  });
  t.after(() => {
    project.dispose();
    fs.rmSync(root, {recursive: true, force: true});
  });
  const first = project.write({path: 'rtl.sv', text: 'module first; endmodule\n'});
  const edit = project.write({
    path: 'rtl.sv',
    text: 'module second; endmodule\n',
    expected_sha256: first.after_sha256,
  });
  fs.writeFileSync(path.join(root, 'rtl.sv'), 'external edit\n');
  assert.equal(fs.readFileSync(edit.backup, 'utf8'), 'module first; endmodule\n');
  assert.equal(fs.readFileSync(edit.after, 'utf8'), 'module second; endmodule\n');
  assert.equal(digest(edit.backup), first.after_sha256);
  assert.equal(digest(edit.after), edit.after_sha256);
});
