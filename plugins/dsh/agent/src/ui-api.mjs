import {sessionIdentity} from '../../shared/session-id.cjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {apiError} from './agent-api.mjs';
import {atomicJsonWrite, readJson} from './state.mjs';
import desktopContract from '../../shared/desktop-contract.cjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const schema = (codec) =>
  codec?.jsonSchema || {
    description:
      codec?.jsonSchemaError || codec?.typeSymbol || 'Validated by the live Harness gateway',
  };
const canonical = (value) =>
  JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );

// A real bounded uplink, including return(): gateway event streams release their
// unused uplink immediately. No fabricated Agent/Peer or private method calls.
function inbox() {
  let closed = false,
    waiting,
    bytes = 0;
  const items = [];
  return {
    push(value) {
      if (closed) throw apiError(409, 'UPLINK_CLOSED', 'This stream no longer accepts input');
      const size = Buffer.byteLength(JSON.stringify(value) ?? 'null');
      if (bytes + size > 1024 * 1024 || items.length >= 256)
        throw apiError(429, 'UPLINK_FULL', 'Wait for the stream to consume its input');
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        resolve({value, done: false});
      } else {
        items.push({value, size});
        bytes += size;
      }
    },
    next() {
      const item = items.shift();
      if (item) {
        bytes -= item.size;
        return Promise.resolve({value: item.value, done: false});
      }
      if (closed) return Promise.resolve({done: true});
      return new Promise((resolve) => {
        waiting = resolve;
      });
    },
    end() {
      closed = true;
      waiting?.({done: true});
      waiting = null;
    },
    return() {
      closed = true;
      items.length = 0;
      bytes = 0;
      waiting?.({done: true});
      waiting = null;
      return Promise.resolve({done: true});
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

// Only completed idempotency records rotate. A running record can outlive a
// crash and must keep blocking a second execution until explicitly reconciled.
export async function pruneUiReceipts(directory, active, {now=Date.now(),ttl=7*86400000,capacity=4096}={}) {
  const entries=await fs.promises.readdir(directory,{withFileTypes:true});
  const rows=[];
  for(let i=0;i<entries.length;i+=32){
    await Promise.all(entries.slice(i,i+32).map(async entry=>{
      if(!entry.isFile()||!/^[0-9a-f]{64}\.json$/.test(entry.name))return;
      const id=entry.name.slice(0,-5);
      if(active.has(id))return;
      const file=path.join(directory,entry.name);
      const stat=await fs.promises.lstat(file).catch(()=>null);
      if(stat?.isFile())rows.push({id,file,time:stat.mtimeMs});
    }));
  }
  rows.sort((a,b)=>b.time-a.time);
  let removed=0;
  for(let i=0;i<rows.length;i++){
    const {file,id,time}=rows[i];
    if((i<capacity && now-time<ttl)||active.has(id))continue;
    if(i%32===0)await new Promise(resolve=>setImmediate(resolve));
    try {
      const stat=fs.lstatSync(file);
      if(!active.has(id)&&stat.isFile()&&stat.mtimeMs===time&&readJson(file)?.status==='finished'){
        fs.unlinkSync(file);
        removed++;
      }
    }catch(error){if(error.code!=='ENOENT')throw error;}
  }
  return removed;
}

export function createUiApi({ctx, directory}) {
  const peer = ctx.connection.createPeer({principal: {kind: 'owner'}, interactions: 'answer'});
  const fetcher = ctx.connection.createSharedFetchHandler('/api');
  const streams = new Map();
  const calls = new Map();
  const receipts = path.join(directory, 'ui-receipts');
  fs.mkdirSync(receipts, {recursive: true, mode: 0o700});
  let sweep=null,finished=0;
  const rotate=()=>{
    if(!sweep)sweep=pruneUiReceipts(receipts,calls)
      .catch(error=>{if(error.code!=='ENOENT')console.warn('UI receipt rotation failed',error.code);})
      .finally(()=>{sweep=null;});
  };
  rotate();
  const nativeResults = path.join(directory, 'desktop-jobs');
  fs.mkdirSync(nativeResults, {recursive: true, mode: 0o700});
  const isDeleted = (value) => {
    if (typeof value !== 'string' || !/^(?:session-)?[a-f0-9-]{36}$/i.test(value)) return false;
    const tombstones = path.join(directory, 'deleted-sessions');
    const identity = sessionIdentity(value);
    try {
      return fs.readdirSync(tombstones).some(name =>
        /^session-[a-f0-9-]{36}\.json$/i.test(name) || /^[a-f0-9-]{36}\.json$/i.test(name)
          ? sessionIdentity(name.replace(/\.json$/i, '')) === identity
          : false,
      );
    } catch {
      return false;
    }
  };
  function rejectDeleted(value, field) {
    if (
      [
        'sessionId',
        'agentId',
        'parentSessionId',
        'childSessionId',
        'workspaceFileScopeId',
      ].includes(field) &&
      isDeleted(value)
    )
      throw apiError(
        410,
        'SESSION_DELETED',
        'This conversation was deleted; create a new conversation',
      );
    if (value && typeof value === 'object')
      for (const [key, child] of Object.entries(value)) rejectDeleted(child, key);
  }
  const endpoint = (name, mode) => {
    if (mode === 'stream' && name === '$events') return;
    if (mode === 'unary' && name === '$events/result') return;
    const descriptor = ctx.typert.local.list().find((d) => `${d.namespace}/${d.method}` === name);
    if (!descriptor || (descriptor.mode || 'unary') !== mode)
      throw apiError(
        404,
        'UNKNOWN_UI_METHOD',
        'Choose a published method of the matching mode from /v1/ui/capabilities',
      );
  };
  const getStream = (id) => {
    const stream = streams.get(id);
    if (!stream)
      throw apiError(
        410,
        'STREAM_GONE',
        'Stream expired or Host restarted; reopen and resynchronize',
      );
    stream.touched = Date.now();
    return stream;
  };
  const stop = (stream) => {
    stream.abort.abort(Error('API stream closed'));
    void stream.input.return();
  };
  const timer = setInterval(() => {
    for (const [id, stream] of streams)
      if (Date.now() - stream.touched > 120000) {
        stop(stream);
        streams.delete(id);
      }
  }, 15000);
  timer.unref();

  async function rpc(name, args, signal) {
    endpoint(name, 'unary');
    const response = await fetcher.fetch(
      new Request('http://127.0.0.1/api/' + name, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        signal,
        body: JSON.stringify({
          type: 'client-request',
          rpcId: randomUUID(),
          method: name,
          payload: {args},
        }),
      }),
      peer,
    );
    if (!response.ok) throw apiError(response.status, 'GATEWAY_ERROR', await response.text());
    if (response.headers.get('content-type')?.startsWith('multipart/')) {
      const form = await response.formData();
      // Preserve the official attachment metadata and bytes without coercing
      // binary fields into JSON objects. Clients can reconstruct by path.
      const parts = {};
      for (const [key, value] of form)
        parts[key] =
          typeof value === 'string'
            ? value
            : {
                encoding: 'base64',
                data: Buffer.from(await value.arrayBuffer()).toString('base64'),
                mediaType: value.type,
              };
      return {multipart: parts};
    }
    const result = (await response.json()).result;
    // A rename appends an event in memory. Persist it before a subsequent
    // archive, export or reload can detach the session and reopen its log.
    if (name === 'session/rename' && result.ok) {
      const agent = ctx.agents.get(args.request.sessionId);
      if (agent) await ctx.sessions.flush(agent.session);
    }
    if (name === 'session/list' && result.ok && Array.isArray(result.value?.items))
      result.value.items = result.value.items.filter((item) => !isDeleted(item.sessionId));
    return result;
  }

  async function once(key, body, action) {
    if (typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key))
      throw apiError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'UI commands require Idempotency-Key; use a new key for a new action',
      );
    const id = digest(key),
      hash = digest(canonical(body)),
      file = path.join(receipts, id + '.json');
    const old = readJson(file);
    if (old) {
      if (old.hash !== hash)
        throw apiError(409, 'IDEMPOTENCY_CONFLICT', 'Key already used for another UI command');
      if (calls.has(id)) return calls.get(id);
      if (old.status === 'finished') return old.result;
      throw apiError(
        409,
        'UI_CALL_INTERRUPTED',
        'Host stopped during this command. Inspect state before retrying with a new key; it may have executed',
      );
    }
    if (calls.size >= 32) throw apiError(429, 'TOO_MANY_CALLS', 'Too many pending UI commands');
    atomicJsonWrite(file, {hash, status: 'running'});
    const pending = Promise.resolve()
      .then(action)
      .then((result) => {
        atomicJsonWrite(file, {hash, status: 'finished', result});
        if(++finished%256===0)rotate();
        return result;
      })
      .finally(() => calls.delete(id));
    calls.set(id, pending);
    return pending;
  }

  return {
    capabilities() {
      return {
        credential: 'X-EDA-Operator-Token',
        methods: ctx.typert.local
          .list()
          .map((d) => ({
            endpoint: `${d.namespace}/${d.method}`,
            mode: d.mode || 'unary',
            description: d.description,
            parameters: d.parameters.map((p) => ({
              name: p.wire,
              required: !p.acceptsUndefined,
              schema: schema(p.codec),
            })),
            context:
              d.invocation.kind === 'context'
                ? {name: d.invocation.wire, schema: schema(d.invocation.codec)}
                : undefined,
            result: schema(d.result),
            uplink: d.uplink ? schema(d.uplink.codec) : undefined,
          }))
          .sort((a, b) => a.endpoint.localeCompare(b.endpoint)),
        events: {stream: '$events', answer: '$events/result', humanConfirmed: true},
        desktop: {
          available: typeof process.send === 'function',
          methods: desktopContract.methods,
          descriptions: desktopContract.descriptions,
          schemas: desktopContract.schemas,
          tabs: desktopContract.tabs,
          legacyTabs: desktopContract.legacyTabs,
          directorySelection:
            'Use directoryPicker methods or pass explicit absolute paths; no GUI dialog is needed',
        },
        limits: {
          streams: 32,
          streamIdleSeconds: 120,
          retainedFrames: 1000,
          retainedBytes: 4 * 1024 * 1024,
          callBodyBytes: 64 * 1024 * 1024,
        },
      };
    },
    async call(body, key) {
      endpoint(body.endpoint, 'unary');
      rejectDeleted(body.args);
      if (
        ['$events/result', 'userQuestions/answer'].includes(body.endpoint) &&
        body.humanConfirmed !== true
      )
        throw apiError(
          403,
          'HUMAN_APPROVAL_REQUIRED',
          'Relay an actual human answer with humanConfirmed:true',
        );
      return once(key, body, () =>
        rpc(
          body.endpoint,
          body.args || {},
          AbortSignal.any([peer.signal, AbortSignal.timeout(240000)]),
        ),
      );
    },
    file(query, method, signal) {
      return fetcher.fetch(
        new Request('http://127.0.0.1/api/file' + query, {method, signal}),
        peer,
      );
    },
    open(body) {
      endpoint(body.endpoint, 'stream');
      rejectDeleted(body.args);
      if (streams.size >= 32)
        throw apiError(429, 'TOO_MANY_STREAMS', 'Close an existing stream first');
      const id = randomUUID(),
        abort = new AbortController(),
        input = inbox();
      const stream = {
        id,
        abort,
        input,
        touched: Date.now(),
        frames: [],
        bytes: 0,
        next: 0,
        status: 'open',
      };
      streams.set(id, stream);
      stream.done = (async () => {
        try {
          const source = await ctx.typertGateway.wireStream.open(
            body.endpoint,
            {args: body.args || {}},
            input,
            peer,
            abort.signal,
          );
          for await (const value of source) {
            const json = JSON.stringify(value, (_key, v) =>
              v instanceof Uint8Array
                ? {encoding: 'base64', data: Buffer.from(v).toString('base64')}
                : v,
            );
            const bytes = Buffer.byteLength(json ?? 'null');
            if (bytes > 4 * 1024 * 1024)
              throw Error('Stream frame exceeds 4 MiB; use file download/export');
            stream.frames.push({cursor: stream.next++, value: JSON.parse(json ?? 'null'), bytes});
            stream.bytes += bytes;
            while (stream.frames.length > 1000 || stream.bytes > 4 * 1024 * 1024)
              stream.bytes -= stream.frames.shift().bytes;
          }
          stream.status = 'ended';
        } catch (error) {
          stream.status = abort.signal.aborted ? 'closed' : 'failed';
          stream.error = ctx.typertGateway.wireStream.failure(error);
        } finally {
          await input.return();
        }
      })();
      return {id, status: 'open', cursor: 0};
    },
    poll(id, cursor) {
      const stream = getStream(id);
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > stream.next)
        throw apiError(400, 'INVALID_CURSOR', 'Use the nextCursor returned by this stream');
      const earliest = stream.frames[0]?.cursor ?? stream.next;
      if (cursor < earliest)
        throw apiError(
          409,
          'STREAM_GAP',
          'Consumer fell behind; reopen and fetch a fresh baseline',
        );
      const frames = stream.frames.filter((f) => f.cursor >= cursor).slice(0, 100);
      return {
        id,
        status: stream.status,
        frames: frames.map(({bytes, ...f}) => f),
        nextCursor: frames.length ? frames.at(-1).cursor + 1 : cursor,
        error: stream.error,
      };
    },
    input(id, body) {
      const stream = getStream(id);
      if (body.end === true) stream.input.end();
      else stream.input.push(body.value);
      return {accepted: true};
    },
    closeStream(id) {
      const stream = getStream(id);
      stop(stream);
      streams.delete(id);
      return {closed: true};
    },
    async desktop(body, key) {
      if (!this.capabilities().desktop.methods.includes(body.method))
        throw apiError(404, 'UNKNOWN_DESKTOP_METHOD', 'Choose a published desktop method');
      if (typeof process.send !== 'function')
        throw apiError(
          503,
          'DESKTOP_UNAVAILABLE',
          'Start through the Electron shell (including --api-only)',
        );
      return once(key, body, async () => {
        if (body.method === 'delete-session') {
          const result = await rpc(
            'workspace/archiveSession',
            {request: {sessionId: body.arguments?.sessionId, stopActivity: true}},
            peer.signal,
          );
          if (!result.ok) return result;
        }
        const id = randomUUID();
        // Native jobs run in the parent and persist their result, including
        // deletion/restart jobs whose Host connection necessarily disappears.
        atomicJsonWrite(path.join(nativeResults, id + '.json'), {id, status: 'queued'});
        return {jobId: id, status: 'accepted', poll: '/v1/ui/desktop/jobs/' + id};
      });
    },
    dispatchDesktop(result, body) {
      if (!result.jobId) return;
      const file = path.join(nativeResults, result.jobId + '.json');
      if (readJson(file)?.status !== 'queued') return;
      const failed = (error) => {
        if (error)
          atomicJsonWrite(file, {
            id: result.jobId,
            status: 'failed',
            error: {code: 'NATIVE_DISCONNECTED', message: error.message},
          });
      };
      try {
        process.send(
          {
            type: 'eda-desktop-api',
            id: result.jobId,
            method: body.method,
            arguments: body.arguments,
          },
          failed,
        );
      } catch (error) {
        failed(error);
      }
    },
    job(id) {
      if (!/^[a-f0-9-]{36}$/.test(id)) throw apiError(400, 'INVALID_JOB', 'Invalid job id');
      const job = readJson(path.join(nativeResults, id + '.json'));
      if (!job) throw apiError(404, 'JOB_NOT_FOUND', 'Unknown native job');
      return job;
    },
    async close() {
      clearInterval(timer);
      for (const stream of streams.values()) stop(stream);
      await peer.dispose();
      streams.clear();
    },
  };
}
