import harnessPackage from '@deepseek-ai/dsh/package.json' with {type: 'json'};
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  taskAcceptance,
  prepareSdc,
  SDC_OPTIONS_DESCRIPTION,
} from '../../../../../engine/runner/api/tasks.mjs';
import {confined, prepareDesign} from '../../../../../engine/runner/api/projects.mjs';
import {
  PHYSICAL_POLICY,
  FINAL_POLICY,
  PROGRESS_POLICY,
} from '@chipgo/core/policy/verification-policy';
import {runVerifierCommand} from '../../../../../engine/runner/api/execution.mjs';
import {DEFAULT_PDK, PDK_PLATFORMS} from '../../../../../engine/runner/platforms.mjs';
import {readJson, atomicJsonWrite} from '../state.mjs';
import {DEFAULT_STAGE_TIMEOUT_SECONDS} from '@chipgo/core/policy/execution-policy';
import {confirmPhysicalRerun} from '../adapters/questions.mjs';
import {taskOf, sessionFlow} from './support.mjs';
import {createAdmissionProbes} from '../services/admission-probes.mjs';
import {createRunAdmission} from '../services/run-admission.mjs';

export function registerAdmission({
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
}) {
  register(
    {
      name: 'eda_acceptance_preflight',
      timeoutMs: 24 * 3600 * 1000,
      description:
        'Historical verification diagnostic for frozen contracts. New physical runs return not-performed. eda_begin starts directly and does not run this diagnostic.',
      parameters: {design: {type: 'json', required: true}, functional_timeout: {type: 'integer'}},
    },
    async (args, {exec, session}) => {
      if (!taskAcceptance(session.task()).functionalRequired)
        return {ready: false, status: 'not-performed', next_actions: ['eda_begin']};
      taskOf(session);
      if (
        args.functional_timeout !== undefined &&
        (!Number.isInteger(args.functional_timeout) ||
          args.functional_timeout < 300 ||
          args.functional_timeout > 14400)
      )
        throw Error('functional_timeout must be 300–14400 seconds');
      const directory = path.join(session.dir, 'admissions', crypto.randomUUID());
      const admitted = prepareDesign(
        {
          ...session.spec(),
          traceDir: directory,
          targetPdk: session.task()?.definition?.pdk,
          reference: session.task()?.acceptance,
        },
        args.design,
      );
      const result = await acceptancePreflight({
        session,
        admitted,
        directory,
        signal: exec.signal,
        runCommand: runVerifierCommand,
        timeout: args.functional_timeout,
      });
      atomicJsonWrite(path.join(session.taskDir, 'acceptance-preflight.json'), result);
      return result;
    },
  );

  register(
    {
      name: 'eda_sdc_prepare',
      description:
        'Generate portable single-clock PNR/signoff SDC for the confirmed technology in the task work copy. Registered flows use the declared defaultDriver or an assumed input transition. Supply a project SDC for other drivers. Supply constraints.clock and specification-derived ns/fF values: period, input_max/min, output_max/min, setup_uncertainty, hold_uncertainty, clock_transition, load_ff, driving_cell/pin. Missing I/O values are recorded as assumptions. Reset is constrained. Prefer this to handwritten collection commands. eda_begin with direct design.sources can also generate a default SDC.',
      parameters: {
        constraints: {type: 'json', required: true, description: SDC_OPTIONS_DESCRIPTION},
        directory: {type: 'string'},
        expected_sha256: {type: 'json'},
      },
    },
    async (args, {session, exec}) => {
      taskOf(session);
      const fixed = readJson(path.join(session.dir, 'evaluation-sdc.json'));
      const c = fixed?.parameters ?? args.constraints ?? {};
      const definition = session.task().definition;
      const flow = sessionFlow(session);
      const technology = flow.adapters
        ? flow.technology
        : PDK_PLATFORMS[flow.technology.pdk ?? DEFAULT_PDK];
      const [cell, pin] = technology.defaultDriver ?? [];
      let binding,
        constraints = c;
      if (flow.adapters) {
        if (
          (c.driving_cell !== undefined && c.driving_cell !== cell) ||
          (c.driving_pin !== undefined && c.driving_pin !== pin)
        )
          throw Error(
            'Driver differs from the registered technology. Supply a project SDC for a custom driver.',
          );
        binding = cell
          ? {source: 'registered-technology', cell, pin}
          : {source: 'assumed-input-transition'};
      } else {
        binding = await drivingPinProbe({
          workspace: store.workspace,
          distro: session.provider.distro,
          cell: c.driving_cell || cell,
          pin: c.driving_pin || pin,
          signal: exec.signal,
          profile: definition.flowProfile,
          flow,
        });
        if (!binding.valid)
          return {
            started: false,
            blocked: true,
            failure_category: 'driving_pin_invalid',
            binding,
            next_actions: ['eda_sdc_prepare with an actual output pin'],
          };
        constraints = {...c, driving_cell: binding.cell, driving_pin: binding.pin};
      }
      const result = prepareSdc(
        session.projectOrThrow(),
        definition,
        {...args, constraints},
        technology,
      );
      if (fixed) {
        const relative = result.config.PNR_SDC_FILE.slice(5);
        const project = session.projectOrThrow();
        project.read({path: relative});
        result.files = [project.write({path: relative, text: fixed.text})];
        result.evaluationSdc = {sha256: fixed.sha256, parameters: fixed.parameters};
      }
      return {...result, binding};
    },
  );

  register(
    {
      name: 'eda_config_check',
      timeoutMs: 170000,
      description:
        'Validate project JSON inputs for the selected technology. Registered profiles check input admission only. For built-in ORFS, inspect the configuration and memory mapping. Use project-relative RTL and SDC paths, e.g. src/top.v or dir::src/top.v. Set SYNTH_HDL_FRONTEND to slang to elaborate the original SystemVerilog using the pinned ORFS frontend. For instantiated macros, list the project-relative LEF, Liberty, GDS and reference netlist files in ADDITIONAL_LEFS, ADDITIONAL_LIBS, ADDITIONAL_GDS and ADDITIONAL_CDL. Provide the same SDC for implementation and signoff, or omit both to generate the portable template. Real PDK loading, evaluated constraints and signoff still follow.',
      parameters: {config: {type: 'string', required: true}},
    },
    async (args, {session, exec}) => {
      taskOf(session);
      const project = session.projectOrThrow();
      const configFile = confined(project.root, args.config);
      if (path.extname(configFile).toLowerCase() !== '.json')
        throw Error('eda_config_check requires a project JSON file');
      const flow = sessionFlow(session);
      if (flow.adapters) {
        const traceDir = fs.mkdtempSync(path.join(session.dir, 'adapter-check-'));
        try {
          const admitted = prepareDesign(
            {
              ...session.spec(),
              traceDir,
              technology: flow.technology,
              verificationPolicy: PHYSICAL_POLICY,
            },
            {config: args.config},
          );
          return {
            checked: true,
            scope: 'input-admission',
            flowProfile: flow.id,
            technology: flow.technology.pdk,
            design: admitted.name,
            memory: {status: 'unverified', reason: 'requires_adapter_execution'},
          };
        } finally {
          fs.rmSync(traceDir, {recursive: true, force: true});
        }
      }
      return configPreflight(configFile, session, exec);
    },
  );

  const {configPreflight, probeWorkload} = createAdmissionProbes(store);
  const beginRun = createRunAdmission({
    store,
    pluginSha,
    probeResources,
    configPreflight,
    log,
    autopilot,
    probeWorkload: admissionWorkload ?? probeWorkload,
    confirmRerun: (exec, session, task, detail) =>
      confirmPhysicalRerun(ctx, exec, session, task, detail),
    harnessVersion: harnessPackage.version,
  });

  register(
    {
      name: 'eda_begin',
      timeoutMs: 24 * 3600 * 1000,
      description:
        'Start a confirmed RTL-to-GDSII run from config or sources/top/clock/period. The snapshot takes configuration references and declared workload or verification inputs. Inspect the design and select any other required files with design.data_files, a map from snapshot-relative destination to project-relative source. Include only dependencies needed to execute the agreed flow, such as a memory image or simulation model. Keep historical verification artifacts in the project unless the actual run consumes them. For functional acceptance supply a self-checking testbench or use the frozen reference. Provide expected_config to assert effective ORFS values. Review the frozen inputs before selecting the first stage.',
      parameters: {
        reuse_from: {
          type: 'string',
          description:
            'Owned prior script run for compatible stage handoffs after confirming a new profile. Incompatible inputs restart from synthesis.',
        },
        design: {type: 'json', required: true},
        verification_policy: {
          type: 'string',
          enum: [PHYSICAL_POLICY, FINAL_POLICY, PROGRESS_POLICY, 'adaptive-pre-pnr', 'pre-pnr'],
          description:
            'New runs use physical-signoff. Historical recovery retains its frozen policy',
        },
        autonomous: {
          type: 'boolean',
          description:
            'Legacy compatibility flag. New supervised runs return after creation and require model decisions for each stage.',
        },
        expected_config: {
          type: 'json',
          description:
            'Optional scalar assertions against the selected implementation config. Omit to use the actual config/backend defaults directly.',
        },
        recovery_reason: {type: 'string'},
        rerun_reason: {
          type: 'string',
          description:
            'Explicit reason for a new same-contract run after acceptance; preserves the previous accepted run and all evidence.',
        },
        project_path: {type: 'string'},
        timeout: {
          type: 'integer',
          description: `Use the user's per-stage time limit in seconds, 30–86400. Omit to use the saved limit or the application default of ${DEFAULT_STAGE_TIMEOUT_SECONDS} seconds.`,
        },
        functional_timeout: {
          type: 'integer',
          description:
            'Optional functional subprocess budget in seconds (300–14400); never shortens the frozen contract budget.',
        },
        minimum_memory_mib: {
          type: 'integer',
          description: 'Admission budget; defaults to 16384 MiB.',
        },
        resource_override: {type: 'boolean'},
        resource_override_reason: {type: 'string'},
      },
    },
    beginRun,
  );

  return beginRun;
}
