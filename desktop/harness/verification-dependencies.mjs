// Freeze literal HDL includes reachable from the assertion testbench. Scan all
// conditional branches: changing a macro must not silently select an unfrozen test.
import fs from 'node:fs';
import path from 'node:path';
import {confined, digest} from './project.mjs';

function withoutComments(text) {
  // Preserve quoted strings (including // inside paths) and line boundaries.
  return text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (token) =>
    token.startsWith('"') ? token : token.replace(/[^\r\n]/g, ' '),
  );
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
