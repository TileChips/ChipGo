// Hash actual frozen bytes. Never repair a declared hash or normalize test data.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {confined} from './project.mjs';
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function oracleFiles(contract = {}) {
  const data = contract.data_files || [];
  return Array.isArray(data)
    ? data.map(item => typeof item === 'string' ? {source:item,target:item} : item)
    : Object.entries(data).map(([target, source]) => ({target,source}));
}

export function validateOracleIdentity(dir, contract = {}) {
  const errors = [];
  const files = oracleFiles(contract);
  const hashes = [];
  const targets = new Set();
  for (const item of files) {
    try {
      const file = confined(dir, item.source);
      if (!item.target || path.isAbsolute(item.target) || item.target.split(/[\\/]/).includes('..') || targets.has(item.target)) throw Error('invalid/duplicate target');
      targets.add(item.target);
      const actual = sha(file);
      hashes.push(actual);
      if (item.sha256 && item.sha256 !== actual) errors.push('data_hash:'+item.source);
    } catch { errors.push('data_file:'+item.source); }
  }
  const declared = contract.test_vector_hash || contract.vector_hash;
  if (declared) {
    // Legacy single-vector digest; multi-file packages bind every file through
    // data_files.sha256 and the immutable package manifest instead.
    if (!files.length && contract.testbench) {
      try { hashes.push(sha(confined(dir,contract.testbench))); } catch {}
    }
    if (!/^[a-f0-9]{64}$/.test(declared) || !hashes.includes(declared)) errors.push('vector_hash');
  }
  return {valid:!errors.length, errors};
}

export function assertOracleIdentity(dir, contract) {
  const result = validateOracleIdentity(dir, contract);
  if (!result.valid) throw Error('ORACLE_IDENTITY_INVALID: '+result.errors.join(', '));
}
