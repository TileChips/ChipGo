import {scopeOf} from './scope.mjs';
import {analysisTools, coreFor} from './runtime.mjs';
import {fork} from './adapters/dispatch.mjs';

const catalog = {
  design_summary:
    'Read SDS pointers, costs, stop status and snapshots. Optional section hypothesis/experiment/conclusion/decision/feedback/timeline/reservation/evaluationHistory. Use offset/limit for paging.',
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
  analyze_critical_path: 'Inspect reported critical paths and spatial evidence.',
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
    const core = coreFor(ctx, store, session);
    if (!core) return null;
    const view = await core.sync();
    if (view.deliveryValid === null) return null;
    if (!view.deliveryValid) throw Error('No verified selected delivery');
    return view.delivery;
  };
  store.feedback = async (session, feedback) => {
    await coreFor(ctx, store, session)?.sync(feedback);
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
        if (
          !analysis &&
          (exec.agent?.id !== session.sessionId ||
            exec.agent?.parentAgent ||
            exec.agent?.session?.header?.parentSession)
        )
          throw Error('Root execution required');
        const core = coreFor(ctx, store, session, analysis);
        if (!core) throw Error('A confirmed, admitted design is required');
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          JSON.stringify(input).length > 24000
        )
          throw Error('Invalid tool input');
        const result = await core.execute(
          name,
          input,
          exec,
          (params) => fork(params, probeResources, pluginSha),
          analysis,
        );
        if (name === 'hypothesis_propose' || name === 'experiment_fork') await core.project();
        return result;
      },
    );
  }
}
