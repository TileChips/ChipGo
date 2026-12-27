// Project spec file and design-input helpers for the DSH-based desktop shell.
//
// The renderer never supplies a file path: it supplies a project directory, and
// this module owns the file name, containment checks, bounded validation and
// atomic writes. It intentionally has no Electron import so plain `node` unit
// tests can exercise every branch (see desktop/tests/dsh-spec-file.test.js).
const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {readFileWithin} = require('../../../engine/runner/file-bytes.cjs');
const {visibleName,canPreview,treeEntries}=require('./file-tree-rules.cjs');

const SPEC_FILE = 'eda-spec.json';
const SPEC_BACKUP = 'eda-spec.prev.json';
const SPEC_SCHEMA = 1;
const SPEC_KIND = 'agentic-eda-design-spec';
const MAX_SPEC_BYTES = 256 * 1024;
const MAX_SOURCES = 100;
const MAX_SOURCE_LENGTH = 512;
const MAX_UNKNOWN_KEYS = 20;
const MAX_UNKNOWN_KEY_LENGTH = 64;
const DEFAULT_LIST_ENTRIES = 80;
const MAX_LIST_ENTRIES = 500;
const MAX_SCAN_ENTRIES = 500;

// Text fields reject every C0/C1 control character except, for multi-line
// fields, tab and the two line separators (normalized to \n before storing).
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MULTI_LINE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

const SPEC_KEYS = new Set([
  'name', 'top', 'clock', 'periodNs', 'reset', 'pdk', 'sources', 'testbench',
  'targets', 'functionalSpec', 'interfaceSpec', 'acceptanceNotes', 'notes',
]);

const TARGET_KEYS = [
  ['maxAreaUm2', '最大面积目标'],
  ['maxPowerMw', '最大功耗目标'],
  ['clockPeriodNs', '时钟周期目标'],
];

const TOP_MODULE = /^[A-Za-z_][A-Za-z0-9_$]{0,127}$/;

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.runtime', '__pycache__', 'build', 'dist', 'out', '.venv', 'venv',
]);

const DESIGN_EXTENSIONS = new Map([
  ['.v', 'rtl'], ['.sv', 'rtl'], ['.svh', 'rtl'], ['.vhd', 'rtl'], ['.vhdl', 'rtl'],
  ['.sdc', 'constraint'],
  ['.json', 'config'], ['.yaml', 'config'], ['.yml', 'config'], ['.tcl', 'config'], ['.mk', 'config'],
  ['.f', 'other'],
]);

const TESTBENCH_NAME = /(^|[._-])(tb|testbench|test|bench)([._-]|$)/;

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControl(text, multiline) {
  return (multiline ? MULTI_LINE_CONTROL : SINGLE_LINE_CONTROL).test(text);
}

function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n');
}

/** Trim + length + control-character checks shared by every string field. */
function readText(source, field, {max, label = field, multiline = false, required = false, fallback = '', errors}) {
  const raw = source[field];
  if (raw === undefined || raw === null) {
    if (required) errors[field] = `请填写${label}`;
    return fallback;
  }
  if (typeof raw !== 'string') {
    errors[field] = `${label}必须是字符串`;
    return fallback;
  }
  const text = (multiline ? normalizeNewlines(raw) : raw).trim();
  if (required && text === '') {
    errors[field] = `请填写${label}`;
    return fallback;
  }
  if (text.length > max) {
    errors[field] = `${label}不能超过 ${max} 个字符`;
    return fallback;
  }
  if (hasControl(text, multiline)) {
    errors[field] = `${label}不能包含控制字符`;
    return fallback;
  }
  return text;
}

/** Same checks as readText, but absent/blank values normalize to null. */
function readNullableText(source, field, {max, label = field, errors}) {
  const raw = source[field];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    errors[field] = `${label}必须是字符串`;
    return null;
  }
  const text = raw.trim();
  if (text === '') return null;
  if (text.length > max) {
    errors[field] = `${label}不能超过 ${max} 个字符`;
    return null;
  }
  if (hasControl(text, false)) {
    errors[field] = `${label}不能包含控制字符`;
    return null;
  }
  return text;
}

function readTargets(source, errors) {
  const raw = source.targets;
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    errors.targets = '性能目标必须是对象';
    return null;
  }
  const value = {};
  for (const [key, label] of TARGET_KEYS) {
    const item = raw[key];
    if (item === undefined || item === null) {
      value[key] = null;
      continue;
    }
    if (typeof item !== 'number' || !Number.isFinite(item) || item <= 0) {
      errors[`targets.${key}`] = `${label}必须是大于 0 的数字`;
      value[key] = null;
    } else {
      value[key] = item;
    }
  }
  return value;
}

function readPositiveNumber(source, field, {max, label = field, errors}) {
  const raw = source[field];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > max) {
    errors[field] = `${label}必须是大于 0 且不超过 ${max} 的数字`;
    return null;
  }
  return raw;
}

/**
 * Validate the user-supplied project directory before any file operation.
 * Only the resolved directory is returned; the raw value is never trusted.
 */
function validateProjectCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return {ok: false, error: '项目目录不能为空'};
  if (hasControl(cwd, false)) return {ok: false, error: '项目目录包含无效字符'};
  if (!path.isAbsolute(cwd)) return {ok: false, error: '项目目录必须是绝对路径'};
  const resolved = path.resolve(cwd);
  let info;
  try {
    info = fs.statSync(resolved);
  } catch {
    return {ok: false, error: '项目目录不存在或无法访问'};
  }
  if (!info.isDirectory()) return {ok: false, error: '项目路径不是目录'};
  return {ok: true, resolved};
}

/**
 * Validate and normalize one design spec payload.
 * @returns {{value: object, errors: Record<string, string>}}
 */
function validateSpecInput(incoming) {
  const errors = {};
  const value = {};
  if (!isPlainObject(incoming)) {
    errors.spec = '设计规格必须是对象';
    return {value, errors};
  }
  value.name = readText(incoming, 'name', {max: 120, label: '项目名称', errors});
  value.top = readText(incoming, 'top', {max: 128, label: '顶层模块名', required: true, errors});
  if (!errors.top && value.top !== '' && !TOP_MODULE.test(value.top)) {
    errors.top = '顶层模块名只能包含字母、数字、下划线和 $，且不能以数字开头';
  }
  value.clock = readText(incoming, 'clock', {max: 64, label: '时钟名称', errors}) || 'clk';
  value.periodNs = readPositiveNumber(incoming, 'periodNs', {max: 10000, label: '时钟周期', errors});
  value.reset = readNullableText(incoming, 'reset', {max: 64, label: '复位信号', errors});
  value.pdk = readNullableText(incoming, 'pdk', {max: 64, label: '工艺库', errors});
  value.sources = readSources(incoming, errors);
  value.testbench = readNullableText(incoming, 'testbench', {max: 512, label: '测试平台路径', errors});
  value.targets = readTargets(incoming, errors);
  value.functionalSpec = readText(incoming, 'functionalSpec', {
    max: 12000, label: '功能规格', multiline: true, required: true, errors,
  });
  value.interfaceSpec = readText(incoming, 'interfaceSpec', {max: 8000, label: '接口规格', multiline: true, errors});
  value.acceptanceNotes = readText(incoming, 'acceptanceNotes', {max: 4000, label: '验收说明', multiline: true, errors});
  value.notes = readText(incoming, 'notes', {max: 4000, label: '备注', multiline: true, errors});
  // Unknown keys are dropped from the stored spec but reported for UI feedback.
  value.unknownKeys = Object.keys(incoming)
    .filter(key => !SPEC_KEYS.has(key))
    .slice(0, MAX_UNKNOWN_KEYS)
    .map(key => String(key).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, MAX_UNKNOWN_KEY_LENGTH));
  return {value, errors};
}

function readSources(source, errors) {
  const raw = source.sources;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.sources = '源文件列表必须是数组';
    return [];
  }
  if (raw.length > MAX_SOURCES) {
    errors.sources = `源文件最多 ${MAX_SOURCES} 个`;
    return [];
  }
  const sources = [];
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index];
    if (typeof item !== 'string') {
      errors.sources = `第 ${index + 1} 个源文件必须是字符串`;
      return sources;
    }
    const text = item.trim();
    if (text === '' || text.length > MAX_SOURCE_LENGTH) {
      errors.sources = `第 ${index + 1} 个源文件路径长度必须为 1–${MAX_SOURCE_LENGTH} 个字符`;
      return sources;
    }
    if (hasControl(text, false)) {
      errors.sources = `第 ${index + 1} 个源文件路径不能包含控制字符`;
      return sources;
    }
    sources.push(text);
  }
  return sources;
}

/** Resolve only project files, with bounded glob expansion and nested filelists. */
function resolveSpecSources({cwd, sources} = {}) {
  const checked = validateProjectCwd(cwd);
  const errors = {};
  const selectors = readSources({sources}, errors);
  if (!checked.ok || errors.sources) return {ok:false,code:checked.ok?'invalid-sources':'invalid-cwd',entries:[]};
  const root = fs.realpathSync(checked.resolved);
  const output = new Set(), stack = new Set();
  let inventory, lists = 0;
  const relative = (base, name) => {
    const target = path.resolve(base, name.replaceAll('\\', '/'));
    if (!isPathInside(target, root)) throw Error('outside');
    return path.relative(root, target).split(path.sep).join('/');
  };
  const checkedPath = (rel, directory = false) => {
    try {
      const target = fs.realpathSync(path.join(root, rel));
      if (!isPathInside(target, root) || [rel, path.relative(root, target)].some(value =>
        value.split(/[\\/]/).some(name => name && !visibleName(name)))) throw Error('outside');
      const info = fs.statSync(target);
      if (directory ? !info.isDirectory() : !info.isFile()) throw Error('missing');
      return {target, info};
    } catch (error) {
      throw Error(error.message === 'outside' ? 'outside' : 'missing');
    }
  };
  const scan = () => {
    const files = [], folders = [''];
    let visited = 0;
    while (folders.length) {
      const folder = folders.pop();
      for (const entry of fs.readdirSync(path.join(root, folder), {withFileTypes:true})) {
        if (++visited > 12000) throw Error('limit');
        if (!visibleName(entry.name)) continue;
        const rel = folder ? `${folder}/${entry.name}` : entry.name;
        if (entry.isDirectory() && !SKIP_DIRS.has(entry.name.toLowerCase())) folders.push(rel);
        if (entry.isFile()) files.push(rel);
      }
    }
    return files.sort();
  };
  const expand = (name, base, files) => {
    const rel = relative(base, name);
    const pattern = /[*?\[\]{}]/.test(rel) && !fs.existsSync(path.join(root,rel));
    const matched = pattern ? (inventory ??= scan()).filter(item => path.posix.matchesGlob(item, rel)) : [rel];
    if (!matched.length) throw Error('no-match');
    for (const item of matched) {
      const {target, info} = checkedPath(item);
      if (!/\.f$/i.test(item)) {
        files.add(item);
        if (files.size > MAX_SCAN_ENTRIES) throw Error('limit');
        continue;
      }
      if (stack.has(target)) throw Error('cycle');
      if (++lists > MAX_SOURCES || info.size > MAX_SPEC_BYTES || stack.size >= 16) throw Error('limit');
      stack.add(target);
      try {
        const tokens = fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
          .flatMap(line => (line.match(/"[^"]*"|'[^']*'|[^\s]+/g) || []).reduce((items, token) => {
            if (items.stopped || /^(?:#|\/\/)/.test(token)) { items.stopped = true; return items; }
            items.push(token.replace(/^(?:"(.*)"|'(.*)')$/, '$1$2')); return items;
          }, []));
        const folder = path.dirname(path.join(root, item));
        for (const [index, token] of tokens.entries()) {
          const option = tokens[index - 1];
          if (option === '-f' || option === '-F') expand(token, option === '-F' ? folder : root, files);
          else if (option === '-I') checkedPath(relative(folder, token), true);
          else if (option === '-D') continue;
          else if (['-f','-F','-I','-D'].includes(token)) { if (!tokens[index+1]) throw Error('filelist'); }
          else if (token.startsWith('+incdir+')) for (const part of token.slice(8).split('+')) checkedPath(relative(folder, part), true);
          else if (/^-I.+/.test(token)) checkedPath(relative(folder, token.slice(2)), true);
          else if (token.startsWith('+define+') || /^-D.+/.test(token)) continue;
          else if (/^[-+]/.test(token)) throw Error('filelist');
          else expand(token, folder, files);
        }
      } finally { stack.delete(target); }
    }
  };
  const entries = selectors.map(input => {
    const files = new Set();
    try {
      expand(input, root, files);
      const combined = new Set([...output,...files]);
      if (combined.size > MAX_SCAN_ENTRIES) throw Error('limit');
      for (const file of files) output.add(file);
      return {input, count:files.size};
    } catch (error) {
      const known = ['outside','missing','no-match','cycle','limit','filelist'];
      return {input, code:known.includes(error.message)?error.message:'unreadable'};
    }
  });
  return {ok:entries.every(entry=>!entry.code),entries,files:[...output]};
}

/** Canonical application-data root of the current platform, if detectable. */
function appDataRoot(env = process.env) {
  if (process.platform === 'win32') {
    return env.APPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Roaming') : null);
  }
  if (process.platform === 'darwin') {
    return env.HOME ? path.join(env.HOME, 'Library', 'Application Support') : null;
  }
  return env.XDG_CONFIG_HOME || (env.HOME ? path.join(env.HOME, '.config') : null);
}

/** True when target is root itself or below root (platform case rules apply). */
function isPathInside(target, root) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function containsSegmentSequence(segments, needle) {
  outer: for (let start = 0; start + needle.length <= segments.length; start++) {
    for (let offset = 0; offset < needle.length; offset++) {
      if (segments[start + offset] !== needle[offset]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * Places where a project spec must never be written: git metadata, EDA run
 * evidence and the shell's own application-data directories.
 * @returns {string|null} human-readable reason, or null when allowed
 */
function forbiddenCwdReason(target, protectedRoots = []) {
  const resolved = path.resolve(target);
  const segments = resolved.toLowerCase().split(/[\\/]+/).filter(segment => segment !== '');
  if (segments.includes('.git')) return '项目目录不能位于 .git 目录内';
  if (containsSegmentSequence(segments, ['desktop', 'eda', '.runtime'])) {
    return '项目目录不能位于 EDA 运行证据目录（desktop/eda/.runtime）内';
  }
  const roots = [];
  const root = appDataRoot();
  if (root) roots.push(root);
  if (Array.isArray(protectedRoots)) {
    for (const item of protectedRoots) {
      if (typeof item === 'string' && item.trim() !== '') roots.push(item);
    }
  }
  for (const candidate of roots) {
    if (isPathInside(resolved, candidate)) return '项目目录不能位于应用数据目录内';
  }
  return null;
}

/** Write bytes atomically: a temp file in the same directory is renamed over the target. */
function writeFileAtomic(file, data) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, 'wx');
  try {
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, {force: true});
    throw error;
  }
}

function preservedCreatedAt(raw) {
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    const value = parsed && typeof parsed === 'object' ? parsed.createdAt : null;
    if (typeof value !== 'string' || value.length > 40 || hasControl(value, false)) return null;
    return Number.isNaN(Date.parse(value)) ? null : value;
  } catch {
    return null;
  }
}

/**
 * Read <cwd>/eda-spec.json without ever following a link outside the project.
 * @returns {{ok:true, path, spec, bytes, sha256, mtime}|{ok:false, code, message}}
 */
function readSpecFile(options = {}) {
  const {cwd} = options || {};
  const checked = validateProjectCwd(cwd);
  if (!checked.ok) return {ok: false, code: 'invalid-cwd', message: checked.error};
  const target = path.join(checked.resolved, SPEC_FILE);
  let info;
  try {
    info = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return {ok: false, code: 'not-found', message: '尚未保存设计规格'};
    return {ok: false, code: 'read-error', message: '无法读取规格文件'};
  }
  if (info.isSymbolicLink()) return {ok: false, code: 'unsafe-path', message: '规格文件是符号链接，已拒绝读取'};
  if (!info.isFile()) return {ok: false, code: 'unsafe-path', message: '规格文件不是普通文件'};
  if (info.size > MAX_SPEC_BYTES) return {ok: false, code: 'too-large', message: '规格文件超过 256 KiB 上限'};
  let realCwd;
  let realTarget;
  try {
    realCwd = fs.realpathSync(checked.resolved);
    realTarget = fs.realpathSync(target);
  } catch {
    return {ok: false, code: 'read-error', message: '无法解析规格文件路径'};
  }
  if (path.dirname(realTarget) !== realCwd) {
    return {ok: false, code: 'unsafe-path', message: '规格文件解析到项目目录之外'};
  }
  let buffer;
  try {
    buffer = readFileWithin(realTarget, MAX_SPEC_BYTES);
  } catch {
    return {ok: false, code: 'read-error', message: '无法读取规格文件'};
  }
  if (!buffer) return {ok: false, code: 'too-large', message: '规格文件超过 256 KiB 上限'};
  let spec;
  try {
    spec = JSON.parse(buffer.toString('utf8'));
  } catch {
    return {ok: false, code: 'invalid-json', message: '规格文件不是有效的 JSON'};
  }
  if (!isPlainObject(spec)) return {ok: false, code: 'invalid-json', message: '规格文件必须是 JSON 对象'};
  return {ok: true, path: target, spec, bytes: buffer.length, sha256: sha256(buffer), mtime: info.mtime.toISOString()};
}

/**
 * Validate and atomically persist <cwd>/eda-spec.json.
 * A previous readable file is copied to eda-spec.prev.json (best effort) and its
 * createdAt timestamp is preserved. Nothing is written when validation fails.
 */
function writeSpecFile(options = {}) {
  const {cwd, spec, protectedRoots} = options || {};
  const checked = validateProjectCwd(cwd);
  if (!checked.ok) return {ok: false, code: 'invalid-cwd', message: checked.error};
  const {value, errors} = validateSpecInput(spec);
  if (Object.keys(errors).length > 0) return {ok: false, errors};
  let realCwd;
  try {
    realCwd = fs.realpathSync(checked.resolved);
  } catch {
    return {ok: false, code: 'invalid-cwd', message: '无法解析项目目录'};
  }
  // Check both the visible and the canonical path so a symlinked project
  // directory cannot be used to reach protected locations.
  const forbidden = forbiddenCwdReason(checked.resolved, protectedRoots)
    || (realCwd !== checked.resolved ? forbiddenCwdReason(realCwd, protectedRoots) : null);
  if (forbidden) return {ok: false, code: 'forbidden-cwd', message: forbidden};
  const target = path.join(checked.resolved, SPEC_FILE);
  const realTarget = path.join(realCwd, SPEC_FILE);
  let previousInfo = null;
  try {
    previousInfo = fs.lstatSync(realTarget);
  } catch (error) {
    if (error.code !== 'ENOENT') return {ok: false, code: 'write-error', message: '无法检查规格文件状态'};
  }
  let previousRaw = null;
  if (previousInfo) {
    if (previousInfo.isSymbolicLink()) {
      return {ok: false, code: 'unsafe-path', message: '目标规格文件是符号链接，已拒绝写入'};
    }
    if (!previousInfo.isFile()) {
      return {ok: false, code: 'unsafe-path', message: '目标规格路径不是普通文件'};
    }
    try {
      if (path.dirname(fs.realpathSync(realTarget)) !== realCwd) {
        return {ok: false, code: 'unsafe-path', message: '目标规格文件解析到项目目录之外'};
      }
    } catch {
      return {ok: false, code: 'write-error', message: '无法解析目标规格文件'};
    }
    // Snapshots larger than the spec limit are never copied as a backup.
    if (previousInfo.size <= MAX_SPEC_BYTES) {
      try {
        previousRaw = readFileWithin(realTarget, MAX_SPEC_BYTES);
      } catch {
        previousRaw = null;
      }
    }
  }
  const now = new Date().toISOString();
  const createdAt = (previousRaw && preservedCreatedAt(previousRaw)) || now;
  const {unknownKeys: _unknownKeys, ...fields} = value;
  const document = {schema: SPEC_SCHEMA, kind: SPEC_KIND, createdAt, updatedAt: now, ...fields};
  // The specification form edits design fields; launch policy already in the
  // file stays available when the user later opens the task launcher.
  if (previousRaw) try {
    const previous=JSON.parse(previousRaw.toString('utf8'));
    if (['physical-signoff','functional-and-physical'].includes(previous?.acceptance)) document.acceptance=previous.acceptance;
    if (isPlainObject(previous?.execution)) document.execution=previous.execution;
    if (typeof previous?.targets?.coreUtilization==='number' && previous.targets.coreUtilization>0 && previous.targets.coreUtilization<=100) {
      document.targets={...fields.targets,coreUtilization:previous.targets.coreUtilization};
    }
  } catch { /* Keep ordinary spec edits possible when repairing invalid JSON. */ }
  const content = JSON.stringify(document, null, 2) + '\n';
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_SPEC_BYTES) return {ok: false, code: 'too-large', message: '规格内容超过文件大小上限'};
  let backupPath = null;
  if (previousRaw && previousRaw.length <= MAX_SPEC_BYTES) {
    const candidate = path.join(checked.resolved, SPEC_BACKUP);
    try {
      writeFileAtomic(path.join(realCwd, SPEC_BACKUP), previousRaw);
      backupPath = candidate;
    } catch {
      backupPath = null;
    }
  }
  try {
    writeFileAtomic(realTarget, content);
  } catch {
    return {ok: false, code: 'write-error', message: '写入规格文件失败'};
  }
  return {ok: true, path: target, bytes, sha256: sha256(content), backupPath};
}

function isCredentialName(name) {
  const lower = name.toLowerCase();
  return lower === '.env'
    || lower.startsWith('.env.')
    || lower.endsWith('.key')
    || lower.endsWith('.pem')
    || /^id_(rsa|dsa|ecdsa|ed25519)/.test(lower)
    || lower === '.npmrc'
    || lower === '.netrc'
    || lower.startsWith('credentials')
    || lower.includes('token');
}

function designInputKind(name) {
  const lower = name.toLowerCase();
  const extension = path.extname(lower);
  const kind = DESIGN_EXTENSIONS.get(extension);
  if (!kind) return null;
  if (kind === 'rtl' && TESTBENCH_NAME.test(path.basename(lower, extension))) return 'testbench';
  return kind;
}

function compareEntries(left, right) {
  const leftRtl = left.kind === 'rtl' ? 0 : 1;
  const rightRtl = right.kind === 'rtl' ? 0 : 1;
  if (leftRtl !== rightRtl) return leftRtl - rightRtl;
  if (left.relPath < right.relPath) return -1;
  if (left.relPath > right.relPath) return 1;
  return 0;
}

/**
 * List bounded design inputs of one project directory (depth <= 2).
 * Credential-like files, symlinks and non-regular files are never listed.
 * @returns {{ok:true, cwd, entries: Array<{name, relPath, kind, bytes}>}|{ok:false, code, message}}
 */
function listDesignInputs(options = {}) {
  const {cwd, maxEntries} = options || {};
  const checked = validateProjectCwd(cwd);
  if (!checked.ok) return {ok: false, code: 'invalid-cwd', message: checked.error};
  const limit = Number.isInteger(maxEntries) && maxEntries > 0
    ? Math.min(maxEntries, MAX_LIST_ENTRIES)
    : DEFAULT_LIST_ENTRIES;
  const entries = [];
  const visit = (dir, prefix, depth) => {
    if (entries.length >= MAX_SCAN_ENTRIES) return;
    let dirents;
    try {
      dirents = fs.readdirSync(dir, {withFileTypes: true});
    } catch (error) {
      // Only a failure to scan the project root is reported; unreadable nested
      // directories are skipped so one locked folder cannot hide the listing.
      if (depth === 1) throw error;
      return;
    }
    for (const dirent of dirents) {
      if (entries.length >= MAX_SCAN_ENTRIES) return;
      if (dirent.isSymbolicLink() || !visibleName(dirent.name)) continue;
      if (dirent.isDirectory()) {
        if (depth >= 2) continue;
        if (SKIP_DIRS.has(dirent.name.toLowerCase())) continue;
        visit(path.join(dir, dirent.name), prefix ? `${prefix}/${dirent.name}` : dirent.name, depth + 1);
        continue;
      }
      if (!dirent.isFile()) continue;
      const name = dirent.name;
      if (name === SPEC_BACKUP || isCredentialName(name)) continue;
      const kind = designInputKind(name);
      if (!kind) continue;
      const full = path.join(dir, name);
      let bytes;
      try {
        const info = fs.statSync(full);
        if (!info.isFile()) continue;
        if (/^(?:package(?:-lock)?\.json|tsconfig.*\.json|\.prettierrc.*|.*lock\.ya?ml)$/i.test(name)) continue;
        bytes = info.size;
      } catch {
        continue;
      }
      entries.push({name, relPath: prefix ? `${prefix}/${name}` : name, kind, bytes});
    }
  };
  try {
    visit(checked.resolved, '', 1);
  } catch {
    return {ok: false, code: 'scan-error', message: '无法扫描项目目录'};
  }
  entries.sort(compareEntries);
  const spec = readSpecFile({cwd:checked.resolved});
  const declared = new Set();
  if (spec.ok) {
    const sources = Array.isArray(spec.spec.sources) ? spec.spec.sources : [];
    for (const source of [...sources.slice(0, MAX_SOURCES), spec.spec.testbench]) {
      if (typeof source === 'string' && source) declared.add(source);
    }
  }
  // ORFS inputs may live below the shallow project scan.
  for (const entry of entries.filter(row=>row.kind==='config' && row.relPath.endsWith('.json') && row.bytes<=MAX_SPEC_BYTES)) {
    try {
      const config=JSON.parse(fs.readFileSync(path.join(checked.resolved,entry.relPath),'utf8'));
      if (Array.isArray(config.VERILOG_FILES)) {
        for (const value of config.VERILOG_FILES) {
          if (typeof value!=='string' || !value.startsWith('dir::')) continue;
          const relative=value.slice(5).replaceAll('\\','/');
          const kind=designInputKind(relative);
          if (kind==='rtl' || kind==='testbench') declared.add(relative);
        }
      }
      for (const key of ['PNR_SDC_FILE','SIGNOFF_SDC_FILE','BASE_SDC_FILE']) {
        const value=config[key];
        if(typeof value==='string' && /\.sdc$/i.test(value)) {
          const relative=value.replace(/^dir::/,'').replaceAll('\\','/');
          if(!path.isAbsolute(relative) && !/^[a-z]:/i.test(relative))declared.add(relative);
        }
      }
    } catch {}
  }
  for (const entry of entries.filter(row=>row.relPath.endsWith('.f') && row.bytes <= 65536)) {
    try { for (const line of fs.readFileSync(path.join(checked.resolved,entry.relPath),'utf8').split(/\r?\n/)) {
      const item=line.replace(/\/\/.*$|#.*$/,'').trim();
      if (/^[^\s+]+\.(?:v|sv|vh|svh|sdc)$/i.test(item)) declared.add(path.posix.join(path.posix.dirname(entry.relPath),item.replaceAll('\\','/')));
    } } catch {}
  }
  for (const relative of [...declared].slice(0,MAX_SOURCES)) {
    const normalized=relative.replaceAll('\\','/');
    const full=path.resolve(checked.resolved,normalized), rel=path.relative(checked.resolved,full);
    if (path.isAbsolute(normalized) || /^[a-z]:/i.test(normalized) || !rel || rel.startsWith('..') ||
        path.isAbsolute(rel) || normalized.split('/').some(part=>part && part!=='.' && (!visibleName(part) || isCredentialName(part)))) continue;
    const existing=entries.find(row=>row.relPath===normalized);
    if (existing) existing.participation='declared';
    else { let bytes=null; try {const stat=fs.lstatSync(full); if (stat.isSymbolicLink() || !stat.isFile()) continue; const real=fs.realpathSync(full), inside=path.relative(fs.realpathSync(checked.resolved),real);if(inside.startsWith('..')||path.isAbsolute(inside)||inside.split(path.sep).some(part=>!visibleName(part)||isCredentialName(part)))continue;bytes=stat.size;}catch{}
      entries.unshift({name:path.basename(full),relPath:normalized,kind:designInputKind(full) || 'other',bytes,participation:bytes===null?'missing':'declared'});
    }
  }
  return {ok: true, cwd: checked.resolved, entries: entries.slice(0, limit).map(row=>({...row,participation:row.participation || 'discovered'}))};
}

/** Preview only a listed project input, never an arbitrary or linked path. */
function readDesignInput({cwd, path: relative, reportWindow} = {}) {
  try {
    if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || /^[a-z]:/i.test(relative) || relative.split(/[\\/]/).includes('..')) throw Error('Invalid design input path');
    const listing = listDesignInputs({cwd, maxEntries:MAX_LIST_ENTRIES});
    if (!listing.ok || !listing.entries.some(entry => entry.relPath === relative && entry.participation !== 'missing')) throw Error('File is not an available design input');
    const root = fs.realpathSync(cwd), target = fs.realpathSync(path.resolve(root, relative));
    const inside = path.relative(root, target);
    if (!inside || path.isAbsolute(inside) || inside.split(path.sep).some(part=>!visibleName(part)||isCredentialName(part))) throw Error('Design input is outside the project');
    return previewDesignText(target,relative,reportWindow);
  } catch (error) { return {ok:false, code:'input-preview-unavailable', message:error.message}; }
}

function previewDesignText(target,relative,reportWindow){
  if(reportWindow&&typeof reportWindow==='object'){
    return require('./report-window.cjs').readReportWindow(target,reportWindow).then(value=>({ok:true,value}),
      error=>({ok:false,code:'input-preview-unavailable',message:error.message}));
  }
  return {ok:true,value:{...require('./text-preview.cjs').readTextPreview(target),path:relative,absolutePath:target}};
}

/** List one folder at a time without changing the design-input scan depth. */
function projectFileTree({cwd,path:relative='',mode='list',reportWindow,offset=0}={}){
  const checked=validateProjectCwd(cwd);
  if(!checked.ok)throw Error(checked.error);
  if(typeof relative!=='string'||relative.length>2048||!['list','read'].includes(mode))throw Error('Invalid project file request');
  const segments=relative?relative.split('/') : [];
  if(segments.some(name=>!visibleName(name)))throw Error('Invalid project file path');
  const root=fs.realpathSync(checked.resolved);
  let target=root;
  let stat=fs.statSync(target);
  for(const name of segments){
    target=path.join(target,name);stat=fs.lstatSync(target);
    if(stat.isSymbolicLink())throw Error('Linked project files cannot be previewed');
  }
  target=fs.realpathSync(target);
  const inside=path.relative(root,target);
  if(path.isAbsolute(inside)||(inside && inside.split(path.sep).some(name=>!visibleName(name))))throw Error('Project path is outside the selected folder');
  if(mode==='read'){
    if(!stat.isFile()||!canPreview(segments.at(-1)??''))throw Error('File is not a supported project text file');
    if(/\.pdf$/i.test(relative)){
      if(reportWindow)throw Error('PDF uses a page viewer');
      const bytes=readFileWithin(target,12*1024*1024);
      if(!bytes || !bytes.subarray(0,1024).includes(Buffer.from('%PDF-')))throw Error('Invalid PDF or larger than 12 MiB');
      return {ok:true,value:{path:relative,absolutePath:target,encoded:bytes.toString('base64'),format:'pdf'}};
    }
    if(!reportWindow && /\.(md|markdown)$/i.test(relative)){
      const bytes=readFileWithin(target,2*1024*1024);
      if(bytes && !bytes.includes(0))return {ok:true,value:{path:relative,absolutePath:target,text:bytes.toString('utf8'),truncated:false}};
    }
    return previewDesignText(target,relative,reportWindow);
  }
  if(!stat.isDirectory())throw Error('Project folder is unavailable');
  if(!Number.isSafeInteger(offset)||offset<0)throw Error('Invalid folder offset');
  const entries=treeEntries(fs.readdirSync(target,{withFileTypes:true}).map(entry=>({
    name:entry.name,type:entry.isDirectory()?'directory':entry.isFile()?'file':'other',
  })),relative).sort((a,b)=>a.kind.localeCompare(b.kind)||a.name.localeCompare(b.name,undefined,{numeric:true}));
  return {ok:true,value:{entries:entries.slice(offset,offset+MAX_LIST_ENTRIES),nextOffset:offset+MAX_LIST_ENTRIES<entries.length?offset+MAX_LIST_ENTRIES:null}};
}

function designDraftRoot({cwd, workspace, sessionId}) {
  if (!workspace || typeof sessionId!=='string' || !/^(?:session-)?[0-9a-f-]{36}$/i.test(sessionId)) return null;
  const bare=sessionId.replace(/^session-/i,'');
  for(const id of [sessionId, bare, `session-${bare}`]) {
    try {
      const runtime=fs.realpathSync(path.join(workspace,'desktop/eda/.runtime/dsh'));
      const vault=path.join(runtime,id,'task');
      if(fs.realpathSync(vault)!==vault) continue;
      const task=JSON.parse(fs.readFileSync(path.join(vault,'task.json'),'utf8'));
      if(!Number.isSafeInteger(task.version)||task.version<1||fs.realpathSync(task.sourceFolder)!==fs.realpathSync(cwd))continue;
      const root=path.join(vault,`work-v${task.version}`);
      if(fs.realpathSync(root)===root&&path.resolve(task.workFolder)===root)return root;
    } catch {}
  }
  return null;
}

function listProjectDesignInputs(options) {
  const project=listDesignInputs(options);
  const draft=project.ok&&designDraftRoot(options);
  if(!draft) return project;
  const listed=listDesignInputs({cwd:draft});
  if(!listed.ok) return project;
  const projectPaths=new Set(project.entries.filter(row=>row.participation!=='missing').map(row=>row.relPath));
  const draftEntries=listed.entries.filter(row=>/\.(?:v|sv|vh|svh|sdc)$/i.test(row.relPath)&&row.participation!=='missing'&&(/\.sdc$/i.test(row.relPath)||!projectPaths.has(row.relPath)));
  const presentDraft=new Set(draftEntries.map(row=>row.relPath));
  return {...project,entries:[...draftEntries.map(row=>({...row,origin:'session-draft'})),...project.entries.filter(row=>!presentDraft.has(row.relPath))].slice(0,DEFAULT_LIST_ENTRIES)};
}

function readProjectDesignInput(options) {
  const row=listProjectDesignInputs(options).entries?.find(entry=>entry.relPath===options.path);
  const draft=row?.origin==='session-draft' ? designDraftRoot(options) : null;
  return readDesignInput({...options,cwd:draft || options.cwd});
}

module.exports = {
  SPEC_FILE, SPEC_BACKUP, SPEC_SCHEMA, SPEC_KIND, MAX_SPEC_BYTES,
  validateProjectCwd, validateSpecInput, resolveSpecSources, readSpecFile, writeSpecFile, listDesignInputs, readDesignInput, listProjectDesignInputs, readProjectDesignInput,projectFileTree,
};
