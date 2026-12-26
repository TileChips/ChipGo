// Detect the EDA runtime checkout ("EDA workspace") when the user has not bound one.
//
// The EDA Host plugin only activates when a directory containing `desktop/eda/engine.py`
// is provided. That binding lives in settings.json and can be missing on a fresh install,
// after a profile migration, or after the workspace was cleared from the settings. The
// official workspace registry still remembers the user's design projects, and a design
// project often sits next to the ChipGO runtime checkout, so a candidate can be
// recovered without asking the user to browse for it.
//
// Pure Node module: no Electron dependency, so it is unit-testable.
const fs = require('node:fs');
const path = require('node:path');

const {isEngineRoot, workspaceBinding} = require('../../engine/runner/workspace-binding.cjs');
const {EDA_RUNTIME_RELATIVE} = require('../../engine/runner/runtime-paths.cjs');

function isEdaRoot(directory) {
  if (!isEngineRoot(directory)) return false;
  try {
    return fs.statSync(path.join(directory, EDA_RUNTIME_RELATIVE)).isDirectory();
  } catch {
    return false;
  }
}

/** Use the closest group of checkouts for a discovered project. */
function resolveFromCandidate(start) {
  if (typeof start !== 'string' || !path.isAbsolute(start)) return [];
  let current = path.resolve(start);
  for (let depth = 0; depth < 8; depth++) {
    if (isEdaRoot(current)) return [current];
    const parent = path.dirname(current);
    if (parent === current) return [];
    if (isEdaRoot(parent)) return [parent];
    let entries = [];
    try {
      entries = fs.readdirSync(current, {withFileTypes: true});
    } catch {}
    const nearby = entries.filter(entry => entry.isDirectory())
      .map(entry => path.join(current, entry.name))
      .filter(isEdaRoot);
    if (nearby.length) return nearby.sort();
    current = parent;
  }
  return [];
}

// Before the Host opens a v2 registry a project owns its directory directly.
// In v3 only the first directory of its default environment is the project.
// Never grant access to an old path if an environment reference is broken.
function storedProject(tables, row) {
  if (!row || typeof row !== 'object') return null;
  let project = row.path;
  let updatedAt = String(row.updatedAt || row.createdAt || '');
  if (Object.hasOwn(row, 'defaultEnvironmentId')) {
    const id = row.defaultEnvironmentId;
    if (typeof id !== 'string' || !id || !Object.hasOwn(tables.environments ?? {}, id)) return null;
    const environment = tables.environments[id];
    const main = Array.isArray(environment?.resources) && environment.resources[0];
    if (main?.kind !== 'dir') return null;
    project = main.path;
    if (!updatedAt || Date.parse(environment.updatedAt) > Date.parse(updatedAt))
      updatedAt = String(environment.updatedAt || updatedAt);
  }
  return typeof project === 'string' && path.isAbsolute(project) ? {project, updatedAt} : null;
}

/** Read the official workspace registry, newest first. */
function readWorkspaceRegistry(file) {
  const rows = [];
  if (typeof file !== 'string' || file === '') return rows;
  let parsed;
  try {
    // The Host's JSON storage rejects a BOM, but tolerate third-party writes here.
    parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return rows;
  }
  const workspaces = parsed?.tables?.workspaces;
  if (!workspaces || typeof workspaces !== 'object') return rows;
  for (const [id, row] of Object.entries(workspaces)) {
    const entry = storedProject(parsed.tables, row);
    if (entry) rows.push({...entry, id});
  }
  rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return rows;
}

/**
 * Collect distinct EDA runtime candidates plus where each one came from.
 *
 * Order: explicit environment override, configured settings, default workspace for new
 * conversations, then recently used official workspaces. Callers pick the first candidate;
 * `source` and `project` are surfaced in the settings UI/logs so the binding is transparent.
 *
 * @param {{prefs?: object, registryFile?: string, env?: object}} options
 * @returns {{workspace: string, project: string, source: string}[]}
 */
function detectWorkspaceCandidates({prefs = {}, registryFile = '', env = process.env} = {}) {
  const seen = new Set();
  const candidates = [];
  const add = (project, source) => {
    const explicit = source === 'environment' || source === 'settings';
    const directories = explicit ? (isEngineRoot(project) ? [project] : []) : resolveFromCandidate(project);
    for (const directory of directories) {
      let binding;
      try {
        binding = workspaceBinding(directory);
      } catch {
        continue;
      }
      const key = process.platform === 'win32' ? binding.workspace.toLowerCase() : binding.workspace;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({workspace:binding.workspace, project:path.resolve(project), source, ...(binding.reason ? {binding} : {})});
    }
  };
  if (typeof env?.EDA_WORKSPACE === 'string' && env.EDA_WORKSPACE !== '') add(env.EDA_WORKSPACE, 'environment');
  if (typeof prefs.workspace === 'string' && prefs.workspace !== '') add(prefs.workspace, 'settings');
  if (typeof prefs.defaultWorkspace === 'string' && prefs.defaultWorkspace !== '') add(prefs.defaultWorkspace, 'default-workspace');
  for (const row of readWorkspaceRegistry(registryFile)) add(row.project, 'recent-workspace');
  return candidates;
}

/**
 * Resolve an explicit choice or a unique discovered checkout.
 */
function autoBindWorkspace(options = {}, candidates = detectWorkspaceCandidates(options)) {
  const {prefs = {}, env = process.env} = options;
  const explicitSource = env.EDA_WORKSPACE?.trim() ? 'environment' : (typeof prefs.workspace === 'string' && prefs.workspace.trim()) ? 'settings' : null;
  if (explicitSource) return candidates.find(candidate => candidate.source === explicitSource) ?? null;
  return candidates.length === 1 ? candidates[0] : null;
}

/** The official workspace registry path for a dsh-home directory. */
function workspaceRegistryFile(dshHome) {
  return path.join(dshHome, 'storages', 'workspace.json');
}

module.exports = {
  isEdaRoot,
  resolveFromCandidate,
  readWorkspaceRegistry,
  storedProject,
  detectWorkspaceCandidates,
  autoBindWorkspace,
  workspaceRegistryFile,
};
