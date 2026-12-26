// Per-session EDA state for the official DSH web host.
//
// The official host is multi-session: one Cordis tool execution carries the
// calling Agent (and therefore the Session). This module derives that identity
// from the execution context and keeps every mutable EDA work copy, task vault
// and trace under
//   <workspace>/desktop/eda/.runtime/dsh/<session-key>/
// while read-only project browsing starts from the Session's working directory.
// Two Sessions in the same checkout therefore never share a mutable work copy.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {assertOutsideSource, protectedSourceRoots} from '../../harness/source-access.mjs';
import {accessLevel, authorize} from '../../harness/access.mjs';
import {ProjectTools, confined, digest, blocked} from '../../harness/project.mjs';
import {taskState, ensureTask, createVersion} from '../../harness/task.mjs';
import {needsPowerPreflight} from '../../harness/power-preflight.mjs';
import {DEFAULT_STAGE_TIMEOUT_SECONDS} from '../../harness/execution-policy.mjs';
import {ProgressTracker} from '../../harness/progress.mjs';
import {environment} from '../../harness/environment.mjs';
import {runtimeRoot} from '../setup/run-engine.mjs';
import {legacySessionDiagnostic} from '../setup/managed-runtime.cjs';
import {workspaceBinding} from '../../harness/workspace-binding.cjs';
import {apiOperationContext} from './api-context.mjs';
import plugin from './package.json' with {type: 'json'};

export const PLUGIN_ID = 'eda-studio';
export const PLUGIN_VERSION = plugin.version;
export const HOST_SCHEMA = 1;
const TOOL_LOG_LIMIT = 512 * 1024;

const trim = value => (typeof value === 'string' ? value.trim() : '');
const envInt = (name, fallback, min, max) => {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  const value = Math.trunc(raw);
  return Math.min(max, Math.max(min, value));
};

/** Access preset for every EDA tool in this host process (classic semantics). */
export function configuredAccess() {
  const value = trim(process.env.EDA_STUDIO_ACCESS) || 'workspace';
  return accessLevel(value);
}

export function configuredDistro() {
  return trim(process.env.EDA_STUDIO_DISTRO) || null;
}

export function configuredLimits() {
  return {
    attempts: null,
    timeout: envInt('EDA_STUDIO_TIMEOUT', DEFAULT_STAGE_TIMEOUT_SECONDS, 30, 86400),
    scenario: process.env.EDA_STUDIO_SCENARIO === 'placement-pressure' ? 'placement-pressure' : 'clean',
  };
}

/** The EDA checkout bound by the shell profile (EDA_WORKSPACE). */
export function resolveWorkspace() {
  const raw = trim(process.env.EDA_WORKSPACE);
  if (!raw) return null;
  try {
    return workspaceBinding(raw).workspace;
  } catch {
    return null;
  }
}

/** Runtime directory owned by this host plugin (never classic run evidence). */
export function dshRuntimeRoot(workspace) {
  return path.join(runtimeRoot(workspace),'dsh');
}

/** Classic settings file candidates; only read, never rewritten. */
export function readClassicPrefs() {
  const candidates = [];
  if (trim(process.env.EDA_STUDIO_TEST_DATA)) candidates.push(path.join(process.env.EDA_STUDIO_TEST_DATA, 'settings.json'));
  if (trim(process.env.EDA_STUDIO_SETTINGS)) candidates.push(trim(process.env.EDA_STUDIO_SETTINGS));
  if (trim(process.env.APPDATA)) candidates.push(path.join(process.env.APPDATA, 'eda-agent-studio', 'settings.json'));
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return {};
}

export function atomicJsonWrite(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  try {
    for (let attempt=0;;attempt++) {
      try { fs.renameSync(temp, file); break; }
      catch (error) {
        // Windows readers/antivirus briefly lock destinations; keep the old
        // snapshot intact and retry replacement rather than dropping a request.
        if (!['EPERM','EACCES','EBUSY'].includes(error.code) || attempt>=9) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.min(25*(attempt+1),100));
      }
    }
  } catch (error) {
    try { fs.rmSync(temp, {force: true}); } catch {}
    throw error;
  }
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export {readMetricsJson} from '../../harness/metrics.mjs';

export function appendLog(file, line) {
  try {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const stat = fs.existsSync(file) ? fs.statSync(file) : null;
    if (stat && stat.size > TOOL_LOG_LIMIT) fs.renameSync(file, file + '.1');
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

/** Stable, filesystem-safe key for one Session identity. */
export function sessionKey(sessionId) {
  const raw = typeof sessionId === 'string' && sessionId ? sessionId : 'host';
  if (/^[A-Za-z0-9._-]{1,120}$/.test(raw) && !raw.includes('..')) return raw;
  return 'session-' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
}

/**
 * The current human request text from the Session log. `task_revise` may only
 * quote the current user request, never assistant text or an older turn.
 */
export function currentUserRequest(exec) {
  const api = apiOperationContext.getStore();
  if (api) return api.humanRequest || '';
  try {
    const events = exec?.agent?.session?.snapshotEvents?.();
    if (!Array.isArray(events)) return '';
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event?.type !== 'user/message') continue;
      const source = event.data?.source;
      if (source?.kind !== 'user') continue;
      const text = textOfContent(event.data?.content);
      if (text.trim()) return text;
    }
  } catch {}
  return '';
}

/** Fold the logged plan-mode state (the Web surface disables the host-plane service). */
export function planModeActive(exec) {
  try {
    const events = exec?.agent?.session?.snapshotEvents?.();
    if (!Array.isArray(events)) return false;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'plan/mode') return events[i].data?.active === true;
    }
  } catch {}
  return false;
}

/** Resolve the local project that owns a DSH tool call. */
export function executionContext(exec) {
  const agent = exec?.agent;
  const sessionId = agent?.id;
  if (typeof sessionId !== 'string' || !sessionId) throw Error('SESSION_ISOLATION_REQUIRED: Missing session identity');
  let cwd;
  try {
    const {session} = agent;
    const original = session?.header?.cwd;
    // Without a recorded project the DSH service returns its deployment default.
    // A selected execution host also cannot authorize access to a local namesake.
    if (typeof original !== 'string' || !path.isAbsolute(original)) throw Error('missing project');
    const directory = agent.ctx?.get?.('workingDirectory');
    if (directory?.host?.(session)) throw Error('non-local session');
    const rawCwd = directory ? directory.get(session) : original;
    if (typeof rawCwd !== 'string' || !path.isAbsolute(rawCwd)) throw Error('missing cwd');
    cwd = fs.realpathSync(rawCwd);
    if(!fs.statSync(cwd).isDirectory())throw Error('invalid cwd');
  } catch {
    throw Error('SESSION_ISOLATION_REQUIRED: Session project is unavailable; no host fallback');
  }
  return {sessionId, cwd};
}

/**
 * One live Session's EDA state. Created lazily on first EDA tool call and kept
 * for the lifetime of the host process. All directories are created before use.
 */
export class EdaSession {
  constructor(store, {sessionId, cwd}) {
    this.store = store;
    this.workspace = store.workspace;
    this.sessionId = sessionId;
    this.cwd = cwd || store.workspace;
    this.key = sessionKey(sessionId);
    this.dir = path.join(dshRuntimeRoot(this.workspace), this.key);
    this.traceDir = path.join(this.dir, 'trace');
    this.taskDir = path.join(this.dir, 'task');
    this.runsDir = path.join(this.dir, 'runs');
    this.provider = {distro: store.distro};
    this.access = store.access;
    this.project = null;
    this.progress = new ProgressTracker(this.traceDir);
    this.queue = Promise.resolve();
    this.currentRunId = null;
    this.remainingAttempts = null;
    this.environmentResult = null;
    this.closed = false;
  }

  get logFile() { return this.store.logFile; }
  get sessionFile() { return path.join(this.dir, 'session.json'); }

  log(line) {
    appendLog(this.logFile, `[session ${this.sessionId}] ${line}`);
    appendLog(path.join(this.dir, 'tool.log'), line);
  }

  /** Create the per-Session state directory and identity record. */
  ensure() {
    for (const dir of [this.dir, this.traceDir, this.taskDir, this.runsDir]) fs.mkdirSync(dir, {recursive: true});
    const previous = readJson(this.sessionFile, null);
    if (!previous) {
      atomicJsonWrite(this.sessionFile, {
        schema: HOST_SCHEMA, plugin: PLUGIN_ID, pluginVersion: PLUGIN_VERSION,
        sessionId: this.sessionId, sessionKey: this.key, workspace: this.workspace,
        cwd: this.cwd, createdAt: new Date().toISOString(),
      });
      this.log(`state initialized at ${path.relative(this.workspace, this.dir).replaceAll('\\', '/')}`);
    } else if (!previous.workspace || fs.realpathSync(previous.workspace) !== this.workspace) {
      throw Error('Session state belongs to another workspace. Restore the original EDA environment or start a new conversation.');
    } else {
      // Reattach a fresh host process to the durable state recorded on disk.
      this.restore(previous);
      previous.cwd = this.cwd;
      previous.remainingAttempts = null;
      previous.lastSeen = new Date().toISOString();
      atomicJsonWrite(this.sessionFile, previous);
    }
    return this;
  }

  /** Restore run binding / attempt budget / implementation hash from disk. */
  restore(record) {
    try {
      if (typeof record.currentRunId === 'string' && fs.existsSync(this.runDir(record.currentRunId))) {
        this.currentRunId = this.currentRunId || record.currentRunId;
      }
    } catch {}
    // Old persisted counters must not lock a repaired task after an upgrade.
    this.remainingAttempts = null;
    if (typeof record.currentImplementationHash === 'string') this.currentImplementationHash = record.currentImplementationHash;
  }

  persist(extra = {}) {
    const record = readJson(this.sessionFile, {}) || {};
    Object.assign(record, {
      sessionId: this.sessionId, sessionKey: this.key, workspace: this.workspace,
      cwd: this.cwd, updatedAt: new Date().toISOString(), ...extra,
    });
    atomicJsonWrite(this.sessionFile, record);
  }

  runDir(runId) {
    if (!/^run-[A-Za-z0-9-]{1,80}$/.test(runId)) throw Error('Invalid persistent run ID');
    const direct = path.join(this.runsDir, runId);
    const archived = path.join(this.runsDir, '_archived-cancelled-runs', runId);
    return !fs.existsSync(direct) && fs.existsSync(path.join(archived, 'run.json')) ? archived : direct;
  }

  /** Serialize mutations of this Session's task/work-copy state. */
  withLock(task) {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Provider spec consumed by classic harness modules (project/design/task). */
  spec(overrides = {}) {
    return {
      workspace: this.workspace,
      projectFolder: this.project ? this.project.root : this.cwd,
      taskDir: this.taskDir,
      accountTaskCost: true,
      traceDir: this.traceDir,
      provider: this.provider,
      attachments: [],
      allowEda: true,
      ...overrides,
    };
  }

  makeProject(root) {
    return new ProjectTools(this.spec({projectFolder: root}), () => {});
  }

  /** The read-only browsing root: working directory unless a work copy exists. */
  browsingRoot() {
    if (this.project) return this.project.root;
    if (!fs.existsSync(this.cwd) || !fs.statSync(this.cwd).isDirectory()) {
      throw Error('Session directory missing: ' + this.cwd + '. Restore the directory or start a new conversation.');
    }
    return this.cwd;
  }

  projectOrThrow() {
    const task = this.task();
    if (task?.workFolder) {
      const root = fs.realpathSync(task.workFolder);
      if (!this.project || this.project.root !== root) this.switchToWorkCopy(task);
    }
    if (!this.project) this.project = this.makeProject(this.browsingRoot());
    return this.project;
  }

  assertTaskSource(task, relative) {
    if (relative && fs.realpathSync(confined(this.cwd,relative))!==fs.realpathSync(task.sourceFolder))
      throw Error('TASK_SOURCE_FROZEN: Design source scope is already fixed');
  }

  /**
   * Ensure a task and its isolated work copy exist, mirroring the classic
   * `project_prepare` semantics. `relative` selects a subdirectory of the
   * Session working directory as the design source.
   */
  prepareWorkspace(relative = '', preflight = null, intent = null) {
    if (this.closed) throw Error('EDA session closed');
    return this.withLock(() => {
      let task = this.task();
      if (task) this.assertTaskSource(task,relative);
      const marker = path.join(this.taskDir, 'pending-backend-intake.json');
      const pending = readJson(marker);
      const selected = relative || (!task && pending?.cwd === this.cwd ? pending.relative : '') || '';
      const source = task?.sourceFolder || confined(this.cwd, selected);
      if (!task && !fs.statSync(source).isDirectory()) throw Error('Scope must be a directory');
      const backend = intent !== 'adapter' && (intent === 'backend' || preflight || (!intent && pending?.source === source));
      if (backend && !task?.requirements) {
        const input = task?.workFolder || source;
        if (needsPowerPreflight(input)) {
          atomicJsonWrite(marker, {cwd:this.cwd, relative:selected, source});
          if (!preflight) throw Error('PROJECT_PREFLIGHT_REQUIRED: Inspect the design and call project_prepare with intent="backend" and a preflight plan for RTL, SDC and a representative power TB.');
          if (task) {
            // Keep the previous work copy (including local edits) as the source
            // for this adaptation, and preserve its task identity and approval.
            task = createVersion(this.taskDir, source, task.definition, null, {
              source:'unexecuted-admission-correction', reason:'Backend project intake', previousVersion:task.version,
            }, preflight);
          }
        } else preflight = null;
      }
      if (!task) {
        task = ensureTask(this.taskDir, source, '', {preflight});
        this.log(`task workspace prepared from ${source} -> ${task.workFolder}`);
      }
      if (fs.existsSync(marker)) fs.unlinkSync(marker);
      this.switchToWorkCopy(task);
      return task;
    });
  }

  workCopyRoot(task) {
    if (!task?.workFolder || !fs.existsSync(task.workFolder)) throw Error('Task work copy missing: ' + (task?.workFolder || ''));
    const root = fs.realpathSync(task.workFolder);
    const expected = path.join(fs.realpathSync(this.taskDir), 'work-v' + task.version);
    if (path.relative(expected, root) !== '') throw Error('Invalid session work copy');
    return root;
  }

  switchToWorkCopy(task) {
    const root = this.workCopyRoot(task);
    if (this.project && this.project.root === root) return;
    if (this.project) this.project.dispose();
    this.project = this.makeProject(root);
  }

  /** Task-local activity cache (execution workspace only). */
  task() {
    const task = taskState(this.taskDir);
    if (task?.sourceFolder) assertOutsideSource(task.sourceFolder, this.store.protectedRoots);
    return task;
  }

  /** Run the pinned-environment probe inside the prepared work copy. */
  async probeEnvironment() {
    if (this.environmentResult) return {...this.environmentResult, cached: true};
    const project = this.projectOrThrow();
    const result = await environment(project);
    if (!result?.cached) result.workspace = path.relative(this.workspace, project.root).replaceAll('\\', '/');
    this.environmentResult = result;
    return result;
  }

  /** Abort cleanup: stop running commands and release staged directories. */
  abort() {
    if (this.project) {
      try { this.project.dispose(); } catch {}
      this.project = null;
    }
    this.closed = true;
  }

  dispose() {
    this.abort();
  }
}

/** One store per host process; Sessions are keyed by durable SessionId. */
export class SessionStore {
  constructor({workspace, distro = configuredDistro() || 'Ubuntu', access = configuredAccess(), limits = configuredLimits(), logFile = null, baseUrl = null}) {
    this.workspace = fs.realpathSync(workspace);
    this.protectedRoots = protectedSourceRoots(this.workspace);
    this.distro = distro;
    this.access = access;
    this.limits = limits;
    this.logFile = logFile || path.join(runtimeRoot(this.workspace),'dsh-host-plugin.log');
    this.baseUrl = baseUrl;
    this.sessions = new Map();
    this.closed = false;
  }

  log(line) {
    appendLog(this.logFile, line);
  }

  /** Resolve (and lazily create) the EDA state for one tool execution. */
  forExec(exec) {
    if (this.closed) throw Error('EDA host plugin closed');
    const {sessionId, cwd} = executionContext(exec);
    return this.forSession(sessionId,cwd);
  }

  forSession(sessionId,cwd) {
    if (this.closed) throw Error('EDA host plugin closed');
    assertOutsideSource(cwd, this.protectedRoots);
    let session = this.sessions.get(sessionId);
    if (!session) {
      const legacy = legacySessionDiagnostic(this.workspace,sessionId,sessionKey(sessionId));
      if (legacy) throw Object.assign(Error(legacy.code+': '+legacy.message),{code:legacy.code});
      session = new EdaSession(this, {sessionId, cwd});
      this.sessions.set(sessionId, session);
      this.log(`session ${sessionId} bound (cwd=${cwd})`);
    }
    session.cwd = cwd;
    return session.ensure();
  }

  dispose() {
    this.closed = true;
    for (const session of this.sessions.values()) {
      try { session.dispose(); } catch {}
    }
    this.sessions.clear();
  }
}

/** Build a JSON-safe, bounded run/inspect projection for tool output. */
export function bounded(value, limit = 24000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text.length <= limit) return value;
  return {truncated: true, totalCharacters: text.length, text: text.slice(0, limit)};
}

export {ProjectTools, confined, digest, blocked, authorize, accessLevel, environment};
