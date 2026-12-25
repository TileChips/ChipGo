// Native CLI client for Codex/other agents. Tokens never appear in arguments or output.
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {fetchLocalApi} from '../dsh-shell/api-connection.cjs';
import {discoverConnection} from './agent-api-discovery.mjs';

const {values} = parseArgs({
  options: {
    connection: {type: 'string'},
    method: {type: 'string', default: 'GET'},
    path: {type: 'string', default: '/v1/health'},
    json: {type: 'string'},
    'body-file': {type: 'string'},
    key: {type: 'string'},
    'human-answer': {type: 'boolean', default: false},
    operator: {type: 'boolean', default: false},
  },
});
let file;
try {
  if (!values.path.startsWith('/v1/'))
    throw Error('Use an API path beginning /v1/');
  const selected = await discoverConnection({connection: values.connection});
  file = selected.file;
  const headers = selected.headers;
  if (values.key) headers['Idempotency-Key'] = values.key;
  if (values.operator) headers['X-EDA-Operator-Token'] = fs.readFileSync(path.join(path.dirname(file), 'operator-token'), 'utf8').trim();
  if (values['human-answer'])
    headers['X-EDA-Approval-Token'] = fs
      .readFileSync(path.join(path.dirname(file), 'approval-token'), 'utf8')
      .trim();
  if (values.json && values['body-file']) throw Error('Choose --json or --body-file');
  const body = values['body-file'] ? fs.readFileSync(values['body-file'], 'utf8') : values.json;
  if (body !== undefined) {
    JSON.parse(body);
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetchLocalApi(selected, values.path, {
    method: values.method,
    headers,
    body,
    // Docker service, image inspection and deep probes have separate deadlines.
    signal: AbortSignal.timeout(values.path === '/v1/ui/environment-check' ? 120000 : 30000),
  });
  const output = await response.text();
  process.stdout.write(output + '\n');
  let value;
  try { value = JSON.parse(output); } catch {}
  if (!response.ok || value?.ok === false || value?.error) process.exitCode = 1;
} catch (error) {
  process.stderr.write(
    `Agent API: ${error.message}\n${file ? `Discovery: ${file}\n` : ''}Start ChipGO first, or pass --connection to its discovery file.\n`,
  );
  process.exitCode = 1;
}
