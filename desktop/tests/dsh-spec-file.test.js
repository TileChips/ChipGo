// Pure-node tests for the DSH-mode shell project spec file and design-input helpers.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createHash}=require('node:crypto');
const pf=require('../../plugins/dsh/shared/project-files.cjs');
const bridgePromise=import('../../plugins/dsh/workbench/src/bridge.js');

const tmp=prefix=>fs.mkdtempSync(path.join(os.tmpdir(),prefix));
const rm=dir=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20});
const validSpec=extra=>({top:'chip_top',functionalSpec:'实现一个 8 位计数器。',...extra});
const sha256=data=>createHash('sha256').update(data).digest('hex');

test('source selection expands globs and nested filelists within the project', t=>{
  const cwd=tmp('eda-spec-sources-');t.after(()=>rm(cwd));
  fs.mkdirSync(path.join(cwd,'rtl'));
  for(const name of ['alpha.sv','file with spaces.sv'])fs.writeFileSync(path.join(cwd,'rtl',name),'module top; endmodule');
  fs.writeFileSync(path.join(cwd,'inputs.f'),'-F rtl/nested.f\n');
  fs.writeFileSync(path.join(cwd,'rtl/nested.f'),'alpha.sv "file with spaces.sv" # sources\n');
  fs.writeFileSync(path.join(cwd,'cycle.f'),'-f cycle.f\n');
  const valid=pf.resolveSpecSources({cwd,sources:['inputs.f','rtl/**/*.sv']});
  assert.equal(valid.ok,true);
  assert.deepEqual(valid.files,['rtl/alpha.sv','rtl/file with spaces.sv']);
  const broken=pf.resolveSpecSources({cwd,sources:['missing.sv','rtl/*.v','../outside.sv','cycle.f']});
  assert.equal(broken.ok,false);
  assert.deepEqual(broken.entries.map(entry=>entry.code),['missing','no-match','outside','cycle']);
});

test('session SDC inputs override upstream files and configured deep constraints can be previewed',()=>{
  const root=tmp('eda-sdc-input-');
  try {
    const cwd=path.join(root,'project'),workspace=path.join(root,'workspace');
    const sessionId='session-12345678-1234-1234-1234-123456789abc';
    const vault=path.join(workspace,'desktop/eda/.runtime/dsh',sessionId,'task'),draft=path.join(vault,'work-v1');
    fs.mkdirSync(cwd,{recursive:true});fs.mkdirSync(path.join(draft,'constraints/deep'),{recursive:true});
    fs.writeFileSync(path.join(cwd,'clock.sdc'),'create_clock -period 30 [get_ports clk]');
    fs.writeFileSync(path.join(draft,'clock.sdc'),'create_clock -period 20 [get_ports clk]');
    fs.writeFileSync(path.join(draft,'constraints/deep/signoff.sdc'),'set_clock_uncertainty 0.1 [all_clocks]');
    fs.writeFileSync(path.join(draft,'config.json'),JSON.stringify({SIGNOFF_SDC_FILE:'dir::constraints/deep/signoff.sdc',PNR_SDC_FILE:'../../outside.sdc'}));
    fs.writeFileSync(path.join(vault,'task.json'),JSON.stringify({version:1,sourceFolder:fs.realpathSync(cwd),workFolder:fs.realpathSync(draft)}));
    const options={cwd,workspace,sessionId};
    const rows=pf.listProjectDesignInputs(options).entries;
    assert.equal(rows.filter(r=>r.relPath==='clock.sdc').length,1);
    assert.equal(rows.find(r=>r.relPath==='clock.sdc').origin,'session-draft');
    assert.equal(rows.find(r=>r.relPath==='constraints/deep/signoff.sdc').kind,'constraint');
    assert.ok(!rows.some(r=>r.relPath.includes('outside.sdc')));
    const preview=pf.readProjectDesignInput({...options,path:'clock.sdc'});
    assert.equal(preview.ok,true);assert.match(preview.value.text,/-period 20/);
    assert.equal(pf.readProjectDesignInput({...options,path:'constraints/deep/signoff.sdc'}).ok,true);
  } finally {rm(root);}
});

test('validateProjectCwd accepts only existing absolute directories', () => {
  const dir=tmp('eda-spec-cwd-');
  try {
    const ok=pf.validateProjectCwd(dir);
    assert.equal(ok.ok,true);
    assert.equal(ok.resolved,path.resolve(dir));
    for (const bad of ['', '   ', 'relative/dir', '..', 42, null, undefined]) {
      assert.equal(pf.validateProjectCwd(bad).ok,false,`expected reject ${String(bad)}`);
    }
    const file=path.join(dir,'notes.txt');
    fs.writeFileSync(file,'x');
    assert.equal(pf.validateProjectCwd(file).ok,false);
    assert.equal(pf.validateProjectCwd(path.join(dir,'missing')).ok,false);
    assert.ok(pf.validateProjectCwd('').error);
  } finally {rm(dir);}
});

test('validateSpecInput normalizes a minimal spec and reports the missing top', () => {
  const minimal=pf.validateSpecInput({top:'chip_top',functionalSpec:'功能说明'});
  assert.deepEqual(minimal.errors,{});
  assert.deepEqual(minimal.value,{
    name:'', top:'chip_top', clock:'clk', periodNs:null, reset:null, pdk:null, sources:[],
    testbench:null, targets:null, functionalSpec:'功能说明', interfaceSpec:'', acceptanceNotes:'', notes:'', unknownKeys:[],
  });
  assert.ok(pf.validateSpecInput({functionalSpec:'功能说明'}).errors.top);
  assert.ok(pf.validateSpecInput({top:'1bad',functionalSpec:'功能说明'}).errors.top);
  assert.ok(pf.validateSpecInput({top:'bad-name',functionalSpec:'功能说明'}).errors.top);
  assert.ok(pf.validateSpecInput({top:'a'.repeat(129),functionalSpec:'功能说明'}).errors.top);
  assert.ok(pf.validateSpecInput(null).errors.spec);
  assert.ok(pf.validateSpecInput([]).errors.spec);
});

test('validateSpecInput bounds every string field and rejects control characters', () => {
  const tooLong=pf.validateSpecInput({
    top:'t',
    name:'n'.repeat(121),
    clock:'c'.repeat(65),
    testbench:'t'.repeat(513),
    functionalSpec:'x'.repeat(12001),
    interfaceSpec:'x'.repeat(8001),
    acceptanceNotes:'x'.repeat(4001),
    notes:'x'.repeat(4001),
  });
  for (const field of ['name','clock','testbench','functionalSpec','interfaceSpec','acceptanceNotes','notes']) {
    assert.ok(tooLong.errors[field],`expected error for ${field}`);
  }
  // Exactly at each limit is accepted.
  const limit=pf.validateSpecInput({
    top:'t',
    name:'n'.repeat(120),
    clock:'c'.repeat(64),
    functionalSpec:'x'.repeat(12000),
    interfaceSpec:'x'.repeat(8000),
    acceptanceNotes:'x'.repeat(4000),
    notes:'x'.repeat(4000),
  });
  assert.deepEqual(limit.errors,{});
  const control=pf.validateSpecInput({top:'t',name:'bad\u0000name',functionalSpec:'x\u0001y'});
  assert.ok(control.errors.name);
  assert.ok(control.errors.functionalSpec);
  // Free-form multi-line fields allow newlines/tabs and normalize CRLF.
  const multiline=pf.validateSpecInput({top:'t',functionalSpec:'line1\r\nline2\tend'});
  assert.deepEqual(multiline.errors,{});
  assert.equal(multiline.value.functionalSpec,'line1\nline2\tend');
});

test('validateSpecInput validates clock period, source list and performance targets', () => {
  for (const bad of [0, -1, 10001, Infinity, NaN, '10']) {
    assert.ok(pf.validateSpecInput({top:'t',functionalSpec:'x',periodNs:bad}).errors.periodNs,`periodNs=${String(bad)}`);
  }
  assert.equal(pf.validateSpecInput({top:'t',functionalSpec:'x',periodNs:10000}).errors.periodNs,undefined);
  assert.equal(pf.validateSpecInput({top:'t',functionalSpec:'x',periodNs:null}).value.periodNs,null);
  for (const bad of [['a\u0000.v'], Array.from({length:101},(_,i)=>`f${i}.v`), ['x'.repeat(513)], [42], ['   ']]) {
    assert.ok(pf.validateSpecInput({top:'t',functionalSpec:'x',sources:bad}).errors.sources,JSON.stringify(bad).slice(0,40));
  }
  assert.deepEqual(pf.validateSpecInput({top:'t',functionalSpec:'x',sources:['rtl/a.v','rtl/b.sv']}).value.sources,['rtl/a.v','rtl/b.sv']);
  const badTargets=pf.validateSpecInput({top:'t',functionalSpec:'x',targets:{maxAreaUm2:-1,maxPowerMw:'5',clockPeriodNs:0}});
  for (const field of ['targets.maxAreaUm2','targets.maxPowerMw','targets.clockPeriodNs']) assert.ok(badTargets.errors[field],field);
  const okTargets=pf.validateSpecInput({top:'t',functionalSpec:'x',targets:{maxAreaUm2:1200.5,maxPowerMw:12}});
  assert.deepEqual(okTargets.errors,{});
  assert.deepEqual(okTargets.value.targets,{maxAreaUm2:1200.5,maxPowerMw:12,clockPeriodNs:null});
});

test('validateSpecInput ignores unknown keys but reports them bounded', () => {
  const extra=Object.fromEntries(Array.from({length:40},(_,index)=>[`field_${index}`,index]));
  const result=pf.validateSpecInput({top:'t',functionalSpec:'x',...extra});
  assert.deepEqual(result.errors,{});
  assert.deepEqual(result.value.unknownKeys,Array.from({length:20},(_,index)=>`field_${index}`));
});

test('writeSpecFile and readSpecFile round-trip with stable schema and sha256', () => {
  const dir=tmp('eda-spec-roundtrip-');
  try {
    const written=pf.writeSpecFile({cwd:dir,spec:validSpec({
      name:'计数器', clock:'clk_main', periodNs:2.5, reset:'rst_n', pdk:'unsupported-test-process',
      sources:['rtl/chip.v'], testbench:'tb/tb_chip.sv',
      targets:{maxAreaUm2:1200,clockPeriodNs:2.5},
      interfaceSpec:'8 位输入', acceptanceNotes:'全部向量通过', notes:'第一版', bogus:'ignored',
    })});
    assert.equal(written.ok,true);
    assert.equal(written.path,path.join(path.resolve(dir),pf.SPEC_FILE));
    assert.equal(written.backupPath,null);
    const raw=fs.readFileSync(written.path,'utf8');
    assert.equal(written.bytes,Buffer.byteLength(raw));
    assert.equal(written.sha256,sha256(raw));
    assert.ok(raw.startsWith('{\n  "schema": 1,\n  "kind": "agentic-eda-design-spec",\n  "createdAt": "'));
    const parsed=JSON.parse(raw);
    assert.equal(parsed.schema,1);
    assert.equal(parsed.kind,'agentic-eda-design-spec');
    assert.ok(!Number.isNaN(Date.parse(parsed.createdAt)));
    assert.ok(!Number.isNaN(Date.parse(parsed.updatedAt)));
    assert.equal(parsed.top,'chip_top');
    assert.equal(parsed.clock,'clk_main');
    assert.equal(parsed.periodNs,2.5);
    assert.deepEqual(parsed.sources,['rtl/chip.v']);
    assert.deepEqual(parsed.targets,{maxAreaUm2:1200,maxPowerMw:null,clockPeriodNs:2.5});
    assert.equal(parsed.bogus,undefined);
    assert.equal(parsed.unknownKeys,undefined);
    const read=pf.readSpecFile({cwd:dir});
    assert.equal(read.ok,true);
    assert.equal(read.bytes,written.bytes);
    assert.equal(read.sha256,written.sha256);
    assert.equal(read.sha256.length,64);
    assert.deepEqual(read.spec,parsed);
    assert.ok(!Number.isNaN(Date.parse(read.mtime)));
    assert.deepEqual(fs.readdirSync(dir).filter(name=>name.endsWith('.tmp')),[]);
  } finally {rm(dir);}
});

test('writeSpecFile backs up the previous snapshot and preserves createdAt', async () => {
  const dir=tmp('eda-spec-backup-');
  try {
    const first=pf.writeSpecFile({cwd:dir,spec:validSpec({notes:'第一版'})});
    assert.equal(first.ok,true);
    assert.equal(first.backupPath,null);
    const firstRaw=fs.readFileSync(first.path,'utf8');
    const firstSpec=JSON.parse(firstRaw);
    await new Promise(resolve=>setTimeout(resolve,10));
    const second=pf.writeSpecFile({cwd:dir,spec:validSpec({notes:'第二版'})});
    assert.equal(second.ok,true);
    assert.equal(second.backupPath,path.join(path.resolve(dir),pf.SPEC_BACKUP));
    assert.equal(fs.readFileSync(second.backupPath,'utf8'),firstRaw);
    const secondSpec=JSON.parse(fs.readFileSync(second.path,'utf8'));
    assert.equal(secondSpec.createdAt,firstSpec.createdAt);
    assert.notEqual(secondSpec.updatedAt,firstSpec.updatedAt);
    assert.equal(secondSpec.notes,'第二版');
    assert.equal(pf.readSpecFile({cwd:dir}).spec.createdAt,firstSpec.createdAt);
  } finally {rm(dir);}
});

test('writeSpecFile snapshots a malformed previous file but mints a fresh createdAt', () => {
  const dir=tmp('eda-spec-badprev-');
  try {
    const target=path.join(dir,pf.SPEC_FILE);
    fs.writeFileSync(target,'{broken json');
    const written=pf.writeSpecFile({cwd:dir,spec:validSpec()});
    assert.equal(written.ok,true);
    assert.equal(fs.readFileSync(written.backupPath,'utf8'),'{broken json');
    const spec=JSON.parse(fs.readFileSync(written.path,'utf8'));
    assert.ok(!Number.isNaN(Date.parse(spec.createdAt)));
    assert.equal(spec.createdAt,spec.updatedAt);
  } finally {rm(dir);}
});

test('writeSpecFile skips an oversized previous snapshot as a backup', () => {
  const dir=tmp('eda-spec-bigprev-');
  try {
    fs.writeFileSync(path.join(dir,pf.SPEC_FILE),Buffer.alloc(pf.MAX_SPEC_BYTES+1024,0x20));
    const written=pf.writeSpecFile({cwd:dir,spec:validSpec()});
    assert.equal(written.ok,true);
    assert.equal(written.backupPath,null);
    assert.equal(pf.readSpecFile({cwd:dir}).ok,true);
  } finally {rm(dir);}
});

test('writeSpecFile refuses invalid input without touching the project', () => {
  const dir=tmp('eda-spec-invalid-');
  try {
    const result=pf.writeSpecFile({cwd:dir,spec:{top:'bad name',functionalSpec:''}});
    assert.equal(result.ok,false);
    assert.ok(result.errors.top);
    assert.ok(result.errors.functionalSpec);
    assert.equal(result.code,undefined);
    assert.deepEqual(fs.readdirSync(dir),[]);
    const badCwd=pf.writeSpecFile({cwd:path.join(dir,'missing'),spec:validSpec()});
    assert.equal(badCwd.ok,false);
    assert.equal(badCwd.code,'invalid-cwd');
    assert.equal(pf.writeSpecFile({cwd:dir,spec:null}).ok,false);
    assert.deepEqual(fs.readdirSync(dir),[]);
  } finally {rm(dir);}
});

test('readSpecFile reports missing, malformed and oversized files', () => {
  const dir=tmp('eda-spec-read-codes-');
  try {
    assert.equal(pf.readSpecFile({cwd:dir}).code,'not-found');
    assert.equal(pf.readSpecFile({cwd:'relative'}).code,'invalid-cwd');
    const target=path.join(dir,pf.SPEC_FILE);
    fs.writeFileSync(target,'{not json');
    assert.equal(pf.readSpecFile({cwd:dir}).code,'invalid-json');
    fs.writeFileSync(target,JSON.stringify([1,2,3]));
    assert.equal(pf.readSpecFile({cwd:dir}).code,'invalid-json');
    fs.writeFileSync(target,Buffer.alloc(pf.MAX_SPEC_BYTES+1,0x20));
    assert.equal(pf.readSpecFile({cwd:dir}).code,'too-large');
  } finally {rm(dir);}
});

test('writeSpecFile refuses .git, EDA runtime and app-data project locations', () => {
  const dir=tmp('eda-spec-forbidden-');
  try {
    const git=path.join(dir,'.git');
    fs.mkdirSync(git);
    assert.equal(pf.writeSpecFile({cwd:git,spec:validSpec()}).code,'forbidden-cwd');
    const runtime=path.join(dir,'desktop','eda','.runtime','runs','attempt-01');
    fs.mkdirSync(runtime,{recursive:true});
    assert.equal(pf.writeSpecFile({cwd:runtime,spec:validSpec()}).code,'forbidden-cwd');
    const appdata=path.join(dir,'appdata');
    const project=path.join(appdata,'projects','chip');
    fs.mkdirSync(project,{recursive:true});
    assert.equal(pf.writeSpecFile({cwd:project,spec:validSpec(),protectedRoots:[appdata]}).code,'forbidden-cwd');
    const normal=path.join(dir,'work','chip');
    fs.mkdirSync(normal,{recursive:true});
    assert.equal(pf.writeSpecFile({cwd:normal,spec:validSpec()}).ok,true);
    // Reads are not restricted to project-like locations; the fixed file name
    // is the only thing ever read.
    assert.equal(pf.readSpecFile({cwd:git}).code,'not-found');
  } finally {rm(dir);}
});

test('writeSpecFile and readSpecFile refuse a symlinked spec target (when supported)', t => {
  const dir=tmp('eda-spec-symlink-');
  const victimDir=tmp('eda-spec-victim-');
  try {
    const victim=path.join(victimDir,'victim.json');
    fs.writeFileSync(victim,'{"safe":true}');
    const target=path.join(dir,pf.SPEC_FILE);
    let linked=false;
    try {
      fs.symlinkSync(victim,target,'file');
      linked=true;
    } catch {}
    if (!linked) {
      // Windows without the symlink privilege still allows a directory junction;
      // any existing non-regular target must be refused, never followed.
      try {
        fs.symlinkSync(victimDir,target,'junction');
        linked=true;
      } catch (error) {
        t.skip(`symlinks/junctions unsupported on this platform: ${error.code}`);
        return;
      }
    }
    const result=pf.writeSpecFile({cwd:dir,spec:validSpec()});
    assert.equal(result.ok,false);
    assert.equal(result.code,'unsafe-path');
    assert.equal(fs.readFileSync(victim,'utf8'),'{"safe":true}');
    assert.equal(fs.existsSync(path.join(victimDir,pf.SPEC_FILE)),false);
    assert.equal(pf.readSpecFile({cwd:dir}).code,'unsafe-path');
  } finally {rm(dir);rm(victimDir);}
});

test('writeSpecFile checks the canonical directory of a junctioned project', t => {
  const dir=tmp('eda-spec-junction-');
  try {
    const git=path.join(dir,'real','.git');
    fs.mkdirSync(git,{recursive:true});
    const link=path.join(dir,'innocent');
    try {
      fs.symlinkSync(git,link,'junction');
    } catch (error) {
      t.skip(`junctions unsupported on this platform: ${error.code}`);
      return;
    }
    assert.equal(pf.validateProjectCwd(link).ok,true);
    assert.equal(pf.writeSpecFile({cwd:link,spec:validSpec()}).code,'forbidden-cwd');
    assert.deepEqual(fs.readdirSync(git),[]);
  } finally {rm(dir);}
});

test('listDesignInputs classifies, sorts and filters project inputs', () => {
  const dir=tmp('eda-spec-list-');
  const write=(rel,body)=>{
    const file=path.join(dir,rel);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,body);
  };
  try {
    write('chip.v','module chip; endmodule\n');
    write('zeta.v','module zeta; endmodule\n');
    write('tb_chip.sv','module tb_chip; endmodule\n');
    write('sub/inner.v','module inner; endmodule\n');
    write('constraints.sdc','create_clock -period 2 [get_ports clk]\n');
    write('config.yaml','top: chip\n');
    write('files.f','chip.v\n');
    write('.env','DEEPSEEK_API_KEY=secret\n');
    write('credentials.json','{"password":"secret"}\n');
    write('token.json','{"token":"secret"}\n');
    write('id_rsa','PRIVATE KEY\n');
    write('notes.md','# notes\n');
    write('.git/config','[core]\n');
    write('node_modules/pkg/x.v','module x; endmodule\n');
    write('build/out.v','module out; endmodule\n');
    write('sub/deep/inner.v','module deep; endmodule\n');
    write(pf.SPEC_BACKUP,'{}\n');
    const listing=pf.listDesignInputs({cwd:dir});
    assert.equal(listing.ok,true);
    assert.equal(listing.cwd,path.resolve(dir));
    assert.deepEqual(listing.entries.map(entry=>entry.relPath),
      ['chip.v','sub/inner.v','zeta.v','config.yaml','constraints.sdc','files.f','tb_chip.sv']);
    const byRel=Object.fromEntries(listing.entries.map(entry=>[entry.relPath,entry]));
    assert.equal(byRel['chip.v'].kind,'rtl');
    assert.equal(byRel['chip.v'].name,'chip.v');
    assert.equal(byRel['chip.v'].bytes,fs.statSync(path.join(dir,'chip.v')).size);
    assert.equal(byRel['sub/inner.v'].kind,'rtl');
    assert.equal(byRel['tb_chip.sv'].kind,'testbench');
    assert.equal(byRel['constraints.sdc'].kind,'constraint');
    assert.equal(byRel['config.yaml'].kind,'config');
    assert.equal(byRel['files.f'].kind,'other');
    assert.deepEqual(pf.listDesignInputs({cwd:dir,maxEntries:2}).entries.map(entry=>entry.relPath),['chip.v','sub/inner.v']);
    assert.equal(pf.listDesignInputs({cwd:'relative'}).code,'invalid-cwd');
    assert.equal(pf.listDesignInputs({cwd:path.join(dir,'missing')}).code,'invalid-cwd');
  } finally {rm(dir);}
});

test('listDesignInputs skips symlinked inputs (when supported)', t => {
  const dir=tmp('eda-spec-list-link-');
  const outside=tmp('eda-spec-list-outside-');
  try {
    fs.writeFileSync(path.join(dir,'chip.v'),'module chip; endmodule\n');
    fs.writeFileSync(path.join(outside,'hidden.v'),'module hidden; endmodule\n');
    let linked=false;
    try {
      fs.symlinkSync(path.join(outside,'hidden.v'),path.join(dir,'linked.v'),'file');
      linked=true;
    } catch {
      try {
        fs.symlinkSync(outside,path.join(dir,'linked'),'junction');
        linked=true;
      } catch (error) {
        t.skip(`symlinks/junctions unsupported on this platform: ${error.code}`);
        return;
      }
    }
    const listing=pf.listDesignInputs({cwd:dir});
    assert.deepEqual(listing.entries.map(entry=>entry.relPath),['chip.v']);
    assert.equal(linked,true);
  } finally {rm(dir);rm(outside);}
});

test('ORFS manifests expose nested RTL for listing and preview', () => {
  const dir=tmp('eda-spec-orfs-rtl-');
  const source='rtl/asic/otpu_asic_top.sv';
  try {
    fs.mkdirSync(path.join(dir,'rtl/asic'),{recursive:true});
    fs.writeFileSync(path.join(dir,source),'module otpu_asic_top; endmodule\n');
    fs.writeFileSync(path.join(dir,'rtl/asic/unlisted.sv'),'module unused; endmodule\n');
    fs.writeFileSync(path.join(dir,'orfs.json'),JSON.stringify({
      VERILOG_FILES: ['dir::'+source, 'dir::'+source, 'dir::../outside.sv', 'dir::rtl/token.sv'],
    }));
    const listed=pf.listDesignInputs({cwd:dir});
    assert.deepEqual(listed.entries.map(({relPath,kind,participation})=>[relPath,kind,participation]),[
      [source,'rtl','declared'],
      ['orfs.json','config','discovered'],
    ]);
    assert.equal(pf.readDesignInput({cwd:dir,path:source}).ok,true);
    assert.equal(pf.readDesignInput({cwd:dir,path:'rtl/asic/unlisted.sv'}).ok,false);
  } finally {rm(dir);}
});

test('client bridge wrappers return {ok:false} data instead of throwing without the desktop shell', async () => {
  const bridge=await bridgePromise;
  delete globalThis.window;
  const unavailable={ok:false,code:'bridge-unavailable',message:'后台服务未就绪'};
  assert.deepEqual(await bridge.readSpec('D:/project'),unavailable);
  assert.deepEqual(await bridge.writeSpec('D:/project',{top:'chip'}),unavailable);
  assert.deepEqual(await bridge.listDesignInputs('D:/project'),unavailable);
  assert.equal((await bridge.readSpec('')).code,'invalid-cwd');
  assert.equal((await bridge.listDesignInputs(null)).code,'invalid-cwd');
  assert.equal((await bridge.writeSpec('D:/project',null)).code,'invalid-spec');
});

test('client bridge wrappers forward project calls and normalize bridge failures', async () => {
  const bridge=await bridgePromise;
  const calls=[];
  globalThis.window={__EDA_DESKTOP__:{
    readSpec:async cwd=>{calls.push(['readSpec',cwd]);return {ok:true,cwd,spec:{top:'chip'}};},
    writeSpec:async (cwd,spec)=>{calls.push(['writeSpec',cwd,spec]);return {ok:true,cwd,bytes:1};},
    listDesignInputs:async cwd=>{calls.push(['listDesignInputs',cwd]);return {ok:true,cwd,entries:[]};},
  }};
  try {
    assert.deepEqual(await bridge.readSpec('D:/project'),{ok:true,cwd:'D:/project',spec:{top:'chip'}});
    assert.deepEqual(await bridge.writeSpec('D:/project',{top:'chip'}),{ok:true,cwd:'D:/project',bytes:1});
    assert.deepEqual(await bridge.listDesignInputs('D:/project'),{ok:true,cwd:'D:/project',entries:[]});
    assert.deepEqual(calls,[
      ['readSpec','D:/project'],
      ['writeSpec','D:/project',{top:'chip'}],
      ['listDesignInputs','D:/project'],
    ]);
    globalThis.window.__EDA_DESKTOP__.readSpec=async()=>{throw new Error('ipc exploded');};
    const failed=await bridge.readSpec('D:/project');
    assert.equal(failed.ok,false);
    assert.equal(failed.code,'bridge-error');
    assert.match(failed.message,/ipc exploded/);
    globalThis.window.__EDA_DESKTOP__.listDesignInputs=async()=>'nonsense';
    assert.equal((await bridge.listDesignInputs('D:/project')).code,'bridge-error');
  } finally {
    delete globalThis.window;
  }
});

test('shell wiring registers the project file IPC channels and preload methods', () => {
  const shellDir=path.join(__dirname,'..','src');
  const preload=fs.readFileSync(path.join(shellDir,'preload.cjs'),'utf8');
  const channels = new Map();
  require('../src/ipc/project.cjs').registerProject({handle: (name, fn) => channels.set(name, fn)});
  for (const channel of ['eda-desktop:read-spec','eda-desktop:write-spec','eda-desktop:list-design-inputs','eda-desktop:project-file-tree']) {
    assert.equal(typeof channels.get(channel), 'function', channel);
  }
  for (const method of ['readSpec','writeSpec','listDesignInputs','projectFileTree']) {
    assert.match(preload,new RegExp(`\\b${method}:`),`preload must expose ${method}`);
  }
});

test('project viewer enumerates nested folders and reads only supported files inside the project', async t=>{
  const root=tmp('eda-project-tree-');
  t.after(()=>rm(root));
  const cwd=path.join(root,'project'), folder='src/units';
  fs.mkdirSync(path.join(cwd,folder),{recursive:true});
  fs.writeFileSync(path.join(cwd,folder,'core.sv'),'module core;\nendmodule\n');
  fs.writeFileSync(path.join(cwd,folder,'credentials.json'),'{}');
  fs.writeFileSync(path.join(cwd,folder,'BUILD'),'top := core\n');
  fs.writeFileSync(path.join(cwd,folder,'layout.gds'),Buffer.from([0,1,2]));
  fs.writeFileSync(path.join(root,'outside.sv'),'module outside; endmodule');
  assert.deepEqual(pf.projectFileTree({cwd}).value.entries,[{name:'src',path:'src',kind:'directory'}]);
  assert.deepEqual(pf.projectFileTree({cwd,path:folder}).value.entries,[
    {name:'BUILD',path:`${folder}/BUILD`,kind:'file'},
    {name:'core.sv',path:`${folder}/core.sv`,kind:'file'},
    {name:'layout.gds',path:`${folder}/layout.gds`,kind:'file',previewable:false},
  ]);
  assert.equal(pf.projectFileTree({cwd,path:`${folder}/BUILD`,mode:'read'}).value.text,'top := core\n');
  const preview=await pf.projectFileTree({cwd,path:`${folder}/core.sv`,mode:'read',reportWindow:{mode:'document'}});
  assert.equal(preview.value.total,2);
  for(const target of ['../outside.sv',`${folder}/credentials.json`])
    assert.throws(()=>pf.projectFileTree({cwd,path:target,mode:'read'}),/Invalid project file path/);
});

test('project tree paginates complete folder contents',t=>{
  const cwd=tmp('eda-tree-pages-');
  t.after(()=>rm(cwd));
  fs.mkdirSync(path.join(cwd,'support'));
  for(let i=0;i<502;i++)fs.writeFileSync(path.join(cwd,`file-${i}`),'');
  const first=pf.projectFileTree({cwd}).value;
  const last=pf.projectFileTree({cwd,offset:first.nextOffset}).value;
  assert.equal(first.entries[0].name,'support');
  assert.equal(last.nextOffset,null);
  assert.equal(new Set([...first.entries,...last.entries].map(item=>item.path)).size,503);
});

test('IPC verifies the current sender and applies trial restrictions to native jobs too', async () => {
  const {createIpcRegistry} = require('../src/ipc/registry.cjs');
  const ipc = new Map(), nativeHandlers = new Map();
  const url = 'http://127.0.0.1:18451/';
  const makeWindow = () => ({isDestroyed:()=>false,webContents:{mainFrame:{url}}});
  const sender = win => ({sender:win.webContents,senderFrame:win.webContents.mainFrame});
  const state = {win:makeWindow(),host:{url},checkingComponents:false};
  const handle = createIpcRegistry({
    ipcMain:{handle:(channel,fn)=>ipc.set(channel,fn)}, nativeHandlers, state,
  });
  handle('eda-desktop:write-spec', ()=>true);
  handle('eda-desktop:settings', ()=>42);
  const previous = sender(state.win);
  assert.equal(await ipc.get('eda-desktop:write-spec')(previous),true);
  state.win = makeWindow();
  await assert.rejects(ipc.get('eda-desktop:write-spec')(previous), /sender/);
  state.checkingComponents = true;
  await assert.rejects(ipc.get('eda-desktop:write-spec')(sender(state.win)), /COMPONENT_TRIAL/);
  assert.throws(nativeHandlers.get('eda-desktop:write-spec'), /COMPONENT_TRIAL/);
  assert.equal(nativeHandlers.get('eda-desktop:settings')(),42);
});

test('desktop background scans cache successful inputs and spec, manual scans bypass and writes invalidate',async t=>{
  const bridge=await bridgePromise;
  const previous=global.window;
  t.after(()=>{global.window=previous;});
  let specs=0,lists=0;
  global.window={__EDA_DESKTOP__:{
    readSpec:async()=>({ok:true,number:++specs}),
    listDesignInputs:async()=>({ok:true,number:++lists}),
    writeSpec:async()=>({ok:true}),
  }};
  const bg={background:true,workspace:'isolated'};
  const cwd='project-cache-check';
  const poll=()=>Promise.all([bridge.readSpec(cwd,bg),bridge.listDesignInputs(cwd,'s',bg)]);
  await Promise.all([poll(),poll(),poll()]);
  assert.deepEqual([specs,lists],[1,1]);
  await bridge.listDesignInputs(cwd,'other',bg);
  await bridge.listDesignInputs(cwd,'s');
  await bridge.readSpec(cwd);
  assert.deepEqual([specs,lists],[2,3]);
  await bridge.writeSpec(cwd,{top:'top'});
  await poll();
  assert.deepEqual([specs,lists],[3,4]);
});

test('successful project IPC reads do not flood the shell log',t=>{
  const dir=tmp('project-logs-');
  t.after(()=>rm(dir));
  const handlers=new Map(),messages=[];
  const {registerProject}=require('../src/ipc/project.cjs');
  registerProject({handle:(k,v)=>handlers.set(k,v),log:s=>messages.push(s),workbenchWorkspace:()=>dir,uiText:(_zh,en)=>en});
  fs.writeFileSync(path.join(dir,'eda-spec.json'),JSON.stringify(validSpec()));
  for(const name of ['read-spec','list-design-inputs']){
    const read=handlers.get('eda-desktop:'+name);
    assert.equal(read(null,{cwd:dir}).ok,true);
    assert.equal(messages.length,0);
    assert.equal(read(null,null).ok,false);
    assert.match(messages.pop(),/rejected/);
  }
});
