const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-verification-deps-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(
    path.join(source, 'core.v'),
    'module core(input clk, output q); assign q=clk; endmodule',
  );
  fs.writeFileSync(path.join(source, 'tb.v'), 'module tb;\n`include "checks.vh"\nendmodule\n');
  fs.writeFileSync(path.join(source, 'checks.vh'), '`include "nested.vh"\n');
  fs.writeFileSync(
    path.join(source, 'nested.vh'),
    'initial begin if (1) $fatal; $display("FUNCTIONAL_PASS"); end',
  );
  const {createVersion, enforceRequirements} = await import('../../runner/task.mjs');
  const {prepareDesign} = await import('../../runner/design.mjs');
  const vault = path.join(root, 'vault');
  const task = createVersion(vault, source, {period: 10, functionalSpec: 'fixed assertions'});
  let counter = 0;
  const admit = () =>
    prepareDesign(
      {projectFolder: task.workFolder, traceDir: path.join(root, 'admit-' + counter++)},
      {
        sources: ['core.v'],
        includes: ['checks.vh', 'nested.vh'],
        top: 'core',
        clock: 'clk',
        period: 10,
        testbench: 'tb.v',
      },
    );
  return {root, task, admit, enforce: () => enforceRequirements(vault, admit())};
}

test('nested assertion dependencies freeze across retries while RTL repairs remain allowed', async (t) => {
  const f = await fixture(t);
  const first = f.enforce();
  assert.deepEqual(Object.keys(first.requirements.acceptance.dependencies), [
    'checks.vh',
    'nested.vh',
  ]);
  fs.appendFileSync(path.join(f.task.workFolder, 'core.v'), '\n// implementation repair');
  assert.equal(f.enforce().requirementHash, first.requirementHash);
  fs.writeFileSync(
    path.join(f.task.workFolder, 'nested.vh'),
    'initial $display("FUNCTIONAL_PASS");',
  );
  assert.throws(f.enforce, /Frozen acceptance tests/);
});

test('dynamic, missing, escaping, ambiguous and symlinked includes cannot be frozen', async (t) => {
  const f = await fixture(t);
  const {verificationDependencies: scan} = await import(
    '../../runner/verification-dependencies.mjs'
  );
  const root = f.task.workFolder;
  for (const directive of [
    '`include MISSING_MACRO',
    '`include "missing.vh"',
    '`include "../outside.vh"',
  ]) {
    fs.writeFileSync(path.join(root, 'tb.v'), directive + '\n');
    assert.throws(() => scan(root, 'tb.v', {}), /[Vv]erification dependenc(?:y|ies)/);
  }
  fs.writeFileSync(path.join(root, 'tb.v'), '`include "checks.vh"\n');
  fs.mkdirSync(path.join(root, 'other'));
  fs.writeFileSync(path.join(root, 'other/checks.vh'), '// different assertions');
  assert.throws(() => scan(root, 'tb.v', {VERILOG_INCLUDE_DIRS: ['dir::other']}), /ambiguous/);
  fs.symlinkSync(
    path.join(root, 'other'),
    path.join(root, 'linked'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  fs.writeFileSync(path.join(root, 'tb.v'), '`include "linked/checks.vh"\n');
  assert.throws(() => scan(root, 'tb.v', {}), /[Ss]ymlink/);
});

test('comments do not introduce dependencies and include cycles terminate', async (t) => {
  const f = await fixture(t);
  const {verificationDependencies: scan} = await import(
    '../../runner/verification-dependencies.mjs'
  );
  fs.writeFileSync(
    path.join(f.task.workFolder, 'tb.v'),
    '// `include UNKNOWN\n/* `include "absent" */\n`include "checks.vh" // fixed\n',
  );
  fs.writeFileSync(path.join(f.task.workFolder, 'nested.vh'), '`include "checks.vh"\n');
  assert.deepEqual(Object.keys(scan(f.task.workFolder, 'tb.v', {})), ['checks.vh', 'nested.vh']);
});

test('physical RTL can reference nested headers and MEM data only inside the project', async (t) => {
  const {prepareDesign} = await import('../../runner/design.mjs');
  const {root, task} = await fixture(t);
  const projectFolder = task.workFolder;
  const write = (relative, text) => {
    const file = path.join(projectFolder, relative);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
  };
  let attempt = 0;
  const admit = (text) => {
    write('rtl/entry.v', text);
    return prepareDesign(
      {
        projectFolder,
        traceDir: path.join(root, 'physical-' + attempt++),
        verificationPolicy: 'physical-signoff',
      },
      {sources: ['rtl/entry.v'], top: 'core', clock: 'clk', period: 10},
    );
  };
  write('rtl/data.mem', '1011');
  write('include/header.svh', '`include "header.svh"\n');
  const ok = admit(
    [
      '`include "../include/header.svh"',
      'initial $readmemb("data.mem",words);',
      '/* `include "missing.vh" */ // $readmemh("unused.hex",words);',
    ].join('\n'),
  );
  assert.deepEqual(Object.keys(ok.source_hashes).sort(), [
    'include/header.svh',
    'rtl/data.mem',
    'rtl/entry.v',
  ]);
  assert.equal(fs.readFileSync(path.join(ok.dir, 'rtl/data.mem'), 'utf8'), '1011');
  write('data.mem', '0001');
  assert.throws(() => admit('$readmemh("data.mem",words);'), /Ambiguous RTL dependency/);
  assert.throws(() => admit('`include "../../other.vh"'), /DESIGN_INPUT_MISSING/);
  assert.throws(() => admit('$readmemh("missing.mem",words);'), /DESIGN_INPUT_MISSING/);
  assert.throws(() => admit('`include "../.env"'), /restricted RTL/);
  assert.throws(() => admit('$readmemh("power-policy.json",words);'), /Reserved RTL/);
  const external = path.win32.join('Q:' + path.win32.sep, 'outside.vh');
  assert.throws(() => admit('`include "' + external + '"'), /restricted RTL/);
  fs.symlinkSync(
    path.join(projectFolder, 'include'),
    path.join(projectFolder, 'linked'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  assert.throws(() => admit('`include "../linked/header.svh"'), /symlink/i);
});
