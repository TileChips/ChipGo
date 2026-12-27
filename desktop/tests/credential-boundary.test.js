const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{pathToFileURL}=require('node:url');
const {SkillLibrary}=require('../compat/skills');
const {StudioStore}=require('../compat/store');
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

test('skill import rejects common credential files and directories but accepts normal skill resources',()=>{
  for(const name of credentials){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-cred-skill-')),source=path.join(root,'source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source,'SKILL.md'),'---\nname: fixture\ndescription: fixture\n---\nbody');
    if(name.startsWith('.')&&['.ssh','.aws','.docker','.kube'].includes(name)){fs.mkdirSync(path.join(source,name));fs.writeFileSync(path.join(source,name,'secret'),'secret');}
    else fs.writeFileSync(path.join(source,name),'secret');
    assert.throws(()=>new SkillLibrary(path.join(root,'library')).import(source),/credentials and dependency directories/,'expected rejection for '+name);
    fs.rmSync(root,{recursive:true,force:true});
  }
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-cred-skill-ok-')),source=path.join(root,'source');
  fs.mkdirSync(source);
  for(const name of allowed)fs.writeFileSync(path.join(source,name),'safe');
  const skill=new SkillLibrary(path.join(root,'library')).import(source);
  for(const name of allowed)assert.equal(skill.files[name]?.length,64,'normal file kept: '+name);
  fs.rmSync(root,{recursive:true,force:true});
});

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

test('attachment picker rejects credential filenames but copies normal files',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-cred-attach-')),folder=path.join(root,'project'),store=new StudioStore(path.join(root,'studio'));
  fs.mkdirSync(folder);fs.writeFileSync(path.join(folder,'design.sv'),'module a; endmodule');
  const project=store.addProject(folder),session=store.createSession(project.id,{title:'fixture'});
  for(const name of ['.npmrc','id_rsa','.netrc','.aws/credentials'.split('/').pop()]){
    const file=path.join(root,name);fs.writeFileSync(file,'secret');
    assert.throws(()=>store.addAttachments(session.id,[file]),/Credential/,'expected attachment rejection for '+name);
  }
  const privateDir=path.join(root,'.ssh');
  fs.mkdirSync(privateDir);
  const config=path.join(privateDir,'config');
  fs.writeFileSync(config,'synthetic fixture');
  assert.throws(()=>store.addAttachments(session.id,[config]),/Credential/);
  const safe=path.join(folder,'design.sv');
  store.addAttachments(session.id,[safe]);
  assert.equal(store.attachments(session.id).at(-1).name,'design.sv');
  fs.rmSync(root,{recursive:true,force:true});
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

test('a failed attachment manifest save rolls back only newly copied files', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-attach-rollback-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const project=path.join(dir,'design');
  fs.mkdirSync(project);
  const store=new StudioStore(path.join(dir,'studio'));
  const session=store.createSession(store.addProject(project).id,{title:'attachment check'});
  const first=path.join(project,'first.sv'),next=path.join(project,'next.sv');
  fs.writeFileSync(first,'first');fs.writeFileSync(next,'next');
  const previous=store.addAttachments(session.id,[first]);
  const files=path.join(store.sessionDir(session.id),'attachments');
  const entries=fs.readdirSync(files);
  t.mock.method(require('../compat/core'),'atomic',()=>{throw Error('fixture save interrupted');});
  assert.throws(()=>store.addAttachments(session.id,[first,next]),/save interrupted/);
  assert.deepEqual(fs.readdirSync(files),entries);
  assert.deepEqual(store.attachments(session.id),previous);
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
