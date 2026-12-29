import fs from 'node:fs';
import path from 'node:path';
import projectFiles from '../../../shared/project-files.cjs';
import {
  benchmarkDefinition,
  taskAcceptance,
  taskSource,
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
import {runtimeFlow} from '../preflight.mjs';

function frozenEvaluation(task) {
  const hashes = task?.sourceHashes;
  if (!hashes || !task.workFolder) return {};
  const name = projectMetadataName('evaluation-input', file => Object.hasOwn(hashes, file));
  const metadataSha256 = hashes[name];
  if (!metadataSha256) return {name};
  const file = confined(task.workFolder, name, true);
  const metadata = fs.existsSync(file) && digest(file) === metadataSha256 ? readJson(file, null) : null;
  return {name, metadataSha256, metadata};
}

// Only a matching frozen evaluation can supply the default physical scope.
// Verify both the source inventory and the files in the editable work copy.
function applyEvaluationDefaults(task, definition, input) {
  if (definition.acceptance !== PHYSICAL_POLICY || input?.verification_policy !== PHYSICAL_POLICY ||
      input.design?.config !== 'orfs.json' || !input.rtl_sha256 || !input.sdc_sha256) return;
  const matches = ([name, hash]) => {
    if (!Object.hasOwn(task.sourceHashes, name) || task.sourceHashes[name] !== hash) return false;
    const file = confined(task.workFolder, name, true);
    return fs.existsSync(file) && digest(file) === hash;
  };
  if (!matches(['orfs.json', input.config_sha256])) return;
  for (const group of [input.rtl_sha256, input.sdc_sha256, input.macro_sha256 ?? {}]) {
    if (!group || typeof group !== 'object' || Array.isArray(group) || !Object.entries(group).every(matches)) return;
  }
  if (!Object.keys(input.rtl_sha256).length || !Object.keys(input.sdc_sha256).length) return;
  if (definition.benchmark === undefined) {
    const {kind, sha256} = taskSource(task);
    definition.benchmark = {kind, sha256};
  }
  if (definition.benchmark?.kind !== 'local-snapshot') return;
  definition.sdcPolicy ??= 'fixed';
  definition.execution ??= {};
  definition.execution.mode ??= 'physical-only';
}

export async function prepareProposal({
  definition,
  task,
  session,
  workspace,
  userRequest,
  executionTarget,
  launcherPdk,
  signal,
  probeExecutionTarget,
}) {
  if (['ssh', 'local'].includes(definition.execution?.mode))
    throw Error('Pass execution_target at the top level of task_propose. definition.execution.mode accepts physical-only or rtl-and-physical.');
  if (definition.limits?.minimum_memory_mib !== undefined || definition.limits?.timeout !== undefined)
    throw Error('Pass minimum_memory_mib and timeout to eda_begin. definition.limits accepts only max_area.');
  const {flowProfile, toolchain} = projectSelection(task);
  if (flowProfile !== undefined) definition.flowProfile ??= flowProfile;
  const savedSpec = projectFiles.readSpecFile({cwd: task.sourceFolder});
  const projectPdk = definition.pdk ?? (savedSpec.ok ? savedSpec.spec?.pdk : null);
  if (definition.flowProfile === undefined && projectPdk)
    definition.flowProfile = orfsProfileForPdk(projectPdk);
  const target =
    executionTarget === undefined ? draftTarget(session) : await proposalTarget(executionTarget);
  const selectedFlow = await runtimeFlow(
    () => resolveTaskFlow(definition.flowProfile, target, toolchain), signal,
  );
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
  if (definition.acceptance === undefined) definition.acceptance = PHYSICAL_POLICY;
  const {name:metadataName, metadata, metadataSha256} = frozenEvaluation(task);
  if (isBuiltinOrfs(selectedFlow.id)) applyEvaluationDefaults(task, definition, metadata);
  let benchmarkOrigin;
  if (
    definition.benchmark?.kind === 'local-snapshot' &&
    (Object.hasOwn(definition.benchmark, 'source') ||
      Object.hasOwn(definition.benchmark, 'revision'))
  ) {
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
    if (metadata?.verification_policy === PHYSICAL_POLICY &&
        /^[A-Za-z_][\w$]*$/.test(metadata.top ?? '') &&
        (!definition.top || definition.top === metadata.top)) {
      definition.functionalSpec = `Preserve the behavior, parameters and ports of ${metadata.top} in the frozen RTL.`;
    }
  }
  validateDefinition(definition);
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
