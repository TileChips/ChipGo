// Validate replacement eligibility. Durable task-version budgets are enforced by the caller.
export function replacementBudget(state, reason, remaining, lifecycle = null) {
  if (state.current_verdict?.passed) throw Error('The accepted run cannot be replaced');
  if (
    ['cancelled', 'interrupted', 'closed', 'failed'].includes(lifecycle) &&
    !state.failed &&
    state.current_verdict?.passed !== false
  ) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 2400)
      throw Error(
        'Restoring a stopped run requires recovery_reason. Original evidence is retained.',
      );
    return null;
  }
  if (!state.failed && state.current_verdict?.passed !== false)
    throw Error('The current run has not failed. Continue the current stage.');
  if (!state.reviewed?.includes('failure'))
    throw Error('Read the report and call eda_review(failure) before replacing inputs');
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 2400)
    throw Error('Refreezing inputs requires recovery_reason describing the cause and fix');
  return null; // The caller computes remaining attempts from persisted task evidence.
}
export function continuation(state) {
  if (
    state.current_verdict?.passed ||
    state.frontend_feedback?.status === 'physical_only_scope_exhausted' ||
    ['scope_blocked', 'budget_exhausted'].includes(state.recovery?.status) ||
    ['netlist_budget_exhausted', 'netlist_verification_stalled'].includes(
      state.stage_failure?.category,
    )
  )
    return null;
  const key = JSON.stringify([
    state.tag,
    state.attempt,
    state.stage_index,
    state.physical_stage_index,
    state.failed,
    state.functional_pass,
    state.reviewed,
    state.current_verdict?.passed,
  ]);
  const next =
    state.frontend_feedback?.status === 'rtl_revision_required'
      ? 'Inspect frontend_feedback and RTL locations. With existing RTL authorization, preserve frozen requirements, clock and tests. Edit the work copy, rerun functional regression, readmit with eda_restart(design, reason) and complete acceptance.'
      : state.failed || state.current_verdict?.passed === false
        ? 'Read the attempt ledger and evidence with eda_recover and finish eda_review(failure). Use eda_restart(changes, reason) for implementation settings or eda_restart(design, reason) for repaired project inputs.'
        : state.verificationPolicy === 'physical-signoff'
          ? 'Use eda_advance or eda_autopilot to continue the physical signoff'
          : !state.plan
            ? 'Record the stage plan with eda_plan.'
            : !state.functional_pass
              ? 'Call eda_functional.'
              : state.stage_index === 0
                ? 'Call eda_stage(synthesis).'
                : state.stage_index === 1
                  ? 'Call eda_stage(route).'
                  : state.stage_index === 2
                    ? 'Read routing reports, call eda_review(route) and then eda_stage(signoff).'
                    : 'Read signoff reports. Select verify in eda_review(signoff) and call eda_verify. Built-in ORFS fills missing gate VCD power before independent verification. Use eda_power for power alone.';
  return {
    key,
    text:
      'Independent RTL-to-GDSII acceptance is pending. The user authorized the complete flow. Continue this turn without asking for another go-ahead.' +
      next +
      ' Report any unresolved blocker or missing user input explicitly. Never claim success without evidence.',
  };
}
