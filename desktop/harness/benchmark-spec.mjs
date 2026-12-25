import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {oracleFiles as normalizedOracleFiles} from './oracle-identity.mjs';

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const canonical = (value) => JSON.stringify(value, (_, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item);

export class BenchmarkSpec {
  constructor(data) { this.data = Object.freeze({...data}); }
  get(key, fallback = null) { return this.data[key] ?? fallback; }
  toJSON() { return {...this.data, ...Object.fromEntries(Object.entries(this).filter(([key]) => key !== 'data'))}; }
}

export function expectedChecks(...values) {
  for (const value of values) {
    if (Number.isInteger(value) && value >= 0) return value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const key of ['expected_checks', 'check_count', 'test_count', 'checks']) {
        const found = expectedChecks(value[key]);
        if (found != null) return found;
      }
    }
    if (typeof value === 'string') {
      const match = value.match(/\bchecks\s*[=:]\s*(\d+)|\b(\d+)\s+checks\b/i);
      if (match) return Number(match[1] || match[2]);
    }
  }
  return null;
}

export function buildBenchmarkSpec({dir, config, contract, requirements = null}) {
  const expected = expectedChecks(contract, requirements?.definition, requirements?.acceptanceScope);
  const testbench = contract?.testbench ? path.resolve(dir, contract.testbench) : null;
  const oracleFiles = [];
  if (testbench && fs.existsSync(testbench)) oracleFiles.push([contract.testbench, sha(testbench)]);
  for (const item of normalizedOracleFiles(contract || {})) {
    const source = typeof item === 'string' ? item : item.source;
    if (!source) continue;
    const file = path.resolve(dir, source);
    if (fs.existsSync(file)) oracleFiles.push([source, sha(file)]);
  }
  const oracleHash = crypto.createHash('sha256').update(canonical({files: oracleFiles.sort(), declared: contract?.test_vector_hash || contract?.vector_hash || null})).digest('hex');
  return new BenchmarkSpec({
    schema: 1,
    top: config?.DESIGN_NAME || null,
    clock_port: config?.CLOCK_PORT || null,
    period: config?.CLOCK_PERIOD ?? null,
    expected_checks: expected,
    config_hash: crypto.createHash('sha256').update(canonical(config || {})).digest('hex'),
    oracle_hash: oracleHash,
    contract_hash: crypto.createHash('sha256').update(canonical(contract || {})).digest('hex'),
    contract: contract || {},
  });
}

export function writeBenchmarkSpec(dir, spec) {
  fs.writeFileSync(path.join(dir, 'benchmark-spec.json'), JSON.stringify(spec, null, 2) + '\n');
  return spec;
}
