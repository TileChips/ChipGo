// Keep model, Docker and PDK integration tests separate from the portable
// policy, evidence and lifecycle checks in default CI.
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {readdirSync, realpathSync, mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const suites = [
  'agent-core',
  'desktop-components',
  'agent-api-discovery',
  'machine-paths',
  'core',
  'flow-registry',
  'external-recovery',
  'release',
  'toolchain-setup',
  'image-upgrade',
  'registry',
  'docker-runtime',
  'setup-qualification',
  'access-review',
  'credential-boundary',
  'dsh-profile',
  'harness-compat',
  'harness-report',
  'harness-adapters',
  'startup-overlay',
  'font-stack',
  'dsh-startup',
  'dsh-host-tools',
  'dsh-confirmation',
  'execution-recovery',
  'execution-timeline',
  'dsh-agent-api',
  'dsh-ui-api',
  'dsh-read-model',
  'editor-launcher',
  'dsh-spec-file',
  'dsh-session-store',
  'dsh-session-export',
  'update-notice',
  'workbench-format',
  'engineering-evidence',
  'chipgo-regression',
  'constraint-provenance',
  'data-dir',
  'project-evidence',
  'update-launcher',
  'workbench-boundary',
  'workbench-evidence',
  'workbench-review-fixes',
  'workspace-detect',
];
const integration = [
  'features-070',
  'input-integrity',
  'simulation-recovery',
  'transport-recovery',
  'oracle',
  'project',
  'task',
];
const legacy = [
  'adapter',
  'changes',
  'composer',
  'layout',
  'main-resilience',
  'metrics',
  'power',
  'session-runtime',
  'store',
  'task-revision',
  'titles',
];

const groups = {unit: suites, integration, legacy};
const target = process.argv[2] || 'unit';
const group = target === 'desktop' ? 'unit' : target;
if (!Object.hasOwn(groups, group)) throw new Error(`Unknown desktop test group: ${group}`);

const suffix = '.test.js';
const testFiles = readdirSync(new URL('../tests/', import.meta.url))
  .filter((name) => name.endsWith(suffix))
  .map((name) => name.slice(0, -suffix.length));
const declared = Object.values(groups).flat();
const unclassified = testFiles.filter((name) => !declared.includes(name));
const missing = declared.filter((name) => !testFiles.includes(name));
if (unclassified.length || missing.length || new Set(declared).size !== declared.length) {
  throw new Error(
    `Desktop tests must belong to one group. Unclassified: ${unclassified.join(', ')}. Missing: ${missing.join(', ')}.`,
  );
}
mkdirSync(new URL('../.runtime/', import.meta.url), {recursive: true});
const temp = realpathSync.native(tmpdir());
// CI and the historical test:unit command still exercise every portable suite.
const files = groups[group].map((name) => 'tests/' + name + suffix);
if (target === 'unit') {
  for (const dir of [
    '../engine/tests/runner',
    '../plugins/dsh/agent/tests',
    '../plugins/dsh/workbench/tests',
  ]) {
    for (const file of readdirSync(new URL('../' + dir + '/', import.meta.url)).sort()) {
      if (/\.test\.[cm]js$/.test(file)) files.push(dir + '/' + file);
    }
  }
}
const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  stdio: 'inherit',
  env: {...process.env, TEMP: temp, TMP: temp, TMPDIR: temp},
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
