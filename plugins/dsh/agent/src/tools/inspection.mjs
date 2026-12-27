import {EDA_RUNTIME_RELATIVE} from '../../../../../engine/runner/runtime-paths.cjs';
import fs from 'node:fs';
import path from 'node:path';
import {engineDirectory} from '../../../../../engine/runner/engine-directory.cjs';
import {taskAcceptance} from '../../../../../engine/runner/api/tasks.mjs';
import {confined, digest} from '../../../../../engine/runner/api/projects.mjs';
import {PHYSICAL_POLICY} from '@chipgo/core/policy/verification-policy';
import {readJson, PLUGIN_ID, PLUGIN_VERSION} from '../state.mjs';
import {listRuns, summarizeRun, canResumeRun, engineRunDir, RUN_IDLE_MS, findRunId} from '../runs.mjs';
import {CLIENT_STATE_RELATIVE, attemptRowsForTag, attemptVerdictForTag} from '../read-model.mjs';
import {runPort} from '../run-port.mjs';
import {adapterMemory, sshResources} from '../preflight.mjs';
import {sshDelivery, isSshOrfsRun} from '../ssh-delivery.mjs';
import {registerExternal} from '../external.mjs';
import {runtimeProbe} from '../runtime-probe.mjs';
import {physicalOverhead} from '../../../../../engine/runner/api/evidence.mjs';
import {toolAvailability} from '../confirmation.mjs';
import {reportText, TEXT_EVIDENCE} from '../report-text.mjs';
import {evidenceReference} from '../session-evidence.mjs';
import {diagnosticSources} from '../evidence-query.mjs';
import {select} from '../tool-registration.mjs';
import {authoritativePassed} from '../../../shared/result-state.mjs';

import {engineEvidenceRead, ownedTags, flowState, sessionFlow} from './support.mjs';

export function registerInspection({store, toolsInventory, probeResources, register}) {
  register({
    name: 'eda_resources',
    description: 'Read host RAM and Docker jobs using native exit codes. Before launching concurrent EDA flows, compare minimum_memory_mib with available budget. Resource contention is waiting, not a failed design: do not stop another conversation’s job or relax acceptance. Returns immediately; do not use multi-minute shell sleeps to monitor jobs.',
    parameters: {minimum_memory_mib: {type: 'integer'}, container: {type: 'string'}, log_path: {type: 'string', description: 'Optional absolute Linux .log/.rpt path inside a bind mount of the selected container; bounded tail only.'}},
    isConcurrencySafe: true,
    timeoutMs: 60000,
  }, (args, {exec, session}) => {
    const flow=sessionFlow(session);
    if(flow?.runtime==='ssh')return sshResources(flow.sshTarget,args.minimum_memory_mib??16384);
    if (flow.adapters) return adapterMemory(args.minimum_memory_mib ?? 16384,{flow,session,args,probe:probeResources,signal:exec.signal});
    return runtimeProbe(session,args,exec.signal);
  });
  register({
    name: 'eda_register_external',
    description: 'Bind external evidence to this conversation’s workbench. Registration is NOT task confirmation or authorization to execute. This imports existing reports only. For new physical implementation use eda_begin. Supply evidence_dir inside the current project, or engine_tag for an existing unbound local engine run. Keeps original reports and limitations; never replaces the ORFS run.',
    parameters: {evidence_dir: {type: 'string'}, engine_tag: {type: 'string'}, title: {type: 'string'}},
  }, (args, {session}) => registerExternal(session, args));

  register({
    name: 'eda_hello',
    refreshClientState: false,
    description: 'Report the ChipGO host binding for this design session: workspace, per-session EDA state root, pinned engine availability, access preset, durable-run support and tool inventory. Use before inspecting EDA evidence.',
    isConcurrencySafe: true,
  }, (_args, {session,exec}) => ({
    plugin: PLUGIN_ID,
    pluginVersion: PLUGIN_VERSION,
    host: process.env.EDA_STUDIO_DSH_SHELL === '1' ? 'dsh-web' : 'unknown',
    workspace: store.workspace,
    workspaceExists: fs.existsSync(store.workspace),
    runsRootExists: fs.existsSync(path.join(store.workspace, `${EDA_RUNTIME_RELATIVE}/runs`)),
    engine: fs.existsSync(path.join(engineDirectory(store.workspace), 'engine.py')),
    dshHome: process.env.DSH_HOME || null,
    node: process.version,
    sessionId: session.sessionId,
    sessionCwd: session.cwd,
    sessionStateDir: path.relative(store.workspace, session.dir).replaceAll('\\', '/'),
    access: store.access,
    limits: store.limits,
    durableRuns: {supported: true, heartbeatMs: 2000, idleCloseMs: RUN_IDLE_MS(), stateDir: `${EDA_RUNTIME_RELATIVE}/dsh/<session>/runs`},
    clientState: CLIENT_STATE_RELATIVE,
    tools: toolsInventory.slice().sort(),
    availableTools: toolsInventory.filter(toolAvailability(store,exec).allows).sort(),
    executionGuide:{
      preparation:['project_list','project_read','project_search','task_source','eda_preflight','eda_resources','task_propose'],
      confirmedProject:['project_prepare','project_list','project_read','project_search','project_write','project_edit','project_run','eda_sdc_prepare'],
      implementation:['eda_begin','eda_advance','eda_autopilot','eda_inspect','eda_report'],
      optimization:['eda_repair_policy','eda_begin(rerun_reason)','eda_compare'],
      acceptance:taskAcceptance(session.task()),
      physical:'For a fixed macro boundary supply definition.physical:{die_area_um:[x0,y0,x1,y1]} and matching absolute DIE_AREA config. Unspecified geometry does not establish tile integration compliance.',
      evidence:'Use session-scoped project/EDA tools and published schemas. Host source, caches and other sessions are not design inputs. Never infer power corner from raw metrics.power__total. Compare cell classes and wirelength using eda_compare.',
    },
  }));

  register({
    name: 'eda_runs',
    description: 'List only durable and historical EDA runs owned by this Session. Other sessions remain invisible, even under full access.',
    parameters: {limit: {type: 'integer'}},
    isConcurrencySafe: true,
  }, (args, {session}) => {
    const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 20;
    const durable = listRuns(session, {limit});
    const index = readJson(path.join(store.workspace, `${EDA_RUNTIME_RELATIVE}/desktop-index.json`), {});
    const runsRoot = path.join(store.workspace, `${EDA_RUNTIME_RELATIVE}/runs`);
    const owned = ownedTags(session);
    const evidence = [];
    for (const id of fs.existsSync(runsRoot) ? fs.readdirSync(runsRoot) : []) {
      if (!owned.has(id)) continue;
      if (!/^[A-Za-z0-9_-]{1,60}$/.test(id)) continue;
      const dir = path.join(runsRoot, id);
      if (!fs.existsSync(path.join(dir, 'manifest.json'))) continue;
      const status = readJson(path.join(dir, 'desktop-status.json'), {});
      const summary = readJson(path.join(dir, 'summary.json'), null);
      const manifest = readJson(path.join(dir, 'manifest.json'), {});
      const attempts = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter(name => /^attempt-\d+$/.test(name)).sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
        : [];
      const latestVerdict = attempts.length ? readJson(path.join(dir, attempts.at(-1), 'verdict.json'), null) : null;
      const verdictPassed = authoritativePassed(latestVerdict, summary?.passed ?? null);
      const resultStatus = typeof latestVerdict?.result_status === 'string' ? latestVerdict.result_status : summary?.result_status ?? null;
      const terminalState = typeof latestVerdict?.passed === 'boolean' || resultStatus ? (verdictPassed === true ? 'passed' : 'failed') : null;
      evidence.push({
        id, title: index[id]?.title || id,
        state: terminalState || status.state || (summary ? (summary.passed ? 'passed' : 'failed') : 'historical-incomplete'),
        benchmark: manifest.benchmark || status.benchmark || null,
        attempts: summary?.attempts ?? null,
        seconds: summary?.seconds ?? null,
        verdictPassed,
        resultStatus,
        owned: owned.has(id),
        evidenceDir: `${EDA_RUNTIME_RELATIVE}/runs/` + id,
      });
    }
    evidence.sort((a, b) => b.id.localeCompare(a.id));
    return {
      workspace: store.workspace, sessionId: session.sessionId, durable,
      evidence: evidence.slice(0, limit),
      durableTruncated: durable.length >= limit, evidenceTruncated: evidence.length > limit,
    };
  });

  register({
    name: 'eda_qor',
    description: 'Read-only QoR/PPA projection. Metrics are explicitly split into preliminary_metrics (before independent verification) and verified_metrics (copied from the verifier only); acceptance is never claimed here.',
    parameters: {run_id: {type: 'string'}},
    isConcurrencySafe: true,
  }, (args, {session}) => {
    const recovered = typeof args.run_id === 'string' && args.run_id ? runPort(session).readRun(args.run_id) : runPort(session).currentRun();
    if (!recovered) throw Error('No EDA run. Use eda_begin to freeze inputs and start the persistent flow.');
    const tag = recovered.run?.tag || recovered.state?.tag || null;
    // Oldest first so baseline -> candidate reads naturally.
    const rows = tag ? attemptRowsForTag(store.workspace, tag).reverse() : [];
    const baselineRow = rows[0] || null;
    const candidateRow = rows.at(-1) || null;
    const attemptView = row => ({
      attempt: row.n,
      state: row.state,
      verdictPassed: row.verdictPassed,
      seconds: row.seconds,
      updatedAt: row.updatedAt,
      metrics: row.metrics,
      violations: row.violations,
      power: {totalW: row.power?.totalW ?? null, corner: row.power?.corner ?? null,
        measurement_type: row.power?.measurement_type ?? 'vectorless',
        activity_assumption: row.power?.activity_assumption ?? null,
        coverage: row.power?.coverage_scope ?? row.power?.coverage ?? null},
      verdict: tag ? attemptVerdictForTag(store.workspace, tag, row.n) : null,
    });
    const finite = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const difference = (next, base) => {
      const left = finite(next);
      const right = finite(base);
      return left === null || right === null ? null : Math.round((left - right) * 1e6) / 1e6;
    };
    const percent = (next, base) => {
      const left = finite(next);
      const right = finite(base);
      if (left === null || right === null || right === 0) return null;
      return Math.round(((left - right) / Math.abs(right)) * 1e4) / 100;
    };
    const candidateVerdict = tag && candidateRow ? attemptVerdictForTag(store.workspace, tag, candidateRow.n) : null;
    const verified = candidateVerdict && ['PASS', 'PASS_WITH_LIMITATIONS'].includes(candidateVerdict.result_status ?? candidateVerdict.resultStatus);
    const score = {
      functional: candidateVerdict?.verification_policy===PHYSICAL_POLICY ? null : (candidateVerdict?.functional_pass ?? candidateVerdict?.functionalPass) === true ? 1 : 0,
      physical: (candidateVerdict?.physical_pass ?? candidateVerdict?.physicalPass) === true ? 1 : 0,
      timing: (candidateVerdict?.timing_pass ?? candidateVerdict?.timingPass) === true ? 1 : 0,
      delivery_completeness: candidateVerdict?.delivery_completeness?.score ?? null,
      agent_process_quality: candidateVerdict?.agent_process_quality?.score ?? null,
    };
    return {
      schema: 2,
      runId: recovered.runId,
      tag,
      baseline: baselineRow ? attemptView(baselineRow) : null,
      candidate: candidateRow ? attemptView(candidateRow) : null,
      delta: {
        areaPct: percent(candidateRow?.metrics?.area, baselineRow?.metrics?.area),
        setupNs: difference(candidateRow?.metrics?.setup, baselineRow?.metrics?.setup),
        holdNs: difference(candidateRow?.metrics?.hold, baselineRow?.metrics?.hold),
        violations: difference(candidateRow?.violations, baselineRow?.violations),
      },
      attempts: rows.map(attemptView),
      preliminary_metrics: candidateRow?.metrics || null,
      verified_metrics: verified ? (candidateVerdict?.metrics || candidateRow?.metrics || null) : null,
      metric_status: verified ? 'verified' : 'projection-only',
      score,
      overhead: physicalOverhead(
        tag && baselineRow ? readJson(path.join(engineRunDir(store.workspace,tag),`attempt-${String(baselineRow.n).padStart(2,'0')}/input/runs/flow/final/metrics.json`),{}) : {},
        tag && candidateRow ? readJson(path.join(engineRunDir(store.workspace,tag),`attempt-${String(candidateRow.n).padStart(2,'0')}/input/runs/flow/final/metrics.json`),{}) : {}),
      comparisonInstruction:'For baseline/candidate runs call eda_compare. Never infer a power corner from unlabeled metrics.power__total.',
      note: 'projection only; acceptance comes from independent verifier',
    };
  });

  register({
    name: 'eda_run_report',
    description: 'Read owned-run evidence with SHA256. Path is relative to the run directory. JSON defaults to its head; logs default to their tail. offset/limit are byte ranges; follow nextOffset to read the complete report.',
    parameters: {run: {type: 'string', required: true}, path: {type: 'string', required: true},offset:{type:'integer'},limit:{type:'integer'}},
    isConcurrencySafe: true,
  }, async (args, {session}) => {
    const runId = findRunId(session,args.run);
    const owned = runId ? runPort(session).readRun(runId) : null;
    const tag = owned?.run.tag ?? args.run;
    if (!ownedTags(session).has(tag)) throw Error('SESSION_ISOLATION_REQUIRED: Run is not owned by this session');
    const runsRoot = path.join(store.workspace, `${EDA_RUNTIME_RELATIVE}/runs`);
    const runDir = confined(runsRoot, tag);
    let relative = args.path;
    let file = confined(runDir, relative, true);
    if (!TEXT_EVIDENCE.test(file))
      throw Error('Text reports only. Use eda_evidence for structured results.');
    if (!fs.existsSync(file) && isSshOrfsRun(owned?.run)) {
      const index = readJson(path.join(runDir,'ssh-artifacts.json'),{})?.files || [];
      const attempt = owned.state?.engineState?.attempt;
      if (!/^attempt-\d+\//.test(relative) && Number.isInteger(attempt)) {
        relative = `attempt-${String(attempt).padStart(2,'0')}/${relative}`;
        file = confined(runDir,relative,true);
      }
      if (!fs.existsSync(file)) {
        const remote = index.find(row=>row.path===relative);
        if (!remote || remote.bytes > 1024*1024)
          return {available:false,remoteBytes:remote?.bytes??null,path:relative,
            next_action:{name:'eda_ssh_evidence',arguments:remote?{run:runId,action:'download',path:relative}:
              {run:runId,action:'list',query:path.basename(relative)}}};
        await sshDelivery(store.workspace,owned.run,{action:'download',path:relative});
      }
    }
    confined(runDir,relative);
    if (!fs.statSync(file).isFile()) throw Error('Select a file');
    return {run:tag,runId,tag,path:path.relative(runDir,file).split(path.sep).join('/'),sha256:digest(file),...reportText(file,args)};
  });

  register({
    name: 'eda_workspace_tree',
    description: 'List entries in this Session project root, excluding credentials, dependencies and runtime caches.',
    parameters: {path: {type: 'string'}},
    isConcurrencySafe: true,
  }, (args,{session}) => {
    const project=session.projectOrThrow();
    return {...project.list({path:typeof args.path==='string'?args.path:''}),root:project.root};
  });

  // ── Durable run status / control ─────────────────────────────────────────

  register({
    name: 'eda_status',
    isConcurrencySafe: true,
    description: 'Read the real status of this Session\'s EDA run(s): durable run lifecycle, heartbeat age, phase/attempt/stage, last error and recent actions. Survives turn end and host restart; a dead run is reported interrupted, never completed.',
    parameters: {run: {type: 'string'}, limit: {type: 'integer'}, decision_snapshot:{type:'boolean',description:'Include the last durable stage receipt'}},
  }, (args, {session}) => {
    const snapshot=run=>args.decision_snapshot&&run?{lastDecisionSnapshot:readJson(path.join(session.runDir(run.runId),'decision-snapshot.json'))}:{};
    if (typeof args.run === 'string' && args.run) {
      const recovered = runPort(session).readRun(args.run);
      return {run: flowState(recovered),...snapshot(recovered)};
    }
    const runs = listRuns(session, {limit: Number.isInteger(args.limit) ? args.limit : 10});
    const active = runPort(session).currentRun();
    return {
      sessionId: session.sessionId,
      current: active ? flowState(active) : null,
      ...snapshot(active),runs,
      stateRoot: path.relative(store.workspace, session.runsDir).replaceAll('\\', '/'),
    };
  });

  register({
    name: 'eda_cancel',
    description: 'Stop the current durable EDA run. Forwards cancellation to the pinned engine worker (container/descendant cleanup) and records the real terminal state. Does not delete messages, run evidence or design artifacts.',
    parameters: {run: {type: 'string'}, reason: {type: 'string'}},
  }, async (args, {session}) => {
    const recovered = typeof args.run === 'string' && args.run ? runPort(session).readRun(args.run) : runPort(session).currentRun();
    if (!recovered) return {cancelled: false, reason: 'No EDA run in this session'};
    if (recovered.terminal && !canResumeRun(recovered)) return {cancelled: false, alreadyTerminal: true, run: summarizeRun(recovered)};
    const summary = await runPort(session).cancelRun(recovered.runId);
    if (summary.status === 'cancelling'||summary.remoteCancellation==='pending') return {cancelled: false, stopping: true, run: summary, instruction: 'Stopping. Check final status with eda_status.'};
    return {cancelled: recovered.run.begin?.flowProfile?.runtime==='ssh'?summary.status==='cancelled':true, run: summary};
  });

  // ── Owned-run evidence (classic run_report/run_summary semantics) ────────

  register({
    name: 'run_report',
    description: 'Read evidence from a run owned by this Session, including superseded attempts. JSON starts at the head, logs at the tail; offset/limit and nextOffset support complete byte pagination with actual SHA256.',
    parameters: {tag: {type: 'string', required: true}, path: {type: 'string', required: true},offset:{type:'integer'},limit:{type:'integer'}},
    isConcurrencySafe: true,
  }, (args, {session}) => {
    const runId=findRunId(session,args.tag);
    const tag=runId?runPort(session).readRun(runId).run.tag:args.tag;
    if (!ownedTags(session).has(tag)) throw Error('Run does not belong to this session');
    try{return {...engineEvidenceRead(store.workspace,tag,args.path,args),runId,tag};}
    catch(error){
      if(error.code!=='ENOENT')throw error;
      const job=engineRunDir(store.workspace,tag),attempt=readJson(path.join(job,'status.json'))?.attempt;
      const sources=diagnosticSources(job,tag,attempt,args.path);
      return {blocked:true,failure_category:'evidence_not_found',sources,next_action:sources[0]?.read??{name:'eda_evidence',arguments:{run:tag}}};
    }
  });

  register({
    name: 'run_summary',
    description: 'Read immutable summary/manifest evidence for a run attached to this Session. If the run never reached a summary (still running, cancelled or interrupted) the result says so instead of inventing an outcome.',
    parameters: {tag: {type: 'string', required: true}},
    isConcurrencySafe: true,
  }, (args, {session}) => {
    const runId=findRunId(session,args.tag);
    const tag=runId?runPort(session).readRun(runId).run.tag:args.tag;
    if (!ownedTags(session).has(tag)) throw Error('Run does not belong to this session');
    const job = engineRunDir(store.workspace, tag);
    const summary = readJson(path.join(job, 'summary.json'), null);
    const manifest = readJson(path.join(job, 'manifest.json'), null);
    const status = readJson(path.join(job, 'desktop-status.json'), null);
    const attempts = fs.existsSync(job)
      ? fs.readdirSync(job).filter(name => /^attempt-\d+$/.test(name)).sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
      : [];
    const verdict = attempts.length ? readJson(path.join(job, attempts.at(-1), 'verdict.json'), null) : null;
    const effectiveSummary = summary ? {...select(summary,['tag','passed','attempts','seconds','benchmark','result_status','error','functional_pass','physical_pass','timing_pass']),
      ...(authoritativePassed(verdict, null) !== null ? {passed: authoritativePassed(verdict, null)} : {}),
      ...(typeof verdict?.result_status === 'string' ? {result_status: verdict.result_status} : {}),
      ...(typeof verdict?.invalid_benchmark === 'boolean' ? {invalid_benchmark: verdict.invalid_benchmark} : {}),
    } : null;
    return {
      tag: args.tag,
      available: !!summary,
      summary:effectiveSummary,
      verdict:select(verdict,['passed','result_status','acceptance_id','functional_pass','physical_pass','timing_pass','verification_policy','failure_categories']),
      manifest:select(manifest,['benchmark','mode','max_attempts','verificationPolicy','image']),
      status:select(status,['state','attempt','stage','phase','passed','result_status']),
      evidence:[summary&&'summary.json',manifest&&'manifest.json',status&&'desktop-status.json',
        verdict&&attempts.at(-1)+'/verdict.json'].filter(Boolean).map(file=>evidenceReference(file,tag)),
      note: summary ? null : 'Missing summary.json. The run may be active, cancelled or interrupted. Completion and acceptance are unverified.',
    };
  });
}
