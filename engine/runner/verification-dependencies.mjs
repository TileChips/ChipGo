// Freeze literal HDL includes reachable from the assertion testbench. Scan all
// conditional branches: changing a macro must not silently select an unfrozen test.
import fs from 'node:fs';
import path from 'node:path';
import {blocked, confined, digest} from './project.mjs';
import {inputLimits} from './inputs.mjs';
import {readFileWithin} from './file-bytes.cjs';
import {isGeneratedInput} from './design-paths.mjs';

function withoutComments(text) {
  // Preserve quoted strings (including // inside paths) and line boundaries.
  return text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (token) =>
    token.startsWith('"') ? token : token.replace(/[^\r\n]/g, ' '),
  );
}

// ORFS reads literal RTL includes and memory initialization files independently
// of the power testbench. Keep their project paths in the immutable input. Do
// not evaluate HDL expressions, expand environment variables or run Tcl here.
export function collectRtlDependencies(root, config, files) {
  const patterns = config.VERILOG_FILES.map((value) => value.slice(5));
  const directories = (config.VERILOG_INCLUDE_DIRS ?? []).map((value) => value.slice(5));
  const sources = new Set(
    [...files.keys()].filter((name) => patterns.some((pattern) => path.matchesGlob(name, pattern))),
  );
  let bytes = 0;
  for (const name of sources) {
    const data = readFileWithin(files.get(name), inputLimits.fileBytes);
    if (!data || (bytes += data.length) > inputLimits.bytes || sources.size > inputLimits.files)
      throw Error('Input limit exceeded while reading RTL dependencies at ' + name);
    if (!data.includes('`include') && !data.includes('$readmem')) continue;
    const text = withoutComments(data.toString('utf8'));
    const literals =
      /"(?:\\.|[^"\\])*"|`include\s+"([^"\r\n]+)"|\$readmem[hb]\s*\(\s*"([^"\r\n]+)"/g;
    for (const match of text.matchAll(literals)) {
      if (!match[1] && !match[2]) continue;
      const reference = (match[1] || match[2]).replaceAll('\\', '/');
      if (/^\/|[:\0]/.test(reference) || reference.split('/').some(blocked))
        throw Error('Invalid or restricted RTL dependency: ' + reference);
      const candidates = new Map();
      const bases = new Set([path.posix.dirname(name), '.', ...(match[1] ? directories : [])]);
      for (const dir of bases) {
        const relative = path.posix.join(dir, reference);
        if (relative === '..' || relative.startsWith('../')) continue;
        if (isGeneratedInput(relative)) throw Error('Reserved RTL dependency: ' + relative);
        const file = files.get(relative) ?? confined(root, relative, true);
        const stat = fs.statSync(file, {throwIfNoEntry: false});
        if (!stat?.isFile()) continue;
        if (stat.size > inputLimits.fileBytes) throw Error('Input limit exceeded at ' + relative);
        if (match[2] && !files.has(relative) && (bytes += stat.size) > inputLimits.bytes)
          throw Error('Input limit exceeded at ' + relative);
        candidates.set(relative, file);
      }
      if (!candidates.size)
        throw Error('DESIGN_INPUT_MISSING: ' + name + ' references ' + reference);
      if (candidates.size > 1 && new Set([...candidates.values()].map(digest)).size > 1)
        throw Error('Ambiguous RTL dependency: ' + name + ' references ' + reference);
      for (const [relative, file] of candidates) {
        if (files.size >= inputLimits.files && !files.has(relative))
          throw Error('Input limit exceeded at ' + relative);
        files.set(relative, file);
        if (match[1]) sources.add(relative);
      }
    }
  }
}

export function verificationDependencies(root, testbench, config) {
  root = fs.realpathSync(root);
  const directories = [
    '.',
    ...(config.VERILOG_INCLUDE_DIRS || []).map((value) => {
      if (typeof value !== 'string' || !value.startsWith('dir::'))
        throw Error('Verification include directories must stay inside the input snapshot');
      return value.slice(5);
    }),
  ];
  const visited = new Set();
  const hashes = {};
  const visit = (relative) => {
    const file = confined(root, relative);
    const name = path.relative(root, file).replaceAll('\\', '/');
    if (visited.has(name)) return;
    if (visited.size >= 1000) throw Error('Verification dependencies exceed 1000 files');
    visited.add(name);
    if (fs.statSync(file).size > 8 * 1024 * 1024)
      throw Error('Verification dependency exceeds 8 MB: ' + name);
    const text = withoutComments(fs.readFileSync(file, 'utf8'));
    for (const match of text.matchAll(/`include\b([^\r\n]*)/g)) {
      const literal = /^\s*"([^"\r\n]+)"\s*$/.exec(match[1]);
      if (!literal)
        throw Error(
          'Use a standalone literal `include for verification dependencies. Dynamic macros are unsupported: ' +
            name,
        );
      const include = literal[1];
      if (
        path.isAbsolute(include) ||
        /^[A-Za-z]:/.test(include) ||
        include.split(/[\\/]/).includes('..')
      ) {
        throw Error('Verification dependency outside scope: ' + include);
      }
      // Include resolution differs between simulators. Reject ambiguity rather
      // than freezing one file while the compiler actually reads another.
      const candidates = new Set();
      for (const dir of new Set([path.dirname(name), ...directories])) {
        const candidate = confined(root, path.join(dir, include), true);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) candidates.add(candidate);
      }
      if (candidates.size !== 1)
        throw Error('Missing or ambiguous verification dependency: ' + include);
      const dependency = [...candidates][0];
      const rel = path.relative(root, dependency).replaceAll('\\', '/');
      hashes[rel] = digest(dependency);
      visit(rel);
    }
  };
  visit(testbench);
  return Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)));
}
