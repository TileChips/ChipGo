// Only the managed Desktop uses this profile policy. User-owned DSH installations
// keep their own plugin and configuration layers.
const fs = require('node:fs');
const path = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const PROFILE_ID = 'eda-studio';

function assertProfileRoots(userData) {
  const home = path.join(userData, 'dsh-home');
  const profiles = path.join(home, 'profiles');
  for (const dir of [userData, home, profiles, path.join(profiles, PROFILE_ID)]) {
    if (fs.lstatSync(dir, {throwIfNoEntry: false})?.isSymbolicLink()) {
      throw Object.assign(
        Error('Cannot start or reset a linked desktop profile directory: ' + dir),
        {code: 'UNSAFE_PROFILE_ROOT'},
      );
    }
  }
}

function rejectPlugin(file) {
  throw Object.assign(Error('Unapproved desktop plugin configuration: ' + file), {
    code: 'UNAPPROVED_PLUGIN',
  });
}

// DSH presets mount config.plugins as a second plugin tree. Treat nested
// loader directives as code, while keeping scalar values such as a model group.
function containsPluginRows(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.name === 'cordis:group' && Array.isArray(value.config)) return true;
  return Object.entries(value).some(
    ([key, child]) =>
      (['plugins', 'insert', 'group'].includes(key) &&
        (child === true || (child && typeof child === 'object'))) ||
      containsPluginRows(child),
  );
}

// DSH writes ordinary settings as id/config overrides. A name on an override
// is an assertion, while insert, group replacements and !!js can load code.
function settingRows(file) {
  const yaml = require('yaml');
  const document = yaml.parseDocument(fs.readFileSync(file, 'utf8'));
  if (document.errors.length || !yaml.isSeq(document.contents)) return {safe: [], changed: true};
  const safe = [];
  for (const item of document.contents.items) {
    let tagged = false;
    yaml.visit(item, (_, node) => {
      if (node?.tag || yaml.isAlias(node)) tagged = true;
    });
    if (tagged || !yaml.isMap(item)) continue;
    const row = item.toJSON();
    if (
      typeof row.id !== 'string' ||
      !row.id ||
      row.id.startsWith('preset-') ||
      row.name === '@deepseek-ai/dsh-agent-preset' ||
      containsPluginRows(row.config) ||
      ((row.id === 'typert-loader' || row.name === '@deepseek-ai/dsh-typert-loader') &&
        Object.hasOwn(row.config ?? {}, 'packages')) ||
      !Object.keys(row).every((key) => ['id', 'name', 'config', 'disabled'].includes(key)) ||
      (row.name !== undefined && !/^@deepseek-ai\/dsh-[\w-]+(?:\/[\w-]+)*$/.test(row.name)) ||
      (row.disabled !== undefined && typeof row.disabled !== 'boolean') ||
      (row.config !== undefined &&
        (!row.config || typeof row.config !== 'object' || Array.isArray(row.config)))
    )
      continue;
    safe.push(row);
  }
  return {safe, changed: safe.length !== document.contents.items.length};
}

function checkProfileLayers(userData, restoreSettings = null) {
  assertProfileRoots(userData);
  const home = path.join(userData, 'dsh-home');
  const profiles = path.join(home, 'profiles');
  const dir = path.join(profiles, PROFILE_ID);
  let backup;
  function quarantine(file) {
    if (!restoreSettings) rejectPlugin(file);
    backup ??= fs.mkdtempSync(path.join(userData, 'plugin-backup-'));
    const target = path.join(backup, path.relative(home, file));
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.renameSync(file, target);
  }
  function local(file) {
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (stat?.isSymbolicLink()) {
      quarantine(file); // rename the link, never its target
      return false;
    }
    return !!stat;
  }
  for (const folder of [home, dir]) {
    const layer = path.join(folder, 'cordis.patch.yml');
    if (!local(layer)) continue;
    const {safe, changed} = settingRows(layer);
    if (changed) {
      quarantine(layer);
      restoreSettings(layer, safe);
    }
  }
  const manifest = path.join(dir, 'package.json');
  if (local(manifest)) {
    const text = fs.readFileSync(manifest, 'utf8');
    let current;
    try {
      current = JSON.parse(text);
    } catch {}
    if (!isDeepStrictEqual(current, require('../profile/package.json'))) quarantine(manifest);
  }
  // DSH regenerates cordis.yml in place. Never let it write through a junction.
  local(path.join(dir, 'cordis.yml'));
  local(path.join(dir, 'eda-patch.json'));
  for (const parent of [home, profiles]) {
    const modules = path.join(parent, 'node_modules');
    if (local(modules) && fs.readdirSync(modules).length) quarantine(modules);
  }
  const modules = path.join(dir, 'node_modules');
  if (local(modules) && restoreSettings) quarantine(modules);
}

function checkPackageNames(nodeModules, links) {
  const allowed = new Set(links.map(([name]) => name));
  const scopes = new Set([...allowed].map((name) => name.split('/')[0]));
  for (const entry of fs.readdirSync(nodeModules, {withFileTypes: true})) {
    const dir = path.join(nodeModules, entry.name);
    if (!entry.isDirectory() || !scopes.has(entry.name)) rejectPlugin(dir);
    for (const pkg of fs.readdirSync(dir)) {
      if (!allowed.has(entry.name + '/' + pkg)) rejectPlugin(path.join(dir, pkg));
    }
  }
}

module.exports = {
  PROFILE_ID,
  assertProfileRoots,
  checkProfileLayers,
  checkPackageNames,
  rejectPlugin,
};
