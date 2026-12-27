import fs from 'node:fs';
import path from 'node:path';
import {projectMetadataName, confined} from '../../../../../engine/runner/api/projects.mjs';
import {
  confirmedFlow,
  resolveFlow,
  executionTarget,
  readExecutionTarget,
  sshHostAlias,
} from '../../../../../engine/runner/api/execution.mjs';
import {readJson} from '../state.mjs';
import {runCommand} from '../preflight.mjs';

export const draftTarget = (session) =>
  readJson(path.join(session.dir, 'requested-execution-target.json'), undefined)?.target;
export function projectSelection(task) {
  if (!task?.workFolder) return {};
  const exists = (name) => fs.existsSync(path.join(task.workFolder, name));
  const file = projectMetadataName('flow', exists);
  if (!exists(file)) return {};
  const selection = readJson(confined(task.workFolder, file), null);
  if (typeof selection?.flowProfile !== 'string')
    throw Error(file + ' requires a registered flowProfile ID');
  return selection;
}
export function sessionFlow(session, profile) {
  const task = session.task();
  if (task?.definition?.flowProfile) return confirmedFlow(session.taskDir, task);
  const selection = projectSelection(task);
  return resolveFlow(
    profile ?? selection.flowProfile,
    null,
    draftTarget(session),
    selection.toolchain,
  );
}
export async function proposalTarget(request) {
  if (!request || typeof request !== 'object')
    throw Error('Expected execution target {mode,host?,root?}');
  if (request.mode === 'local') return executionTarget({mode: 'local'});
  if (request.mode !== 'ssh') throw Error('Select local or ssh');
  const saved = readExecutionTarget();
  const host = sshHostAlias(request.host ?? saved.host);
  const root = request.root ?? (host === saved.host ? saved.root : '');
  if (root) return executionTarget({mode: 'ssh', host, root});
  const result = await runCommand(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ConnectTimeout=6',
      host,
      'printenv',
      'HOME',
    ],
    {timeoutMs: 15000},
  );
  if (result.code !== 0 || !result.stdout.trim())
    throw Error(result.stderr || 'Unable to resolve SSH home directory');
  return executionTarget({mode: 'ssh', host, root: result.stdout.trim() + '/chipgo'});
}
