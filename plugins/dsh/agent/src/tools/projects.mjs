import path from 'node:path';
import {publicTask, prepareReference, registerReference} from '../../../../../engine/runner/api/tasks.mjs';
import {retargetOrfs, isBuiltinOrfs} from '../../../../../engine/runner/api/execution.mjs';
import {atomicJsonWrite} from '../state.mjs';
import {writePreflight} from '../preflight.mjs';

import {raceAbort, sessionFlow, proposalTarget} from './support.mjs';

export function registerProjects({store, intakeIntent, intentParameter, log, register}) {
  // ── Read-only project browsing ───────────────────────────────────────────

  register({
    name: 'project_prepare',
    description: 'Create an isolated execution work copy from a chosen design subdirectory of the Session working directory. Inspect native RTL and specs first. For an unstructured physical design supply preflight with {top,clock,period,pdk,sources,headers?,sdc? or sdc_text?,signoff_sdc? for a separate frozen signoff SDC,constraints?,support?,config?,workload:{tb or source,scope,description,data_files?}}. sources and headers are original paths, support maps destination to source, and workload.data_files maps simulation-relative filenames to project files (required for dynamic memory filenames). Write the workload from upstream examples or spec before import. Use scope tb/dut for module tb and instance dut. Include capture.svh inside module tb, set timescale 1ns/1ps, drive PERIOD_NS, call capture after reset and stop_capture when the measured workload completes, then emit WORKLOAD_PASS on success. Exercise public DUT ports that exist in the final netlist. In Standard, declare intent="backend" for a physical implementation. Native orfs.json with RTL and SDC proceeds directly for physical signoff. Keep its paths and use design.config="orfs.json". Supply a workload for requested gate-level activity or power optimization.',
    parameters: {path: {type: 'string'}, intent:intentParameter, preflight:{type:'json'}},
  }, async (args, {session,exec}) => {
    const task = await session.prepareWorkspace(typeof args.path === 'string' ? args.path : '', args.preflight, intakeIntent(exec,args));
    const project = session.projectOrThrow();
    log(`[task] workspace prepared session=${session.sessionId} work=${task.workFolder}`);
    return {...publicTask(session.taskDir), workFolder: task.workFolder, projectRoot: project.root};
  });

  register({name:'eda_reference_prepare',
    description:'For a confirmed task without a maintained oracle, create a specification-reference scaffold in its work copy. Implement the independent Python model, interface testbench and deterministic vectors, then eda_reference_register. Exact counts, coverage lists and negative controls are optional; do not block physical startup on them. Never capture DUT outputs as expected values.',
    parameters:{path:{type:'string'}}}, (args,{session})=>prepareReference(session.taskDir,args.path));
  register({name:'eda_reference_register',
    description:'Validate and seal a specification-reference candidate from a relative work-copy directory. Backend later regenerates its vectors in a container without DUT access and runs positive/negative tests. Not a PASS. Candidates may be repaired before first admission; frozen acceptance cannot be replaced.',
    parameters:{path:{type:'string',required:true}}}, (args,{session})=>registerReference(session.taskDir,args.path));

  register({
    name: 'project_list',
    description: 'List files and folders in the current project root (work copy after project_prepare, otherwise the Session working directory). Path is relative; credentials and dependencies are excluded.',
    parameters: {path: {type: 'string'}},
    isConcurrencySafe: true,
  }, (args, {session}) => session.projectOrThrow().list({path: typeof args.path === 'string' ? args.path : ''}));

  register({
    name: 'project_read',
    description: 'Read UTF-8 project text by its project-relative path from project_list. offset/limit are character offsets/counts (default limit 16000). Returns sha256.',
    parameters: {path: {type: 'string'}, offset: {type: 'integer'}, limit: {type: 'integer'}},
    isConcurrencySafe: true,
  }, (args, {session}) => !args.path?.trim() ? {blocked:true,failure_category:'project_path_required',next_action:{name:'project_list',arguments:{}}} : session.projectOrThrow().read({
    path: args.path,
    offset: Math.max(0, Number(args.offset) || 0),
    limit: Number.isInteger(args.limit) ? args.limit : 16000,
  }));

  register({
    name: 'project_search',
    description: 'Find files by name or search literal text in project files. Bounded traversal excludes credentials, dependencies and symlinks.',
    parameters: {query: {type: 'string', required: true}, path: {type: 'string'}, filenames: {type: 'boolean'}},
    isConcurrencySafe: true,
  }, (args, {session}) => session.projectOrThrow().search({
    query: args.query,
    path: typeof args.path === 'string' ? args.path : '',
    filenames: args.filenames === true,
  }));

  register({
    name: 'eda_workspace_info',
    description: 'Show this Session\'s EDA workspace binding: source directory, prepared work copy, task version and access preset. Read-only orientation for multi-session use.',
    isConcurrencySafe: true,
  }, (_args, {session}) => {
    const task = session.task();
    return {
      workspace: store.workspace,
      sessionId: session.sessionId,
      sessionCwd: session.cwd,
      stateDir: path.relative(store.workspace, session.dir).replaceAll('\\', '/'),
      projectRoot: session.project?.root ?? null,
      workFolder: task?.workFolder ?? null,
      taskVersion: task?.version ?? null,
      requirementsStatus: task?.requirementsStatus ?? null,
      access: store.access,
    };
  });

  // ── Mutating project tools (classic workspace semantics) ─────────────────

  register({
    name: 'project_write',
    description: 'Create or replace a UTF-8 project file in the execution work copy. After project_read or a successful write, the session remembers the file hash; expected_sha256 is optional. Concurrent changes still require rereading. Before-images are recorded for undo. Requires project_prepare first.',
    parameters: {path: {type: 'string', required: true}, text: {type: 'string', required: true}, expected_sha256: {type: 'string', description:'Optional explicit hash; defaults to this session’s last read/write hash.'}},
  }, (args, {session}) => {
    if (!session.task()) throw Error('Use project_prepare to select the design directory before editing files.');
    const record = session.projectOrThrow().write({path: args.path, text: args.text, expected_sha256: args.expected_sha256});
    session.persist({lastWrite: record.path});
    return record;
  });

  register({
    name: 'project_edit',
    description: 'Replace one exact text occurrence after reading the file. The session remembers the last read/write hash; expected_sha256 is optional. Concurrent edits are detected and before-images retained.',
    parameters: {path: {type: 'string', required: true}, old_text: {type: 'string', required: true}, new_text: {type: 'string', required: true}, expected_sha256: {type: 'string'}},
  }, (args, {session}) => {
    if (!session.task()) throw Error('Use project_prepare to select the design directory before editing files.');
    return session.projectOrThrow().edit({path: args.path, old_text: args.old_text, new_text: args.new_text, expected_sha256: args.expected_sha256});
  });

  register({
    name: 'project_run',
    description: 'Run a program with separate argv in the pinned, networkless project-only container at /project (the prepared work copy). Prefer project_write for multiline scripts. Each call creates a fresh container: /tmp is ephemeral. Store scripts and binaries under /project, or compile and execute within one call. For bash verification pipelines use set -euo pipefail so tail/grep cannot hide a failed simulation. Read the real exit status and logs.',
    parameters: {
      program: {type: 'string', required: true},
      args: {type: 'array', items: {type: 'string'}},
      timeout: {type: 'integer'},
      retry_reason: {type: 'string'},
      expected_failure: {type:'json',description:'Optional diagnostic contract: exit_codes array and complete marker line; never used for formal acceptance'},
    },
  }, async (args, {session, exec}) => {
    // Older calls include a fixed platform marker. Accept it as input only,
    // keeping execution on the session's managed container path.
    if (args.platform !== undefined && args.platform !== 'wsl')
      throw Error('PROJECT_WORK_COPY_REQUIRED: project_run cannot select a host execution platform.');
    await session.prepareWorkspace('', null, intakeIntent(exec));
    const instance = session.projectOrThrow();
    return raceAbort(instance.run({
      program: args.program,
      args: Array.isArray(args.args) ? args.args : [],
      timeout: Number.isInteger(args.timeout) ? args.timeout : 120,
      retry_reason: args.retry_reason || '',
      expected_failure:args.expected_failure,
    }), session, exec, instance);
  });

  register({
    name: 'eda_preflight',
    description: 'Probe the selected flow (registered tool versions, licenses and technology files, or the built-in environment and pinned image with deep tool checks) and persist the bounded record to the Session state dir for the workbench. Never starts a flow; missing environment degrades to checks with remediation instead of an exception.',
    parameters: {deep: {type: 'boolean'},execution_target:{type:'json',
      description:'Optional requested {mode:local} or {mode:ssh,host,root?}. A successful probe selects the target for this draft.'}},
    timeoutMs: 360000,
  }, async (args, {session, exec}) => {
    const target=args.execution_target===undefined ? undefined : await proposalTarget(args.execution_target);
    const result = await writePreflight({
      signal: exec.signal,
      resolve() {
        const current=sessionFlow(session);
        const flow=target ? retargetOrfs(current,target) : current;
        if(target && (!isBuiltinOrfs(current.id) || (session.task()?.requirements && flow.digest!==current.digest)))
          throw Error('Requested target differs from the frozen flow');
        return flow;
      },
      workspace: store.workspace,
      sessionDir: session.dir,
      distro: session.provider.distro,
      deep: args.deep !== false,
      log,
    });
    if(target && result.record.passed && !session.task()?.requirements)
      atomicJsonWrite(path.join(session.dir,'requested-execution-target.json'),{target});
    log(`[preflight] session=${session.sessionId} passed=${result.record.passed} file=${result.file || 'unwritten'}`);
    return {
      ...result.record,
      file: result.file,
      stateDir: path.relative(store.workspace, session.dir).replaceAll('\\', '/'),
      ...(result.writeError ? {writeError: result.writeError} : {}),
    };
  });

  register({
    name: 'eda_environment',
    description: 'Check the selected execution environment using the pinned implementation and simulation tools. Return measured checks, including the PDK and verification rules. For a local prepared project also report command-image capabilities when available.',
    parameters: {path: {type: 'string'}}, timeoutMs:600000,
  }, async (args, {session,exec}) => {
    if(args.path && !session.task())await session.prepareWorkspace(args.path,null,intakeIntent(exec));
    const {record}=await writePreflight({workspace:store.workspace,sessionDir:session.dir,distro:session.provider.distro,
      deep:true,resolve:()=>sessionFlow(session),signal:exec.signal});
    if(!record.passed || !session.task())return record;
    const flow=sessionFlow(session);
    if(flow.adapters || flow.runtime==='ssh')return record;
    try { return {...await session.probeEnvironment(),...record}; }
    catch(error){exec.signal?.throwIfAborted();return {...record,capabilityProbe:{available:false,error:error.message}};}
  });
}
