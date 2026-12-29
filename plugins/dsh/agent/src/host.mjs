import {EDA_RUNTIME_RELATIVE} from '../../../../engine/runner/runtime-paths.cjs';
import {engineDirectory} from '../../../../engine/runner/engine-directory.cjs';
import {installCollaboration} from './collaboration.mjs';
// ChipGO host plugin for the official DSH web profile.
//
// The desktop starts DSH with an isolated profile. Each conversation keeps a
// separate EDA state directory and work copy, identified by the agent and its
// working directory. The local toolchain runs in pinned Docker containers.
//
// A detached supervisor records the flow state, attempts and heartbeat on disk
// so a new turn or restarted host can reattach to the same run.
import fs from 'node:fs';
import path from 'node:path';
import {hostFingerprint} from './host-fingerprint.mjs';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {resolveWorkspace, configuredDistro, readClassicPrefs, SessionStore, appendLog, HOST_SCHEMA, PLUGIN_ID} from './state.mjs';
import {registerEdaTools} from './tools.mjs';
import {installWorkspaceDeletion} from './workspace-deletion.mjs';
import {installConfirmationGuard} from './confirmation.mjs';
import {getHost} from './host-services.cjs';
import {refreshClientState, stopClientRefresh, CLIENT_STATE_RELATIVE} from './read-model.mjs';
import {installProtocolRecovery} from './protocol-recovery.mjs';
import {installScopedFiles} from './scoped-files.mjs';
import {installTaskCost} from './task-cost.mjs';
import {installRunProgress} from './run-progress.mjs';
import {installQuestionAttribution} from './task-evaluation.mjs';
import modeConfig from './agent-modes.cjs';
import {installPresetCompatibility} from './agent-mode-policy.mjs';

export const name = PLUGIN_ID;
// `userQuestions` backs both the requirement-confirmation dialog and the permission
// dialog for mutating EDA tools. It must be injected explicitly: Cordis does not
// expose undeclared services, and its absence broke `task_propose` with
// "cannot get property userQuestions without inject".
export const inject = ['tools', 'skills', 'workspaceRegistry', 'userQuestions', 'agents', 'sessions', 'sessionPersistence', 'agentPresets', 'connection', 'typert', 'typertGateway', 'permissionPresets', 'llm', 'agentTeams', 'subagents'];

export async function apply(ctx) {
  if (getHost().kind !== 'desktop') return applyHost(ctx, {community:true});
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
export function applyHost(ctx,{community=false,probeResources,acceptancePreflight,drivingPinProbe,admissionWorkload,probeExecutionTarget}={}) {
  const workspace = resolveWorkspace();
  if (!workspace) {
    if (community)
      throw Error('Set EDA_WORKSPACE to an absolute ChipGO engine workspace before starting DSH');
    // The shell itself refuses to start without a checkout; keep activation
    // successful (no tools) instead of failing the whole profile load.
    return;
  }
  // Keep the saved distro field for existing provider records. The desktop
  // configures the local Docker controller independently of that label.
  const prefs = readClassicPrefs();
  const distro = configuredDistro() || (typeof prefs.distro === 'string' && prefs.distro) || 'Ubuntu';
  const store = new SessionStore({workspace, distro});
  store.agentModeOf = agent => agent?.ctx && modeConfig.canonicalPreset(ctx.agentPresets?.composedPreset(agent.ctx));
  // Only the isolated Desktop profile owns global DSH policy. Community tools
  // enforce confirmation and access checks inside their own execute handlers.
  if (!community) {
    installWorkspaceDeletion(ctx, store, process.env.DSH_HOME);
    installCollaboration(ctx, store);
    installConfirmationGuard(ctx, store);
    installProtocolRecovery(ctx, store);
    installScopedFiles(ctx, store);
    installTaskCost(ctx, store);
    installQuestionAttribution(ctx,store);
  }
  const log = line => store.log(line);
  log(`[plugin] activate schema=${HOST_SCHEMA} workspace=${workspace} access=${store.access} distro=${store.distro} node=${process.version}`);

  // The engine checkout supplies tools, not a user design project. Only explicit
  // workspace creation may register it; activation must respect deleted projects.

  const tools = [];
  const reattach = registerEdaTools({ctx, store, pluginSha: profile => hostFingerprint(undefined, profile), toolsInventory: tools,probeResources,acceptancePreflight,drivingPinProbe,admissionWorkload,probeExecutionTarget});

  if (!community) installRunProgress(ctx,store,{reattach});

  // Also expose the raw host binding even when registration above partially
  // fails; this tool is intentionally dependency-free.
  ctx.tools.register(defineTool({
    name: 'eda_host',
    description: 'Read ChipGO host diagnostics: workspace path, plugin state root and pinned engine availability.',
    parameters: {},
    output: {schema: {type: 'json'}, render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}]},
    async execute() {
      return {
        plugin: PLUGIN_ID, schema: HOST_SCHEMA, workspace, host: getHost().kind, hostApi: getHost().api,
        runtimeRoot: path.join(workspace, `${EDA_RUNTIME_RELATIVE}/dsh`),
        runtimeRootExists: fs.existsSync(path.join(workspace, `${EDA_RUNTIME_RELATIVE}/dsh`)),
        engine: fs.existsSync(path.join(engineDirectory(workspace), 'engine.py')),
        bridge: fs.existsSync(path.join(engineDirectory(workspace), 'harness_bridge.py')),
        verifier: fs.existsSync(path.join(engineDirectory(workspace), 'verify.py')),
        access: store.access,
        toolCount: tools.length,
      };
    },
  }));
  tools.push('eda_host');
  log(`[plugin] ${tools.length} EDA tools registered: ${tools.slice().sort().join(',')}`);
  const api = getHost().startApi?.({ctx, store, toolsInventory:tools, log}).catch(error => { log('[api] startup failed: ' + error.message); return null; });

  // Startup/reattach refresh of the client read-model projection. It is bounded
  // and atomic, and it copies acceptance values from disk evidence only.
  const refresh = () => { void refreshClientState({workspace, log}).catch(() => {}); };
  refresh();
  const refreshTimer = setInterval(refresh, 15000);
  refreshTimer.unref?.();
  log(`[plugin] client projection: ${CLIENT_STATE_RELATIVE}`);

  ctx.effect(() => async () => {
    clearInterval(refreshTimer);
    stopClientRefresh(workspace);
    await Promise.all([...store.cores.values()].map(c=>c.db.close()));
    await (await api)?.close();
    try { store.dispose(); } catch {}
    appendLog(store.logFile, '[plugin] disposed (in-process projections only; detached durable runs keep their own state)');
  });
}
