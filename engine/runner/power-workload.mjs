import fs from 'node:fs';
import path from 'node:path';
import {blocked, confined, digest} from './project.mjs';

const folder = 'tests/power/';
const bench = folder + 'tb.sv';
const manifest = folder + 'workload.json';
const pathError = 'POWER_WORKLOAD_REQUIRED: use a local relative workload path';

export function workloadScope(value = 'tb/dut') {
  if (typeof value !== 'string' || !/^[A-Za-z_][\w$]*(?:[./][A-Za-z_][\w$]*)+$/.test(value))
    throw Error('POWER_WORKLOAD_REQUIRED: supply a DUT instance path such as tb/dut');
  return value.replaceAll('.', '/');
}

export function workloadPath(value) {
  if (typeof value !== 'string' || !value || /[\\:\x00]/.test(value) ||
      value.split('/').some(part => !part || part === '.' || part === '..' || blocked(part))) {
    throw Error(pathError);
  }
  return value;
}

function existing(root, relative) {
  if (!root) return null;
  const file = confined(root, relative, true);
  return fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
}

function readManifest(file) {
  if (!file) return {};
  const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Error('Invalid power workload manifest');
  }
  return value;
}

export function admitPowerWorkload(root, previous, files, add) {
  // Explicit inputs override earlier admissions. Otherwise retain the frozen workload.
  const previousPolicy = readManifest(existing(previous, 'power-policy.json'));
  const find = relative => files.get(relative) ?? existing(previous, relative) ?? existing(root, relative);
  const freeze = (relative, source = find(relative)) => {
    if (!source) throw Error('POWER_WORKLOAD_REQUIRED: missing ' + relative);
    if (!files.has(relative)) add(source, relative);
  };
  freeze(bench);
  for (const relative of [folder + 'capture.svh', manifest]) {
    const source = find(relative);
    if (source) freeze(relative, source);
  }

  const workload = readManifest(files.get(manifest));
  workloadScope(workload.scope);
  if (workload.data_files !== undefined &&
      (!workload.data_files || typeof workload.data_files !== 'object' || Array.isArray(workload.data_files))) {
    throw Error('workload.json data_files must map simulation paths to project files');
  }
  const dataFiles = new Map();
  const freezeData = (runtime, relative) => {
    runtime = workloadPath(runtime);
    if (runtime.split('/')[0].toLowerCase() === 'power.vcd') throw Error(pathError);
    relative = workloadPath(relative);
    freeze(relative);
    dataFiles.set(runtime, relative);
  };
  const declaredData = Object.entries({...previousPolicy.data_files, ...workload.data_files});
  for (const [runtime, relative] of declaredData) {
    freezeData(runtime, relative);
  }

  const modelDir = confined(root, folder + 'models', true);
  const localModels = fs.existsSync(modelDir)
    ? fs.readdirSync(modelDir, {withFileTypes:true})
      .filter(entry => entry.isFile() && /\.s?v$/i.test(entry.name))
      .map(entry => folder + 'models/' + entry.name)
    : [];
  const simulationModels = [...new Set([...(previousPolicy.models ?? []), ...localModels])].sort();
  for (const model of simulationModels) freeze(workloadPath(model));

  const scanned = new Set();
  const scan = relative => {
    if (scanned.has(relative)) return;
    scanned.add(relative);
    const text = fs.readFileSync(files.get(relative), 'utf8')
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
        token => token.startsWith('"') ? token : '');
    for (const match of text.matchAll(/`include\s+"([^"\r\n]+)"/g)) {
      const name = workloadPath(match[1]);
      const include = [path.posix.join(path.posix.dirname(relative), name), folder + name].find(find);
      if (!include) throw Error('POWER_WORKLOAD_REQUIRED: missing HDL include ' + name);
      freeze(include);
      scan(include);
    }
    for (const match of text.matchAll(/\$readmem[hb]\s*\(\s*(?:"([^"\r\n]+)"\s*,)?/g)) {
      if (!match[1]) {
        if (!declaredData.length) {
          throw Error('POWER_WORKLOAD_REQUIRED: declare dynamic $readmemh/$readmemb inputs in tests/power/workload.json data_files');
        }
        continue;
      }
      const runtime = workloadPath(match[1]);
      if (dataFiles.has(runtime)) continue;
      const candidates = [folder + runtime, runtime, 'tests/data/' + runtime].filter(find);
      if (!candidates.length) {
        throw Error('POWER_WORKLOAD_REQUIRED: missing simulation data ' + runtime);
      }
      if (new Set(candidates.map(candidate => digest(find(candidate)))).size > 1) {
        throw Error('POWER_WORKLOAD_REQUIRED: resolve ambiguous simulation data in workload.json: ' + runtime + '.');
      }
      freezeData(runtime, candidates[0]);
    }
  };
  for (const source of [bench, ...simulationModels]) scan(source);
  return {method:'gate_vcd', data_files:Object.fromEntries(dataFiles), models:simulationModels,
    sources:[...scanned].sort()};
}
