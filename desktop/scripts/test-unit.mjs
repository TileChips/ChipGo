// Keep model, Docker and PDK integration tests separate from the portable
// policy, evidence and lifecycle checks in default CI.
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {readdirSync, realpathSync, mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const suites = [
  'agent-core',
  'desktop-components',
  'agent-audit',
  'agent-api-discovery',
  'machine-paths',
  'core',
  'flow-registry',
  'harness-engineering',
  'external-recovery',
  'release',
  'toolchain-setup',
  'image-upgrade',
  'registry',
  'docker-runtime',
  'setup-qualification',
  'access-review',
  'credential-boundary',
  'recovery',
  'admission-recovery',
  'verification-dependencies',
  'design-workbench',
  'decision-evidence',
  'dsh-profile',
  'harness-compat',
  'harness-report',
  'harness-adapters',
  'default-workspace',
  'startup-overlay',
  'font-stack',
  'dsh-startup',
  'dsh-host-tools',
  'dsh-lifecycle-regression',
  'dsh-confirmation',
  'task-cost',
  'acceptance-readiness',
  'reference-workflow',
  'sdc-workflow',
  'execution-recovery',
  'execution-timeline',
  'common-flow-recovery',
  'trajectory-framework',
  'rtl-feedback',
  'dsh-agent-api',
  'dsh-ui-api',
  'dsh-read-model',
  'dsh-file-reader',
  'editor-launcher',
  'workbench-projection',
  'dsh-spec-file',
  'dsh-session-store',
  'dsh-session-export',
  'update-notice',
  'workbench-format',
  'workbench-decisions',
  'workbench-cache',
  'liquid-optics',
  'engineering-evidence',
  'chipgo-regression',
  'build-jobs',
  'command-evidence',
  'constraint-provenance',
  'data-dir',
  'project-evidence',
  'update-launcher',
  'verification-policy',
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
const group = process.argv[2] || 'unit';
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
const result = spawnSync(
  process.execPath,
  ['--test', '--test-concurrency=1', ...groups[group].map((name) => `tests/${name}${suffix}`)],
  {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: 'inherit',
    env: {...process.env, TEMP: temp, TMP: temp, TMPDIR: temp},
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
