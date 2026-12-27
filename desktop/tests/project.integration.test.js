const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
test('new admitted RTL becomes visible in the project and existing edits win', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-rtl-publish-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const {publishNewRtl}=await import('../../engine/runner/publish-rtl.mjs');
  const {digest}=await import('../../engine/runner/project.mjs');
  const {listDesignInputs}=require('../../plugins/dsh/shared/project-files.cjs');
  const project=path.join(root,'project'), work=path.join(root,'work'), admitted=path.join(root,'admitted');
  for(const folder of [project,work,admitted])fs.mkdirSync(path.join(folder,'src'),{recursive:true});
  const rtl='src/generated.v', existing='src/existing.v';
  fs.writeFileSync(path.join(project,existing),'user edit');
  fs.writeFileSync(path.join(admitted,rtl),'module generated; endmodule\n');
  fs.writeFileSync(path.join(admitted,existing),'module existing; endmodule\n');
  const result=publishNewRtl({sourceFolder:project,workFolder:work},{sources:[rtl]},
    {dir:admitted,source_hashes:Object.fromEntries([rtl,existing].map(rel=>[rel,digest(path.join(admitted,rel))]))});
  assert.deepEqual(result.published,[rtl]);
  assert.equal(result.conflicts[0].path,existing);
  assert.equal(fs.readFileSync(path.join(project,existing),'utf8'),'user edit');
  assert.ok(listDesignInputs({cwd:project}).entries.some(item=>item.relPath===rtl));
  fs.writeFileSync(path.join(admitted,rtl),'module revised; endmodule\n');
  const revised={dir:admitted,source_hashes:{[rtl]:digest(path.join(admitted,rtl))}};
  const task={sourceFolder:project,workFolder:work};
  const update=publishNewRtl(task,{sources:[rtl]},revised,result.ledger);
  assert.deepEqual(update.updated,[rtl]);
  assert.equal(fs.readFileSync(path.join(project,rtl),'utf8'),'module revised; endmodule\n');
  fs.writeFileSync(path.join(project,rtl),'module user_change; endmodule\n');
  const blocked=publishNewRtl(task,{sources:[rtl]},revised,update.ledger);
  assert.deepEqual(blocked.updated,[]);
  assert.equal(blocked.conflicts[0].reason,'existing-project-input');
  assert.equal(fs.readFileSync(path.join(project,rtl),'utf8'),'module user_change; endmodule\n');
});
test('design freeze keeps declared opaque test data and leaves neighboring files in the project', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-freeze-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const {prepareDesign}=await import('../../engine/runner/design.mjs');
  const write=(name,value)=>fs.writeFileSync(path.join(root,name),value);
  write('config.json',JSON.stringify({DESIGN_NAME:'chip',CLOCK_PORT:'clk',CLOCK_PERIOD:40,VERILOG_FILES:['dir::chip.v']}));
  write('chip.v','module chip(input clk); endmodule');
  write('tb.v','module tb; endmodule');
  write('sim_tb','#! /usr/bin/vvp\n:ivl_version "12.0";');
  write('native_build',Buffer.from([0x7f,0x45,0x4c,0x46,0,0]));
  write('vectors',Buffer.from([0,1,2,3]));
  write('old_vectors',Buffer.from([4,5,6,7]));
  const admitted=prepareDesign({projectFolder:root,traceDir:path.join(root,'.runtime')},
    {config:'config.json',testbench:'tb.v',data_files:{vectors:'vectors'}});
  assert.ok(fs.existsSync(path.join(admitted.dir,'vectors')));
  assert.ok(!fs.existsSync(path.join(admitted.dir,'sim_tb')));
  assert.ok(!fs.existsSync(path.join(admitted.dir,'native_build')));
  assert.ok(!fs.existsSync(path.join(admitted.dir,'old_vectors')));
  assert.ok(fs.existsSync(path.join(root,'sim_tb')));
});

test('physical admission accepts selected inputs over 20 MiB without copying verification archives', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-select-inputs-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const {prepareDesign} = await import('../../engine/runner/design.mjs');
  const write = (rel, value) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, value);
    return file;
  };
  write('orfs.json', JSON.stringify({
    DESIGN_NAME: 'core', CLOCK_PORT: 'clk', CLOCK_PERIOD: 10,
    VERILOG_FILES: ['dir::rtl/core.v'], ADDITIONAL_CDL: ['dir::views/macro.cdl'],
  }));
  write('rtl/core.v', 'module core(input clk); endmodule');
  const macro = write('views/macro.cdl', 'referenced macro view');
  fs.truncateSync(macro, 21 * 1024 * 1024);
  const archive = write('verification/history/previous-layout.cdl', 'historical macro view');
  fs.truncateSync(archive, 22 * 1024 * 1024);
  write('verification/history/checkpoint.json', '{}');
  write('stimulus/init', Buffer.from([9, 10, 11]));
  write('tests/power/tb.sv', 'module tb; endmodule');
  write('tests/power/capture.svh', '// capture helper');
  const admitted = prepareDesign({
    projectFolder: root, traceDir: path.join(root, 'trace'),
    verificationPolicy: 'physical-signoff', requireWorkload: true,
  }, {config: 'orfs.json', data_files: {'memory/image.bin': 'stimulus/init'}});
  assert.equal(fs.statSync(path.join(admitted.dir, 'views/macro.cdl')).size, 21 * 1024 * 1024);
  assert.deepEqual(fs.readFileSync(path.join(admitted.dir, 'memory/image.bin')), Buffer.from([9, 10, 11]));
  assert.ok(!fs.existsSync(path.join(admitted.dir, 'verification')));
  assert.equal(fs.statSync(archive).size, 22 * 1024 * 1024);
  assert.equal(admitted.source_hashes['tests/power/capture.svh'].length, 64);
});

test('ORFS freezes the power workload dependencies and resolves simulation paths before synthesis', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-power-workload-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const {prepareDesign} = await import('../../engine/runner/design.mjs');
  const write = (relative, content) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, content);
  };
  write('core.v', 'module core(input clk); endmodule');
  write('tests/power/tb.sv', [
    '`include "capture.svh"', 'module tb;',
    '// $readmemh("unused.hex", data);',
    'initial $readmemh("weights.hex", data);',
    'initial $readmemb("golden/expected.txt", data);',
    'initial $readmemh($sformatf("case%0d.hex", 1), data);',
    'endmodule',
  ].join('\n'));
  write('tests/power/capture.svh', '// capture');
  write('tests/power/models/sram.v', 'module sram; endmodule');
  write('tests/data/weights.hex', 'ab\n');
  write('tests/data/historical.hex', '00\n');
  const spec = {
    projectFolder:root, traceDir:path.join(root, 'trace'),
    verificationPolicy:'physical-signoff', requireWorkload:true,
  };
  const design = {sources:['core.v'], top:'core', clock:'clk', period:10};
  assert.throws(() => prepareDesign(spec, design), /missing simulation data golden\/expected.txt/);
  write('tests/power/golden/expected.txt', '01\n');
  assert.throws(() => prepareDesign(spec, design), /declare dynamic/);
  write('tests/data/case1.hex', 'cd\n');
  write('tests/power/workload.json', JSON.stringify({data_files:{'case1.hex':'tests/data/case1.hex'}}));
  const {dir} = prepareDesign(spec, design);
  const policy = JSON.parse(fs.readFileSync(path.join(dir, 'power-policy.json'), 'utf8'));
  assert.equal(policy.method, 'gate_vcd');
  assert.deepEqual(policy.data_files, {
    'case1.hex':'tests/data/case1.hex',
    'weights.hex':'tests/data/weights.hex',
    'golden/expected.txt':'tests/power/golden/expected.txt',
  });
  assert.deepEqual(policy.models, ['tests/power/models/sram.v']);
  assert.ok(!fs.existsSync(path.join(dir, 'tests/data/historical.hex')));
  assert.deepEqual(policy.sources, ['tests/power/capture.svh', 'tests/power/models/sram.v', 'tests/power/tb.sv']);
});

test('a declared verification manifest freezes only its named dependencies', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-select-oracle-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const {prepareDesign} = await import('../../engine/runner/design.mjs');
  for (const [name, content] of Object.entries({
    'orfs.json': JSON.stringify({DESIGN_NAME:'core', CLOCK_PORT:'clk', CLOCK_PERIOD:10, VERILOG_FILES:['dir::core.v']}),
    'core.v': 'module core(input clk); endmodule',
    'verification-contract.json': JSON.stringify({testbench:'check.sv', data_files:[{source:'current.dat', target:'current.dat'}]}),
    'check.sv': 'module tb;\n`include "checks.svh"\nendmodule',
    'checks.svh': '// assertion helpers',
    'current.dat': 'selected',
    'historical.dat': 'left in the project',
  })) fs.writeFileSync(path.join(root, name), content);
  const admitted = prepareDesign({projectFolder: root, traceDir: path.join(root, 'trace')}, {config: 'orfs.json'});
  assert.equal(fs.readFileSync(path.join(admitted.dir, 'current.dat'), 'utf8'), 'selected');
  assert.ok(fs.existsSync(path.join(admitted.dir, 'check.sv')));
  assert.ok(fs.existsSync(path.join(admitted.dir, 'checks.svh')));
  assert.ok(!fs.existsSync(path.join(admitted.dir, 'historical.dat')));
});
async function setup(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-project-'));fs.mkdirSync(path.join(root,'trace'));const {ProjectTools}=await import('../../engine/runner/project.mjs');return {root,tools:new ProjectTools({projectFolder:root,traceDir:path.join(root,'trace'),allowEda:true,provider:{distro:'Ubuntu'}})};}
test('project command results are lossless native Harness JSON and retain nonzero exits',async()=>{const {root,tools}=await setup();try{for(const code of [0,7]){const result=await tools.run({program:process.execPath,args:['-e',`console.log('project-result');process.exit(${code})`],platform:'windows'});assert.deepEqual(JSON.parse(JSON.stringify(result)),result);assert.equal(result.returncode,code);assert.ok(result.tail.includes('project-result'));assert.equal(result.error,null);}assert.equal(tools.running.size,0);}finally{tools.dispose();fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}});
test('UTF-16 WSL diagnostics are removed without dropping real stderr',async()=>{const {root,tools}=await setup();try{const script="process.stderr.write(Buffer.from('wsl: localhost proxy warning\\n','utf16le'));process.stderr.write('REAL_TOOL_ERROR\\n');console.log('JSON_PAYLOAD')";const result=await tools.run({program:process.execPath,args:['-e',script],platform:'windows'});assert.equal(result.returncode,0);assert.doesNotMatch(result.tail,/wsl:/i);assert.match(result.tail,/REAL_TOOL_ERROR/);assert.match(result.tail,/JSON_PAYLOAD/);}finally{tools.dispose();fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}});
test('unbounded command output is stopped and recorded as a resource failure',async()=>{const {root,tools}=await setup();try{const r=await tools.run({program:process.execPath,args:['-e',"const b=Buffer.alloc(20000000,65);process.stdout.write(b);setInterval(()=>{},1000)"],platform:'windows',timeout:20});assert.equal(r.returncode,125);assert.ok(r.error.includes('16 MB'));assert.ok(fs.statSync(path.join(root,'trace',r.log)).size<=16*1024*1024);assert.ok(r.seconds<15);}finally{tools.dispose();fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}});
test('Linux argv preserves literal dollars, quotes and shell substitutions, exit and timeout',async()=>{const root=fs.mkdtempSync(path.join(path.resolve(__dirname,'../.runtime'),'linux-command-test-'));const {ProjectTools}=await import('../../engine/runner/project.mjs');const tools=new ProjectTools({projectFolder:root,traceDir:root,allowEda:true,provider:{distro:'Ubuntu'}});try{const literal='$? $EDA_ARG_SENTINEL $(printf substituted) "quote"';const r=await tools.run({program:'python3',args:['-c','import sys;print(sys.argv[1]);sys.exit(7)',literal]});assert.equal(r.platform,'linux');assert.equal(r.tail.trim(),literal);assert.equal(r.returncode,7);assert.deepEqual(JSON.parse(JSON.stringify(r)),r);const timed=await tools.run({program:'python3',args:['-c','import time;time.sleep(30)'],timeout:1});assert.equal(timed.returncode,124);assert.ok(timed.seconds<10);}finally{tools.dispose(); fs.rmSync(root,{recursive:true,force:true});}});
test('arbitrary text extensions, pagination, search, guarded edits and backups',async()=>{const {root,tools}=await setup();try{fs.writeFileSync(path.join(root,'design.c'),'int chip=1;\n');fs.writeFileSync(path.join(root,'.env'),'credential');assert.throws(()=>tools.read({path:'.env'}));assert.throws(()=>tools.read({path:'../escape'}));assert.ok(!tools.list({}).entries.some(e=>e.name==='.env'));const r=tools.read({path:'design.c',limit:4});assert.equal(r.text,'int ');assert.equal(r.nextOffset,4);assert.equal(tools.search({query:'chip'}).results.length,1);assert.throws(()=>tools.write({path:'design.c',text:'x'}));const change=tools.edit({path:'design.c',old_text:'chip=1',new_text:'chip=2',expected_sha256:r.sha256});assert.equal(fs.readFileSync(change.backup,'utf8'),'int chip=1;\n');assert.throws(()=>tools.edit({path:'design.c',old_text:'chip=2',new_text:'chip=3',expected_sha256:r.sha256}));assert.throws(()=>tools.write({path:'../other',text:'x'}));}finally{fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}});
test('source-only custom RTL admission freezes technology, clock, tests and source identities', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-source-admission-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}));
  const {prepareDesign} = await import('../../engine/runner/design.mjs');
  const {PDK_PLATFORMS} = await import('../../engine/runner/platforms.mjs');
  const {literalClockPeriod} = await import('../../engine/runner/sdc.mjs');
  const rtl = 'module custom(input clock);endmodule';
  fs.writeFileSync(path.join(root, 'custom.sv'), rtl);
  fs.writeFileSync(path.join(root, 'test.sv'), 'module tb; initial $display("FUNCTIONAL_PASS");endmodule');
  const spec = {projectFolder: root, traceDir: path.join(root, 'trace')};
  const admitted = prepareDesign(spec, {
    sources: ['custom.sv'], top: 'custom', clock: 'clock', period: 37, testbench: 'test.sv',
  });
  assert.equal(admitted.config.CLOCK_PERIOD, 37);
  assert.equal(admitted.config.PDK, 'nangate45');
  assert.equal(PDK_PLATFORMS[admitted.config.PDK].files.drc, 'drc/FreePDK45.lydrc');
  const contract = JSON.parse(fs.readFileSync(path.join(admitted.dir, 'verification-contract.json')));
  assert.equal(contract.testbench, 'test.sv');
  const sdc = fs.readFileSync(path.join(admitted.dir, 'constraints.sdc'), 'utf8');
  assert.equal(literalClockPeriod(sdc, 'clock'), 37);
  fs.writeFileSync(path.join(root, 'custom.sv'), 'external edit');
  assert.equal(fs.readFileSync(path.join(admitted.dir, 'custom.sv'), 'utf8'), rtl);
  assert.throws(() => prepareDesign(spec, {}));
});

test(
  'isolated Docker commands record binary changes in the work copy',
  require('./integration-environment').container(),
  async (t) => {
    const {ProjectTools} = await import('../../engine/runner/project.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-binary-')),
      project = path.join(root, 'project'),
      trace = path.join(root, 'trace');
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    fs.mkdirSync(project);
    fs.mkdirSync(trace);
    fs.writeFileSync(path.join(project, 'config.json'), '{"clock":5}');
    fs.writeFileSync(path.join(project, 'stimulus.bin'), Buffer.from([0, 1, 2, 255]));
    const taskDir = path.join(root, 'vault');
    const {workFolder} = (await import('../../engine/runner/task.mjs')).createVersion(
      taskDir,
      project,
    );
    const tool = new ProjectTools({
      workspace: path.resolve(__dirname, '../..'),
      projectFolder: workFolder,
      traceDir: trace,
      taskDir,
      allowEda: true,
      provider: {distro: 'Ubuntu'},
    });
    try {
      const r = await tool.run({
        program: 'python3',
        args: [
          '-c',
          'import pathlib,json; assert json.load(open("config.json"))["clock"]==5; p=pathlib.Path("stimulus.bin"); assert p.read_bytes()==bytes([0,1,2,255]);p.write_bytes(bytes([0,4,255]));print("BINARY_PASS")',
        ],
      });
      assert.equal(r.returncode, 0, JSON.stringify(r));
      assert.match(r.tail, /BINARY_PASS/);
      assert.deepEqual(
        fs.readFileSync(path.join(workFolder, 'stimulus.bin')),
        Buffer.from([0, 4, 255]),
      );
      assert.equal(r.changeTracking, 'complete-within-declared-scope');
      assert.ok(r.changes.some((c) => c.path === 'stimulus.bin'));
    } finally {
      tool.dispose();
    }
  },
);
