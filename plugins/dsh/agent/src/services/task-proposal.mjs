import fs from 'node:fs';
import path from 'node:path';
import projectFiles from '../../../shared/project-files.cjs';
import {
  benchmarkDefinition,
  taskAcceptance,
  validateDefinition,
  publicTask,
  confirmRequirements,
} from '../../../../../engine/runner/api/tasks.mjs';
import {projectMetadataName, confined, digest} from '../../../../../engine/runner/api/projects.mjs';
import {PHYSICAL_POLICY} from '@chipgo/core/policy/verification-policy';
import {
  resolveTaskFlow,
  isBuiltinOrfs,
  orfsProfileForPdk,
} from '../../../../../engine/runner/api/execution.mjs';
import {platformId} from '../../../../../engine/runner/platforms.mjs';
import {readJson} from '../state.mjs';
import {proposalExecution} from '@chipgo/core/policy/execution-policy';
import {draftTarget, projectSelection, proposalTarget} from './flow-selection.mjs';

export async function prepareProposal({
  definition,
  task,
  session,
  workspace,
  userRequest,
  executionTarget,
  launcherPdk,
  probeExecutionTarget,
}) {
  const {flowProfile, toolchain} = projectSelection(task);
  if (flowProfile !== undefined) definition.flowProfile ??= flowProfile;
  const savedSpec = projectFiles.readSpecFile({cwd: task.sourceFolder});
  const projectPdk = definition.pdk ?? (savedSpec.ok ? savedSpec.spec?.pdk : null);
  if (definition.flowProfile === undefined && projectPdk)
    definition.flowProfile = orfsProfileForPdk(projectPdk);
  const target =
    executionTarget === undefined ? draftTarget(session) : await proposalTarget(executionTarget);
  const selectedFlow = resolveTaskFlow(definition.flowProfile, target, toolchain);
  if (target || toolchain !== undefined) {
    if (!isBuiltinOrfs(selectedFlow.id))
      throw Error('Custom adapters use their registered execution target');
    const report = await probeExecutionTarget({
      workspace: workspace,
      distro: session.provider.distro,
      deep: true,
      inspectRuntime: true,
      flow: selectedFlow,
    });
    if (!report.passed)
      return {
        blocked: true,
        confirmed: false,
        failure_category: 'environment_preflight',
        target,
        report,
      };
    definition.flowProfile = selectedFlow.id;
  }
  if (isBuiltinOrfs(selectedFlow.id) && definition.pdk !== undefined)
    definition.pdk = platformId(definition.pdk);
  if (definition.flowProfile) definition.pdk ??= selectedFlow.technology.pdk;
  if (
    definition.acceptance &&
    typeof definition.acceptance === 'object' &&
    Object.keys(definition.acceptance).length === 1 &&
    Object.hasOwn(definition.acceptance, 'policy')
  )
    definition.acceptance = definition.acceptance.policy;
  let benchmarkOrigin;
  if (
    definition.benchmark?.kind === 'local-snapshot' &&
    (Object.hasOwn(definition.benchmark, 'source') ||
      Object.hasOwn(definition.benchmark, 'revision'))
  ) {
    const metadataName = projectMetadataName('evaluation-input', (file) =>
      Object.hasOwn(task.sourceHashes, file),
    );
    const metadataFile = path.join(task.workFolder, metadataName);
    const metadataSha256 = task.sourceHashes[metadataName];
    const metadata =
      metadataSha256 &&
      fs.existsSync(metadataFile) &&
      digest(confined(task.workFolder, metadataName)) === metadataSha256
        ? readJson(metadataFile, null)
        : null;
    const {source, revision, ...snapshot} = definition.benchmark;
    if (
      !metadata ||
      (source !== undefined && source !== metadata.source) ||
      (revision !== undefined && revision !== metadata.revision)
    )
      throw Error(
        'BENCHMARK_ORIGIN_MISMATCH: project origin must match the frozen ' + metadataName,
      );
    benchmarkOrigin = {source: metadata.source, revision: metadata.revision, metadataSha256};
    definition.benchmark = snapshot;
  }
  definition.execution = proposalExecution(task, definition, userRequest);
  if (definition.functionalSpec === undefined && savedSpec.ok && savedSpec.spec?.functionalSpec)
    definition.functionalSpec = savedSpec.spec.functionalSpec;
  if (
    definition.functionalSpec === undefined &&
    definition.execution.mode === 'physical-only' &&
    definition.acceptance === PHYSICAL_POLICY &&
    definition.benchmark?.kind === 'local-snapshot'
  ) {
    const name = projectMetadataName('evaluation-input', (file) =>
      Object.hasOwn(task.sourceHashes, file),
    );
    const file = confined(task.workFolder, name, true);
    if (
      task.sourceHashes[name] &&
      fs.existsSync(file) &&
      digest(file) === task.sourceHashes[name]
    ) {
      const input = readJson(file, {});
      if (
        input.verification_policy === PHYSICAL_POLICY &&
        /^[A-Za-z_][\w$]*$/.test(input.top ?? '') &&
        (!definition.top || definition.top === input.top)
      ) {
        definition.functionalSpec = `Preserve the behavior, parameters and ports of ${input.top} in the frozen RTL.`;
      }
    }
  }
  validateDefinition(definition);
  definition.acceptance ??= PHYSICAL_POLICY;
  if (definition.benchmark !== undefined)
    definition.benchmark = benchmarkDefinition(definition.benchmark, task.sourceHashes);
  const contract = taskAcceptance({definition});
  const selected = launcherPdk
    ? platformId(launcherPdk)
    : savedSpec.ok && savedSpec.spec?.pdk
      ? isBuiltinOrfs(selectedFlow.id)
        ? platformId(savedSpec.spec.pdk)
        : savedSpec.spec.pdk
      : null;
  if (selected && definition.pdk && definition.pdk !== selected)
    throw Error('Task PDK differs from the saved specification');
  if (selected || definition.pdk)
    definition.pdk =
      selected || (definition.flowProfile ? definition.pdk : platformId(definition.pdk));
  return {definition, contract, benchmarkOrigin, target, selectedFlow, toolchain};
}

// Recheck the selected profile after the user answers, before freezing the task.
export function confirmProposal(proposal, session, callId) {
  const {definition, target, selectedFlow, toolchain, benchmarkOrigin} = proposal;
  if (resolveTaskFlow(definition.flowProfile, target, toolchain).digest !== selectedFlow.digest)
    throw Error('Flow changed while confirmation was pending');
  if (definition.acceptance === PHYSICAL_POLICY || selectedFlow.runtime === 'ssh')
    definition.flowProfile ??= selectedFlow.id;
  const confirmed = confirmRequirements(
    session.taskDir,
    definition,
    {sessionId: session.sessionId, callId: callId},
    selectedFlow,
  );
  return {
    confirmed: true,
    task: publicTask(session.taskDir),
    version: confirmed.version,
    ...(benchmarkOrigin ? {benchmarkOrigin} : {}),
  };
}
