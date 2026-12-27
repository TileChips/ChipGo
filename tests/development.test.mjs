import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {clean} from '../scripts/clean.mjs';
import {imageIdentity} from '../toolchain/image-release.mjs';

function checkout(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'chipgo-clean-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  fs.mkdirSync(path.join(root, 'desktop/.runtime'), {recursive:true});
  return root;
}

test('clean only removes reproducible outputs, and dry-run leaves everything untouched', t => {
  const root = checkout(t);
  const files = ['desktop/.env.source','desktop/.runtime/session','desktop/.runtime/eda-runtime.json'];
  for (const name of files) fs.writeFileSync(path.join(root,name), name);
  clean(root, true);
  assert.ok(fs.existsSync(path.join(root,files[2])));
  clean(root, false);
  clean(root, false);
  assert.ok(!fs.existsSync(path.join(root,files[2])));
  for (const name of files.slice(0,2)) assert.equal(fs.readFileSync(path.join(root,name),'utf8'), name);
});

test('clean refuses linked parent directories before removing any output', t => {
  const root = checkout(t);
  fs.mkdirSync(path.join(root,'node_modules'));
  fs.symlinkSync(path.join(root,'desktop/.runtime'),path.join(root,'desktop/src'),'junction');
  assert.throws(() => clean(root,false), /link/);
  assert.ok(fs.existsSync(path.join(root,'node_modules')));
});

test('release pins the unique linux/amd64 child and verifies both OCI digests', () => {
  const repo = 'docker.io/example/chipgo-toolchain@';
  const entries = new Map();
  function add(value) {
    const data = Buffer.from(JSON.stringify(value));
    const id = 'sha256:' + createHash('sha256').update(data).digest('hex');
    entries.set(repo+id,data);
    return id;
  }
  const config = 'sha256:' + '1'.repeat(64);
  const digest = add({config:{digest:config}});
  const child = {platform:{os:'linux',architecture:'amd64'},digest};
  const index = add({manifests:[child,{platform:{os:'linux',architecture:'arm64'}}]});
  const lookup = ref => entries.get(ref);
  for (const id of [digest,index]) {
    const pin = imageIdentity(repo+id,lookup);
    assert.equal(pin.image, repo+digest);
    assert.deepEqual(pin.identities[digest],{manifest:digest,config});
  }
  assert.throws(() => imageIdentity(repo+'latest',lookup), /immutable/);
  assert.throws(() => imageIdentity(repo+add({manifests:[child,child]}),lookup), /Expected one/);
  entries.set(repo+digest,Buffer.from('{}'));
  assert.throws(() => imageIdentity(repo+index,lookup), /mismatch/);
});
