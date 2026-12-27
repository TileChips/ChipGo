import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {engineDirectory} from '../../../../../engine/runner/engine-directory.cjs';
import {resolveDesignPaths} from '../../../../../engine/runner/api/projects.mjs';
import {
  orfsCommandArgs,
  orfsProfileForPdk,
  environmentCommand,
  linuxPath,
  runVerifierCommand,
} from '../../../../../engine/runner/api/execution.mjs';
import {taskParameterLocks} from '../../../../../engine/runner/api/planning.mjs';
import {readJson, atomicJsonWrite} from '../state.mjs';
import {runOrfsSshDiagnostic} from '../preflight.mjs';
import {sessionFlow} from './flow-selection.mjs';

export function createAdmissionProbes(store) {
  async function probeWorkload(flow, directory, session, exec, seconds) {
    const workspace = store.workspace;
    const distro = session.provider.distro;
    let result;
    if (flow.runtime === 'ssh') {
      result = await runOrfsSshDiagnostic({
        workspace,
        flow,
        action: 'workload',
        args: [directory, String(seconds)],
        timeoutMs: (2 * seconds + 180) * 1000,
      });
      if (result.code !== 0)
        throw Error(result.stderr || result.error || 'Remote workload probe failed');
    } else {
      const script = await linuxPath(
        path.join(engineDirectory(workspace), 'workload_power.py'),
        distro,
      );
      const input = await linuxPath(directory, distro);
      result = await runVerifierCommand(
        environmentCommand(
          orfsCommandArgs(flow, ['python3', script, input, String(seconds)]),
          distro,
        ),
        {signal: exec.signal, timeoutMs: (2 * seconds + 60) * 1000},
      );
      if (result.returncode !== 0) throw Error(result.stderr || 'Workload probe failed');
    }
    return JSON.parse(result.stdout);
  }

  async function configPreflight(file, session, exec) {
    const distro = session.provider.distro;
    let result;
    try {
      const profile =
        session.task()?.definition?.flowProfile ?? orfsProfileForPdk(readJson(file)?.PDK);
      const flow = sessionFlow(session, profile);
      if (flow.runtime === 'ssh' && !flow.adapters) {
        const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-ssh-config-'));
        try {
          const project = session.projectOrThrow().root;
          const relative = path.relative(project, file);
          const root =
            !path.isAbsolute(relative) && !relative.startsWith('..' + path.sep)
              ? project
              : path.dirname(file);
          const snapshot = resolveDesignPaths(root, file, readJson(file));
          for (const [name, source] of snapshot.files) {
            const target = path.join(stage, name);
            fs.mkdirSync(path.dirname(target), {recursive: true});
            fs.copyFileSync(source, target);
          }
          atomicJsonWrite(path.join(stage, 'config.json'), snapshot.config);
          const measured = await runOrfsSshDiagnostic({
            workspace: store.workspace,
            flow,
            action: 'config',
            args: [stage],
            timeoutMs: 158000,
          });
          exec.signal?.throwIfAborted();
          if (measured.code !== 0)
            throw Error(measured.stderr || measured.error || 'Remote ORFS config check failed');
          result = {stdout: 'EDA_CONFIG_JSON=' + measured.stdout.trim()};
        } finally {
          fs.rmSync(stage, {recursive: true, force: true});
        }
      } else {
        const config = await linuxPath(file, distro);
        const script = await linuxPath(
          path.join(engineDirectory(store.workspace), 'config_probe.py'),
          distro,
        );
        result = await runVerifierCommand(
          environmentCommand(
            orfsCommandArgs(flow, ['python3', script, config, '--memory']),
            distro,
          ),
          {signal: exec.signal, timeoutMs: 155000},
        );
      }
    } catch (error) {
      exec.signal?.throwIfAborted();
      return {
        checked: false,
        memory: {status: 'unverified', reason: 'frontend_measurement_unavailable'},
        error: error.message,
      };
    }
    const line = result.stdout?.split(/\r?\n/).find((x) => x.startsWith('EDA_CONFIG_JSON='));
    const check = line
      ? JSON.parse(line.slice(16))
      : {checked: false, memory: {status: 'unverified'}, error: result.stderr};
    if (
      check.memory?.suggested_changes &&
      Object.hasOwn(taskParameterLocks(session.task()) ?? {}, 'SYNTH_MEMORY_MAX_BITS')
    ) {
      delete check.memory.suggested_changes;
      check.memory.reason = 'locked_parameter';
    }
    return check;
  }

  return {probeWorkload, configPreflight};
}
