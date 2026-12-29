import path from 'node:path';
import {engineDirectory} from '../../../../engine/runner/engine-directory.cjs';
import {
  isBuiltinOrfs,
  orfsCommandArgs,
  environmentCommand,
  linuxPath,
  runVerifierCommand,
} from '../../../../engine/runner/api/execution.mjs';
import {acceptancePreflight as runAcceptancePreflight} from './acceptance-preflight.mjs';
import {installCore} from './core-binding.mjs';
import {collectPreflight, runOrfsSshDiagnostic} from './preflight.mjs';
import {runtimeProbe} from './runtime-probe.mjs';
import {createToolRegistration} from './tool-registration.mjs';

import {registerReports} from './tools/reports.mjs';
import {registerInspection} from './tools/inspection.mjs';
import {registerProjects} from './tools/projects.mjs';
import {registerTasks} from './tools/tasks.mjs';
import {registerControl} from './tools/control.mjs';
import {registerAdmission} from './tools/admission.mjs';
import {registerStages} from './tools/stages.mjs';
import {registerOptimization} from './tools/optimization.mjs';
import {registerVerification} from './tools/verification.mjs';
export {MAX_TEXT} from './tools/support.mjs';

async function inspectDrivingPin({workspace, distro, cell, pin, signal, profile, flow}) {
  if (flow?.runtime === 'ssh' && !flow.adapters) {
    const result = await runOrfsSshDiagnostic({workspace, flow, action: 'pin', args: [cell, pin]});
    signal?.throwIfAborted();
    if (result.code !== 0)
      throw Error(result.stderr || result.error || 'Remote PDK binding inspection failed');
    return JSON.parse(result.stdout);
  }
  const script = await linuxPath(
    path.join(engineDirectory(workspace), 'library_bindings.py'),
    distro,
  );
  const probe = await runVerifierCommand(
    environmentCommand(orfsCommandArgs(flow ?? profile, ['python3', script, cell, pin]), distro),
    {signal, timeoutMs: 30000},
  );
  if (probe.returncode !== 0) throw Error('PDK binding inspection failed: ' + probe.stderr);
  return JSON.parse(probe.stdout.trim());
}

/** Register every ChipGO tool on the host tool registry. */
export function registerEdaTools({
  ctx,
  store,
  pluginSha,
  toolsInventory = [],
  admissionWorkload,
  probeExecutionTarget = collectPreflight,
  probeResources = runtimeProbe,
  acceptancePreflight = runAcceptancePreflight,
  drivingPinProbe = inspectDrivingPin,
}) {
  const intakeIntent = (exec, args = {}) => {
    const definition = args.definition;
    if (!isBuiltinOrfs(definition?.flowProfile)) return 'adapter';
    const mode = store.agentModeOf?.(exec.agent) ?? 'standard';
    if (mode === 'chipgo-backend' || mode === 'chipgo-closure') return 'backend';
    if (mode !== 'standard') return null;
    const acceptance = definition?.acceptance?.policy ?? definition?.acceptance;
    if (
      ['physical-signoff', 'functional-and-physical'].includes(acceptance) ||
      ['physical-only', 'rtl-and-physical'].includes(definition?.execution?.mode)
    )
      return 'backend';
    return args.intent ?? null;
  };
  const intentParameter = {
    type: 'string',
    enum: ['backend', 'general'],
    description:
      'In Standard, classify the requested deliverable. Choose backend for physical implementation',
  };
  const log = (line) => store.log(line);

  const register = createToolRegistration({ctx, store, toolsInventory, log});
  installCore({register, ctx, store, probeResources, pluginSha});

  const {autopilot, reportAttempt} = registerReports({store, register});
  registerInspection({store, toolsInventory, probeResources, register});
  registerProjects({store, intakeIntent, intentParameter, log, register});
  registerTasks({ctx, store, probeExecutionTarget, intakeIntent, intentParameter, log, register});
  registerControl({ctx, store, register, autopilot});
  const beginRun = registerAdmission({
    ctx,
    store,
    pluginSha,
    admissionWorkload,
    probeResources,
    acceptancePreflight,
    drivingPinProbe,
    log,
    register,
    autopilot,
  });
  registerStages({reportAttempt, store, probeResources, register});
  registerOptimization({ctx, store, probeResources, register, beginRun, autopilot});
  return registerVerification({ctx, store, probeResources, log, register});
}
