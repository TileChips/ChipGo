import {installCollaboration} from './collaboration.mjs';
// ChipGO host plugin for the official DSH web profile.
//
// The shell boots the official `dsh web` UI with an isolated DSH_HOME/profile.
// This Cordis plugin binds the ChipGO checkout as a durable DSH workspace
// and ports the classic EDA tool surface into the official host registry:
//
//   * Session context is derived from the official Cordis tool execution
//     (`exec.agent.id` + the Session working-directory service/header), so the
//     multi-session web UI keeps one isolated EDA state directory per Session.
//   * Project/EDA execution reuses desktop/harness modules unchanged (frozen
//     inputs, independent verifier, work copies); the pinned Python engine and
//     its WSL/Docker isolation are untouched.
//   * RTL2GDSII flows run in a detached supervisor child process with
//     disk-persisted status/attempts/heartbeat, so a turn or host restart can
//     reattach and report the real state (never a fabricated completion).
import fs from 'node:fs';
import path from 'node:path';
import {hostFingerprint} from './host-fingerprint.mjs';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {resolveWorkspace, configuredDistro, readClassicPrefs, SessionStore, appendLog, HOST_SCHEMA} from './state.mjs';
import {registerEdaTools} from './tools.mjs';
import {installWorkspaceDeletion} from './workspace-deletion.mjs';
import {installConfirmationGuard} from './confirmation.mjs';
import {startHostApi} from './api-host.mjs';
import {refreshClientState, CLIENT_STATE_RELATIVE} from './read-model.mjs';
import {installProtocolRecovery} from './protocol-recovery.mjs';
import {installScopedFiles} from './scoped-files.mjs';
import {installTaskCost} from './task-cost.mjs';
import {installRunProgress} from './run-progress.mjs';
import {installQuestionAttribution} from './task-evaluation.mjs';
import modeConfig from './agent-modes.cjs';
import {installPresetCompatibility} from './agent-mode-policy.mjs';

export const name = 'eda-studio';
// `userQuestions` backs both the requirement-confirmation dialog and the permission
// dialog for mutating EDA tools. It must be injected explicitly: Cordis does not
// expose undeclared services, and its absence broke `task_propose` with
// "cannot get property userQuestions without inject".
export const inject = ['tools', 'skills', 'workspaceRegistry', 'userQuestions', 'agents', 'sessions', 'sessionPersistence', 'sessionProjections', 'agentPresets', 'connection', 'typert', 'typertGateway', 'permissionPresets', 'llm', 'agentTeams', 'subagents'];

export async function apply(ctx) {
  ctx.effect(() => installPresetCompatibility(ctx.agentPresets), 'chipgo: retired preset compatibility');
  const starterProject = process.env.CHIPGO_STARTER_PROJECT;
  if (starterProject && process.env.DSH_HOME) {
    const pending = path.join(process.env.DSH_HOME, 'pico-example.pending');
    if (fs.existsSync(pending)) {
      try {
        await ctx.workspaceRegistry.create(starterProject);
        fs.renameSync(pending, path.join(process.env.DSH_HOME, 'pico-example.initialized'));
      } catch (error) {
        appendLog(path.join(path.dirname(process.env.DSH_HOME), 'dsh-shell.log'),
          'Could not register the starter project: ' + error.message);
      }
    }
  }
  return applyHost(ctx);
}

// Explicit dependency seam for deterministic host-library tests. The Cordis
// entry above always uses the real resource probe; no environment flag bypasses it.
export function applyHost(ctx,{probeResources,acceptancePreflight,drivingPinProbe,admissionWorkload,probeExecutionTarget}={}) {
  const workspace = resolveWorkspace();
  if (!workspace) {
    // The shell itself refuses to start without a checkout; keep activation
    // successful (no tools) instead of failing the whole profile load.
    return;
  }
  // WSL distro preference comes from the shell settings file when present; the
  // shell's own settings surface stays the single configuration source.
  const prefs = readClassicPrefs();
  const distro = configuredDistro() || (typeof prefs.distro === 'string' && prefs.distro) || 'Ubuntu';
  const store = new SessionStore({workspace, distro});
  store.agentModeOf = agent => agent?.ctx && modeConfig.canonicalPreset(ctx.agentPresets?.composedPreset(agent.ctx));
  installWorkspaceDeletion(ctx, store, process.env.DSH_HOME);
  installCollaboration(ctx, store);
  installConfirmationGuard(ctx, store);
  installProtocolRecovery(ctx, store);
  installScopedFiles(ctx, store);
  installTaskCost(ctx, store);
  installRunProgress(ctx,store);
  installQuestionAttribution(ctx,store);
  const log = line => store.log(line);
  log(`[plugin] activate schema=${HOST_SCHEMA} workspace=${workspace} access=${store.access} distro=${store.distro} node=${process.version}`);

  // The engine checkout supplies tools, not a user design project. Only explicit
  // workspace creation may register it; activation must respect deleted projects.

  const tools = [];
  registerEdaTools({ctx, store, pluginSha: profile => hostFingerprint(undefined, profile), toolsInventory: tools,probeResources,acceptancePreflight,drivingPinProbe,admissionWorkload,probeExecutionTarget});

  // Also expose the raw host binding even when registration above partially
  // fails; this tool is intentionally dependency-free.
  ctx.tools.register(defineTool({
    name: 'eda_host',
    description: 'Read ChipGO host diagnostics: workspace path, plugin state root and pinned engine availability.',
    parameters: {},
    output: {schema: {type: 'json'}, render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}]},
    async execute() {
      return {
        plugin: 'eda-studio', schema: HOST_SCHEMA, workspace,
        runtimeRoot: path.join(workspace, 'desktop/eda/.runtime/dsh'),
        runtimeRootExists: fs.existsSync(path.join(workspace, 'desktop/eda/.runtime/dsh')),
        engine: fs.existsSync(path.join(workspace, 'desktop/eda/engine.py')),
        bridge: fs.existsSync(path.join(workspace, 'desktop/eda/harness_bridge.py')),
        verifier: fs.existsSync(path.join(workspace, 'desktop/eda/verify.py')),
        access: store.access,
        toolCount: tools.length + 1,
      };
    },
  }));
  tools.push('eda_host');
  log(`[plugin] ${tools.length} EDA tools registered: ${tools.slice().sort().join(',')}`);
  const api = startHostApi({ctx, store, toolsInventory:tools, log}).catch(error => { log('[api] startup failed: ' + error.message); return null; });

  // Startup/reattach refresh of the client read-model projection. It is bounded
  // and atomic, and it copies acceptance values from disk evidence only.
  void refreshClientState({workspace, pluginVersion: '0.2.0', log}).catch(() => {});
  const refreshTimer = setInterval(() => { void refreshClientState({workspace, pluginVersion: '0.2.0', log}).catch(() => {}); }, 15000);
  refreshTimer.unref?.();
  log(`[plugin] client projection: ${CLIENT_STATE_RELATIVE}`);

  ctx.effect(() => async () => {
    clearInterval(refreshTimer);
    await Promise.all([...store.cores.values()].map(c=>c.db.close()));
    await (await api)?.close();
    try { store.dispose(); } catch {}
    appendLog(store.logFile, '[plugin] disposed (in-process projections only; detached durable runs keep their own state)');
  });
}
