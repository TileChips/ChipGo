import {inTrial} from '../../../../desktop/src/runtime/trial-gate.cjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {atomicJsonWrite, readJson} from './state.mjs';
import windowsAcl from './windows-api-acl.cjs';

const terminal = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const sha = (value) => createHash('sha256').update(value).digest('hex');
const canonical = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
export function apiError(status, code, message) {
  return Object.assign(Error(message), {status, code});
}
function sameSecret(actual, expected) {
  const a = Buffer.from(actual || ''),
    b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
function credential(file) {
  if (!fs.existsSync(file))
    fs.writeFileSync(file, randomBytes(32).toString('hex'), {mode: 0o600, flag: 'wx'});
  const value = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(value)) throw Error('Invalid API credential file: ' + file);
  return value;
}
function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Windows reports EPERM when the process exists but cannot be probed.
    // Only ESRCH means the discovery record is definitely stale.
    return error?.code !== 'ESRCH';
  }
}
function windowsProcessReplaced(pid, ownerRecordedAt) {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return false;
  const powershell = path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  try {
    const command = `[Console]::Write(([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds())`;
    const reported = execFileSync(powershell,['-NoProfile','-NonInteractive','-Command',command],
      {encoding:'utf8',windowsHide:true,timeout:4000,stdio:['ignore','pipe','pipe']}).trim();
    const startedAt = Number(reported);
    // A process created after the lock write cannot be its original owner.
    return Number.isSafeInteger(startedAt) && startedAt > Math.ceil(ownerRecordedAt);
  } catch {
    return !pidIsAlive(pid);
  }
}

function removeStaleDiscovery(directory) {
  const file = path.join(directory, 'connection.json');
  try {
    const connection = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (pidIsAlive(connection?.pid) &&
        !windowsProcessReplaced(connection.pid,fs.statSync(file).mtimeMs)) return false;
  } catch {
    // A partial discovery file cannot be used by a client and is safe to replace.
  }
  fs.rmSync(file, {force: true});
  return true;
}
async function bodyOf(req, maxBytes = 256 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''))
    throw apiError(415, 'JSON_REQUIRED', 'Use application/json');
  let bytes = 0,
    chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes)
      throw apiError(413, 'BODY_TOO_LARGE', `Request exceeds ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw apiError(400, 'INVALID_JSON', 'Invalid JSON object');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw apiError(400, 'INVALID_JSON', 'Expected a JSON object');
  return value;
}
function answerFor(questions, answer) {
  if (!Array.isArray(answer?.answers) || answer.answers.length !== questions.length)
    throw apiError(400, 'BAD_ANSWER', 'Answer every question exactly once');
  const seen = new Set();
  const answers = questions.map((q) => {
    const item = answer.answers.find((a) => a?.id === q.id);
    if (
      !item ||
      seen.has(item.id) ||
      !Array.isArray(item.selected) ||
      item.selected.some((s) => typeof s !== 'string' || !q.options?.some((o) => o.label === s)) ||
      new Set(item.selected).size !== item.selected.length ||
      (!q.multiSelect && item.selected.length > 1) ||
      (item.custom !== undefined && typeof item.custom !== 'string')
    )
      throw apiError(400, 'BAD_ANSWER', 'Invalid question id or selection');
    seen.add(item.id);
    return {
      id: item.id,
      selected: item.selected,
      ...(item.custom === undefined ? {} : {custom: item.custom}),
    };
  });
  return {answers};
}

/** Local-only transport. Adapter owns all domain behavior and permission checks. */
export async function startAgentApi({
  directory,
  adapter,
  port = 0,
  operationTimeoutMs = 86400000,
  log = () => {},
}) {
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const windows = process.platform === 'win32';
  const credentialPolicy = path.join(directory, 'credentials-acl-v1');
  let aclChanged = false;
  if (windows) aclChanged = windowsAcl.protectWindowsApiDirectory(directory);
  else {
    const dir = fs.lstatSync(directory);
    if (!dir.isDirectory() || dir.uid !== process.getuid()) throw Error('Unsafe API credential directory');
    for (let parent=path.dirname(fs.realpathSync(directory));;parent=path.dirname(parent)) {
      const stat=fs.statSync(parent);
      if (![0,dir.uid].includes(stat.uid) || ((stat.mode & 0o022) && !(stat.mode & 0o1000))) {
        const mode = (stat.mode & 0o7777).toString(8).padStart(4, '0');
        throw Error(
          `Unsafe parent of local API credential directory: ${parent} (mode ${mode}, uid ${stat.uid}). ` +
          'Use a profile path protected by the current user or root.',
        );
      }
      if (parent===path.dirname(parent)) break;
    }
    aclChanged = !!(dir.mode & 0o077);
    if (aclChanged) { fs.chmodSync(directory,0o700); fs.rmSync(credentialPolicy,{force:true}); }
    for (const name of windowsAcl.credentials) {
      const file = path.join(directory,name);
      const stat = fs.lstatSync(file,{throwIfNoEntry:false});
      if (!stat) continue;
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid) throw Error('Unsafe API credential file');
      if (stat.mode & 0o077) { fs.rmSync(credentialPolicy,{force:true}); fs.chmodSync(file,0o600); aclChanged = true; }
    }
  }
  // A host crash can leave the last port and PID behind even though no API is
  // listening. Remove that record before binding a new port so external clients
  // never keep retrying a dead endpoint while the UI is already open.
  removeStaleDiscovery(directory);
  const lock = path.join(directory, 'server.lock');
  try {
    fs.writeFileSync(lock, String(process.pid), {flag: 'wx', mode: 0o600});
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = fs.statSync(lock);
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (pidIsAlive(pid) && !windowsProcessReplaced(pid,owner.mtimeMs))
      throw Error('Agent API already owned by a live host');
    const active = fs.statSync(lock);
    if (active.ino!==owner.ino || active.mtimeMs!==owner.mtimeMs)
      throw Error('Agent API ownership changed while checking a stale lock');
    fs.unlinkSync(lock);
    fs.writeFileSync(lock, String(process.pid), {flag: 'wx', mode: 0o600});
  }
  const rotateCredentials = aclChanged || !fs.existsSync(credentialPolicy);
  if (rotateCredentials) {
    fs.rmSync(credentialPolicy, {force:true});
    for (const name of windowsAcl.credentials) fs.rmSync(path.join(directory, name), {force:true});
  }
  const token = credential(path.join(directory, 'token'));
  const approvalToken = credential(path.join(directory, 'approval-token'));
  const operatorToken = credential(path.join(directory, 'operator-token'));
  if (rotateCredentials) fs.writeFileSync(credentialPolicy, '1\n', {flag:'wx', mode:0o600});
  const opsDir = path.join(directory, 'operations');
  fs.mkdirSync(opsDir, {recursive: true, mode: 0o700});
  const records = new Map(),
    active = new Map(),
    sessions = new Set();
  const save = (op) => {
    op.updatedAt = new Date().toISOString();
    atomicJsonWrite(path.join(opsDir, op.id + '.json'), op);
  };
  for (const file of fs.readdirSync(opsDir).filter((f) => /^[a-f0-9]{64}\.json$/.test(f))) {
    const op = readJson(path.join(opsDir, file));
    if (!op || op.id + '.json' !== file) continue;
    if (!terminal.has(op.status)) {
      op.status = 'interrupted';
      delete op.question;
      op.error = {
        code: 'HOST_RESTARTED',
        message:
          'Host restarted; inspect durable EDA state before explicitly retrying with a new key. Work may already have run.',
      };
      save(op);
    }
    records.set(op.id, op);
  }
  function key(req) {
    const value = req.headers['idempotency-key'];
    if (typeof value !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(value))
      throw apiError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'Supply a unique Idempotency-Key; reuse it only for retries of the same request',
      );
    return value;
  }
  function startOperation(sessionId, name, args, requestKey, humanRequest) {
    if (!adapter.tools().some((tool) => tool.name === name))
      throw apiError(404, 'UNKNOWN_TOOL', 'Only the advertised EDA tools are callable');
    const id = sha(sessionId + '\0' + requestKey),
      requestHash = sha(canonical({name, args, ...(humanRequest ? {humanRequest} : {})}));
    const existing = records.get(id);
    if (existing) {
      if (existing.requestHash !== requestHash)
        throw apiError(409, 'IDEMPOTENCY_CONFLICT', 'Key already used for different arguments');
      return existing;
    }
    if (sessions.has(sessionId))
      throw apiError(
        409,
        'SESSION_BUSY',
        'An API operation already owns this session; poll its operation or cancel it',
      );
    if (active.size >= 32) throw apiError(429, 'TOO_MANY_OPERATIONS', 'Too many active operations');
    const op = {
      id,
      sessionId,
      tool: name,
      arguments: args,
      ...(humanRequest ? {humanRequest} : {}),
      requestHash,
      status: 'running',
      createdAt: new Date().toISOString(),
    };
    save(op);
    records.set(id, op);
    sessions.add(sessionId);
    const controller = new AbortController();
    const live = {controller, reply: null, done: null};
    active.set(id, live);
    const timer = setTimeout(
      () => controller.abort(Error('API operation deadline exceeded; inspect durable state')),
      operationTimeoutMs,
    );
    timer.unref?.();
    const ask = (request) =>
      new Promise((resolve, reject) => {
        controller.signal.throwIfAborted();
        const questionId = randomBytes(16).toString('hex');
        op.status = 'waiting_for_user';
        op.question = {id: questionId, questions: structuredClone(request.questions)};
        save(op);
        const signal = request.signal
          ? AbortSignal.any([controller.signal, request.signal])
          : controller.signal;
        const abort = () => {
          live.reply = null;
          delete op.question;
          reject(signal.reason || Error('Cancelled'));
        };
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener('abort', abort, {once: true});
        live.reply = (answer, expectedId) => {
          if (expectedId !== questionId || signal.aborted)
            throw apiError(409, 'STALE_QUESTION', 'Question is no longer pending');
          const validated = answerFor(request.questions, answer);
          signal.removeEventListener('abort', abort);
          live.reply = null;
          op.answers = [
            ...(op.answers || []),
            {
              questionId,
              answer: validated,
              source: 'external-human-relay',
              at: new Date().toISOString(),
            },
          ];
          op.status = 'running';
          delete op.question;
          save(op);
          resolve(validated);
        };
      });
    live.done = Promise.resolve()
      .then(() =>
        adapter.execute({
          sessionId,
          name,
          args,
          humanRequest,
          callId: 'api-' + id,
          signal: controller.signal,
          ask,
        }),
      )
      .then(
        (result) => {
          op.result = result;
          op.status = controller.signal.aborted
            ? 'cancelled'
            : result?.isError
              ? 'failed'
              : 'succeeded';
        },
        (error) => {
          op.status = controller.signal.aborted ? 'cancelled' : 'failed';
          op.error = {
            code: error.code || 'EXECUTION_FAILED',
            message: error.message || String(error),
          };
        },
      )
      .finally(() => {
        clearTimeout(timer);
        delete op.question;
        active.delete(id);
        sessions.delete(sessionId);
        save(op);
      });
    return op;
  }
  const server = http.createServer(async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.headers.origin || req.headers['sec-fetch-site'])
        throw apiError(403, 'BROWSER_FORBIDDEN', 'Use a native API client, not a browser');
      if (req.headers.host !== `127.0.0.1:${server.address().port}`)
        throw apiError(403, 'INVALID_HOST', 'Use the discovery URL verbatim');
      if (!sameSecret(req.headers.authorization, 'Bearer ' + token))
        throw apiError(401, 'UNAUTHORIZED', 'Bearer token required');
      const url = new URL(req.url, 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] !== 'v1') throw apiError(404, 'NOT_FOUND', 'Unknown endpoint');
      const limit = Number(url.searchParams.get('limit') || 100),
        offset = Number(url.searchParams.get('offset') || 0);
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 200 ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        throw apiError(400, 'INVALID_PAGE', 'Use offset >= 0 and limit 1..200');
      const route = parts.slice(1).join('/');
      if (inTrial() && !(
        (req.method==='GET' && ['health','sessions','tools'].includes(route)) ||
        (req.method==='POST' && route==='ui/environment-check' && !url.search)
      )) throw apiError(503,'COMPONENT_TRIAL','Desktop update checks are in progress');
      if(req.method==='POST'&&route==='maintenance/session-evidence'){
        if(!sameSecret(req.headers['x-eda-operator-token'],operatorToken))throw apiError(403,'OPERATOR_REQUIRED','Separate operator credential required');
        if(!adapter.purgeEvidence)throw apiError(503,'MAINTENANCE_UNAVAILABLE','Evidence maintenance unavailable');
        return send(200,await adapter.purgeEvidence(await bodyOf(req)));
      }
      if (route.startsWith('ui/')) {
        if (!adapter.ui) throw apiError(503, 'UI_UNAVAILABLE', 'UI bridge unavailable');
        if (!sameSecret(req.headers['x-eda-operator-token'], operatorToken))
          throw apiError(
            403,
            'OPERATOR_REQUIRED',
            'Full UI access requires the separate operator-token credential',
          );
        if (req.method === 'GET' && route === 'ui/capabilities')
          return send(200, adapter.ui.capabilities());
        if (req.method==='GET' && route==='ui/tool-catalog')
          return send(200,{tools:adapter.toolCatalog(url.searchParams.get('sessionId'))});
        if (req.method === 'GET' && route === 'ui/execution-timeline' && adapter.executionTimeline)
          return send(200, await adapter.executionTimeline(url.searchParams.get('sessionId'), url.searchParams.get('runId')));
        if (['GET','POST'].includes(req.method) && route==='ui/environment-check' && adapter.environmentCheck)
          return send(200,await adapter.environmentCheck(url.searchParams.get('sessionId'),req.method==='POST'));
        if (['GET','POST'].includes(req.method) && route==='ui/execution-target' && adapter.executionTarget)
          return send(200,await adapter.executionTarget(req.method==='POST'?await bodyOf(req):null));
        if (req.method==='POST' && route==='ui/ssh-evidence' && adapter.sshEvidence)
          return send(200,await adapter.sshEvidence(await bodyOf(req)));
        if (req.method === 'POST' && route === 'ui/call')
          return send(200, await adapter.ui.call(await bodyOf(req, 64 * 1024 * 1024), key(req)));
        if (['GET', 'HEAD'].includes(req.method) && route === 'ui/file') {
          const abort = new AbortController();
          const closed = () => abort.abort();
          res.on('close', closed);
          try {
            const response = await adapter.ui.file(url.search, req.method, abort.signal);
            res.writeHead(response.status, Object.fromEntries(response.headers));
            if (response.body) await pipeline(Readable.fromWeb(response.body), res);
            else res.end();
          } finally {
            res.off('close', closed);
          }
          return;
        }
        if (req.method === 'POST' && route === 'ui/streams')
          return send(201, adapter.ui.open(await bodyOf(req)));
        if (parts[2] === 'streams' && parts[3]) {
          if (req.method === 'GET' && parts.length === 4)
            return send(
              200,
              adapter.ui.poll(parts[3], Number(url.searchParams.get('cursor') || 0)),
            );
          if (req.method === 'POST' && parts.length === 5 && parts[4] === 'input')
            return send(200, adapter.ui.input(parts[3], await bodyOf(req)));
          if (req.method === 'DELETE' && parts.length === 4)
            return send(200, adapter.ui.closeStream(parts[3]));
        }
        if (req.method === 'POST' && route === 'ui/desktop') {
          const body = await bodyOf(req);
          const result = await adapter.ui.desktop(body, key(req));
          // Flush the durable job receipt to the caller before a native restart
          // terminates this Host. A same-key retry can dispatch a queued job.
          res.once('finish', () => adapter.ui.dispatchDesktop(result, body));
          return send(202, result);
        }
        if (
          req.method === 'GET' &&
          parts[2] === 'desktop' &&
          parts[3] === 'jobs' &&
          parts.length === 5
        )
          return send(200, adapter.ui.job(parts[4]));
        throw apiError(404, 'NOT_FOUND', 'Unknown UI API endpoint');
      }
      if (req.method === 'GET' && route === '')
        return send(200, {
          apiVersion: 1,
          transport: 'http-json',
          loopbackOnly: true,
          endpoints: [
            'GET /v1/ui/capabilities',
            'GET /v1/ui/execution-timeline?sessionId={id}&runId={optionalId}',
            'GET /v1/ui/environment-check?sessionId={optionalId}',
            'GET /v1/ui/tool-catalog?sessionId={id}',
            'POST /v1/ui/environment-check?sessionId={optionalId}',
            'GET /v1/ui/execution-target',
            'POST /v1/ui/execution-target',
            'POST /v1/ui/ssh-evidence',
            'GET /v1/ui/file?path={absolutePath}',
            'POST /v1/ui/call',
            'POST /v1/ui/streams',
            'GET /v1/ui/streams/{id}?cursor=0',
            'POST /v1/ui/streams/{id}/input',
            'DELETE /v1/ui/streams/{id}',
            'POST /v1/ui/desktop',
            'GET /v1/ui/desktop/jobs/{id}',
            'GET /v1/health',
            'GET /v1/tools',
            'GET /v1/projects',
            'GET /v1/sessions',
            'POST /v1/maintenance/session-evidence',
            'POST /v1/sessions',
            'GET /v1/sessions/{id}',
            'GET /v1/sessions/{id}/events',
            'POST /v1/sessions/{id}/tools',
            'POST /v1/sessions/{id}/file-review',
            'GET /v1/operations',
            'GET /v1/operations/{id}',
            'POST /v1/operations/{id}/answer',
            'POST /v1/operations/{id}/cancel',
          ],
          rules: {
            writes: 'Idempotency-Key required for session creation and tool calls',
            approval: 'Separate operator credential; relay actual human answers only',
            operations: '202 is acceptance, not completion; poll status and inspect result.isError',
            restart: 'Interrupted operations never replay automatically',
          },
        });
      if (req.method === 'GET' && route === 'health')
        return send(200, {apiVersion: 1, hostPid: process.pid, activeOperations: active.size, ...(inTrial()?{componentTrial:true,approvalGuard:adapter.trialApprovalDenied?.()===true}:{})});
      if (req.method === 'GET' && route === 'tools') return send(200, {tools: adapter.tools()});
      if (req.method === 'GET' && route === 'projects')
        return send(200, {projects: await adapter.projects()});
      if (req.method === 'GET' && route === 'sessions')
        return send(200, await adapter.sessions({offset, limit}));
      if (req.method === 'POST' && route === 'sessions') {
        const requestKey = key(req),
          body = await bodyOf(req);
        // EDA evidence is workspace-wide, while profiles have separate session
        // stores. Salt identities per API credential so two profiles reusing
        // a client key cannot inherit each other's confirmed task vault.
        const digest = sha(token + '\0' + requestKey).slice(0, 32);
        const sessionId =
          'session-' +
          [
            digest.slice(0, 8),
            digest.slice(8, 12),
            digest.slice(12, 16),
            digest.slice(16, 20),
            digest.slice(20),
          ].join('-');
        return send(
          201,
          await adapter.createSession({
            id: sessionId,
            cwd: body.cwd,
          }),
        );
      }
      if (parts[1] === 'sessions' && /^[A-Za-z0-9_-]{1,120}$/.test(parts[2] || '')) {
        const sessionId = parts[2];
        if (req.method === 'GET' && parts.length === 3)
          return send(200, await adapter.session(sessionId));
        if (req.method === 'GET' && parts[3] === 'events' && parts.length === 4)
          return send(200, await adapter.events(sessionId, {offset, limit}));
        if(req.method==='POST'&&parts[3]==='file-review'&&parts.length===4){
          if(!sameSecret(req.headers['x-eda-operator-token'],operatorToken))
            throw apiError(403,'OPERATOR_REQUIRED','Project file review requires an operator credential');
          return send(200,await adapter.fileReview(sessionId,await bodyOf(req)));
        }
        if (req.method === 'POST' && parts[3] === 'tools' && parts.length === 4) {
          const requestKey = key(req),
            body = await bodyOf(req);
          if (
            typeof body.name !== 'string' ||
            !body.arguments ||
            typeof body.arguments !== 'object' ||
            Array.isArray(body.arguments)
          )
            throw apiError(400, 'INVALID_CALL', 'Expected name and arguments object');
          if (body.name==='eda_apply_optimization' && body.arguments.direct===true &&
              !sameSecret(req.headers['x-eda-operator-token'],operatorToken))
            throw apiError(403,'OPERATOR_REQUIRED','Direct optimization requires an operator credential');
          if (body.humanRequest !== undefined) {
            if (
              !sameSecret(req.headers['x-eda-approval-token'], approvalToken) ||
              body.humanConfirmed !== true
            )
              throw apiError(
                403,
                'HUMAN_APPROVAL_REQUIRED',
                'Requirement changes require an actual human request and operator credential',
              );
            if (
              typeof body.humanRequest !== 'string' ||
              !body.humanRequest.trim() ||
              body.humanRequest.length > 12000
            )
              throw apiError(
                400,
                'INVALID_HUMAN_REQUEST',
                'Supply the actual current human requirement-change request',
              );
          }
          await adapter.session(sessionId);
          return send(
            202,
            startOperation(sessionId, body.name, body.arguments, requestKey, body.humanRequest),
          );
        }
      }
      if (req.method === 'GET' && route === 'operations') {
        const rows = [...records.values()]
          .filter(
            (op) =>
              !url.searchParams.has('sessionId') ||
              op.sessionId === url.searchParams.get('sessionId'),
          )
          .reverse();
        return send(200, {
          operations: rows
            .slice(offset, offset + limit)
            .map(({result, arguments: args, answers, ...summary}) => summary),
          total: rows.length,
        });
      }
      if (parts[1] === 'operations' && /^[a-f0-9]{64}$/.test(parts[2] || '')) {
        const op = records.get(parts[2]);
        if (!op) throw apiError(404, 'NOT_FOUND', 'Unknown operation');
        if (req.method === 'GET' && parts.length === 3) {
          const harness=adapter.operationStatus?.(op.sessionId,'api-'+op.id);
          return send(200,harness?{...op,harness}:op);
        }
        if (req.method === 'POST' && parts[3] === 'cancel' && parts.length === 4) {
          await bodyOf(req);
          active.get(op.id)?.controller.abort(Error('Cancelled by external API caller'));
          return send(202, {
            id: op.id,
            status: op.status,
            cancellationRequested: active.has(op.id),
            note: 'Cancellation is cooperative; inspect final state. Detached EDA runs require eda_cancel.',
          });
        }
        if (req.method === 'POST' && parts[3] === 'answer' && parts.length === 4) {
          if (!sameSecret(req.headers['x-eda-approval-token'], approvalToken))
            throw apiError(
              403,
              'HUMAN_APPROVAL_REQUIRED',
              'Separate operator approval credential required; do not auto-answer',
            );
          const body = await bodyOf(req);
          if (body.humanConfirmed !== true)
            throw apiError(
              400,
              'HUMAN_APPROVAL_REQUIRED',
              'Relay an actual human answer with humanConfirmed: true',
            );
          const live = active.get(op.id);
          if (!live?.reply) throw apiError(409, 'STALE_QUESTION', 'No pending question');
          live.reply(body.answer, body.questionId);
          return send(200, {id: op.id, status: op.status});
        }
      }
      throw apiError(404, 'NOT_FOUND', 'Unknown endpoint');
    } catch (error) {
      if (!res.headersSent)
        send(error.status || 500, {
          error: {code: error.code || 'INTERNAL_ERROR', message: error.message},
        });
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 2000;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (error) {
    fs.rmSync(lock, {force: true});
    throw error;
  }
  const connection = {
    apiVersion: 1,
    url: `http://127.0.0.1:${server.address().port}`,
    tokenFile: path.join(directory, 'token'),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    version: process.env.EDA_STUDIO_VERSION || null,
  };
  atomicJsonWrite(path.join(directory, 'connection.json'), connection);
  log(
    '[api] listening ' + connection.url + '; discovery=' + path.join(directory, 'connection.json'),
  );
  return {
    connection,
    async close() {
      for (const live of active.values()) live.controller.abort(Error('API host stopping'));
      await adapter.ui?.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await Promise.allSettled([...active.values()].map((live) => live.done));
      fs.rmSync(path.join(directory, 'connection.json'), {force: true});
      fs.rmSync(lock, {force: true});
    },
  };
}
