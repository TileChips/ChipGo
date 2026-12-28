import path from 'node:path';
import {AgentCore, analysisTools, createCore, Database, hash} from '@chipgo/core';
import {matchesExperiment, optimizationPatch} from '../../../../engine/runner/api/planning.mjs';
import {confirmedFlow} from '../../../../engine/runner/api/execution.mjs';
import {costBudget} from '@chipgo/core/policy/cost-budget';
import {attemptBudget} from '@chipgo/core/policy/execution-policy';
import {scopeOf} from './core-scope.mjs';
import {hydratePower} from './core-power.mjs';
import {deliveryReceipt} from './core-delivery.mjs';
import {snapshots, compare, validate, checkpointChoices} from './design-results.mjs';
import {graphFor} from './core-graph.mjs';
import {atomicJsonWrite, readJson} from './state.mjs';
import {engineRunDir, runPaths} from './runs.mjs';
import {readOperations} from './tool-operations.mjs';
import {artifactRoots} from './session-artifacts.mjs';
import {analystAccess, analystDenial} from './collaboration.mjs';
import {fork} from './run-port.mjs';

function bind(session, scope) {
  const dir = path.join(session.taskDir, 'design-state', 'v' + scope.version);
  const ports = {
    confirmedTask() {
      const task = session.task();
      if (hash(scopeOf(session, task)) !== hash(scope)) throw Error('Expired task scope');
      return task;
    },
    budget(task) {
      const roots = artifactRoots(session)
        .filter((r) => r.tag)
        .map((r) => r.root);
      return {
        attempts: attemptBudget(task, session.taskDir, roots),
        cost: costBudget(session.taskDir, task),
      };
    },
    runReceipt(id) {
      const paths = runPaths(session, id);
      return {run: readJson(paths.runFile), state: readJson(paths.stateFile)};
    },
    sshCancelled(tag) {
      const root = engineRunDir(session.workspace, tag);
      return readJson(path.join(root, 'ssh-status.json'))?.state === 'cancel_confirmed';
    },
    currentRunId: () => readJson(session.sessionFile)?.currentRunId,
    snapshots: () => snapshots(session, scope),
    writeMonitor: (data) => atomicJsonWrite(path.join(dir, 'monitor.json'), data),
    hydratePower: (snapshot) => hydratePower(session, snapshot),
    log: (message) => session.log(message),
    operation: (id) => readOperations(session, {operation_id: id}),
    flow: (task) => confirmedFlow(session.taskDir, task),
    compare: (a, b) => compare(session, a, b),
    validate: (snapshot) => {
      validate(session, snapshot);
    },
    graph: (snapshot, options) => graphFor(session, snapshot, options),
    deliveryReceipt: (view) => deliveryReceipt(session, view),
    checkpointChoices: (s, changes, profile) =>
      checkpointChoices(s, changes, validate(session, s), profile),
    matchesExperiment,
    optimizationPatch,
  };
  return new AgentCore(scope, new Database(dir, scope), ports);
}

function isLead(session, exec) {
  return (
    exec.agent?.id === session.sessionId &&
    !exec.agent.parentAgent &&
    !exec.agent.session?.header?.parentSession
  );
}

export function coreFor(store, session, analysis = false) {
  const scope = scopeOf(session);
  if (!scope) return null;
  const key = hash(scope);
  // Opening a DB may replay the journal. Only the lead initializes it.
  if (analysis && !store.cores.has(key)) throw Error('Lead must open design_summary first');
  if (!store.cores.has(key)) store.cores.set(key, bind(session, scope));
  return store.cores.get(key);
}

const catalog = {
  design_summary:
    'Read SDS pointers, costs, stop status and snapshots. For up to five previously evaluated changes from the same design basis, stage and configuration, use {section:"relatedExperiments",snapshot}. Other sections hypothesis/experiment/conclusion/decision/feedback/timeline/reservation/evaluationHistory support offset/limit.',
  design_metrics:
    'Read metrics and exact evidence IDs. Optional snapshot, offset and limit (1 to 30). E-numbers are scoped to hypotheses. For eda_review obtain current ev1 IDs from eda_evidence.',
  graph_query: 'Look up design nodes by kind or object.',
  graph_trace_path: 'Trace connections from object or show critical paths.',
  graph_trace_origin:
    'Trace object to RTL source locations. Optional base for cross-snapshot alignment.',
  layout_region:
    'Query a DBU box [x1,y1,x2,y2] or around an instance ID with margin in DBU. Optional metal layer.',
  layout_heatmap: 'Query per-layer capacity and usage or aggregate hotspots.',
  layout_overlay: 'Overlay critical path pins on native layout and congestion.',
  analyze_critical_path: 'Inspect timing paths and spatial evidence. Each diagnosis reports measured cell/net delay, logic depth, dominant nets, direct RTL locations and a suggested next inspection when full data arcs are available. Respect fixed RTL constraints.',
  analyze_congestion: 'Summarize capacity overflow, peak usage and congested DBU tiles by layer.',
  analyze_clock_tree:
    'Inspect reported clock skew, expanded launch/capture paths and observed sinks. Coverage is limited to the timing report.',
  hypothesis_propose:
    'Record {snapshot,cause,expected:{metric,minGain},changes,guardrails:[{metric,maxRegression}],counterevidence,falsification,evidence:[exact SDS id or E-number from design_metrics with explicit snapshot]}. Metrics setupNs, holdNs, areaUm2, powerW, wirelengthUm, overflow (global route), capViolations, slewViolations, drc (reported stage count). Optional intermediate, target, control (accepted snapshot for all measured gains and guardrails; changes stay relative to snapshot).',
  experiment_fork:
    'Start one supervised physical run from a sealed {snapshot,hypothesis} subject to rerun permission and task budget. Optionally select checkpoint_stage from hypothesis_propose.checkpointChoices to resume earlier than the latest compatible checkpoint. Continue eda_review at each stage.',
  experiment_compare:
    'Compare {base,snapshot} using verified delivery constraints and exploration measurements separately.',
  experiment_finish:
    'Declare confirmed optimization complete with reason after all branches finish.',
  baseline_rollback:
    'Restore a previous independently verified delivery with snapshot and revision.',
  baseline_promote:
    'Select a validated better {snapshot,revision} using baselineRevision. Fixed reference is preserved.',
};
export function installCore({register, ctx, store, probeResources, pluginSha}) {
  store.cores ??= new Map();
  store.analysisTools = analysisTools;
  store.designTools = new Set(Object.keys(catalog));
  store.hasDesignState = (session, task) => !!scopeOf(session, task);
  store.resolveDelivery = async (session) => {
    const core = coreFor(store, session);
    if (!core) return null;
    const view = await core.sync();
    if (view.deliveryValid === null) return null;
    if (!view.deliveryValid) throw Error('No verified selected delivery');
    return view.delivery;
  };
  store.feedback = async (session, feedback) => {
    await coreFor(store, session)?.sync(feedback);
  };
  for (const [name, description] of Object.entries(catalog)) {
    register(
      {
        name,
        description: description + ' Pass fields in input.',
        timeoutMs: 900000,
        parameters: {input: {type: 'json', description: 'JSON object with the requested fields.'}},
      },
      async ({input = {}}, {session, exec, analysis = false}) => {
        if (!analysis && !isLead(session, exec)) throw Error('Root execution required');
        const scope = scopeOf(session);
        if (!scope) throw Error('A confirmed, admitted design is required');
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          JSON.stringify(input).length > 24000
        )
          throw Error('Invalid tool input');
        if (name === 'design_summary') {
          return createCore({
            loadScope: () => scopeOf(session),
            canRead: (current) => {
              if (hash(current) !== hash(scope)) return false;
              if (!analysis) return isLead(session, exec);
              const access = analystAccess(store, exec.agent);
              return access.owner === session && !analystDenial(access, name);
            },
            readSummary: (current) => {
              const core = coreFor(store, session, analysis);
              if (!core || hash(core.scope) !== hash(current)) throw Error('STALE_SCOPE');
              return core.execute(name, input, {analysis});
            },
          }).summary({api: 1, taskId: scope.task, version: scope.version});
        }
        const core = coreFor(store, session, analysis);
        const result = await core.execute(name, input, {
          analysis,
          dispatch: (params) => fork({...params, exec, session, ctx}, probeResources, pluginSha),
        });
        const next = result?.meta?.markerEvidence?.next_action;
        if (next) return {...result, next_action: next};
        if (name === 'hypothesis_propose' || name === 'experiment_fork') await core.project();
        return result;
      },
    );
  }
}
