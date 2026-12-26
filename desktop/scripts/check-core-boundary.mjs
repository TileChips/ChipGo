import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {isBuiltin} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const desktop = fileURLToPath(new URL('../', import.meta.url));
const root = path.join(desktop, 'agent-core');
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const manifest = read(path.join(root, 'package.json'));
const lock = read(path.join(root, 'package-lock.json'));
const app = read(path.join(desktop, 'package-lock.json'));
assert.deepEqual(manifest.dependencies, {ajv: app.packages[''].dependencies.ajv});
for (const [name, pkg] of Object.entries(lock.packages)) {
  if (!name) continue;
  assert.equal(pkg.integrity, app.packages[name]?.integrity, 'Core dependency mismatch: ' + name);
}

// Include modules reached via worker URLs and adapter entrypoints, too.
const sources = fs
  .readdirSync(root, {recursive: true})
  .filter((name) => !name.split(path.sep).includes('node_modules') && name.endsWith('.mjs'));
const {metafile} = await build({
  absWorkingDir: root,
  entryPoints: sources,
  outdir: 'build',
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
  metafile: true,
  packages: 'external',
  logOverride: {'unsupported-dynamic-import': 'error', 'unsupported-require-call': 'error'},
});
for (const [name, file] of Object.entries(metafile.inputs)) {
  const relative = path.relative(root, fs.realpathSync(path.resolve(root, name)));
  assert(!relative.startsWith('..') && !path.isAbsolute(relative), 'Import outside Core: ' + name);
  for (const dependency of file.imports) {
    if (!dependency.external || isBuiltin(dependency.path)) continue;
    assert(
      Object.hasOwn(manifest.dependencies, dependency.path),
      'Undeclared Core dependency: ' + dependency.path,
    );
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-core-'));
const env = {...process.env};
delete env.NODE_PATH;
delete env.NODE_OPTIONS;
function npm(cwd, ...args) {
  const cli =
    process.env.npm_execpath ||
    (process.platform === 'win32'
      ? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
      : null);
  return execFileSync(
    cli ? process.execPath : 'npm',
    [...(cli ? [cli] : []), ...args, '--ignore-scripts', '--no-audit', '--no-fund'],
    {env, cwd, encoding: 'utf8'},
  );
}
try {
  const [archive] = JSON.parse(npm(root, 'pack', '--json', '--pack-destination', temp));
  execFileSync('tar', ['-xzf', archive.filename], {cwd: temp});
  const cwd = path.join(temp, 'package');
  // npm pack excludes package-lock.json. Install only the locked production tree.
  fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(cwd, 'package-lock.json'));
  npm(cwd, 'ci', '--omit=dev', '--prefer-offline');
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import {Database, event, checked, AgentCore} from '@chipgo/core';
    import {createCore} from '@chipgo/core/api';
    import {dispatchFork} from '@chipgo/core/commands';
    const scope = {owner:'lead', task:'job', version:1, hash:'confirmed'};
    const request = {api:1, taskId:'job', version:1};
    assert.throws(()=>checked('snapshot',{}), /Invalid snapshot/);
    let db = new Database('./data',scope);
    await db.commit([event('pointer',{value:'s'},'active')]);
    await db.close();
    db = new Database('./data',scope);
    try {
      const runtime = new AgentCore(scope, db, {
        confirmedTask:()=>({definition:{}}), budget:()=>({attempts:{remaining:1}})
      });
      const ports = {
        loadScope:()=>scope, canRead:()=>true,
        readSummary:()=>runtime.execute('design_summary',{},{analysis:true})
      };
      const summary = await createCore(ports).summary(request);
      assert.equal(summary.pointers.active,'s');
      assert.deepEqual(summary.scope,scope);
      await assert.rejects(createCore({...ports,canRead:()=>false}).summary(request),/DENIED/);
      await assert.rejects(dispatchFork({...request,operationKey:'one',args:{}},
        {authorizeFork:()=>null,runOnce:()=>assert.fail('unauthorized fork')}),/DENIED/);
    } finally {
      await db.close();
    }
  `,
    ],
    {cwd, env, stdio: 'inherit'},
  );
  console.log('ChipGO Core independent package, imports, scope and state recovery passed.');
} finally {
  fs.rmSync(temp, {force: true, recursive: true});
}
