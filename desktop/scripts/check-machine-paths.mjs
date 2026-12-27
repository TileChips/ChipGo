import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const root = path.dirname(desktop);

const absolutePath = /(?<![\p{L}\p{N}_./\\])(?:[a-z]:[\\/]+(?=[\p{L}\p{N}_.])|\\{2,}[\p{L}\p{N}_.-]+\\+(?=[\p{L}\p{N}_.-])|\/\/[\p{L}\p{N}_.-]+\/(?=[\p{L}\p{N}_.-])|\/(?:mnt\/[a-z]|home|Users|Volumes|data|workspace|workspaces)\/)[\p{L}\p{M}\p{N}_.+~@$ \\/-]+/giu;

const examples = {
  'desktop/tests/machine-paths.test.js': ['C:/实验工程/版图/top.v', '//nas/share/项目/top.v',
    '/mnt/d/工程/版图/top.v', '/data/local-checkout/chip/top.v', '/workspace/测试/top.v',
    'D:/design/top.v', 'D:/design', 'C:/Users/'],
  'docs/zh/AGENT_API.md': ['D:/design', 'D:/designs/my-design', 'D:/design/top.v'],
  'engine/chipgo_engine/tests/test_stage_artifacts.py': ['D:/runs/dsh-example'],
  'desktop/tests/agent-api-discovery.test.js': ['Q:/ChipGO 测试应用', 'Q:/Windows'],
  'desktop/tests/chipgo-api.spec.js': ['D:/benchmark/clock-mirror'],
  'desktop/tests/chipgo-regression.test.js': ['D:/design', 'D:/design/top.v', 'D:/design/../secret', 'D:/design2/top.v'],
  'desktop/tests/data-dir.test.js': ['D:/data'],
  'plugins/dsh/workbench/tests/design-workbench.test.cjs': ['D:/live', 'D:/fresh', 'D:/blank', 'D:/tinyODIN', 'D:/design', 'D:/actual-chip'],
  'desktop/tests/dsh-confirmation.test.js': ['D:/profile/dsh-home/storages/session_projcache'],
  'desktop/tests/dsh-host-tools.test.js': ['D:/benchmark/original'],
  'desktop/tests/dsh-profile.test.js': ['D:/w'],
  'desktop/tests/dsh-session-export.test.js': ['D:/demo', 'C:/sessions/session.v4.jsonl'],
  'desktop/tests/dsh-session-store.test.js': ['C:/Windows'],
  'desktop/tests/dsh-spec-file.test.js': ['D:/project'],
  'desktop/tests/fixtures/workbench-preview.jsx': ['D:/ChipGO-preview'],
  'desktop/tests/toolchain-setup.test.js': ['C:/Example ChipGO/wsl-runtime.msi', 'C:/Example ChipGO/engine',
    '/mnt/c/Example ChipGO/volumes/ubuntu-runtime.tar', '/mnt/c/Example ChipGO/engine/desktop/eda/doctor.py'],
  'desktop/tests/update-launcher.test.js': ['C:/Temp/ChipGO-1.4.0.exe', 'C:/Temp/missing.exe', 'C:/Temp/blocked.exe'],
  'desktop/tests/workspace-detect.test.js': ['D:/data/dsh-home'],
};

function isExample(relative, candidate) {
  const normalized = candidate.replace(/^(?:\\){2,}/, '//').replace(/\\+/g, '/');
  if (relative === 'engine/chipgo_engine/tests/test_design_boundary.py' && /^\\{2}(?:pe|enable)/.test(candidate)) return true;
  if (relative === 'desktop/tests/dsh-host-tools.test.js' && candidate === String.raw`\\nendmodule\\n`) return true;
  return examples[relative]?.includes(normalized);
}

export function machinePaths(relative, line) {
  return [...line.matchAll(absolutePath)].filter(match => {
    if (match[0].startsWith('//') && /[a-z]+:$/.test(line.slice(0, match.index))) return false;
    const candidate = match[0].trim();
    if (/^\\{2,}r\\n$/.test(candidate)) return false;
    return !isExample(relative, candidate);
  }).map(match => match[0].trim());
}

function scan() {
  const list = (...args) => execFileSync('git', ['ls-files', '-z', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 10 * 1024 ** 2,
  }).split('\0').filter(Boolean);
  const files = new Set(list('--cached', '--others', '--exclude-standard'));
  files.delete('desktop/scripts/check-machine-paths.mjs');
  let findings = 0;
  for (const relative of files) {
    const file = path.join(root, relative);
    if (!fs.lstatSync(file, {throwIfNoEntry: false})?.isFile()) continue;
    const bytes = fs.readFileSync(file);
    if (bytes.includes(0)) continue;
    for (const [index, line] of bytes.toString('utf8').split(/\r?\n/).entries()) {
      if (!machinePaths(relative, line).length) continue;
      console.error(`${relative}:${index + 1}: development-machine path`);
      findings++;
    }
  }
  if (findings) process.exitCode = 1;
  else console.log('No known development-machine paths found in source and documentation.');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) scan();
