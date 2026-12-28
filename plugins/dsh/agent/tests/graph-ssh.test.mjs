import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import inventory from '../../../../engine/runner/engine-inventory.json' with {type: 'json'};
import {installCore, coreFor} from '../src/core-binding.mjs';
import {engineRunDir, runPaths} from '../src/runs.mjs';

const name = 'input/runs/flow/final/def/top.def';
const relative = 'attempt-01/' + name;
const def =
  'UNITS DISTANCE MICRONS 1000 ;\nNETS 1 ;\n- n + ROUTED metal1 ( 0 500 ) ( 2000 500 ) ;\nEND NETS\n';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fixture(t, {large = false, badDigest = false, offline = false, foreign = false} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-ssh-')));
  let core;
  t.after(async () => {
    await core?.db.close();
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 5});
  });
  const sessionId = 'owner',
    runId = 'run-markers',
    tag = 'markers';
  const session = {
    sessionId,
    workspace: root,
    dir: root,
    taskDir: path.join(root, 'task'),
    runsDir: path.join(root, 'sessions'),
    sessionFile: path.join(root, 'session.json'),
    runDir(id) {
      return path.join(this.runsDir, id);
    },
    task: () => ({
      id: 'task',
      version: 1,
      requirementHash: 'frozen',
      requirementsStatus: 'confirmed',
      confirmation: {sessionId},
      definition: {},
    }),
  };
  const run = runPaths(session, runId);
  const job = engineRunDir(root, tag);
  const work = path.join(job, 'attempt-01');
  const write = (file, value) => {
    const bytes =
      typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, bytes);
    return digest(bytes);
  };
  write(run.runFile, {
    runId,
    tag,
    sessionId: foreign ? 'other' : sessionId,
    begin: {flowProfile: {runtime: 'ssh'}},
  });
  write(run.stateFile, {status: 'failed', engineState: {attempt: 1}});
  const content = large ? def.padEnd(1024 * 1024 + 1, ' ') : def;
  const sha256 = badDigest ? '0'.repeat(64) : digest(content);
  const evidence = [
    ['verdict.json', {passed: false, artifacts: {def: {path: name, sha256}}}],
    [
      'workbench-evidence.json',
      {
        markerItems:
          '<item><category>METAL1</category><value>polygon: (0,0;1,0;1,1;0,1)</value></item>',
      },
    ],
    [
      'design-graph.json.gz',
      gzipSync(JSON.stringify({objects: [{id: 'instance:u', kind: 'instance'}]})),
    ],
  ].map(([file, data]) => ({path: file, sha: write(path.join(work, file), data)}));
  const snapshot = {id: 's', evidence, runId, tag, attempt: 1};
  const index = (row) =>
    write(path.join(job, 'ssh-artifacts.json'), {
      deferredFinal: row ? [{path: relative, bytes: content.length, ...row}] : [],
    });
  index({});
  // Run the actual diagnostic launcher against a local stand-in. It accepts
  // precisely one attempt path and never opens a network connection.
  const engine = path.join(root, 'desktop', 'eda');
  for (const file of inventory) write(path.join(engine, file), '');
  write(
    path.join(engine, 'orfs_ssh_bridge.py'),
    [
      'import sys,json',
      'from pathlib import Path',
      'action,profile,inventory,tag,relative=sys.argv[1:]',
      'assert action=="--artifact" and tag=="markers" and relative==' + JSON.stringify(relative),
      offline ? 'sys.exit("worker unavailable")' : '',
      'target=Path(__file__).parent/".runtime"/"runs"/tag/relative',
      'target.parent.mkdir(parents=True,exist_ok=True)',
      'target.write_bytes(bytes.fromhex("' + Buffer.from(def).toString('hex') + '"))',
      'print(json.dumps({"path":relative}))',
    ].join('\n'),
  );
  const store = {},
    tools = new Map();
  installCore({store, ctx: {}, register: ({name}, invoke) => tools.set(name, invoke)});
  core = coreFor(store, session);
  core.sync = core.readView = async () => ({pointers: {active: snapshot.id}, snapshot: [snapshot]});
  const query = (input, analysis = false) =>
    tools.get('graph_query')({input}, {session, analysis, exec: {agent: {id: sessionId}}});
  return {
    query,
    snapshot,
    index,
    file: path.join(job, relative),
    download: () => write(path.join(job, relative), content),
  };
}

test('graph queries hydrate and verify only the owned failed attempt DEF', async (t) => {
  const f = fixture(t);
  const items = await f.query({kind: 'instance', object: 'instance:u'});
  assert.equal(items.nodes[0].id, 'instance:u');
  assert.equal(fs.readFileSync(f.file, 'utf8'), def);
  const overlay = await f.query({kind: 'marker'});
  assert.deepEqual(overlay.nodes[0].nets, ['n']);
});

test('deferred DEF leaves a partial graph and an exact download action, then retries on the same snapshot', async (t) => {
  const f = fixture(t, {large: true});
  const result = await f.query({kind: 'instance'});
  assert.equal(result.nodes[0].kind, 'instance');
  assert.equal(result.meta.truncated, true);
  assert.deepEqual(result.next_action, {
    name: 'eda_ssh_evidence',
    arguments: {run: 'run-markers', action: 'download', path: relative},
  });
  assert.ok(!fs.existsSync(f.file));
  f.download();
  assert.deepEqual((await f.query({kind: 'marker'})).nodes[0].nets, ['n']);
});

test('unowned, unindexed, stale or analyst-only graph requests never trigger a DEF download', async (t) => {
  const f = fixture(t);
  f.snapshot.runId = 'run-foreign';
  await assert.rejects(f.query({}), /Unknown run/);
  f.snapshot.runId = 'run-markers';
  assert.equal((await f.query({}, true)).next_action.arguments.action, 'download');
  f.index(null);
  assert.equal((await f.query({})).next_action.arguments.refresh, true);
  f.index({sha256: '0'.repeat(64)});
  assert.equal((await f.query({})).next_action.arguments.refresh, true);
  assert.ok(!fs.existsSync(f.file));
});

test('a downloaded DEF cannot override its frozen verdict digest', async (t) => {
  const f = fixture(t, {badDigest: true});
  await assert.rejects(f.query({kind: 'marker'}), /digest differs/);
});

test('a mismatched session receipt cannot authorize a graph download', async (t) => {
  const f = fixture(t, {foreign: true});
  await assert.rejects(f.query({kind: 'marker'}), /SESSION_ISOLATION_REQUIRED/);
  assert.ok(!fs.existsSync(f.file));
});

test('an offline worker does not hide local instance data behind an SSH error', async (t) => {
  const f = fixture(t, {offline: true});
  const result = await f.query({kind: 'instance'});
  assert.equal(result.nodes[0].id, 'instance:u');
  assert.deepEqual(result.next_action, {
    name: 'eda_ssh_evidence',
    arguments: {run: 'run-markers', action: 'download', path: relative},
  });
  assert.ok(!fs.existsSync(f.file));
});
