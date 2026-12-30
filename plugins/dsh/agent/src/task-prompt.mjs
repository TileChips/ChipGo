import path from 'node:path';
import {flowStages, isBuiltinOrfs} from '../../../../engine/runner/api/execution.mjs';
import {readJson} from './state.mjs';

export const identity =
  'You are the engineering assistant in ChipGO, powered by {{model}}. You work with the selected chip design in the ChipGO desktop workbench. Use the tools available in this conversation and cite project or run evidence for engineering claims.';

const routing =
  'Identify the deliverable in the latest request before acting. For an explanation or status question, answer from the relevant evidence and stop. For an RTL or testbench edit, inspect the specification, confirm the requested change, implement it in the work copy and run its functional checks.';
const budgetGuidance =
  'When probing before proposal, use eda_preflight.execution_target for the requested location. Pass execution_target:{mode:"ssh",host:"<alias>"} at the top level of task_propose for SSH. Use definition.execution.mode="physical-only" for frozen RTL. Put only max_area in definition.limits. Reserve timeout and minimum_memory_mib for run admission. The probe and task confirmation bind this task to that environment. Use limits explicitly requested for this implementation. Set execution.max_attempts and execution.autopilot_actions in the task proposal when specified. Convert a specified per-stage time limit to seconds and pass it as timeout when starting the run. Leave unspecified limits to the confirmed task or backend defaults.';
const intake =
  'For built-in ORFS, inspect the design read-only and call project_prepare with intent="backend" before creating the implementation work copy. For native orfs.json use design.config="orfs.json" throughout. Preserve the supplied SDC, macro views, pin groups and die/core areas. Starting from defaults sets the first attempt only. Lock additional parameters only on explicit request. After a failure, tune unlocked settings within budget. Native physical signoff without a workload uses vectorless estimation. For requested workload power or power optimization, supply preflight.workload and set definition.execution.require_power_workload=true. On PROJECT_PREFLIGHT_REQUIRED, submit the ordered RTL, project clock and constraints, and a representative power testbench derived from the specification. Record workload assumptions. Use task_source for a local snapshot, preserve the requested PDK and clock policy, and obtain task confirmation before implementation.';
const frontend =
  'Use the project work copy for RTL, assertions, and testbenches. Check reset, interface timing and expected outputs with scoped simulation or formal checks. Deliver the edited files, observed results, and remaining coverage gaps.';
const comparison =
  'For optimization, use eda_compare on independently accepted runs. Require matched clock and SDC, corner, library and verification scope. For a power claim also require powerComparable with matching workload and capture window. If conditions differ, report the individual results and comparison reason; omit an improvement percentage. State gains and regressions against the objective and limits. If the period changed, report original and accepted periods and frequencies as acceptance at the new constraint.';
const finish =
  'If the user asked for first PASS, complete the finish review, report the accepted result with eda_report and stop. For an optimization request, use eda_compare on comparable accepted runs, report regressions and gains against the objective, and continue only within the agreed limits. A PASS alone establishes acceptance.';

// Read only the bound run. Prompt assembly must not recover runs, issue tools
// or insert free-form text from a project, log or error into a system message.
export function promptRun(session, task) {
  if (!session.currentRunId || !session.runDir) return null;
  const dir = session.runDir(session.currentRunId);
  const run = readJson(path.join(dir, 'run.json'));
  if (
    !run ||
    (run.taskVersion != null && run.taskVersion !== task?.version) ||
    (run.taskId && task?.id && run.taskId !== task.id)
  )
    return null;
  return readJson(path.join(dir, 'state.json'), {});
}

const stageSkills = {
  floorplan: 'floorplan-routability',
  placement: 'floorplan-routability',
  cts: 'cts-hold-repair',
  route: 'routing-congestion',
  extracted_sta: 'timing-closure',
  signoff: 'physical-signoff-debug',
};
const reviewFocus = {
  synthesis: 'Check the elaborated top, mapping and unresolved cells.',
  floorplan: 'Check die and core boundaries, utilization and pin or macro placement.',
  placement: 'Check legality, density and timing observations.',
  cts: 'Check clock insertion, skew and setup/hold observations.',
  route: 'Check routing completion, overflow, DRC and antenna evidence.',
  extracted_sta: 'Check parasitic extraction, constrained paths and reported setup/hold corners.',
};

function stageAdvice(state, scripted, skill) {
  const engine = state.engineState ?? {};
  const verdict = engine.current_verdict ?? state.verdict;
  const lvs = verdict?.lvs_mode === 'skipped_non_native'
    ? 'Report LVS as skipped because the platform has no native LVS deck. Do not claim a match or retry the skipped check. '
    : verdict?.lvs_mode === 'skipped_drc_failed'
      ? 'Fix KLayout DRC first. A clean rerun still requires native LVS. ' : '';
  const failure = engine.stage_failure;
  const stage = flowStages.includes(failure?.stage) ? failure.stage : engine.phase;
  if (state.status === 'running' && state.action)
    return 'For an outstanding operation, record its operation ID and end the waiting turn. Resume from its completion notice; use eda_operation for missing evidence. If the run was interrupted, check eda_status before advancing.';
  if (verdict?.passed === true)
    return (
      'Independent verification records PASS. Check its acceptance ID, scope, conditions and artifacts before delivery. ' +
      lvs +
      finish
    );
  if (state.status === 'closed' && state.closeReason === 'idle-timeout' && state.resumeAvailable)
    return 'The idle executor was released. Inspect eda_status and the saved receipt. Continue the pending review or unused approved action on this run. Do not start a new attempt.';
  if (['cancelled', 'cancelling', 'closed', 'interrupted'].includes(state.status))
    return 'Inspect the recorded run status and last receipt. Respect cancellation and the requested scope before resuming work.';
  if (failure || engine.failed || verdict?.passed === false || state.status === 'failed') {
    if (scripted)
      return 'Inspect the failed adapter receipt, vendor observations and report references. Use only diagnostic and recovery capabilities declared by the frozen profile.';
    const category = String(failure?.category ?? '');
    if (['power_workload_preflight','power_analysis_failed'].includes(category))
      return 'Read the workload failure receipt and simulation logs. Review phase failure, repair the measurement inputs in the task working copy, then call eda_restart with design and reason. A compatible isolated signoff checkpoint can resume at power and verification. '+skill('power-analysis');
    let topic = Object.hasOwn(stageSkills, stage) ? stageSkills[stage] : 'checkpoint-recovery';
    if (/capacitance|slew|fanout|electrical/i.test(category)) topic = 'electrical-closure';
    else if (/hold/i.test(category)) topic = 'cts-hold-repair';
    else if (/timing|setup|slack/i.test(category)) topic = 'timing-closure';
    else if (/congest|overflow/i.test(category)) topic = 'routing-congestion';
    else if (category === 'power_grid_connectivity') topic = 'floorplan-routability';
    else if (/power|workload|vcd/i.test(category)) topic = 'power-analysis';
    else if (/gate_regression|functional/i.test(category)) topic = 'rtl-verification';
    else if (verdict?.antenna_sources?.markers) topic = 'physical-signoff-debug';
    const congestion = topic === 'routing-congestion' && /congest|overflow|global_route_timeout/i.test(category);
    const probe = congestion
      ? 'When testing routing capacity, compare eda_route_probe results from the same CTS checkpoint. '
      : '';
    const parameters = engine.repair_parameters?.parameters?.implementation;
    const layoutRepair = congestion && (!parameters || (parameters.MACRO_PLACEMENTS && parameters.IO_PIN_GROUPS))
      ? 'Compare the hotspot with macro and I/O pin locations. If they explain the local bottleneck, query MACRO_PLACEMENTS or IO_PIN_GROUPS with eda_repair_policy(parameters=[...]). Pass the proposed change as repair_changes to check rollback, then use eda_restart to test one change against the baseline. '
      : '';
    return (
      'Review the failed check using its receipt and run-relative evidence paths. ' +
      lvs +
      skill(topic) +
      (category === 'power_grid_connectivity'
        ? 'Inspect the reported supply nets, macro rails, orientation and channel clearance. Recheck the grid at floorplan. '
        : '') +
      (topic === 'physical-signoff-debug' && verdict?.antenna_sources?.markers
        ? 'Prefer ["*"] for each affected buffer-isolation class on the first retry. Do not copy the sampled pin list. ' : '') +
      (topic === 'electrical-closure' ? 'GRT_CAP_MARGIN_PCT and GRT_SLEW_MARGIN_PCT reserve headroom. Use 25 for a 75% target. ' : '') +
      layoutRepair +
      probe +
      'Inspect eda_repair_policy for measured candidates. After two consecutive failures of the same class, follow strategy_change and switch repair families. If it returns readmission_repair, review the proposed config merge before a checkpoint-only retry. Check design_summary(input={section:"relatedExperiments"}) before repeating a repair. ' +
      (topic === 'timing-closure' ? 'Check analyze_critical_path for the dominant data arcs and graph_trace_origin for source evidence. Keep fixed RTL unchanged. ' : '') +
      'Select a compatible checkpoint for a justified repair, or record residual violations and the capability gap.'
    );
  }
  if (stage === 'signoff') {
    if (scripted || engine.power)
      return 'Review signoff evidence and any recorded power result, then request independent verification when the receipt permits it.';
    return (
      'Review the signoff receipt and choose verify for complete physical acceptance. ' +
      skill('power-analysis') +
      'eda_verify calculates power and runs independent checks. Check VCD annotation and sampling window for gate activity. Label vectorless estimates explicitly. Report the recorded LVS mode, including any skip reason or excluded macro interiors. Choose eda_power separately for a power-only request.'
    );
  }
  if (stage === 'input')
    return scripted
      ? 'Review the frozen adapter inputs and select its first declared stage.'
      : 'Review the frozen input receipt and input-lock.json. For a ready design, use eda_review on input to select synthesis.';
  if (flowStages.includes(stage))
    return (
      'Review the ' +
      stage +
      ' receipt and its measurements. ' +
      (scripted ? 'Use the adapter observations.' : reviewFocus[stage]) +
      (!scripted && ['floorplan','placement','cts'].includes(stage)
        ? ' For competing changes, check eda_repair_policy(repair_changes={}). If exploration is available, check matching_candidates before repeating work. Review the exact checkpoint and exploration plan before eda_route_probe. Use only comparable measurements. Rerun the chosen settings formally and verify independently.' : '') +
      ' Select the next authorized action from the completion snapshot.'
    );
  return 'Read the current decision snapshot with eda_status(decision_snapshot=true). Use its phase, next actions and evidence paths to select the next step.';
}

export function taskGuidance({
  mode = 'standard',
  readOnly,
  limited,
  confirmed,
  task,
  run,
  pendingIntake,
  canLoadSkill,
}) {
  if (readOnly)
    return 'Inspect the selected design and existing evidence to answer the request. Read-only access permits inspection; explain which requested actions need execution permission.';
  if (limited)
    return 'The work budget is exhausted. Use the delivery reserve for existing evidence and ready final acceptance. Report the result and any unmet objective.';
  if (mode === 'chipgo-frontend')
    return (
      frontend +
      (confirmed
        ? ''
        : ' For requested changes, propose the behavior, interfaces and acceptance tests with task_propose and await confirmation.')
    );
  const standard = mode === 'standard' || mode == null;
  const optimize = mode === 'chipgo-closure' || Boolean(task?.definition?.optimization);
  const scripted = !isBuiltinOrfs(task?.definition?.flowProfile);
  const skill = (name) =>
    canLoadSkill ? 'Load the bundled ' + name + ' skill if it is not already in context. ' : '';
  const backendKnown =
    !standard ||
    pendingIntake ||
    task?.workSourceHashes ||
    run ||
    task?.definition?.acceptance ||
    task?.definition?.flowProfile ||
    optimize;
  if (standard && !backendKnown)
    return (
      routing +
      ' For a requested physical implementation or post-route power result, stay in Standard. ' +
      skill('rtl2gds-flow') +
      'Inspect the design, use project_prepare(intent="backend") for built-in ORFS and follow its intake receipt. ' +
      budgetGuidance +
      (confirmed
        ? ' For an already confirmed and admitted implementation, use eda_begin when the user requests execution.'
        : ' Obtain task confirmation before edits or execution.')
    );
  if (!confirmed) {
    return (
      intake +
      ' ' +
      budgetGuidance +
      ' ' +
      skill('rtl2gds-flow') +
      (optimize
        ? 'Establish or locate the baseline in this conversation and agree on the objective and limits.'
        : '')
    );
  }
  const lead = standard
    ? 'For a status or explanation request, answer from the recorded evidence. When continuing the confirmed implementation: '
    : '';
  const next = run
    ? stageAdvice(run, scripted, skill)
    : scripted
      ? 'Consult eda_flow_profiles for the frozen adapter and its supported stages; begin the confirmed implementation when requested.'
      : 'For the confirmed implementation, check the admitted inputs and use eda_begin. Review the input receipt before advancing.';
  const clock =
    task?.definition?.sdcPolicy === 'adaptive'
      ? 'Under adaptive timing, justify any period change with measured timing evidence. Report the original and accepted periods and frequencies; meeting a relaxed period establishes acceptance at that frequency.'
      : 'Keep the confirmed clock and SDC fixed.';
  return (
    lead +
    next +
    (run ? '' : ' ' + budgetGuidance) +
    ' In eda_review, copy the run-relative stageReceipt.evidence.path from eda_evidence exactly. Use a fresh idempotency key after correcting arguments. Keep ssh-live.log for monitoring. A model review selecting a stage or independent verify submits that action. Report a background start only when stageExecution confirms it is running. wait_agent only waits for agents. An idle executor needs the pending review or approved action, never an invented operation ID. Preserve project inputs and mark missing evidence as unreported. ' +
    clock +
    (optimize ? ' ' + comparison : '')
  );
}
