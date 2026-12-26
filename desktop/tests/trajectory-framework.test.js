const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('report discovery prioritizes verdicts and pages beyond the former 500-file ceiling', async t => {
  const {reportIndex} = await import('../../engine/runner/report-index.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-reports-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const step = path.join(root, 'attempt-02', 'input', 'runs', 'flow', '12-openroad-staprepnr', 'nom_tt');
  fs.mkdirSync(step, {recursive:true});
  for (let i=0;i<510;i++) fs.writeFileSync(path.join(step, `checks-${i}.rpt`), 'actual report');
  fs.writeFileSync(path.join(root, 'attempt-02', 'verdict.json'), '{}');
  const first = reportIndex(root);
  assert.equal(first.reports[0], 'attempt-02/verdict.json');
  assert.equal(first.report_count, 511);
  assert.equal(first.next_offset, 100);
  const last = reportIndex(root, {offset:500});
  assert.equal(last.reports.length, 11);
  assert.equal(last.next_offset, null);
  assert.equal(first.scan_truncated, false);
  assert.equal(reportIndex(root, {prefix:'attempt-02/input/'}).report_count, 510);
  assert.throws(() => reportIndex(root, {prefix:'../'}));
  assert.throws(() => reportIndex(root, {limit:501}));
});

test('environment advice makes unavailable cocotb and ephemeral container files explicit', async () => {
  const {environment} = await import('../../engine/runner/environment.mjs');
  const result = await environment({run:async () => ({returncode:0, id:'actual-probe', log:'probe.log',
    tail:'EDA_ENVIRONMENT_JSON='+JSON.stringify({tools:{iverilog:'/bin/iverilog'}, cocotb:false, synlig:false})})});
  assert.equal(result.testAdaptation.cocotbAvailable, false);
  assert.match(result.testAdaptation.missingCocotb, /no cocotb/);
  assert.equal(result.workspacePolicy.persistent, '/project');
  assert.match(result.workspacePolicy.temporary, /lost after each/);
});

test('Non-finite tool metrics keep finite PPA and zero physical checks visible', async t => {
  const {readMetricsJson} = await import('../../plugins/dsh/agent/src/state.mjs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'eda-metrics-')), 'metrics.json');
  t.after(() => fs.rmSync(path.dirname(file), {recursive:true, force:true}));
  fs.writeFileSync(file, JSON.stringify({
    'design__instance__area': 1234.5,
    'timing__setup__ws': 3.0966,
    'timing__hold__ws': 0.022,
    'timing__setup_r2r__ws': 'Infinity',
    'timing__hold_r2r__ws': '-Infinity',
    'route__drc_errors': 0,
    'magic__drc_error__count': 0,
    'klayout__drc_error__count': 0,
    'design__lvs_error__count': 0,
    'route__antenna_violation__count': 0,
    'design__xor_difference__count': 0,
  }).replace(/"Infinity"/g, 'Infinity').replace(/"-Infinity"/g, '-Infinity'));
  const value = readMetricsJson(file);
  assert.equal(value.design__instance__area, 1234.5);
  assert.equal(value.timing__setup__ws, 3.0966);
  assert.equal(value.timing__hold__ws, 0.022);
  assert.equal(value.timing__setup_r2r__ws, 'Infinity');
  assert.equal(value.route__drc_errors, 0);
  assert.equal(JSON.parse('{"finite":1}').finite, 1);
});

test('read-model projects an E6-style metrics file instead of falling back to empty metrics', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-read-model-metrics-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const tag = 'e6-infinity-fixture';
  const attempt = path.join(root, 'desktop/eda/.runtime/runs', tag, 'attempt-01');
  const final = path.join(attempt, 'input/runs/flow/final');
  fs.mkdirSync(final, {recursive:true});
  fs.writeFileSync(path.join(attempt, '..', 'manifest.json'), JSON.stringify({benchmark:'e6'}));
  fs.writeFileSync(path.join(final, 'metrics.json'), '{"design__instance__area":22225,"timing__setup__ws":3.0966,"timing__hold__ws":0.022,"timing__setup_r2r__ws":Infinity,"timing__hold_r2r__ws":-Infinity,"route__drc_errors":0,"magic__drc_error__count":0,"klayout__drc_error__count":0,"design__lvs_error__count":0,"route__antenna_violation__count":0,"design__xor_difference__count":0}');
  const {buildClientState} = await import('../../plugins/dsh/agent/src/read-model.mjs');
  const row = buildClientState({workspace:root}).runs.find(candidate => candidate.id === tag);
  assert.deepEqual(row.metrics, {area:22225, setup:3.0966, hold:0.022, clockPeriod:null, violations:0});
  assert.deepEqual(row.physicalDetails, {routeDrc:0, magicDrc:0, klayoutDrc:0, lvs:0, antenna:0, xor:0});
  const metricsPath=path.join(final,'metrics.json');
  const metrics=JSON.parse(fs.readFileSync(metricsPath,'utf8').replace(/-?Infinity/g,'null'));
  metrics['timing__setup__ws__corner:max_ss_100C_1v60']=1.5;
  metrics['timing__hold__ws__corner:max_ss_100C_1v60']=0.004;
  fs.writeFileSync(metricsPath,JSON.stringify(metrics));
  assert.equal(buildClientState({workspace:root}).runs.find(candidate=>candidate.id===tag).metrics.setup,3.0966);
  fs.writeFileSync(path.join(attempt,'signoff-execution.json'),'{"returncode":0}');
  const extracted=buildClientState({workspace:root}).runs.find(candidate=>candidate.id===tag).metrics;
  assert.equal(extracted.setup,1.5);
  assert.equal(extracted.hold,0.004);
});
