import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {getHost} from './host-services.cjs';
import {sessionIdsOf} from './harness-events.mjs';
import {purgeSessionArtifacts} from './purge-run-data.mjs';
import {cancelRun, HEARTBEAT_STALE_MS, pidAlive, readRun} from './runs.mjs';
import {atomicJsonWrite, dshRuntimeRoot, readJson, sessionKey} from './state.mjs';

export function installWorkspaceDeletion(ctx, store, dshHome) {
  const {sessionStore} = getHost();
  if (!sessionStore || !dshHome) return;
  const registry = ctx.workspaceRegistry;
  const originalDelete = registry.delete;
  const inFlight = new Map();

  async function stopSession(sessionId) {
    const agent = ctx.agents.get(sessionId);
    const deadline = Date.now() + 15000;
    while (agent?.status === 'running' && Date.now() < deadline) await delay(100);
    if (agent?.status === 'running') throw Error('Conversation is still stopping');
    if (agent) await ctx.sessions.flush(agent.session);
    const dir = path.join(dshRuntimeRoot(store.workspace),sessionKey(sessionId));
    const runsDir = path.join(dir, 'runs');
    if (fs.existsSync(runsDir)) {
      const session = {workspace:store.workspace, dir, runsDir, runDir:id=>path.join(runsDir,id)};
      for (const entry of fs.readdirSync(runsDir,{withFileTypes:true})) {
        if (!entry.isDirectory() || !/^run-[A-Za-z0-9-]{1,80}$/.test(entry.name)) continue;
        const record = readJson(path.join(runsDir,entry.name,'run.json'));
        if (!record) continue;
        if (record.sessionId !== sessionId || !/^dsh-\d+-[a-f0-9]+$/.test(record.tag)) throw Error('Run ownership mismatch');
        const previous = readRun(session,entry.name);
        if (!previous.terminal) await cancelRun(session,entry.name);
        // Terminal state can precede the supervisor's final log and heartbeat writes.
        const heartbeat = previous.heartbeat;
        const pid = heartbeat?.pid || previous.state?.supervisorPid;
        const fresh = Date.now() - Number(heartbeat?.at) <= HEARTBEAT_STALE_MS();
        if (pid && (previous.live || fresh)) {
          const exitedBy = Date.now() + 10000;
          while (pidAlive(pid) && Date.now() < exitedBy) await delay(100);
          if (pidAlive(pid)) throw Error('EDA executor is still stopping');
        }
      }
    }
  }

  ctx.on('workspace/session-stop', async payload => {
    for (const sessionId of sessionIdsOf(payload)) await stopSession(sessionId);
  });
  const remove = async workspaceId => {
    const workspace = registry.get(workspaceId);
    if (!workspace) return false;
    const journal = path.join(dshHome,'eda-agent-api','workspace-deletions',encodeURIComponent(workspaceId)+'.json');
    const sessionIds = [...new Set([...(readJson(journal)?.sessionIds??[]),...workspace.sessionIds])];
    // Keep the list through partial failures and host restarts.
    atomicJsonWrite(journal,{sessionIds});
    for (const id of sessionIds) {
      const located = sessionStore.locateSessionDirectory(dshHome,id);
      if (!located.ok && !['session-not-found','sessions-root-missing'].includes(located.code)) throw Error(located.message);
      if (located.ok) {
        await registry.archiveSession(id,{stopActivity:true});
        await stopSession(id);
      }
    }
    // Validate every session before permanently removing the first conversation.
    if (sessionIds.length) purgeSessionArtifacts(store.workspace,sessionIds);
    for (const id of sessionIds) {
      const result = sessionStore.deleteSession({dshHome,sessionId:id,workspace:store.workspace});
      if (!result.ok) throw Error(result.message);
      store.sessions.get(id)?.dispose();
      store.sessions.delete(id);
    }
    const deleted = await originalDelete.call(registry,workspaceId);
    if (deleted) fs.rmSync(journal,{force:true});
    return deleted;
  };
  registry.delete = function(workspaceId) {
    if (!inFlight.has(workspaceId)) {
      inFlight.set(workspaceId,remove(workspaceId).finally(()=>inFlight.delete(workspaceId)));
    }
    return inFlight.get(workspaceId);
  };
  ctx.effect(()=>()=>{registry.delete=originalDelete;});
}
