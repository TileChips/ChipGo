const {sessionIdentity} = require('../../plugins/dsh/shared/session-id.cjs');
// Read-only adapter for completed external RTL2GDSII reports.
// It only accepts an explicit BENCHMARK_RESULT.json with a passed verdict and
// searches a bounded experiments sibling of the selected project. No files are
// copied or rewritten; the workbench receives a projection of the source report.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_REPORT_FILES = 80;

function inside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function reportFiles(root) {
  const rows = [];
  const walk = (dir, depth = 0) => {
    if (depth > 8 || rows.length >= MAX_REPORT_FILES) return;
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return; }
    for (const entry of entries) {
      if (rows.length >= MAX_REPORT_FILES || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (!/\.(json|md|rpt|log|txt|xml|gds|def|lef|v|sdc|png)$/i.test(entry.name)) continue;
      try {
        const stat = fs.statSync(full);
        rows.push({name: entry.name, relPath: path.relative(root, full).replaceAll('\\', '/'), kind: /\.(gds|def|lef|v|sdc|png)$/i.test(entry.name) ? 'artifact' : 'report', bytes: stat.size});
      } catch {}
    }
  };
  walk(root);
  return rows;
}

function passed(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.status === 'passed' || result.verdict === 'PASS') return true;
  const gates = result.hard_gates;
  return gates && typeof gates === 'object' && Object.keys(gates).length > 0 && Object.values(gates).every(value => value === true);
}

function findReport(cwd, sessionId) {
  let root;
  try { root = fs.realpathSync(cwd); } catch { return null; }
  const identity = sessionIdentity;
  const readReport = reportRoot => {
    try {
      const candidate = fs.realpathSync(path.join(reportRoot, 'reports', 'BENCHMARK_RESULT.json'));
      if (!inside(reportRoot, candidate)) return null;
      const result = readJson(candidate);
      if (passed(result)) return {root: reportRoot, file: candidate, result, mtimeMs: fs.statSync(candidate).mtimeMs};
    } catch {}
    return null;
  };
  const local = readReport(root);
  if (local) return local;
  let ancestor = root;
  for (let level = 0; level < 5; level++) {
    const experiments = path.join(ancestor, 'experiments');
    try {
      for (const entry of fs.readdirSync(experiments, {withFileTypes: true})) {
        if (!entry.isDirectory() || !/^rtl2gds[-_]/i.test(entry.name)) continue;
        const reportRoot = path.join(experiments, entry.name);
        try {
          const bindingFile = fs.realpathSync(path.join(reportRoot, 'current.json'));
          if (!inside(reportRoot, bindingFile)) continue;
          const binding = readJson(bindingFile);
          if (!sessionId || identity(binding?.sessionId) !== identity(sessionId) || fs.realpathSync(binding.cwd) !== root) continue;
          const report = readReport(reportRoot);
          if (report) return report;
        } catch {}
      }
    } catch {}
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  return null;
}

function number(value) { return typeof value === 'number' && Number.isFinite(value) ? value : null; }

function autoExternalRow({sessionId, cwd} = {}) {
  if (typeof sessionId !== 'string' || sessionId === '' || typeof cwd !== 'string' || cwd === '') return null;
  const found = findReport(cwd, sessionId);
  if (!found) return null;
  const result = found.result;
  const ppa = result.ppa && typeof result.ppa === 'object' ? result.ppa : {};
  const physical = result.physical && typeof result.physical === 'object' ? result.physical : {};
  const counts = ['routeDrcErrors', 'magicDrcErrors', 'klayoutDrcErrors', 'lvsErrorCount', 'antennaViolatingNets', 'xorDifference'];
  const violations = counts.map(key => number(physical[key]));
  const completeViolations = violations.every(value => value !== null);
  const artifacts = {};
  for (const [kind, key] of [['gds', 'gds'], ['netlist', 'netlist'], ['sdc', 'sdc'], ['def', 'def'], ['lef', 'lef'], ['metrics', 'metrics']]) {
    const raw = result.artifacts?.[key];
    const rel = typeof raw?.path === 'string' ? raw.path.replaceAll('\\', '/') : '';
    if (!rel) continue;
    const full = path.resolve(found.root, rel);
    if (inside(found.root, full) && fs.existsSync(full)) artifacts[kind] = {path: rel, bytes: fs.statSync(full).size, sha256: raw.sha256 || null};
  }
  const title = path.basename(found.root);
  const id = 'external-auto-' + crypto.createHash('sha256').update(found.file).digest('hex').slice(0, 16);
  return {
    id, sessionId, source: 'external-project', title,
    state: 'external-reported-pass', live: false, verdictPassed: null, currentStage: 'signoff', attempts: null,
    metrics: {area: number(ppa.area_um2), setup: number(ppa.worst_setup_slack_ns), hold: number(ppa.worst_hold_slack_ns), violations: completeViolations ? violations.reduce((a, b) => a + b, 0) : null},
    physicalDetails: {routeDrc: number(physical.routeDrcErrors), magicDrc: number(physical.magicDrcErrors), klayoutDrc: number(physical.klayoutDrcErrors), lvs: number(physical.lvsErrorCount), antenna: number(physical.antennaViolatingNets), xor: number(physical.xorDifference)},
    power: number(ppa.power_w) === null ? null : {totalW: number(ppa.power_w), status: 'external-reported'},
    externalVerdict: {reported: 'pass', criteria: Object.entries(result.hard_gates || {}).map(([criterion, value]) => ({criterion, status: value === true ? 'pass' : 'fail', detail: 'BENCHMARK_RESULT.json'})), path: path.relative(found.root, found.file).replaceAll('\\', '/'), metricPath: typeof result.artifacts?.metrics?.path === 'string' ? result.artifacts.metrics.path : null},
    evidenceDir: found.root.replaceAll('\\', '/'), reportFiles: reportFiles(found.root), artifacts,
    gdsPath: artifacts.gds?.path || null, layoutPath: null, sessionStateDir: null,
    updatedAt: new Date(found.mtimeMs).toISOString(), lastError: null, summary: result, actions: [], attemptRows: [],
  };
}

module.exports = {autoExternalRow, findReport};
