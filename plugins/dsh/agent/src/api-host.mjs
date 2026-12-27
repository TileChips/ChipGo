import {EDA_RUNTIME_RELATIVE} from '../../../../engine/runner/runtime-paths.cjs';
import {sessionIdentity} from '../../shared/session-id.cjs';
import {confirmationReason} from './confirmation.mjs';
import {isAnalyst} from './collaboration.mjs';
import {executeTool, toolSchemas} from './harness-runtime.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {appendPluginRecord} from '@deepseek-ai/dsh-session-store';
import {apiOperationContext} from './api-context.mjs';
import {apiError, startAgentApi} from './agent-api.mjs';
import {atomicJsonWrite, dshRuntimeRoot, readJson, sessionKey} from './state.mjs';
import {getHost} from './host-services.cjs';
import {createUiApi} from './ui-api.mjs';
import {purgeSessionEvidence} from './purge-evidence.mjs';
import {readOperations} from './tool-operations.mjs';
import workbenchProjection from './workbench-projection.cjs';
import {fileURLToPath} from 'node:url';
import {reviewProjectFile} from './file-review.mjs';
import {assertOutsideSource} from '../../../../engine/runner/api/projects.mjs';
import {createEnvironmentChecks} from './environment-report.mjs';
import {collectPreflight} from './preflight.mjs';
import {executionTarget,readExecutionTarget} from '../../../../engine/runner/api/execution.mjs';
import {resolveFlow} from '../../../../engine/runner/api/execution.mjs';
import {sshDelivery} from './ssh-delivery.mjs';
import agentModes from './agent-modes.cjs';

export function createApiAdapter({ctx, store, toolsInventory}) {
  const attachments = new Map();
  const creations = new Map();
  const environmentChecks=createEnvironmentChecks({workspace:store.workspace,distro:store.distro,log:line=>store.log(line)});
  const timelineWorker = workbenchProjection.createWorkbenchProjection({
    workerFile:fileURLToPath(new URL('./workbench-projection-worker.mjs', import.meta.url)),
  });
  const deleted = (id) => {
    if (!/^(?:session-)?[A-Za-z0-9][A-Za-z0-9._-]{7,119}$/.test(String(id || '')) || !process.env.DSH_HOME) return false;
    const identity = sessionIdentity(id);
    try {
      return fs.readdirSync(path.join(process.env.DSH_HOME, 'eda-agent-api/deleted-sessions')).some(name =>
        sessionIdentity(name.replace(/\.json$/i, '')) === identity,
      );
    } catch {
      return false;
    }
  };
  async function liveAgent(id) {
    const live = ctx.agents.get(id);
    if (live) return live;
    if (!attachments.has(id))
      attachments.set(
        id,
        ctx.agents
          .resume({
            resumeSessionId: id,
            setup: async (agentCtx, agent) => {
              const recorded = agentModes.canonicalPreset(ctx.agentPresets.presetForSession(agent.session));
              if (Object.hasOwn(agentModes.modes, recorded)) await ctx.agentPresets.mount(agentCtx, recorded);
            },
            agentOptions: (() => {
              const selection = defaultModelSelection();
              return {provider: selection.provider, model: selection.model};
            })(),
          })
          .then((handle) => handle.agent)
          .finally(() => attachments.delete(id)),
      );
    return attachments.get(id);
  }
  const projectRows = () => ctx.workspaceRegistry.list().map((workspace) => ({
    id: workspace.id,
    path: ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId),
    title: workspace.title,
    sessionIds: [...workspace.sessionIds],
  }));
  function sessionDirectory(id) {
    const key = sessionKey(id);
    const legacy = getHost().legacySessionDiagnostic?.(store.workspace,id,key);
    if (legacy) throw apiError(409,legacy.code,legacy.message);
    return path.join(dshRuntimeRoot(store.workspace),key);
  }
  async function session(id) {
    if (deleted(id)) throw apiError(410, 'SESSION_DELETED', 'This conversation has been deleted');
    const live = ctx.agents.get(id);
    const header = live?.session.header || (await ctx.sessionPersistence.stat(id))?.header;
    if (!header) throw apiError(404, 'SESSION_NOT_FOUND', 'Unknown session');
    const dir = sessionDirectory(id);
    const state = readJson(path.join(dir, 'session.json'));
    return {
      id,
      cwd: header.cwd,
      createdAt: header.createdAt,
      status: live?.status || 'detached',
      archived: ctx.workspaceRegistry.archivedSessionIds.includes(id),
      task: readJson(path.join(dir, 'task/task.json')),
      currentRun: state?.currentRunId
        ? readJson(path.join(dir, 'runs', state.currentRunId, 'run.json'))
        : null,
      runState: state?.currentRunId
        ? readJson(path.join(dir, 'runs', state.currentRunId, 'state.json'))
        : null,
    };
  }
  function defaultModelSelection() {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : ctx.agentDefaultModel;
      const selection = service?.currentSelection?.();
      if (selection?.provider && selection?.model) return selection;
    } catch {}
    throw apiError(
      503,
      'MODEL_NOT_INITIALIZED',
      'No default model is bound for this session. Initialize the deployment model, then retry the first prompt (session/initializeDefaultModel or session/selectModel).',
    );
  }
  async function createAgent(id, cwd) {
    const selection = defaultModelSelection();
    try {
      return await ctx.agents.create({
        sessionId: id,
        meta: {cwd},
        // The model is pinned at creation time.  Without this explicit
        // selection the first prompt can assemble persona templates with an
        // unbound {{model}} variable.
        agentOptions: {provider: selection.provider, model: selection.model},
      });
    } catch (error) {
      if (error?.code === 'MODEL_NOT_INITIALIZED') throw error;
      throw apiError(503, 'MODEL_BIND_FAILED', `Unable to bind the default model before the first prompt: ${error?.message || error}`);
    }
  }
  return {
    async sshEvidence(request) {
      if (!request || !/^(?:session-)?[A-Za-z0-9][A-Za-z0-9._-]{7,119}$/.test(request.sessionId ?? '')) {
        throw apiError(400,'INVALID_SESSION','Invalid conversation for SSH evidence');
      }
      const owner = await session(request.sessionId);
      if (!/^run-[\w-]{1,80}$/.test(request.runId ?? '')) {
        throw apiError(400,'INVALID_RUN','Invalid SSH run ID');
      }
      const dir = path.join(store.workspace,`${EDA_RUNTIME_RELATIVE}/dsh`,sessionKey(owner.id),'runs');
      const run = readJson(path.join(dir,request.runId,'run.json'));
      if (!run || run.sessionId!==owner.id || run.runId!==request.runId) {
        throw apiError(404,'RUN_NOT_FOUND','Unknown run in this conversation');
      }
      return sshDelivery(store.workspace,run,request);
    },
    async executionTarget(request) {
      const file = process.env.CHIPGO_EXECUTION_TARGET_FILE;
      if (!request) return {target:readExecutionTarget(file)};
      if (!file) throw apiError(503, 'EXECUTION_TARGET_UNAVAILABLE', 'Execution settings are unavailable');
      let target;
      try { target=executionTarget(request.target); }
      catch(error) { throw apiError(400,'INVALID_EXECUTION_TARGET',error.message); }
      if (request.action === 'test' && target.mode === 'ssh') {
        const report = await collectPreflight({workspace:store.workspace,
          flow:resolveFlow(undefined,null,target)});
        return {target,report};
      }
      if (request.action !== 'save') throw apiError(400,'INVALID_EXECUTION_ACTION','Invalid action');
      atomicJsonWrite(file,target);
      return {target};
    },
    async environmentCheck(sessionId,run) {
      if(sessionId!==null && !/^(?:session-)?[A-Za-z0-9][A-Za-z0-9._-]{7,119}$/.test(sessionId || ''))
        throw apiError(400,'INVALID_SESSION','Invalid conversation for the environment check');
      const owner=sessionId ? await session(sessionId) : null;
      if(owner?.archived)throw apiError(404,'SESSION_NOT_FOUND','Unknown session');
      return {report:run ? await environmentChecks.run(sessionId,owner?.task) : environmentChecks.read(sessionId)};
    },
    async fileReview(sessionId,request){
      const owner=await session(sessionId);
      if(owner.archived)throw apiError(404,'SESSION_NOT_FOUND','Unknown session');
      if(!owner.task?.workFolder)return {status:'unavailable',code:'no-change'};
      if(request.operation!=='inspect'&&(!['idle','detached'].includes(owner.status)||
          owner.runState&&!['completed','failed','cancelled','canceled','error','succeeded','stopped'].includes(owner.runState.status)))
        throw apiError(409,'SESSION_ACTIVE','Wait for the conversation and EDA run to finish before reviewing changes');
      try{return await reviewProjectFile(store.forSession(sessionId,owner.cwd),request);}
      catch(error){throw apiError(409,'FILE_REVIEW_UNAVAILABLE',error.message);}
    },
    async executionTimeline(sessionId, runId) {
      if (!/^(?:session-)?[A-Za-z0-9][A-Za-z0-9._-]{7,119}$/.test(sessionId || '') ||
        (runId !== null && !/^run-[A-Za-z0-9-]{1,80}$/.test(runId))) {
        throw apiError(400, 'INVALID_EXECUTION_SCOPE', 'Supply a valid sessionId and optional runId');
      }
      const owner = await session(sessionId);
      if (owner.archived) throw apiError(404, 'SESSION_NOT_FOUND', 'Unknown session');
      const model = await timelineWorker.read(store.workspace, {sessionId, detailRunId:runId, progressOnly:true});
      const timeline = model.runs[0]?.executionTimeline;
      if (!timeline && runId) throw apiError(404, 'RUN_NOT_FOUND', 'No matching run in this session');
      return timeline ?? {schemaVersion:1, runId:null, events:[], latestDecision:null, truncated:false};
    },
    async purgeEvidence({sessionIds,execute=false}){
      if(!Array.isArray(sessionIds))throw apiError(400,'INVALID_SESSIONS','sessionIds required');
      for(const id of sessionIds){
        const live=ctx.agents.get(id);
        if(live&&!['idle','detached'].includes(live.status))throw apiError(409,'SESSION_ACTIVE','Stop the conversation first');
        if(!deleted(id)&&(await ctx.sessionPersistence.stat(id))?.header)throw apiError(409,'SESSION_NOT_DELETED','Delete the conversation before its evidence');
      }
      const result=purgeSessionEvidence(store.workspace,sessionIds,execute===true);
      if(result.executed)for(const id of sessionIds){store.sessions.get(id)?.dispose();store.sessions.delete(id);}
      return result;
    },
    trialApprovalDenied: () => confirmationReason(store,{name:'project_run',arguments:{}})?.startsWith('COMPONENT_TRIAL:') === true,
    tools: () => toolSchemas(ctx.tools).filter((tool) => toolsInventory.includes(tool.name)),
    toolCatalog(sessionId) {
      const registry=new Map(toolSchemas(ctx.tools).map(tool=>[tool.name,tool]));
      const agent=ctx.agents.get(sessionId);
      if (agent) for (const tool of toolSchemas(ctx.tools,agent)) registry.set(tool.name,tool);
      return [...registry.values()].sort((a,b)=>a.name.localeCompare(b.name,'en'));
    },
    operationStatus(sessionId, callId) {
      const dir=sessionDirectory(sessionId);
      const receipt=readOperations({dir},{call_id:callId});
      return receipt.id ? receipt : receipt.operations?.[0] ?? null;
    },
    projects: projectRows,
    async sessions({offset, limit}) {
      const rows = new Map(
        (await ctx.sessionPersistence.list()).map((row) => [row.header.id, row.header]),
      );
      for (const agent of ctx.agents.list()) rows.set(agent.id, agent.session.header);
      for (const id of rows.keys()) if (deleted(id)) rows.delete(id);
      const sorted = [...rows.values()].sort(
        (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
      );
      return {
        sessions: sorted.slice(offset, offset + limit).map((h) => ({
          id: h.id,
          cwd: h.cwd,
          createdAt: h.createdAt,
          status: ctx.agents.get(h.id)?.status || 'detached',
          archived: ctx.workspaceRegistry.archivedSessionIds.includes(h.id),
        })),
        total: rows.size,
      };
    },
    session,
    async createSession({id, cwd}) {
      if (deleted(id))
        throw apiError(410, 'SESSION_DELETED', 'Use a new creation key for a new conversation');
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd))
        throw apiError(400, 'INVALID_CWD', 'cwd must be an existing absolute project directory');
      let resolved;
      try {
        resolved = fs.realpathSync(cwd);
        if (!fs.statSync(resolved).isDirectory()) throw Error();
      } catch {
        throw apiError(400, 'INVALID_CWD', 'cwd must be an existing directory');
      }
      try { assertOutsideSource(resolved, store.protectedRoots); }
      catch (error) { throw apiError(403, 'CHIPGO_SOURCE_PROTECTED', error.message); }
      if (creations.has(id)) {
        const pending = creations.get(id);
        if (pending.cwd !== resolved)
          throw apiError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Session creation key already used for another project',
          );
        return pending.promise;
      }
      const promise = Promise.resolve()
        .then(async () => {
          const existing =
            ctx.agents.get(id)?.session.header || (await ctx.sessionPersistence.stat(id))?.header;
          if (
            !existing &&
            (ctx.workspaceRegistry.archivedSessionIds.includes(id) ||
              fs.existsSync(path.join(store.workspace, `${EDA_RUNTIME_RELATIVE}/dsh`, sessionKey(id))))
          ) {
            throw apiError(
              410,
              'SESSION_DELETED',
              'This session was deleted; use a new creation key for a new task. Retained evidence cannot authorize a replacement conversation.',
            );
          }
          if (existing && existing.cwd !== resolved)
            throw apiError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'Session creation key already used for another project',
            );
          const workspace = await ctx.workspaceRegistry.create(resolved);
          if (!existing) await createAgent(id, resolved);
          await workspace.attachSession(id);
          return session(id);
        })
        .finally(() => creations.delete(id));
      creations.set(id, {cwd: resolved, promise});
      return promise;
    },
    async events(id, {offset, limit}) {
      await session(id);
      const agent = ctx.agents.get(id);
      let events;
      if (agent) events = agent.session.snapshotEvents(offset, offset + limit);
      else {
        const handle = await ctx.sessionPersistence.open(id, 'read');
        try {
          events = (await handle.read(offset, limit)).events;
        } finally {
          await handle.close();
        }
      }
      // Bound individual records as well as page length; the canonical log is
      // untouched. Callers can distinguish a preview from complete evidence.
      return {
        events: events.map((event) => {
          const json = JSON.stringify(event);
          return json.length <= 24000
            ? event
            : {seq: event.seq, type: event.type, truncated: true, preview: json.slice(0, 24000)};
        }),
        nextOffset: offset + events.length,
        hasMore: events.length === limit,
      };
    },
    async execute({sessionId, name, args, humanRequest, callId, signal, ask}) {
      if (ctx.workspaceRegistry.archivedSessionIds.includes(sessionId))
        throw apiError(409, 'SESSION_ARCHIVED', 'Unarchive the session before calling its tools');
      const agent = await liveAgent(sessionId);
      if (isAnalyst(agent))
        throw apiError(409, 'DELEGATED_SESSION', 'Call tools on the root conversation');
      // Maintenance claims the actual runtime's idle boundary, so API calls
      // cannot race a model turn or another caller by merely checking status.
      return agent.runMaintenance(async (maintenanceSignal) => {
        const combined = AbortSignal.any([signal, maintenanceSignal]);
        combined.throwIfAborted();
        appendPluginRecord(agent.session, 'plugin:eda-api/call', {
          callId,
          name,
          arguments: args,
          source: 'external-api',
          ...(humanRequest ? {humanRequest} : {}),
        });
        await ctx.sessions.flush(agent.session);
        let result;
        try {
          result = await apiOperationContext.run({ask, humanRequest}, () =>
            executeTool(ctx.tools, {name, arguments: args, agent, callId, signal: combined}),
          );
          return result;
        } finally {
          appendPluginRecord(agent.session, 'plugin:eda-api/result', {
            callId,
            isError: result?.isError ?? true,
            operationId: callId.slice(4),
          });
          await ctx.sessions.flush(agent.session);
        }
      });
    },
  };
}

export async function startHostApi({ctx, store, toolsInventory, log}) {
  if (process.env.EDA_STUDIO_API === '0' || !process.env.DSH_HOME || !ctx.agents) return null;
  const directory = path.join(process.env.DSH_HOME, 'eda-agent-api');
  const ui = createUiApi({ctx, directory});
  try {
    return await startAgentApi({
      directory,
      adapter: {...createApiAdapter({ctx, store, toolsInventory}), ui},
      log,
    });
  } catch (error) {
    await ui.close();
    throw error;
  }
}
