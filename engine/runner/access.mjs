const writes = new Set([
  'project_prepare',
  'task_propose',
  'task_revise',
  'task_correct_admission',
  'task_note',
  'project_write',
  'project_edit',
  'project_run',
  'eda_environment',
  'eda_begin',
  'eda_acceptance_preflight',
  'eda_sdc_prepare',
  'eda_repair_policy',
  'eda_config_check',
  'eda_reference_prepare',
  'eda_reference_register',
  'eda_advance',
  'eda_autopilot',
  'eda_report',
  'eda_export_lef',
  'eda_configure',
  'eda_register_external',
  'eda_plan',
  'eda_functional',
  'eda_stage',
  'eda_review',
  'eda_restart',
  'eda_apply_optimization',
  'experiment_fork',
  'hypothesis_propose',
  'baseline_promote',
  'baseline_rollback',
  'experiment_finish',
  'eda_route_probe',
  'eda_verify',
  'eda_reverify',
  'eda_power',
]);
// `workspace` is the legacy unrestricted EDA-tool preset; preserve its behavior.
export const levels = [
  'read-only',
  'confirm',
  'workspace',
  'workspace-write',
  'full-access',
  'auto-review',
];
export function accessLevel(value = 'workspace') {
  if (!levels.includes(value)) throw Error('Invalid access level');
  return value;
}
export function requiresWriteAccess(name, args) {
  if (name === 'eda_recover') return args?.resume === true;
  if (name === 'eda_repair_policy') return Boolean(args?.changes);
  return writes.has(name);
}
export async function authorize(level, name, args, ask, exec, review, text = (english) => english) {
  accessLevel(level);
  if (!requiresWriteAccess(name, args)) return;
  let reason = '';
  if (level === 'auto-review') {
    exec.signal?.throwIfAborted();
    try {
      const decision = await review?.(name, args, exec.signal);
      if (decision?.allow === true) return;
      reason = decision?.reason || 'Automatic review did not grant permission';
    } catch (error) {
      exec.signal?.throwIfAborted();
      reason = 'Automatic review incomplete. Confirm this action manually.';
    }
  }
  if (level === 'read-only')
    throw Error(
      'Read-only access blocks edits, commands and EDA execution. Ask the user to change access below the composer.',
    );
  if (
    level === 'confirm' ||
    level === 'auto-review' ||
    (level === 'workspace-write' &&
      (name === 'project_run' || name.startsWith('eda_') || name === 'experiment_fork'))
  ) {
    const detail = (reason ? reason + '\n\n' : '') + JSON.stringify(args, null, 2);
    const answer = await ask({
      questions: [
        {
          id: 'permission',
          header: reason
            ? text('Manual review required', '需要人工审核')
            : text('Authorize operation', '授权操作'),
          question: text('Allow this ' + name + ' operation?', '允许本次 ' + name + ' 操作吗？'),
          detail:
            detail.length > 16000
              ? detail.slice(0, 16000) + '\n(See trajectory for remaining arguments)'
              : detail,
          options: [{label: text('Allow once', '允许本次')}, {label: text('Deny', '拒绝')}],
        },
      ],
      agent: exec.agent,
      signal: exec.signal,
    });
    if (
      !answer.answers[0]?.selected?.includes(text('Allow once', '允许本次')) ||
      answer.answers[0]?.custom
    )
      throw Error('User did not authorize this action');
  }
}
