import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {confined} from '../../../../engine/runner/api/projects.mjs';
import {atomicJsonWrite, readJson} from './state.mjs';

const ordinal = n => `attempt-${String(n).padStart(2, '0')}`;
const sameHashes = (left, right) => Boolean(left && right &&
  Object.keys(left).length === Object.keys(right).length &&
  Object.entries(left).every(([file, hash]) => right[file] === hash));

async function fileHash(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// An attempt can be stopped after CTS was restored, before routing publishes a
// fresh CTS seal. The original seal still identifies the verified CTS artifacts.
export async function sealReusedCts(job, attempt) {
  const work = confined(job, ordinal(attempt));
  const receipt = readJson(confined(work, 'checkpoint-reuse.json', true));
  if (receipt?.stage !== 'cts' || receipt.source_run !== undefined ||
      !Number.isSafeInteger(receipt.source_attempt) ||
      receipt.source_attempt < 1 || receipt.source_attempt >= attempt) return false;

  const source = confined(job, ordinal(receipt.source_attempt));
  const record = confined(source, 'checkpoints/cts.json');
  const manifest = readJson(record);
  const inputs = readJson(confined(work, 'input-lock.json'));
  if (manifest?.schema !== 1 || manifest.stage !== 'cts' ||
      manifest.completed !== receipt.completed || !manifest.files?.[manifest.odb] ||
      !sameHashes(manifest.files, receipt.files) ||
      await fileHash(record) !== receipt.manifest_sha256)
    throw Error('Reused CTS checkpoint does not match the original seal');

  const frozen = ({'config.json': _config, ...files}) => files;
  if (!manifest.inputs || !inputs?.['config.json'] ||
      !sameHashes(frozen(manifest.inputs), frozen(inputs)))
    throw Error('Reused CTS checkpoint inputs have changed');
  for (const [file, hash] of Object.entries(inputs)) {
    if (await fileHash(confined(path.join(work, 'input'), file)) !== hash)
      throw Error('Reused CTS input hash mismatch: ' + file);
  }
  for (const [file, hash] of Object.entries(manifest.files)) {
    if (await fileHash(confined(work, file)) !== hash)
      throw Error('Reused CTS artifact hash mismatch: ' + file);
  }
  // Keep the original execution configuration so the engine can check whether
  // the stopped attempt's effective changes were downstream of CTS.
  atomicJsonWrite(confined(work, 'checkpoints/cts.json', true), {...manifest, inputs});
  return true;
}
