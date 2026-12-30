// Tests for the host EDA client read-model projection (plugins/dsh/agent/src/read-model.mjs).
//
// Every fixture below is a throw-away temp directory that mimics real on-disk
// evidence: engine run dirs with attempt artifacts plus durable supervisor run
// dirs. The projection is asserted to copy real values only, to invent nulls for
// missing evidence, to stay bounded, and to never modify evidence.
const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const workspaces = [];
let readModelPromise = null;

/** Import the ESM module once (tests are CommonJS like the rest of this suite). */
function readModel() {
  readModelPromise ||= import('../src/read-model.mjs');
  return readModelPromise;
}

function makeWorkspace(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-read-model-${label}-`));
  workspaces.push(root);
  return root;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
}

function writeJson(file, value) {
  write(file, JSON.stringify(value, null, 2));
}

/** Force a deterministic mtime so the projection's newest-wins rules are testable. */
function touchAt(file, ms) {
  const time = new Date(ms);
  fs.utimesSync(file, time, time);
}

function engineRunsRoot(workspace) {
  return path.join(workspace, 'desktop/eda/.runtime/runs');
}

function runDir(workspace, tag) {
  return path.join(engineRunsRoot(workspace), tag);
}

/** Minimal but real-shaped attempt evidence: metrics, verdict, executions, power. */
function writeAttempt(workspace, tag, n, options = {}) {
  const attempt = `attempt-${String(n).padStart(2, '0')}`;
  const dir = path.join(runDir(workspace, tag), attempt);
  fs.mkdirSync(dir, {recursive: true});
  if (options.metrics !== false) {
    writeJson(path.join(dir, 'input/runs/flow/final/metrics.json'), {
      design__instance__area: 100 + n,
      timing__setup__ws: n / 10,
      timing__hold__ws: n / 100,
      timing__clock_period: 10,
      route__drc_errors: options.routeDrc ?? n,
      magic__drc_error__count: 0,
      klayout__drc_error__count: 0,
      design__lvs_error__count: 0,
      route__antenna_violation__count: 0,
      design__xor_difference__count: 0,
    });
  }
  if (options.verdict !== false) {
    writeJson(path.join(dir, 'verdict.json'), {passed: options.passed === true, fake: false});
  }
  if (options.power) writeJson(path.join(dir, 'power-estimate.json'), options.power);
  if (options.executionSeconds) {
    writeJson(path.join(dir, 'synthesis-execution.json'), {returncode: 0, seconds: options.executionSeconds[0]});
    writeJson(path.join(dir, 'route-execution.json'), {returncode: 0, seconds: options.executionSeconds[1]});
  }
  if (options.files) {
    for (const [relative, text] of Object.entries(options.files)) write(path.join(dir, relative), text);
  }
  return dir;
}

function classicRun(workspace, tag, options = {}) {
  const dir = runDir(workspace, tag);
  fs.mkdirSync(dir, {recursive: true});
  writeJson(path.join(dir, 'manifest.json'), {benchmark: options.benchmark || 'design_a'});
  if (options.summary !== false) writeJson(path.join(dir, 'summary.json'), options.summary || {passed: true, attempts: 1, seconds: 12.5});
  writeJson(path.join(dir, 'desktop-status.json'), {state: options.state || 'passed', benchmark: options.benchmark || 'design_a'});
  writeJson(path.join(dir, 'status.json'), {attempt: options.attempt || 1, stage_index: options.stageIndex || 3, failed: false});
  return dir;
}

async function build(workspace, options = {}) {
  const model = await readModel();
  return model.buildClientState({workspace, pluginVersion: 'test', now: Date.UTC(2026, 0, 1), ...options});
}

after(() => {
  for (const root of workspaces) {
    try { fs.rmSync(root, {recursive: true, force: true}); } catch {}
  }
});

// ── attemptRows: ordering, bounds and real-only values ─────────────────────

test('attemptRows are newest-first, capped at 8 and never invent missing evidence', async () => {
  const workspace = makeWorkspace('attempts');
  const tag = 'harness-1700000000000-abcdef';
  classicRun(workspace, tag, {attempt: 10});
  for (let n = 1; n <= 10; n++) {
    writeAttempt(workspace, tag, n, {
      // Attempt 9 deliberately has no metrics, verdict or power evidence.
      metrics: n !== 9,
      verdict: n !== 9,
      passed: n === 10,
      power: n === 10 ? {status: 'estimated', corner: 'tt_25C', total_w: 0.0084} : (n === 8 ? {status: 'estimated', total_w: 0.005} : null),
      executionSeconds: n === 10 ? [2.5, 3.5] : null,
    });
  }
  const state = await build(workspace);
  assert.equal(state.schemaVersion, 1);
  const row = state.runs.find(candidate => candidate.id === tag);
  assert.ok(row, 'classic run row is projected');

  assert.equal(row.attemptRows.length, 8, 'at most 8 attempt rows');
  assert.deepEqual(row.attemptRows.map(attempt => attempt.n), [10, 9, 8, 7, 6, 5, 4, 3]);

  const newest = row.attemptRows[0];
  assert.equal(newest.state, 'passed');
  assert.equal(newest.verdictPassed, true);
  assert.equal(newest.seconds, 6, 'sum of recorded stage execution seconds');
  assert.match(newest.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(newest.metrics, {area: 110, setup: 1, hold: 0.1, clockPeriod: 10});
  assert.equal(newest.violations, 10, 'all six physical counters are real and summed');
  assert.deepEqual(newest.physicalDetails, {routeDrc: 10, magicDrc: 0, klayoutDrc: 0, lvs: 0, antenna: 0, xor: 0});
  assert.deepEqual(newest.power, {totalW: 0.0084, corner: 'tt_25C'});

  const missing = row.attemptRows[1];
  assert.equal(missing.n, 9);
  assert.equal(missing.state, null);
  assert.equal(missing.verdictPassed, null);
  assert.equal(missing.seconds, null);
  assert.deepEqual(missing.metrics, {area: null, setup: null, hold: null, clockPeriod: null});
  assert.equal(missing.violations, null);
  assert.deepEqual(missing.physicalDetails, {routeDrc: null, magicDrc: null, klayoutDrc: null, lvs: null, antenna: null, xor: null});
  assert.deepEqual(missing.power, {totalW: null, corner: null});

  // A failed attempt is reported as failed from its real verdict, never inferred.
  assert.equal(row.attemptRows[2].state, 'failed');
  assert.equal(row.attemptRows[2].verdictPassed, false);
  assert.deepEqual(row.attemptRows[2].power, {totalW: 0.005, corner: null});

  // Existing row fields stay untouched by the additive projection.
  assert.equal(row.state, 'passed');
  assert.equal(row.attempts, 10);
  assert.equal(row.metrics.area, 110);
  assert.equal(row.currentStage, 'signoff');
});

test('verdict result_status overrides stale passing summary and verdict boolean', async () => {
  const workspace = makeWorkspace('stale-summary');
  const tag = 'harness-1700000000999-stale';
  classicRun(workspace, tag, {
    summary: {passed: true, result_status: 'PASS', attempts: 1},
    state: 'passed',
  });
  writeAttempt(workspace, tag, 1, {passed: false});
  const verdictPath = path.join(runDir(workspace, tag), 'attempt-01/verdict.json');
  writeJson(verdictPath, {passed: true, result_status: 'INVALID_BENCHMARK', invalid_benchmark: true});

  const state = await build(workspace);
  const row = state.runs.find(candidate => candidate.id === tag);
  assert.equal(row.state, 'failed');
  assert.equal(row.verdictPassed, false);
  assert.equal(row.resultStatus, 'INVALID_BENCHMARK');
});

// ── reportFiles ────────────────────────────────────────────────────────────

test('reportFiles lists existing report files only, relative to the run dir and bounded', async () => {
  const workspace = makeWorkspace('reports');
  const tag = 'harness-1700000001000-report';
  classicRun(workspace, tag, {attempt: 2});
  const attemptDir = writeAttempt(workspace, tag, 2, {
    passed: false,
    files: {
      'route_drc.rpt': 'route drc report\n',
      'lvs.rpt': 'lvs report\n',
      'antenna.rpt': 'antenna report\n',
      'xor.rpt': 'xor report\n',
      'timing.rpt': 'timing report\n',
      'summary.json': '{"passed":false}',
      'step-events.jsonl': '{"step":"timing"}\n',
      'flow-report.txt': 'report\n',
      'manifest.json': '{"fake":true}',
      'notes.md': 'not a report extension\n',
      'layout.png': 'not a report extension\n',
      'input/runs/flow/final/metrics.json': '{}',
      'input/runs/flow/final/reports/route/drc.rpt': 'drc\n',
      'input/runs/flow/41-klayout-drc/reports/drc/report.rpt': 'drc\n',
    },
  });
  // A directory named like a report file must never be listed as a file.
  fs.mkdirSync(path.join(attemptDir, 'directory.json'), {recursive: true});

  const state = await build(workspace);
  const row = state.runs.find(candidate => candidate.id === tag);
  assert.ok(Array.isArray(row.reportFiles));
  assert.ok(row.reportFiles.length > 0 && row.reportFiles.length <= 48);
  for (const entry of row.reportFiles) {
    assert.equal(typeof entry.name, 'string');
    assert.equal(typeof entry.relPath, 'string');
    assert.ok(entry.relPath.startsWith('attempt-02/'), 'relPath is relative to the run evidence dir: ' + entry.relPath);
    assert.equal(typeof entry.kind, 'string');
    assert.ok(Number.isInteger(entry.bytes) && entry.bytes >= 0);
    assert.ok(!/\.(md|png)$/.test(entry.relPath), 'only report extensions are projected');
  }
  const byPath = new Map(row.reportFiles.map(entry => [entry.relPath, entry]));
  assert.equal(byPath.get('attempt-02/route_drc.rpt')?.kind, 'route_drc');
  assert.equal(byPath.get('attempt-02/lvs.rpt')?.kind, 'lvs');
  assert.equal(byPath.get('attempt-02/antenna.rpt')?.kind, 'antenna');
  assert.equal(byPath.get('attempt-02/xor.rpt')?.kind, 'xor');
  assert.equal(byPath.get('attempt-02/timing.rpt')?.kind, 'timing');
  assert.equal(byPath.get('attempt-02/summary.json')?.kind, 'summary');
  assert.ok(byPath.has('attempt-02/step-events.jsonl'));
  assert.equal(byPath.get('attempt-02/flow-report.txt')?.kind, 'report');
  assert.equal(byPath.get('attempt-02/manifest.json')?.kind, 'manifest');
  assert.ok(!byPath.has('attempt-02/directory.json'), 'directories are not report files');
  assert.ok(byPath.has('attempt-02/input/runs/flow/final/reports/route/drc.rpt'), 'reports under final is scanned');
  assert.ok(row.reportFiles.some(entry => entry.relPath.startsWith('attempt-02/input/runs/flow/41-klayout-drc/')), 'bounded flow step report scan');
});

test('reportFiles stays bounded at 48 candidates with prioritized roots', async () => {
  const workspace = makeWorkspace('reportcap');
  const tag = 'harness-1700000001500-reportcap';
  classicRun(workspace, tag, {attempt: 1});
  const attemptDir = writeAttempt(workspace, tag, 1, {passed: false, files: {
    'input/runs/flow/final/metrics.json': '{}',
  }});
  for (let n = 0; n < 30; n++) write(path.join(attemptDir, `extra-${String(n).padStart(2, '0')}.rpt`), 'x');
  for (let n = 0; n < 20; n++) write(path.join(attemptDir, `input/runs/flow/final/reports/r${n}.rpt`), 'x');
  for (const step of ['58-openroad-stapostpnr', '61-openroad-detailedrouting', '67-klayout-drc', '72-netgen-lvs', '74-magic-drc']) {
    for (let n = 0; n < 8; n++) write(path.join(attemptDir, `input/runs/flow/${step}/report-${n}.rpt`), 'x');
  }
  const state = await build(workspace);
  const row = state.runs.find(candidate => candidate.id === tag);
  assert.ok(row.reportFiles.length > 0);
  assert.ok(row.reportFiles.length <= 48);
  const paths = row.reportFiles.map(entry => entry.relPath);
  assert.ok(paths.includes('attempt-01/input/runs/flow/final/metrics.json'));
  assert.ok(paths.some(item => item.includes('final/reports/')));
  assert.ok(paths.some(item => /input\/runs\/flow\/(?:\d+)-[\w-]*drc\//i.test(item)));
});

test('reportFiles prioritizes final metrics and signoff reports over power-analysis noise', async () => {
  const workspace = makeWorkspace('reportpriority');
  const tag = 'harness-1700000001800-reportpriority';
  classicRun(workspace, tag, {attempt: 1});
  const attemptDir = writeAttempt(workspace, tag, 1, {passed: false, files: {
    'input/runs/flow/final/metrics.json': '{}',
    'input/runs/flow/final/metrics.csv': 'k,v\n',
    'input/runs/flow/58-openroad-stapostpnr/nom_ss_100C_1v60/checks.rpt': 'timing\n',
    'input/runs/flow/67-klayout-drc/klayout-drc.log': 'drc\n',
    'input/runs/flow/72-netgen-lvs/netgen-lvs.log': 'lvs\n',
    'signoff.log': 'signoff\n',
    'verdict.json': '{"passed":false}',
  }});
  for (let n = 0; n < 30; n++) write(path.join(attemptDir, `power-analysis/corner/c${n}.rpt`), 'x');
  const state = await build(workspace);
  const row = state.runs.find(candidate => candidate.id === tag);
  const paths = row.reportFiles.map(entry => entry.relPath);
  assert.ok(paths.includes('attempt-01/input/runs/flow/final/metrics.json'));
  assert.ok(paths.includes('attempt-01/input/runs/flow/final/metrics.csv'));
  assert.ok(paths.some(item => item.includes('58-openroad-stapostpnr') && item.endsWith('checks.rpt')));
  assert.ok(paths.some(item => item.includes('67-klayout-drc')));
  assert.ok(paths.some(item => item.includes('72-netgen-lvs')));
  assert.ok(paths.includes('attempt-01/signoff.log'));
});

// ── logTailPath + logTail ──────────────────────────────────────────────────

test('logTailPath picks the newest stage log and logTail is a normalized bounded tail', async () => {
  const workspace = makeWorkspace('logtail');
  const tag = 'harness-1700000002000-log';
  classicRun(workspace, tag, {attempt: 2});
  const attemptDir = writeAttempt(workspace, tag, 2, {passed: false});
  const routeLog = path.join(attemptDir, 'route.log');
  const signoffLog = path.join(attemptDir, 'signoff.log');
  write(routeLog, 'old route log\n');
  write(signoffLog, Array.from({length: 100}, (_, index) => `line ${index + 1}`).join('\r\n') + '\r\n\u0000tail');
  touchAt(routeLog, 1_000_000);
  touchAt(signoffLog, 2_000_000);

  const state = await build(workspace);
  const row = state.runs.find(candidate => candidate.id === tag);
  assert.equal(row.logTailPath, 'attempt-02/signoff.log');
  assert.equal(row.latestLogPath, 'attempt-02/signoff.log');
  assert.equal(row.logTail.path, 'attempt-02/signoff.log');
  assert.equal(row.logTail.bytes, fs.statSync(signoffLog).size, 'bytes is the real file size');
  assert.doesNotMatch(row.logTail.text, /\r|\u0000/, 'CRLF and NUL are normalized away');
  const lines = row.logTail.text.split('\n');
  assert.equal(lines.length, 60, 'log tail is capped at 60 lines');
  assert.equal(lines.at(-1), 'tail');
  assert.equal(lines.at(-2), 'line 100');
  assert.ok(row.logTail.text.length <= 12000, 'log tail is capped at 12000 characters');
});

test('logTailPath falls back to the newest .log in the newest attempt directory', async () => {
  const workspace = makeWorkspace('logfallback');
  const tag = 'harness-1700000003000-log';
  classicRun(workspace, tag, {attempt: 1});
  const attemptDir = writeAttempt(workspace, tag, 1, {passed: false});
  write(path.join(attemptDir, 'custom-a.log'), 'a\n');
  write(path.join(attemptDir, 'custom-b.log'), 'b\n');
  touchAt(path.join(attemptDir, 'custom-a.log'), 1_000_000);
  touchAt(path.join(attemptDir, 'custom-b.log'), 2_000_000);
  const state = await build(workspace);
  const row = state.runs.find(candidate => candidate.id === tag);
  assert.equal(row.logTailPath, 'attempt-01/custom-b.log');
});

test('logTail text is only populated for active or newest rows; older rows keep the path', async () => {
  const workspace = makeWorkspace('logbudget');
  const tags = [1, 2, 3, 4].map(n => `harness-17000000040${n}0-log`);
  tags.forEach((tag, index) => {
    classicRun(workspace, tag, {attempt: 1});
    const attemptDir = writeAttempt(workspace, tag, 1, {passed: true});
    write(path.join(attemptDir, 'signoff.log'), `log for ${tag}\n`);
    // Newest last: the projection sorts rows by recorded update time.
    touchAt(path.join(runDir(workspace, tag), 'manifest.json'), 1_000_000 + index * 1_000);
  });
  const state = await build(workspace);
  assert.equal(state.runs.length, 4);
  // Rows are ordered newest-first; only the three newest rows carry text.
  assert.equal(state.runs[0].logTail.path, 'attempt-01/signoff.log');
  assert.match(state.runs[0].logTail.text, /log for/);
  assert.equal(state.runs[2].logTail.path, 'attempt-01/signoff.log');
  assert.match(state.runs[2].logTail.text, /log for/);
  assert.equal(state.runs[3].logTail.path, 'attempt-01/signoff.log', 'older row still exposes the path');
  assert.equal(state.runs[3].logTail.text, '');
  assert.equal(state.runs[3].logTail.bytes, null, 'older rows do not stat/read the log');
});

test('physical acceptance follows the current DRC/LVS log and keeps historical output', async () => {
  const workspace = makeWorkspace('physical-logs');
  const tag = 'dsh-physical-logs';
  const started = Date.now() - 10000;
  const state = {status:'running', action:'verify', actionStarted:new Date(started).toISOString()};
  const run = durableRun(workspace, {tag, state});
  writeJson(path.join(run,'heartbeat.json'), {pid:process.pid, at:Date.now()});
  const attempt = writeAttempt(workspace, tag, 1, {verdict:false, files:{
    'route.log':'old implementation',
    'verifier.log':'previous verifier',
    'verification-01/klayout-drc.log':'previous DRC',
  }});
  touchAt(path.join(attempt,'verifier.log'), started - 10000);
  const project = async () => (await build(workspace)).runs.find(row => row.tag === tag).logTail;
  const mark = (stage, receipt = 'verification-02/physical-checks.json') =>
    writeJson(path.join(attempt,'verification-progress.json'), {stage, status:'running', receipt});
  mark('drc', '../verification-01/physical-checks.json');
  assert.equal((await project()).path, null);

  mark('drc');
  const drc = path.join(attempt,'verification-02/klayout-drc.log');
  write(drc, 'Independent DRC started\n');
  assert.equal((await project()).path, 'attempt-01/verification-02/klayout-drc.log');
  fs.appendFileSync(drc,'independent DRC completed\n');
  assert.match((await project()).text, /independent DRC completed/);

  mark('lvs_compare');
  const lvs = path.join(attempt,'verification-02/klayout-lvs.log');
  write(lvs, '');
  assert.match((await project()).text, /independent DRC completed/);
  write(lvs, 'Independent LVS comparing netlists\n');
  assert.equal((await project()).path, 'attempt-01/verification-02/klayout-lvs.log');
  writeJson(path.join(run,'state.json'), {status:'completed', updatedAt:new Date().toISOString()});
  assert.match((await project()).text, /Independent LVS comparing netlists/);
});

test('registered live and historical QoR read stage receipts even with conflicting ORFS files', async () => {
  const workspace = makeWorkspace('adapter-qor');
  const tag = 'dsh-adapter-qor';
  const run = durableRun(workspace, {tag});
  const file = path.join(run, 'run.json');
  const flowProfile = {id:'custom',adapters:{sta:{}},stages:{placement:['sta'],route:['sta']},
    technology:{pdk:'other',library:'lib',corners:['slow','fast']}};
  const begin = {flowSchema:2,flowProfile};
  writeJson(file,{...JSON.parse(fs.readFileSync(file)),begin});
  writeJson(path.join(runDir(workspace,tag),'manifest.json'),begin);
  const dir = writeAttempt(workspace,tag,1,{verdict:false});
  write(path.join(dir,'steps/route/0-sta/tool.log'),'registered log');
  write(path.join(dir,'route.log'),'unexpected native log');
  writeJson(path.join(dir,'placement-execution.json'),{stage:'placement',metrics:[
    {key:'area_um2',unit:'um2',value:55},{key:'setup_ns',unit:'ns',corner:'slow',value:-2}]});
  writeJson(path.join(dir,'route-execution.json'),{stage:'route',status:'completed',metrics:[
    {key:'setup_ns',unit:'ns',corner:'fast',value:0.2},{key:'setup_ns',unit:'ns',corner:'slow',value:-0.1},
    {key:'hold_ns',unit:'ps',corner:'fast',value:7},{key:'power_w',unit:'W',value:0.04,corner:'fast'},
    {key:'power_w',unit:'W',value:0.01,corner:'slow'}]});
  const [history] = (await readModel()).attemptRowsForTag(workspace,tag,true);
  const live = (await build(workspace)).runs.find(row => row.tag===tag);
  for(const row of [history,live]) {
    assert.equal(row.metrics.area,55);
    assert.equal(row.metrics.setup,-0.1);
    assert.equal(row.metrics.hold ?? null,null);
    assert.equal(row.power.totalW,0.04);
    assert.equal(row.verdictPassed,null);
  }
  assert.equal(live.logTail.text,'registered log');
  const {optimizationStageFiles}=await import('../src/optimization-results.mjs');
  assert.deepEqual(optimizationStageFiles(runDir(workspace,tag),'attempt-01','route').map(r=>r.path),
    ['attempt-01/route-execution.json','attempt-01/steps/route/0-sta/tool.log']);
  assert.equal(history.analysis.pdk,'other');
  assert.equal(history.analysis.library,'lib');
  assert.equal(history.violations,null);
  assert.deepEqual(history.optimization.stages.route.metrics.setup_wns,
    {value:-0.1,unit:'ns',corner:'slow',source:{path:'attempt-01/route-execution.json',field:'metrics[1].value'}});
});

test('independent adapter checks use required corners and never borrow native checks for a shared PDK',async()=>{
  const {overviewAcceptanceChecks}=await import('../../workbench/src/format.mjs');
  const workspace=makeWorkspace('adapter-acceptance'),tag='dsh-independent-adapter';
  const run=durableRun(workspace,{tag});
  const file=path.join(run,'run.json');
  const profile={id:'custom',adapters:{},stages:{},technology:{pdk:'nangate45',corners:['slow','fast']}};
  writeJson(file,{...JSON.parse(fs.readFileSync(file)),begin:{flowProfile:profile,flowSchema:2,verificationPolicy:'physical-signoff'}});
  const folder=writeAttempt(workspace,tag,1,{verdict:false});
  const verdict={passed:false,result_status:'FAIL',checks:{
    setup:{accepted:false,slackNs:{slow:-0.2,fast:0.4}},hold:{accepted:true,slackNs:{slow:0.01,fast:0.6}},
    antenna:{accepted:true,violations:0},drc:{accepted:false,violations:2},lvs:{accepted:null,violations:0},
  }};
  const checks=async()=>{
    writeJson(path.join(folder,'verdict.json'),verdict);
    return overviewAcceptanceChecks((await build(workspace)).runs.find(r=>r.tag===tag));
  };
  const rows=await checks();
  assert.deepEqual(rows.map(r=>r.id),['complete','sta','electrical','antenna','drc','lvs','acceptance']);
  assert.deepEqual(rows.slice(1,6).map(r=>r.state),['fail','unknown','pass','fail','unknown']);
  assert.equal(rows[1].results[0].result,false);
  delete verdict.checks.setup.slackNs.slow;
  assert.equal((await checks())[1].state,'unknown');
  verdict.test_only=true;
  verdict.result_status='TEST_ONLY';
  assert.ok((await checks()).every(r=>r.state==='unknown'));
});

test('scripted acceptance follows the independent verifier adapter log', async () => {
  const workspace = makeWorkspace('scripted-physical-log');
  const tag = 'dsh-scripted-physical-log';
  const run = durableRun(workspace, {tag, state:{status:'running',action:'verify',actionStarted:new Date(Date.now()-10000).toISOString()}});
  const record = JSON.parse(fs.readFileSync(path.join(run,'run.json'),'utf8'));
  writeJson(path.join(run,'run.json'), {...record, begin:{flowProfile:{adapters:{verifier:{}}}}});
  writeJson(path.join(run,'heartbeat.json'), {pid:process.pid, at:Date.now()});
  const relative = 'steps/verify/82aec43a-2408-4a70-8d06-2f24143181dc-verifier/tool.log';
  writeAttempt(workspace, tag, 1, {verdict:false,files:{[relative]:'Independent adapter output\n'}});
  const row = (await build(workspace)).runs.find(row => row.tag === tag);
  assert.equal(row.logTail.path, 'attempt-01/' + relative);
  assert.equal(row.logTail.text, 'Independent adapter output');
});

// ── Durable run rows: actions, lifetime, attempts ──────────────────────────

function durableRun(workspace, {sessionId = 'session-d', runId = 'run-1000-abc', tag = 'dsh-fixed-1', state: stateOverrides = {}} = {}) {
  const sessionDir = path.join(workspace, 'desktop/eda/.runtime/dsh', sessionId);
  writeJson(path.join(sessionDir, 'session.json'), {sessionId, cwd: workspace, createdAt: '2026-01-01T00:00:00.000Z'});
  const dir = path.join(sessionDir, 'runs', runId);
  writeJson(path.join(dir, 'run.json'), {runId, tag, sessionId, createdAt: '2026-01-01T00:00:01.000Z'});
  writeJson(path.join(dir, 'state.json'), {
    schema: 1, runId, tag, status: 'completed',
    startedAt: '2026-01-01T00:00:02.000Z',
    completedAt: '2026-01-01T00:10:00.000Z',
    updatedAt: '2026-01-01T00:10:00.000Z',
    actions: [],
    engineState: {attempt: 2, stage_index: 3},
    ...stateOverrides,
  });
  writeJson(path.join(dir, 'heartbeat.json'), {pid: 2147483646, at: Date.UTC(2026, 0, 1), status: 'completed'});
  return dir;
}

test('stage directories resolve within the selected run and attempt', async () => {
  const workspace = makeWorkspace('stage-folders');
  const tag = 'dsh-fixed-1', runId = 'run-1000-abc';
  durableRun(workspace,{tag,runId});
  const engine = path.join(workspace,'desktop/eda/.runtime/runs',tag);
  const projected = path.join(workspace,'.chipgo/runs',runId);
  writeJson(path.join(projected,'run.json'),{run_id:runId,backend_run:tag});
  const synthesis = path.join(projected,'attempt-02/01-synthesis');
  const extraction = path.join(engine,'attempt-02/stages/06-extraction-sta-gds');
  for(const dir of [synthesis,extraction,path.join(projected,'attempt-01/07-delivery-acceptance')]){
    fs.mkdirSync(dir,{recursive:true});
  }
  const row = (await build(workspace)).runs.find(run=>run.id===runId);
  assert.deepEqual(row.stageDirectories,{
    synthesis:fs.realpathSync(synthesis),extracted_sta:fs.realpathSync(extraction),
  });
});

test('legacy idle closure is lifecycle only; missing acceptance stays unknown and real rejection survives', async () => {
  for (const passed of [null, true, false]) {
    const workspace = makeWorkspace('idle');
    const tag = 'dsh-idle';
    durableRun(workspace, {tag, state: {status: 'closed', lastError: '空闲超时：后台运行已关闭，未完成流程不声称通过'}});
    const dir = classicRun(workspace, tag, {summary: {passed:false, functional_pass:false, physical_pass:false, timing_pass:false, error:'Agent 回合结束，当前实现未通过完整独立验收'}, state:'failed'});
    writeAttempt(workspace, tag, 1, {verdict:passed !== null, passed, routeDrc:0});
    if (passed !== null) writeJson(path.join(dir, 'attempt-01/verdict.json'), {passed, functional_pass:passed, physical_pass:passed, timing_pass:passed});
    const before = fs.readFileSync(path.join(dir, 'summary.json'), 'utf8');
    const row = (await build(workspace)).runs.find(r=>r.source==='dsh-durable');
    assert.equal(row.lastError, null);
    assert.match(row.lifecycleNote, /idle/);
    assert.equal(row.verdictPassed, passed);
    assert.equal(row.summary.functionalPass, passed);
    assert.equal(row.summary.physicalPass, passed);
    const {issuesFor,runLabel} = await import('../../workbench/src/design-model.mjs');
    const {flowPresentation} = await import('../../workbench/src/format.mjs');
    assert.equal(issuesFor(row).some(i=>i.id==='execution'), false);
    assert.equal(issuesFor(row).some(i=>i.id==='functional'), passed===false);
    if (passed===null) {
      // beta.5 separates lifecycle from acceptance: a closed worker is closed,
      // while its action/evidence still explicitly says acceptance is pending.
      assert.equal(runLabel(row), '已结束');
      assert.match(flowPresentation(row).detail, /尚未获得独立验收通过/);
      assert.equal(row.summary.timingPass, null);
    }
    if (passed===true) assert.equal(runLabel(row),'验收通过');
    assert.equal(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'),before);
  }
});

test('attempt 100 is newer than 99 and its rejection overrides stale successful state', async () => {
  const workspace=makeWorkspace('many-attempts'),tag='dsh-many';
  classicRun(workspace,tag,{attempt:100,summary:false});
  writeAttempt(workspace,tag,99,{passed:true});
  writeAttempt(workspace,tag,100,{passed:false});
  durableRun(workspace,{tag,state:{verdict:{passed:true},engineState:{attempt:100,stage_index:3}}});
  const row=(await build(workspace)).runs.find(r=>r.source==='dsh-durable');
  assert.equal(row.verdictPassed,false);
  assert.equal(row.metrics.area,200);
  assert.equal(row.attemptRows[0].n,100);
});

test('durable current stage follows the executing action rather than the last completed stage',async()=>{
  const workspace=makeWorkspace('live-stage');
  durableRun(workspace,{state:{status:'running',action:'stage',actionStage:'route',engineState:{attempt:1,stage_index:1}}});
  const row=(await build(workspace)).runs.find(item=>item.source==='dsh-durable');
  assert.equal(row.currentStage,'route');
  assert.equal(row.metricsProvisional,true);
});

test('Nangate45 workbench KPIs advance with real ORFS reports before final evidence', async () => {
  const workspace = makeWorkspace('orfs-live-kpis');
  const tag = 'orfs-live-kpis';
  classicRun(workspace, tag, {state:'running', summary:false});
  const attempt = writeAttempt(workspace, tag, 1, {metrics:false, verdict:false});
  durableRun(workspace, {tag, state:{status:'running', engineState:{attempt:1, metrics:{design__instance__area:999}}}});
  writeJson(path.join(attempt, 'input/config.json'), {PDK:'nangate45', DESIGN_NAME:'top', CLOCK_PORT:'clk', CLOCK_PERIOD:20});
  const report = (file, metrics) => writeJson(path.join(attempt, 'implementation/logs/nangate45/top/base', file), metrics);
  const log = (file, content) => write(path.join(attempt, 'implementation/logs/nangate45/top/base', file), content);
  const row = async () => (await build(workspace)).runs.find(row => row.source === 'dsh-durable');
  const read = async () => (await row()).metrics;
  report('1_synth.json', {synth__design__instance__area__stdcell:123, synth__design__instance__count:155});
  assert.deepEqual(await read(), {area:123, setup:null, hold:null, clockPeriod:20, violations:null});
  report('2_1_floorplan.json', {floorplan__timing__setup__ws:-2, floorplan__timing__hold__ws:0});
  assert.deepEqual(await read(), {area:123, setup:-2, hold:0, clockPeriod:20, violations:null});
  assert.deepEqual((await row()).overviewMetrics, {
    standardCellCount:null, coreAreaUm2:null, coreUtilization:null, hpwlUm:null, routingUsagePct:null, routingOverflow:null, routedWirelengthUm:null, fmaxHz:null,
  });
  report('1_synth.json', {synth__design__instance__area__stdcell:123, synth__design__instance__count__stdcell:150});
  assert.equal((await row()).overviewMetrics.standardCellCount,150);
  log('3_5_place_dp.log', 'Final HPWL             17190.7 u\n[INFO DPL-0022] HPWL after 17171.3 u\n');
  log('5_1_grt.log', '[INFO GRT-0096] Final congestion report:\nTotal 70826 7587 10.71% 0 / 0 / 0\n');
  report('5_1_grt.json', {globalroute__design__instance__area__stdcell:145, globalroute__design__instance__count__stdcell:162,
    globalroute__design__core__area:430, globalroute__global_route__wirelength:20543, globalroute__timing__setup__ws:1.25,
    globalroute__timing__hold__ws:0.15, globalroute__design__instance__utilization__stdcell:0.34});
  assert.deepEqual(await read(), {area:145, setup:1.25, hold:0.15, clockPeriod:20, violations:null});
  assert.deepEqual((await row()).overviewMetrics, {
    standardCellCount:162, coreAreaUm2:430, coreUtilization:0.34, hpwlUm:17171.3, routingUsagePct:10.71, routingOverflow:0, routedWirelengthUm:null, fmaxHz:null,
  });
  report('5_2_route.json', {detailedroute__route__wirelength:19234.5});
  assert.equal((await row()).overviewMetrics.routedWirelengthUm,19234.5);
  report('6_report.json', {finish__design__instance__area__stdcell:146, finish__timing__setup__ws:1,
    finish__design__core__area:415, finish__design__instance__count:300, finish__design__instance__count__stdcell:166,
    finish__timing__hold__ws:0.1, finish__design__instance__utilization__stdcell:0.352178,
    'finish__timing__fmax__clock:clk':111892000});
  assert.deepEqual(await read(), {area:146, setup:1, hold:0.1, clockPeriod:20, violations:null});
  assert.deepEqual((await row()).overviewMetrics, {
    standardCellCount:166, coreAreaUm2:415, coreUtilization:0.352178, hpwlUm:17171.3, routingUsagePct:10.71, routingOverflow:0,
    routedWirelengthUm:19234.5, fmaxHz:111892000,
  });
  writeJson(path.join(attempt, 'input/runs/flow/final/metrics.json'), {
    design__instance__area:150, timing__setup__ws:0.75, timing__hold__ws:0.05,
  });
  assert.deepEqual(await read(), {area:150, setup:0.75, hold:0.05, clockPeriod:null, violations:null});
});

test('a live retry supersedes the previous attempt failure until the retry stops', async () => {
  const workspace = makeWorkspace('preparing-retry');
  const tag = 'preparing-retry';
  const started = Date.now() - 60000;
  const state = {status:'running', action:'restart', actionStarted:new Date(started).toISOString(),
    engineState:{attempt:1, verificationPolicy:'physical-signoff', phase:'route', failed:true}};
  const run = durableRun(workspace, {tag, state});
  writeJson(path.join(run,'heartbeat.json'), {pid:process.pid, at:Date.now(), status:'running'});
  const attempt = writeAttempt(workspace, tag, 1, {verdict:false});
  writeJson(path.join(attempt,'route-execution.json'), {returncode:2, seconds:100});
  writeJson(path.join(attempt,'routing-progress.json'), {current_step:'congestion'});
  const row = async () => (await build(workspace)).runs.find(item => item.source === 'dsh-durable');
  const live = await row();
  assert.equal(live.state, 'running');
  assert.equal(live.preparingAttempt, 'restart');
  assert.equal(live.preparationStartedAt, started);
  assert.equal(live.routingProgress, null);
  writeJson(path.join(run,'state.json'), {...state,status:'idle',action:null});
  const idle = await row();
  assert.equal(idle.state, 'failed');
  assert.equal(idle.preparingAttempt, null);
  assert.match(idle.lastError, /route/);
});

test('checkpoint recovery remains preparation during the supervisor begin action', async () => {
  const workspace = makeWorkspace('checkpoint-start');
  const dir = durableRun(workspace, {state:{status:'running',action:'begin',engineState:null}});
  const started = new Date(Date.now() - 30000).toISOString();
  const run = JSON.parse(fs.readFileSync(path.join(dir,'run.json'),'utf8'));
  writeJson(path.join(dir,'run.json'), {...run,createdAt:started,begin:{recovery_checkpoint:{checkpoint_stage:'cts'}}});
  writeJson(path.join(dir,'heartbeat.json'), {pid:process.pid, at:Date.now(), status:'running'});
  const row = (await build(workspace)).runs.find(item => item.source === 'dsh-durable');
  assert.equal(row.preparingAttempt, 'checkpoint');
  assert.equal(row.preparationStartedAt, Date.parse(started));
});

test('live stage clocks use the action start and the detailed routing log before an iteration completes', async () => {
  const workspace = makeWorkspace('pipeline-clock');
  const tag = 'clock-fixture';
  const started = Date.now() - 60000;
  const state = {status: 'running', action: 'autopilot', actionStage: 'route',
    actionStarted: new Date(started).toISOString(), engineState: {attempt: 1, stage_index: 1}};
  const run = durableRun(workspace, {tag, state});
  writeJson(path.join(run, 'heartbeat.json'), {pid: process.pid, at: Date.now(), status: 'running'});
  const attempt = writeAttempt(workspace, tag, 1, {verdict: false});
  const source = 'input/runs/flow/47-openroad-detailedrouting/openroad-detailedrouting.log';
  const log = path.join(attempt, source);
  write(log, 'Starting detailed routing\n');
  const birth = fs.statSync(log).birthtimeMs;
  const progress = path.join(attempt, 'routing-progress.json');
  writeJson(progress, {current_step: 'OpenROAD.DetailedRouting', source, checked_at: Date.now() / 1000, last_completed_iteration: null});
  const row = async () => (await build(workspace)).runs.find(item => item.source === 'dsh-durable');
  assert.equal((await row()).stageStartedAt, started);
  assert.equal((await row()).routingProgress.started_at_ms, birth);
  touchAt(log, Date.now() + 1000);
  assert.equal((await row()).routingProgress.started_at_ms, birth);
  writeJson(progress, {current_step: 'OpenROAD.DetailedRouting', source, checked_at: (started - 1000) / 1000});
  assert.equal((await row()).routingProgress, null);

  const verification = path.join(attempt, 'verification-progress.json');
  writeJson(verification, {stage: 'formal_equivalence', elapsed_seconds: 300});
  touchAt(verification, started - 1000);
  writeJson(path.join(run, 'state.json'), {...state, actionStage: 'verify'});
  const verifying = await row();
  assert.equal(verifying.stageStartedAt, started);
  assert.equal(verifying.verificationProgress, null);
});

test('pipeline progress reads only the current attempt and reserves completion for the engine result',async()=>{
  const workspace=makeWorkspace('pipeline-progress');
  const tag='progress-fixture';
  const earlier=writeAttempt(workspace,tag,1,{verdict:false});
  const current=writeAttempt(workspace,tag,2,{verdict:false});
  writeJson(path.join(earlier,'signoff-progress.json'),{completed:8,total:8});
  writeJson(path.join(current,'route-progress.json'),{completed:6,total:9});
  writeJson(path.join(current,'synthesis-progress.json'),{completed:13,total:12});
  durableRun(workspace,{tag,state:{status:'running',action:'stage',actionStage:'route',engineState:{attempt:2,stage_index:1,functional_pass:true}}});
  const project=async()=> (await build(workspace)).runs.find(row=>row.source==='dsh-durable');
  const row=await project();
  assert.deepEqual(row.stageProgress,{route:{completed:6,total:10}});
  assert.deepEqual(row.completedStages,['functional','synthesis']);
  writeJson(path.join(current,'route-progress.json'),{completed:9,total:9});
  assert.deepEqual((await project()).stageProgress.route,{completed:9,total:10});
});

test('live ORFS progress uses current-stage outputs and physical acceptance receipts', async () => {
  const workspace = makeWorkspace('physical-progress');
  const tag = 'physical-progress';
  const attempt = writeAttempt(workspace, tag, 1, {verdict:false});
  const started = Date.now() - 60000;
  const state = {status:'running', action:'autopilot', actionStage:'route', actionStarted:new Date(started).toISOString(),
    engineState:{attempt:1, verificationPolicy:'physical-signoff', flowSchema:2}};
  const run = durableRun(workspace, {tag, state});
  const record = JSON.parse(fs.readFileSync(path.join(run,'run.json'),'utf8'));
  writeJson(path.join(run,'run.json'), {...record, begin:{...record.begin, flowSchema:2, verificationPolicy:'physical-signoff'}});
  writeJson(path.join(run,'heartbeat.json'), {pid:process.pid, at:Date.now()});
  const placementStart = started + 10000;
  writeJson(path.join(attempt,'placement-execution.json'), {stage:'placement',status:'running',started_at_ms:placementStart});
  writeJson(path.join(attempt,'input','config.json'), {DESIGN_NAME:'demo',PDK:'nangate45'});
  const results = path.join(attempt,'implementation','results','nangate45','demo','base');
  write(path.join(results,'3_1_place_gp_skip_io.odb'), 'output');
  write(path.join(results,'3_2_place_iop.odb'), 'reused');
  touchAt(path.join(results,'3_2_place_iop.odb'), placementStart - 5000);
  const project = async () => (await build(workspace)).runs.find(row => row.source === 'dsh-durable');
  const placed = await project();
  assert.equal(placed.currentStage,'placement');
  assert.equal(placed.stageStartedAt,placementStart);
  assert.deepEqual(placed.stageProgress.placement,{completed:1,total:6});

  writeJson(path.join(run,'state.json'), {...state, action:'verify'});
  writeJson(path.join(attempt,'signoff-execution.json'), {stage:'signoff',status:'awaiting_acceptance',passed:true});
  const receipt = 'verification-01/physical-checks.json';
  writeJson(path.join(attempt,'verification-progress.json'), {stage:'lvs_compare',status:'running',receipt});
  writeJson(path.join(attempt,receipt), {checks:{sta:{status:'passed'},openroad_drc:{status:'passed'},
    antenna:{status:'passed'},electrical:{status:'violations'},stream:{status:'completed'},
    drc:{status:'violations'},lvs_compare:{status:'running'}}});
  const verifying = await project();
  assert.equal(verifying.currentStage,'verify');
  assert.deepEqual(verifying.stageProgress.signoff,{completed:7,total:11});
  writeJson(path.join(attempt,'verification-progress.json'), {stage:'lvs',status:'skipped',receipt});
  writeJson(path.join(attempt,receipt), {checks:{sta:{status:'passed'},openroad_drc:{status:'passed'},
    antenna:{status:'passed'},electrical:{status:'passed'},stream:{status:'completed'},
    drc:{status:'passed'},lvs:{status:'skipped',reason:'skipped_non_native'}}});
  assert.deepEqual((await project()).stageProgress.signoff,{completed:7,total:8});
});

test('durable rows project bounded actions and real started/completed timestamps', async () => {
  const workspace = makeWorkspace('durable');
  const actions = Array.from({length: 25}, (_, index) => ({
    action: `action-${index}`,
    at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    ok: index % 2 === 0,
    seconds: 1.5 + index,
    ...(index === 24 ? {error: 'boom '.repeat(400)} : {}),
  }));
  durableRun(workspace, {state: {actions}});
  classicRun(workspace, 'dsh-fixed-1', {attempt: 2, state: 'completed'});
  writeAttempt(workspace, 'dsh-fixed-1', 1, {passed: false});
  writeAttempt(workspace, 'dsh-fixed-1', 2, {
    passed: true,
    files: {'route.log': 'durable route tail\n', 'verdict.json': '{"passed":true}'},
  });

  const state = await build(workspace);
  const row = state.runs.find(candidate => candidate.source === 'dsh-durable');
  assert.ok(row, 'durable run row is projected');
  assert.equal(row.actions.length, 20, 'actions are capped at the last 20 entries');
  assert.equal(row.actions[0].action, 'action-5');
  assert.equal(row.actions.at(-1).action, 'action-24');
  assert.equal(typeof row.actions[0].at, 'string');
  assert.equal(row.actions[0].ok, false);
  assert.equal(row.actions[0].seconds, 6.5);
  assert.equal(row.actions.at(-1).error.length, 400, 'action error strings are truncated to 400 chars');
  assert.equal(row.startedAt, '2026-01-01T00:00:02.000Z');
  assert.equal(row.completedAt, '2026-01-01T00:10:00.000Z');
  assert.equal(row.attemptRows.length, 2);
  assert.deepEqual(row.attemptRows.map(attempt => attempt.n), [2, 1]);
  assert.equal(row.attemptRows[0].state, 'passed');
  assert.equal(row.logTailPath, 'attempt-02/route.log');
  assert.match(row.logTail.text, /durable route tail/);
});

test('attemptVerdictForTag reads the real verifier verdict and returns null when missing', async () => {
  const workspace = makeWorkspace('verdict');
  const tag = 'harness-1700000005000-verdict';
  classicRun(workspace, tag, {attempt: 2});
  const attemptDir = writeAttempt(workspace, tag, 2, {passed: false});
  writeJson(path.join(attemptDir, 'verdict.json'), {
    passed: false,
    rtl2gds_complete: true,
    functional_pass: true,
    physical_pass: false,
    timing_pass: false,
    verifier_exit: 1,
    problems: ['route__drc_errors=5', 'timing__setup__ws=-0.182'],
  });
  const {attemptVerdictForTag} = await import('../src/results/verdict.mjs');
  const verdict = attemptVerdictForTag(workspace, tag, 2);
  assert.equal(verdict.attempt, 2);
  assert.equal(verdict.passed, false);
  assert.equal(verdict.rtl2gdsComplete, true);
  assert.equal(verdict.functionalPass, true);
  assert.equal(verdict.physicalPass, false);
  assert.equal(verdict.timingPass, false);
  assert.equal(verdict.verifierExit, 1);
  assert.deepEqual(verdict.problems, ['route__drc_errors=5', 'timing__setup__ws=-0.182']);
  assert.equal(attemptVerdictForTag(workspace, tag, 99), null);
  assert.equal(attemptVerdictForTag(workspace, 'bad tag!', 1), null);
  assert.deepEqual((await readModel()).attemptRowsForTag(workspace, 'bad tag!'), []);
});

test('attempt verdict projection prefers result_status over a stale passed flag', async () => {
  const workspace = makeWorkspace('verdict-status');
  const tag = 'harness-1700000005001-verdict-status';
  classicRun(workspace, tag, {attempt: 1});
  const attemptDir = writeAttempt(workspace, tag, 1, {passed: true});
  writeJson(path.join(attemptDir, 'verdict.json'), {passed: true, result_status: 'INVALID_BENCHMARK'});
  const {attemptVerdictForTag} = await import('../src/results/verdict.mjs');
  assert.equal(attemptVerdictForTag(workspace, tag, 1).passed, false);
  writeJson(path.join(attemptDir, 'verdict.json'), {passed:true,result_status:'PASS',acceptance_schema:2});
  assert.equal(attemptVerdictForTag(workspace, tag, 1).passed, false);
  writeJson(path.join(attemptDir, 'verdict.json'), {passed:true,result_status:'PASS',acceptance_schema:2,electrical_pass:true});
  assert.equal(attemptVerdictForTag(workspace, tag, 1).passed, true);
});

test('the verifier can provide acceptance details without a separate summary or flow metrics file', async () => {
  const workspace = makeWorkspace('verdict-only');
  const tag = 'harness-1700000005002-verdict-only';
  classicRun(workspace, tag, {summary:false});
  const attempt = writeAttempt(workspace, tag, 1, {metrics:false});
  const verifier = {passed:true, result_status:'PASS', rtl2gds_complete:true,
    functional_pass:true, timing_pass:true, physical_pass:true, lvs_pass:true,
    metrics:{timing__setup__ws:0.12, timing__hold__ws:0},
    physical_metrics:{route__drc_errors:0, klayout__drc_error__count:0}};
  writeJson(path.join(attempt, 'verdict.json'), verifier);
  const {runs} = await build(workspace);
  const row = runs.find(item => item.id === tag);
  assert.equal(row.verdictRecorded, true);
  assert.equal(row.summary.rtl2gdsComplete, true);
  assert.equal(row.summary.functionalPass, true);
  assert.equal(row.summary.timingPass, true);
  assert.equal(row.summary.physicalPass, true);
  assert.deepEqual(row.acceptanceMetrics, {setup:0.12, hold:0, routeDrc:0, layoutDrc:0, lvsPass:true,
    antenna:null,drv:{passed:null,maxSlew:null,maxCap:null,maxFanout:null}});
});

test('LVS scope follows the verifier and stays unspecified for older results', async () => {
  const workspace = makeWorkspace('lvs-scope');
  const tag = 'harness-1700000005011-lvs-scope';
  classicRun(workspace, tag, {summary:false});
  const attempt = writeAttempt(workspace, tag, 1, {metrics:false});
  for (const mode of ['macro_blackbox', 'full', undefined]) {
    writeJson(path.join(attempt, 'verdict.json'), {passed:true, lvs_pass:true, lvs_verification:{mode}});
    const row = (await build(workspace)).runs.find(item => item.id === tag);
    assert.equal(row.lvsMode, mode);
    assert.equal(row.acceptanceMetrics.lvsMode, mode);
  }
});

test('skipped LVS retains null measurements in the run, attempt and acceptance projection', async () => {
  const workspace = makeWorkspace('lvs-skipped');
  const tag = 'harness-1700000005012-lvs-skipped';
  const dir = classicRun(workspace, tag, {summary:false});
  writeJson(path.join(dir,'manifest.json'), {tool_identity:{platform:'nangate45'}});
  writeJson(path.join(dir,'summary.json'), {passed:true,lvs_mode:'full',lvs_pass:true});
  const attempt = writeAttempt(workspace, tag, 1, {routeDrc:0});
  for (const mode of ['skipped_non_native','skipped_drc_failed']) {
    const passed = mode==='skipped_non_native';
    writeJson(path.join(attempt, 'verdict.json'), {passed,lvs_pass:null,lvs_mode:mode,lvs_verification:null,
      layout_verification:{violations:passed ? 0 : 5}});
    const row = (await build(workspace)).runs.find(item => item.id === tag);
    assert.equal(row.lvsMode, mode);
    assert.equal(row.summary.lvsMode, mode);
    assert.equal(row.summary.lvsPass, null);
    assert.equal(row.acceptanceMetrics.lvsMode, mode);
    assert.equal(row.acceptanceMetrics.lvsPass, null);
    assert.equal(row.attemptRows[0].lvsMode, mode);
    assert.equal(row.physicalDetails.lvs, null);
    assert.equal(row.metrics.violations, passed ? 0 : 5);
  }
});

test('physical acceptance projects the verifier DRV counts and the routing antenna receipt', async () => {
  const workspace = makeWorkspace('drv-verdict');
  const tag = 'harness-1700000005003-drv';
  classicRun(workspace, tag, {summary:false});
  const attempt = writeAttempt(workspace, tag, 1, {metrics:false});
  const checks = {
    max_slew:{status:'passed',count:0,limit:0.1},
    max_cap:{status:'violations',count:2},
    max_fanout:{status:'not_applicable',count:0,limit:0},
  };
  const verifier = {passed:false,result_status:'FAIL',acceptance_schema:2,electrical_pass:false,
    antenna_check:{status:'passed'},electrical_checks:checks};
  const read = async verdict => {
    writeJson(path.join(attempt,'verdict.json'),verdict);
    return (await build(workspace)).runs.find(item => item.id === tag).acceptanceMetrics;
  };
  const metrics = await read(verifier);
  assert.equal(metrics.antenna,'passed');
  assert.deepEqual(metrics.drv,{passed:false,maxSlew:{status:'passed',count:0},
    maxCap:{status:'violations',count:2},maxFanout:{status:'not_applicable',count:0}});
  const receipts = await read({...verifier,electrical_checks:undefined,antenna_check:undefined,
    physical_checks:{antenna:{status:'violations'},electrical:{checks}}});
  assert.equal(receipts.antenna,'violations');
  assert.deepEqual(receipts.drv,metrics.drv);
  const reviewed = await read({...verifier, layout_verification:{violations:0,well_review:{
    status:'PASS_VERIFIED',native_markers:20,unsplit_markers:0,geometry:{width:0,separation:0}}}});
  assert.equal(reviewed.layoutDrc,0);
  assert.deepEqual(reviewed.wellReview,{status:'PASS_VERIFIED',native:20,unsplit:0,width:0,separation:0});
});

// ── Empty / missing evidence stays explicit, never invented ───────────────

test('a run without attempt evidence projects empty arrays and null fields', async () => {
  const workspace = makeWorkspace('empty');
  const tag = 'harness-1700000006000-empty';
  const dir = runDir(workspace, tag);
  fs.mkdirSync(dir, {recursive: true});
  writeJson(path.join(dir, 'manifest.json'), {benchmark: 'design_b'});
  const state = await build(workspace);
  const row = state.runs.find(candidate => candidate.id === tag);
  assert.ok(row);
  assert.equal(row.state, 'historical-incomplete');
  assert.deepEqual(row.attemptRows, []);
  assert.deepEqual(row.actions, []);
  assert.deepEqual(row.reportFiles, []);
  assert.equal(row.startedAt, null);
  assert.equal(row.completedAt, null);
  assert.equal(row.logTailPath, null);
  assert.equal(row.latestLogPath, null);
  assert.deepEqual(row.logTail, {path: null, text: '', bytes: null});
});

test('an empty workspace projects no runs and an empty session list', async () => {
  const workspace = makeWorkspace('blank');
  const state = await build(workspace);
  assert.deepEqual(state.runs, []);
  assert.deepEqual(state.sessions, []);
  assert.deepEqual(state.totals, {runs: 0, shown: 0, sessions: 0});
  assert.equal(state.projection, true);
  assert.equal(state.authoritative, false);
});

test('the projection keeps existing classic row semantics and never rewrites evidence', async () => {
  const workspace = makeWorkspace('classic');
  const tag = 'harness-1700000007000-classic';
  classicRun(workspace, tag, {
    attempt: 2,
    benchmark: 'design_a',
    summary: {passed: true, attempts: 2, seconds: 12.5},
    state: 'passed',
    stageIndex: 3,
  });
  writeAttempt(workspace, tag, 1, {passed: false});
  writeAttempt(workspace, tag, 2, {
    passed: true,
    files: {'signoff.log': 'classic signoff\n'},
  });
  writeJson(path.join(runDir(workspace, tag), 'attempt-02/verdict.json'), {
    passed: true,
    artifacts: {gds: {path: 'gds/demo.gds', sha256: 'a'.repeat(64)}},
  });

  const listEvidence = () => fs.readdirSync(runDir(workspace, tag), {recursive: true}).sort();
  const before = listEvidence();
  const state = await build(workspace);
  const row = state.runs.find(candidate => candidate.id === tag);
  assert.equal(row.source, 'classic');
  assert.equal(row.state, 'passed');
  assert.equal(row.benchmark, 'design_a');
  assert.equal(row.currentStage, 'signoff');
  assert.equal(row.attempts, 2);
  assert.equal(row.verdictPassed, true);
  assert.equal(row.metrics.area, 102);
  assert.equal(row.metrics.setup, 0.2);
  assert.equal(row.metrics.hold, 0.02);
  assert.equal(row.physicalDetails.routeDrc, 2);
  assert.equal(row.gdsPath, 'attempt-02/gds/demo.gds');
  assert.equal(row.evidenceDir, 'desktop/eda/.runtime/runs/' + tag);
  assert.equal(row.logTailPath, 'attempt-02/signoff.log');
  assert.deepEqual(listEvidence(), before, 'projection must not write into run evidence');
});

test('maxRuns still bounds the projected row list', async () => {
  const workspace = makeWorkspace('bounded');
  for (let n = 1; n <= 3; n++) {
    const tag = `harness-17000000080${n}0-bounded`;
    classicRun(workspace, tag, {attempt: 1});
    writeAttempt(workspace, tag, 1, {passed: true});
    touchAt(path.join(runDir(workspace, tag), 'manifest.json'), 1_000_000 + n * 1_000);
  }
  const state = await build(workspace, {maxRuns: 2});
  assert.equal(state.runs.length, 2);
  assert.equal(state.totals.shown, 2);
  assert.ok(state.totals.runs <= state.runs.length, 'classic candidates are bounded before projection');
});

test('selected progress reads one exact run without scanning active or archived lists', async (t) => {
  const {durableRuns} = await import('../src/durable-runs.mjs');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-poll-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const runs = path.join(workspace, 'desktop/eda/.runtime/dsh/session/runs');
  const archive = path.join(runs, '_archived-cancelled-runs');
  for (const [parent, id] of [[runs, 'run-active'], [archive, 'run-old'], [runs, 'invalid']]) {
    const dir = path.join(parent, id);
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({runId: id, tag: 'test'}));
  }
  fs.symlinkSync(path.join(runs, 'run-active'), path.join(runs, 'run-link'), 'junction');
  const calls = t.mock.method(fs, 'readdirSync');
  const poll = (id) => [...durableRuns(workspace, new Set(['session']), id, true)].map(row => row.runId);
  assert.deepEqual(poll('run-active'), ['run-active']);
  assert.deepEqual(poll('run-old'), ['run-old']);
  for (const id of ['run-link', 'run-Active', 'run-missing', 'invalid', '../run-old'])
    assert.deepEqual(poll(id), [], id);
  assert.ok(calls.mock.calls.every(({arguments: [dir]}) => dir !== runs && dir !== archive));
  assert.deepEqual(poll(null).sort(), ['run-active', 'run-old']);
});

test('the history bound applies before loading reports and after deduplication', async (t) => {
  const {buildClientState} = await readModel();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-history-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const runtime = path.join(workspace, 'desktop/eda/.runtime');
  for (const [sessionId, runId, tag, day] of [
    ['a', 'run-1', 'old-copy', 1],
    ['a', 'run-2', 'hidden', 2],
    ['a', 'run-3', 'visible', 3],
    ['b', 'run-1', 'new-copy', 4],
  ]) {
    const dir = path.join(runtime, 'dsh', sessionId, 'runs', runId);
    fs.mkdirSync(dir, {recursive: true});
    const createdAt = new Date(Date.UTC(2026, 0, day)).toISOString();
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
      runId, sessionId, tag, createdAt, begin: {taskCost: {directory: '/task/cost/v' + day}},
    }));
    fs.mkdirSync(path.join(runtime, 'runs', tag, 'attempt-01'), {recursive: true});
  }
  const exists = t.mock.method(fs, 'existsSync');
  const reads = t.mock.method(fs, 'readdirSync');
  const files = t.mock.method(fs, 'readFileSync');
  const state = buildClientState({workspace, maxRuns: 2});
  const ledgers = exists.mock.calls.map(call => call.arguments[0])
    .filter(file => typeof file === 'string' && path.basename(path.dirname(file)) === 'cost');
  assert.deepEqual(ledgers, [path.join(runtime, 'dsh/b/task/cost/v4'), path.join(runtime, 'dsh/a/task/cost/v3')]);
  assert.equal(files.mock.calls.filter(call => call.arguments[0] === path.join(runtime, 'desktop-index.json')).length, 1);
  const heartbeats = files.mock.calls.map(call => call.arguments[0])
    .filter(file => typeof file === 'string' && path.basename(file) === 'heartbeat.json');
  assert.deepEqual(heartbeats, [
    path.join(runtime, 'dsh/b/runs/run-1/heartbeat.json'),
    path.join(runtime, 'dsh/a/runs/run-3/heartbeat.json'),
  ]);
  assert.deepEqual(state.runs.map(row => row.tag), ['new-copy', 'visible']);
  assert.equal(state.totals.runs, 3);
  const folders = reads.mock.calls.map(call => call.arguments[0]);
  for (const tag of ['hidden', 'old-copy'])
    assert.ok(!folders.includes(path.join(runtime, 'runs', tag)), tag);
  assert.ok(folders.includes(path.join(runtime, 'runs', 'visible')));
});

test('warm history reopens visible rows and invalidates replaced, malformed and removed files', async (t) => {
  const {buildClientState} = await readModel();
  const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-headers-'));
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const runs=path.join(workspace,'desktop/eda/.runtime/dsh/a/runs');
  for (const n of [1,2]) {
    const dir=path.join(runs,'run-'+n);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify({runId:'run-'+n,tag:'tag-'+n}));
    fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify({status:'completed',updatedAt:'2026-01-0'+n}));
  }
  const list=()=>buildClientState({workspace,maxRuns:1}).runs.map(row=>row.tag);
  const file=path.join(runs,'run-1/run.json');
  const state=path.join(runs,'run-1/state.json');
  assert.deepEqual(list(),['tag-2']);
  const stats = t.mock.method(fs, 'lstatSync');
  assert.equal(buildClientState({workspace, maxRuns: 2}).runs.length, 2);
  assert.ok(!stats.mock.calls.some(call => [file, state].includes(call.arguments[0])));
  const reads=t.mock.method(fs,'readFileSync');
  assert.deepEqual(list(),['tag-2']);
  const files=reads.mock.calls.map(c=>c.arguments[0]);
  assert.ok(!files.includes(file) && !files.includes(state));
  assert.ok(files.includes(path.join(runs,'run-2/run.json')));
  fs.writeFileSync(state+'.tmp',JSON.stringify({status:'completed',updatedAt:'2026-01-03'}));
  fs.renameSync(state+'.tmp',state);
  assert.deepEqual(list(),['tag-1']);
  fs.writeFileSync(file+'.tmp',JSON.stringify({runId:'run-1',tag:'tag-3'}));
  fs.renameSync(file+'.tmp',file);
  assert.deepEqual(list(),['tag-3']);
  fs.writeFileSync(state,'{');
  assert.deepEqual(list(),['tag-2']);
  fs.unlinkSync(file);
  assert.deepEqual(list(),['tag-2']);
});

test('synchronized verdict does not imply final ODB availability before complete delivery',async()=>{
  const workspace=makeWorkspace('deferred-odb');
  durableRun(workspace);
  const attempt=path.join(runDir(workspace,'dsh-fixed-1'),'attempt-02');
  writeJson(path.join(attempt,'verdict.json'),{passed:true,artifacts:{odb:{path:'final.odb',bytes:4}}});
  const delivered=async()=> (await build(workspace)).runs.find(row=>row.id==='run-1000-abc').artifacts.odb.local;
  assert.equal(await delivered(),false);
  write(path.join(attempt,'final.odb'),'ab');
  assert.equal(await delivered(),false);
  write(path.join(attempt,'final.odb'),'abcd');
  assert.equal(await delivered(),true);
});
