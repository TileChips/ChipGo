import {EDA_RUNTIME_RELATIVE} from '../../../../engine/runner/runtime-paths.cjs';
// External flows remain external evidence. Registration never grants ORFS acceptance.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {readJson, atomicJsonWrite} from './state.mjs';
import {authoritativePassed} from '../../shared/result-state.mjs';
import {confined} from '../../../../engine/runner/api/projects.mjs';

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
function projectDirectory(cwd, target) {
  const root = fs.realpathSync(cwd);
  const resolved=path.resolve(root,target);
  if(!inside(root,resolved))throw Error('External evidence must be inside the current project');
  const dir = confined(root,path.relative(root,resolved));
  if (!inside(root, dir) || !fs.statSync(dir).isDirectory()) throw Error('External evidence must be inside the current project');
  return dir;
}
export function registerExternal(session, args) {
  if (!!args.engine_tag === !!args.evidence_dir) throw Error('Provide either engine_tag or evidence_dir');
  let binding;
  if (args.engine_tag) {
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(args.engine_tag)) throw Error('Invalid run tag');
    const engineRoot = fs.realpathSync(path.join(session.workspace, `${EDA_RUNTIME_RELATIVE}/runs`));
    const dir = fs.realpathSync(path.join(engineRoot, args.engine_tag));
    if (!inside(engineRoot, dir)) throw Error('Run path outside engine directory');
    const root = path.join(session.workspace, `${EDA_RUNTIME_RELATIVE}/dsh`);
    for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
      if (!entry.isDirectory() || entry.name === session.key) continue;
      const otherDir = path.join(root, entry.name);
      const other = readJson(path.join(otherDir, 'session.json'), {});
      if ((other.boundTags || []).includes(args.engine_tag) || (readJson(path.join(otherDir, 'external-runs.json'), []) || []).some(x => x.engineTag === args.engine_tag)) throw Error('Run already belongs to another conversation');
    }
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) throw Error('Run missing manifest.json');
    const task = readJson(path.join(dir, 'desktop-task.json'), {});
    if (task.sessionId && task.sessionId !== session.sessionId) throw Error('Run ownership mismatch');
    const manifest=readJson(path.join(dir,'manifest.json'),{});
    const owner=task.sessionId || manifest.sessionId;
    const own=readJson(path.join(session.dir,'session.json'),{});
    if(owner!==session.sessionId && !(own.boundTags||[]).includes(args.engine_tag))
      throw Error('SESSION_ISOLATION_REQUIRED: No evidence of session ownership');
    binding = {engineTag: args.engine_tag};
  } else binding = {directory: projectDirectory(session.cwd, args.evidence_dir)};
  const id = 'external-' + crypto.createHash('sha256').update(JSON.stringify(binding)).digest('hex').slice(0,16);
  const file = path.join(session.dir, 'external-runs.json');
  const rows = readJson(file, []);
  const record = {...binding, id, title: String(args.title || args.engine_tag || path.basename(binding.directory)).slice(0,160), registeredAt: new Date().toISOString()};
  atomicJsonWrite(file, [...rows.filter(x => x.id !== id), record].slice(-100));
  return {...record, acceptance: null, instruction: 'Linked read-only reports to the workbench. External results are preserved as supplied. Independent acceptance still requires the pinned toolchain.'};
}

// Discovery is bounded independently of the displayed list. Truncating a DFS
// before sorting used to hide final verdicts behind archived build logs.
function reportFiles(dir) {
  const rows = [];
  let visits = 0;
  const walk = (folder, depth) => {
    if (depth > 12 || visits > 20000) return;
    for (const entry of fs.readdirSync(folder, {withFileTypes: true})) {
      if (++visits > 20000) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (/\.(md|json|rpt|log|txt|xml|lyrdb|lvsdb|gds|sdc)$/i.test(entry.name) || /\.nl\.v$/i.test(entry.name)) rows.push(fileRow(dir, full));
    }
  };
  walk(dir, 0);
  return rows;
}

function fileRow(dir, full) {
  const rel = path.relative(dir, full).replaceAll('\\','/');
  return {path: rel, relPath: rel, name: path.basename(full), kind: /\.(gds|sdc|v)$/i.test(full) ? 'artifact' : /verdict\.json$/.test(full) ? 'verdict' : 'report', bytes: fs.statSync(full).size};
}

// References may be relative to the registered evidence root or project root.
// Canonical confinement applies even to explicitly referenced files/symlinks.
function referencedFile(dir, cwd, value) {
  if (typeof value !== 'string' || value.length > 2000) return null;
  for (const base of [dir, cwd]) {
    try {
      const full = fs.realpathSync(path.resolve(base, value));
      if (inside(dir, full) && fs.statSync(full).isFile()) return fileRow(dir, full);
    } catch {}
  }
  return null;
}

const archived = file => /(?:^|\/)(?:attempt[-_]\d+|archive[^/]*|_archived[^/]*)(?:\/|$)/i.test(file.path);

export function externalBindings(workspace, sessions) {
  return sessions.flatMap(session => {
    const stateDir = path.join(workspace, `${EDA_RUNTIME_RELATIVE}/dsh`, session.key);
    const rawBindings = readJson(path.join(stateDir, 'external-runs.json'), []);
    const bindings = Array.isArray(rawBindings) ? rawBindings.filter(x => x && typeof x === 'object').slice(-100) : [];
    // Only explicit bindings: a new conversation in the same project must not
    // inherit an older conversation's export merely because its folder exists.
    return bindings.map(binding => ({...binding, session}));
  });
}

export function externalProjectRow(workspace, binding) {
  try {
    const dir = projectDirectory(binding.session.cwd, binding.directory);
    const discovered = reportFiles(dir);
    // Read canonical acceptance independently of discovery/list limits.
    const verdictFile = ['04_verify/verdict.json', 'verdict.json', 'deliverables/verdict.json', '40-verdict.json']
      .map(name => referencedFile(dir, dir, name)).find(Boolean);
    const verdict = verdictFile ? readJson(path.join(dir, verdictFile.path), {}) : {};
    const references = [];
    // Some external flows use checks/{id,pass,required,requirement,measured}.
    // An optional failed check is OPEN, never an implicitly authorized waiver.
    const rawCriteria = Array.isArray(verdict.criteria) ? verdict.criteria : Array.isArray(verdict.checks)
      ? verdict.checks.filter(x => x && typeof x === 'object').map(x => ({
        criterion: x.id || x.requirement, status: x.pass === true ? 'pass' : x.pass === false ? (x.required === false ? 'open' : 'fail') : 'pending',
        detail: [x.requirement, x.note, JSON.stringify(x.measured ?? null)].filter(Boolean).join('\n'), evidence: x.evidence,
      })) : [];
    const criteria = rawCriteria.slice(0,100).filter(x => x && typeof x === 'object').map(x => {
      const citedPaths = (Array.isArray(x.evidence) ? x.evidence : []).slice(0,30).filter(v => typeof v === 'string');
      const files = citedPaths.map(v => referencedFile(dir, binding.session.cwd, v));
      references.push(...files.filter(Boolean));
      return {criterion: String(x.criterion || '').slice(0,200), status: String(x.status || '').toLowerCase().slice(0,40), detail: String(x.detail || '').slice(0,4000), evidence: files.filter(Boolean).map(f => f.path), missingEvidence: citedPaths.filter((_, i) => !files[i])};
    });
    const verdictPassed = authoritativePassed(verdict, null);
    const reported = typeof verdict.result_status === 'string'
      ? (['PASS', 'PASS_WITH_LIMITATIONS'].includes(verdict.result_status) ? 'pass'
        : ['FAIL', 'INCOMPLETE', 'INVALID_BENCHMARK'].includes(verdict.result_status) ? 'fail' : null)
      : typeof verdict.overall === 'string' ? verdict.overall.toLowerCase()
      : verdictPassed === true || verdict.rtl2gds_complete === true ? 'pass'
      : verdictPassed === false || verdict.rtl2gds_complete === false ? 'fail' : null;
    const openItems = Array.isArray(verdict.open_items) ? verdict.open_items.slice(0,100) : [];
    const waived = [...new Set([...criteria.filter(x => x.status === 'waived').map(x => x.criterion), ...(Array.isArray(verdict.waived) ? verdict.waived.filter(x => typeof x === 'string').slice(0,100) : [])])];
    const conditional = reported === 'conditional' || openItems.length > 0 || criteria.some(x => x.status === 'open');
    const failed = ['fail','failed'].includes(reported) || criteria.some(x => ['fail','failed'].includes(x.status));
    const missing = criteria.some(x => x.missingEvidence.length);
    // Select the metrics cited by acceptance, never the first archived attempt.
    const metricRefs = criteria.flatMap(x => x.evidence).filter(p => /(?:^|\/)metrics\.json$/.test(p));
    const missingMetricRef = criteria.some(x => x.missingEvidence.some(p => /(?:^|\/)metrics\.json$/.test(p)));
    const candidates = discovered.filter(x => /(?:^|\/)metrics\.json$/.test(x.path) && !archived(x));
    const uniqueRefs = [...new Set(metricRefs)];
    const metricFile = uniqueRefs.length === 1 ? referencedFile(dir, dir, uniqueRefs[0])
      : uniqueRefs.length || missingMetricRef ? null : candidates.length === 1 ? candidates[0] : null;
    const raw = metricFile ? readJson(path.join(dir, metricFile.path), {}) : {};
    const number = key => Number.isFinite(raw[key]) ? raw[key] : null;
    const power = number('power__total');
    const important = [verdictFile, metricFile, ...references,
      ...['04_verify/ACCEPTANCE.md','ACCEPTANCE.md','REPORT.md','deliverables/ACCEPTANCE.md'].map(p => referencedFile(dir, dir, p))].filter(Boolean);
    const files = [...new Map([...important, ...discovered.filter(x => !archived(x)), ...discovered].map(x => [x.path, x])).values()];
    const artifacts = {};
    for (const kind of ['gds','nl','sdc']) {
      const ext = {gds:'.gds',nl:'.v',sdc:'.sdc'}[kind];
      const cited = references.find(x => x.path.toLowerCase().endsWith(ext));
      // Netlist/SDC should belong to the same result set as the cited GDS.
      const sibling = artifacts.gds && (kind === 'nl' ? ['.nl.v','.v'] : [ext])
        .map(suffix => referencedFile(dir, dir, artifacts.gds.path.replace(/\.gds$/i, suffix))).find(Boolean);
      const options = files.filter(x => x.kind === 'artifact' && x.name.toLowerCase().endsWith(ext) && !archived(x));
      const file = cited || sibling || (options.length === 1 ? options[0] : null);
      if (file) artifacts[kind] = {path:file.path,bytes:file.bytes,sha256:null};
    }
    const reportedPass = reported === 'pass' && !failed && !conditional && !missing && criteria.length > 0 && criteria.every(x => ['pass','waived'].includes(x.status));
    const layout = ['deliverables/layout.png','layout.png'].map(p => referencedFile(dir,dir,p)).find(Boolean);
    const layoutStat = layout ? fs.statSync(path.join(dir,layout.path)) : null;
    return {id: binding.id, sessionId: binding.session.id, source: 'external-project', title: binding.title,
      state: failed ? 'failed' : conditional ? 'conditional' : reportedPass ? 'external-reported-pass' : 'external-unverified', live: false,
      verdictPassed: null, currentStage: null, attempts: null,
      externalVerdict: {reported, criteria, path: verdictFile?.path || null, waived, openItems, missingEvidence: missing,
        clockNs: Number.isFinite(verdict.clock_ns ?? verdict.clockNs) && (verdict.clock_ns ?? verdict.clockNs) > 0 ? (verdict.clock_ns ?? verdict.clockNs) : null,
        corners: Array.isArray(verdict.corners) ? verdict.corners.filter(x => typeof x === 'string').slice(0,30) : [],
        flow: typeof verdict.flow === 'string' ? verdict.flow.slice(0,500) : null, metricPath: metricFile?.path || null},
      metrics: {area: number('design__instance__area'), setup: number('timing__setup__ws'), hold: number('timing__hold__ws'), violations: null},
      power: power === null ? null : {totalW: power, status: 'external-reported'},
      evidenceDir: dir.replaceAll('\\','/'), reportFiles: files.filter(x => x.kind !== 'artifact').slice(0,120), artifacts, gdsPath: artifacts.gds?.path || null, layoutPath: layout?.path || null,
      layoutRevision: layoutStat ? `${layoutStat.mtimeMs}:${layoutStat.size}` : null,
      sessionStateDir: `${EDA_RUNTIME_RELATIVE}/dsh/${binding.session.key}`,
      updatedAt: new Date(Math.max(...[verdictFile, metricFile].filter(Boolean).map(x => fs.statSync(path.join(dir,x.path)).mtimeMs), fs.statSync(dir).mtimeMs)).toISOString(),
      lastError: failed ? 'External acceptance reports failures' : missing ? 'Some external evidence is missing. Review the acceptance entries.' : null,
      summary: null, actions: [], attemptRows: [],
    };
  } catch { return null; }
}
