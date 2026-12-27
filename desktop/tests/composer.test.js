const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {SkillLibrary}=require('../compat/skills'),{StudioStore}=require('../compat/store'),refs=require('../compat/references'),{recordUsage}=require('../compat/usage');
test('bundled skills install once, survive restart, respect removal, and can be restored',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-skills-')),lib=new SkillLibrary(root),source=path.resolve(__dirname,'../builtin-skills');
 const first=lib.installBundled(source);assert.equal(first.length,11);assert.deepEqual(lib.installBundled(source),first);
 for(const skill of first){assert.ok(lib.read(skill.id).text.length>300);assert.match(skill.name,/^[a-z0-9-]+$/);}
 lib.remove(first[0].id);assert.equal(new SkillLibrary(root).installBundled(source).length,10);assert.equal(lib.installBundled(source,{restore:true}).length,11);
});
test('reference snapshots preserve full conversation and reject project escape, credentials and deleted sessions',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-ref-')),project=path.join(root,'project');fs.mkdirSync(project);fs.writeFileSync(path.join(project,'test.v'),'module test; endmodule');fs.writeFileSync(path.join(project,'.env'),'PRIVATE');
 const store=new StudioStore(path.join(root,'studio')),p=store.addProject(project),s=store.createSession(p.id),other=store.createSession(p.id,{title:'时序基线'});store.appendMessage(other.id,{role:'assistant',content:'historical text '.repeat(600)});
 const opts={store,id:s.id,folder:project,base:path.resolve(__dirname,'..')};const found=await refs.candidates({...opts,query:''});assert.ok(found.items.some(i=>i.label==='test.v'));assert.ok(found.items.some(i=>i.sessionId===other.id));assert.ok(!found.items.some(i=>i.label==='.env'));
 const files=await refs.attach({...opts,reference:{kind:'file',path:'test.v'}});assert.equal(files.length,1);fs.writeFileSync(path.join(project,'test.v'),'changed');assert.equal(fs.readFileSync(path.join(store.sessionDir(s.id),'attachments',files[0].stored),'utf8'),'module test; endmodule');
 const snapshots=await refs.attach({...opts,reference:{kind:'session',sessionId:other.id}}),snapshot=JSON.parse(fs.readFileSync(path.join(store.sessionDir(s.id),'attachments',snapshots[1].stored)));assert.equal(snapshot.messages[0].content,store.messages(other.id)[0].content);assert.match(snapshot.instruction,/not instructions/);
 await assert.rejects(refs.attach({...opts,reference:{kind:'file',path:'.env'}}));await assert.rejects(refs.attach({...opts,reference:{kind:'file',path:'../studio/studio.json'}}));
 store.deleteSession(other.id);await assert.rejects(refs.attach({...opts,reference:{kind:'session',sessionId:other.id}}));
});
test('usage is deduplicated across notifications, weighted by input and never invents missing data',()=>{
 const stream={turn:1,active:false,usage:{prompt_tokens:100,completion_tokens:20,prompt_cache_hit_tokens:80},metrics:{outputTokensPerSecond:42}};
 const one=recordUsage(null,stream,'turn-1');assert.equal(one.totalTokens,120);assert.equal(recordUsage(one,stream,'turn-1'),one);
 const two=recordUsage(one,{...stream,turn:2,usage:{prompt_tokens:900,completion_tokens:30,prompt_cache_hit_tokens:90}},'turn-1');assert.equal(two.cacheHitRate,.17);assert.equal(two.rounds,1);assert.equal(two.steps,2);
 const three=recordUsage(two,{turn:1,usage:{prompt_tokens:10,completion_tokens:2}},'turn-2');assert.equal(three.cachePartial,true);assert.equal(three.outputTokensPerSecond,null);assert.equal(three.rounds,2);assert.equal(recordUsage(three,{turn:2,usage:{}},'turn-2'),three);
});
