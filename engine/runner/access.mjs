import {toolPolicies} from './tool-policies.mjs';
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
  const rule = toolPolicies[name]?.write;
  return typeof rule === 'function' ? rule(args) : rule === true;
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
