import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import agent from './agent/package.json' with {type: 'json'};
import client from './workbench/package.json' with {type: 'json'};
import core from '../../core/package.json' with {type: 'json'};
import project from '../../package.json' with {type: 'json'};
import {platformFiles} from '../../engine/runner/platform-files.mjs';
import {compile} from './workbench/build.mjs';
import compatibility from './compatibility.json' with {type: 'json'};

const root = path.resolve(import.meta.dirname, '../..');
const {dsh} = compatibility;

function copy(stage, file, target = file) {
  const source = path.join(root, file);
  const output = path.join(stage, target);
  const info = fs.lstatSync(source);
  if (info.isDirectory()) {
    for (const name of fs.readdirSync(source)) {
      if (name === '__pycache__' || name === 'node_modules') continue;
      copy(stage, path.join(file, name), path.join(target, name));
    }
  } else if (info.isFile() && /\.(?:[cm]?js|json|py)$/.test(file)) {
    fs.mkdirSync(path.dirname(output), {recursive: true});
    fs.copyFileSync(source, output);
  }
}

function pack(stage, output, manifest) {
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'));
  fs.writeFileSync(
    path.join(stage, 'package.json'),
    JSON.stringify(
      {
        ...manifest,
        private: undefined,
        scripts: undefined,
        devDependencies: undefined,
        engines: {node: project.engines.node, dsh},
      },
      null,
      2,
    ) + '\n',
  );
  const [result] = JSON.parse(
    execFileSync(
      process.execPath,
      [
        process.env.npm_execpath,
        'pack',
        '--json',
        '--ignore-scripts',
        '--offline',
        '--pack-destination',
        output,
      ],
      {cwd: stage, encoding: 'utf8'},
    ),
  );
  return path.join(output, result.filename);
}

// Keep the module layout intact for file-backed policies, workers and detached
// supervisors. Only the host-side engine metadata travels with the plugin.
function packAgent(stage, output) {
  for (const file of [
    'plugins/dsh/community-agent.mjs',
    'plugins/dsh/check-compatibility.mjs',
    'plugins/dsh/compatibility.json',
    'plugins/dsh/agent/host.mjs',
    'plugins/dsh/agent/package.json',
    'plugins/dsh/agent/src',
    'plugins/dsh/shared',
    'engine/runner',
  ])
    copy(stage, file);
  for (const file of [
    ...platformFiles,
    'evidence-protocol.json',
    'flow-stages.json',
    'flow-providers.json',
    'implementation-parameters.json',
    'docker-identities.json',
    'orfs-lock.json',
    'power_window.py',
    'power_activity.py',
    'workload_sim.py',
  ])
    copy(stage, 'engine/chipgo_engine/' + file);
  for (const file of ['package.json', 'src'])
    copy(stage, 'core/' + file, 'node_modules/@chipgo/core/' + file);
  const entry = './plugins/dsh/community-agent.mjs';
  // Ship the lockfile-selected production libraries. Client and Host must not
  // fetch their own copy of DSH or depend on npm's current range selection.
  const {diff, yaml} = agent.dependencies;
  const dependencies = {'@chipgo/core': core.version, ...core.dependencies, diff, yaml};
  const modules = path.join(root, 'node_modules');
  const {packages} = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json')));
  const bundled = new Set([...Object.keys(core.dependencies), 'diff', 'yaml']);
  for (const name of bundled) {
    const record = packages['node_modules/' + name];
    if (!record?.integrity || name.startsWith('@deepseek-ai/') || record.hasInstallScript)
      throw Error('Review Community dependency: ' + name);
    const source = path.join(modules, name);
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json')));
    if (manifest.version !== record.version || manifest.name !== name)
      throw Error('Run npm ci before packaging ' + name);
    for (const dependency of Object.keys(record.dependencies || {})) bundled.add(dependency);
    fs.cpSync(source, path.join(stage, 'node_modules', name), {
      recursive: true,
      filter: (file) =>
        path.basename(file) !== 'node_modules' && !fs.lstatSync(file).isSymbolicLink(),
    });
  }
  return pack(stage, output, {
    ...agent,
    main: entry,
    exports: {'.': entry},
    dependencies,
    bundledDependencies: Object.keys(dependencies),
  });
}

export async function buildCommunity(output = path.join(root, 'dist/community')) {
  fs.mkdirSync(output, {recursive: true});
  const stage = fs.mkdtempSync(path.join(tmpdir(), 'chipgo-plugins-'));
  try {
    const web = path.join(stage, 'workbench');
    copy(web, 'plugins/dsh/workbench/lib/index.js', 'lib/index.js');
    fs.writeFileSync(path.join(web, 'lib/client.js'), await compile({community: true}));
    return [
      packAgent(path.join(stage, 'agent'), output),
      pack(web, output, {
        ...client,
        exports: {'.': client.exports['.'], './client': client.exports['./client']},
      }),
    ];
  } finally {
    fs.rmSync(stage, {force: true, recursive: true});
  }
}

if (import.meta.main) for (const file of await buildCommunity()) console.log(file);
