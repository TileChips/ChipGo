import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const surfaces = [
  [/conversation|chat/, 'dsh-conversation-layout'],
  [/sidebar|session-panel/, 'sidebar-collapse'],
  [/theme|settings-general/, 'appearance'],
  [/settings-models|settings-account/, 'model-setup'],
  [/workspace|deliverables/, 'workbench-prefetch'],
];
const smoke = 'dsh-client-plugin';

// Comparison reads only data, never scripts from the candidate.
export function reviewPlan({changed, missing, selectors, versions, validationError}) {
  const delta = [...changed, ...missing, ...selectors.missing, ...selectors.added, ...versions];
  return {
    blocked: Boolean(validationError || missing.length || selectors.missing.length),
    priorityUI: [
      smoke,
      ...surfaces
        .filter(([pattern]) => delta.some((key) => pattern.test(key)))
        .map(([, name]) => name),
    ],
    stock: 'not-run',
    desktop: 'not-run',
  };
}

function stockStatus(result) {
  if (result.cleanTree !== true || result.guard !== true || result.workspaceStop !== true)
    return 'failed';
  if (result.promptIsolation === true) return 'passed';
  // Only this previously reviewed stock pin needs the prompt adapter.
  if (result.dsh === '0.4.0-alpha.1' && result.promptIsolation === false)
    return 'requires-prompt-adapter';
  return 'failed';
}

function run(args, capture = false) {
  const env = {...process.env};
  for (const key of [
    'EDA_TEST_EXE',
    'EDA_STUDIO_TEST_DATA',
    'EDA_WORKSPACE',
    'ELECTRON_RUN_AS_NODE',
    'CHIPGO_STOCK_PROBE',
    'DSH_HOME',
  ])
    delete env[key];
  const child = spawnSync(process.execPath, args, {
    cwd: path.resolve(import.meta.dirname, '..'),
    env,
    stdio: ['ignore', capture ? 'pipe' : 2, 2],
    encoding: 'utf8',
    timeout: 900_000,
  });
  if (child.error) throw child.error;
  if (child.signal || (!capture && child.status !== 0))
    throw Error(args[0] + ' failed (' + (child.signal ?? child.status) + ')');
  return child;
}

export function qualify(ui, execute = run) {
  const result = {static: 'not-run', stock: 'not-run', managed: 'not-run', ui: 'not-run'};
  let stage = 'static';
  try {
    execute(['scripts/harness-version.mjs']);
    execute(['scripts/harness-report.mjs']);
    result.static = 'passed';
    stage = 'stock';
    const probe = execute(['scripts/probe-clean-harness.mjs'], true);
    result.capabilities = JSON.parse(probe.stdout);
    result.stock = stockStatus(result.capabilities);
    const expected = result.stock === 'requires-prompt-adapter' ? 1 : 0;
    if (result.stock === 'failed' || probe.status !== expected)
      throw Error('Unexpected stock capabilities');
    stage = 'managed';
    execute(['scripts/build-eda-client.mjs']);
    execute([
      '--test',
      '--test-concurrency=1',
      'tests/harness-compat.test.js',
      'tests/dsh-confirmation.test.js',
    ]);
    result.managed = 'passed';
    if (ui) {
      stage = 'ui';
      const suites = [smoke, ...surfaces.map(([, name]) => name)];
      execute([
        fileURLToPath(import.meta.resolve('@playwright/test/cli')),
        'test',
        ...suites.map((name) => 'tests/' + name + '.spec.js'),
        '--workers=1',
      ]);
      result.ui = 'passed';
    }
  } catch (error) {
    result[stage] = 'failed';
    result.error = error.message;
  }
  return result;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--ui'))
    throw Error('Use npm run harness:qualify [-- --ui] in a reviewed checkout');
  const result = qualify(args.length > 0);
  console.log(JSON.stringify(result, null, 2));
  if (result.error) process.exitCode = 1;
}
