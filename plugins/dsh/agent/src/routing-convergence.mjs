import fs from 'node:fs';
import path from 'node:path';

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_SAMPLES = 120;
const MAX_REPORTS = 32;
const MAX_CACHE_FILES = 64;
const cache = new Map();

function isExpectedPath(root, file) {
  const expected = path.join(fs.realpathSync(root), path.relative(root, file));
  return path.relative(expected, fs.realpathSync(file)) === '';
}

export function parseRoutingLog(text) {
  let phase = null;
  let detailedIteration = null;
  let globalIteration = null;
  let readingTotal = false;
  const detailed = [];
  const global = [];
  for (const line of text.split('\n')) {
    const stage = /\bflow\.sh\s+5_([123])_/.exec(line)?.[1];
    if (stage) {
      phase = {1: 'global', 2: 'detailed', 3: 'fill'}[stage];
      if (stage === '1') globalIteration = null;
      if (stage === '2') detailedIteration = null;
      readingTotal = false;
    }

    const detailedStart = /\bStart (\d+)(?:st|nd|rd|th) optimization iteration\./i.exec(line);
    if (detailedStart) {
      phase = 'detailed';
      detailedIteration = Number(detailedStart[1]);
    }
    const violations = /\bNumber of violations\s*=\s*(\d+)\.?\s*$/i.exec(line);
    if (violations && detailedIteration !== null && phase === 'detailed') {
      detailed.push({iteration: detailedIteration, value: Number(violations[1])});
      detailedIteration = null;
    }

    const globalStart = /GRT-0102\]\s+Start extra iteration (\d+)\/\d+/.exec(line);
    if (globalStart) {
      phase = 'global';
      globalIteration = Number(globalStart[1]);
    }
    if (/GRT-0096\]\s+Final congestion report:/.test(line)) {
      phase = 'global';
      readingTotal = true;
    }
    const total = readingTotal && /^\s*Total\s+\d+\s+\d+\s+[\d.]+%\s+\d+\s*\/\s*\d+\s*\/\s*(\d+)\s*$/.exec(line);
    if (total) {
      global.push({iteration: globalIteration, value: Number(total[1])});
      globalIteration = null;
      readingTotal = false;
    }
  }
  return {phase, detailed: detailed.slice(-MAX_SAMPLES), global: global.slice(-MAX_SAMPLES)};
}

export function parseCongestionReport(text) {
  let sum = null;
  for (const match of text.matchAll(/\bcapacity:\d+\s+usage:\d+\s+congestion:(\d+)\s*$/gm)) {
    sum = (sum ?? 0) + Number(match[1]);
  }
  return sum;
}

function readCached(root, file, parse, {since, wholeFile = false} = {}) {
  try {
    // Only read regular evidence files at their expected location in this attempt.
    if (!isExpectedPath(root, file)) return null;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !stat.size || (since != null && stat.mtimeMs < since) ||
        (wholeFile && stat.size > MAX_LOG_BYTES)) return null;
    const previous = cache.get(file);
    if (previous?.size === stat.size && previous.mtimeMs === stat.mtimeMs && previous.ino === stat.ino) return previous.value;
    const length = Math.min(stat.size, MAX_LOG_BYTES);
    const offset = stat.size - length;
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    let bytes;
    try { bytes = fs.readSync(fd, buffer, 0, length, offset); }
    finally { fs.closeSync(fd); }
    let text = buffer.toString('utf8', 0, bytes);
    if (offset) text = text.slice(text.indexOf('\n') + 1);
    // The tool can be in the middle of appending a numeric sample.
    text = text.slice(0, text.lastIndexOf('\n') + 1);
    const value = parse(text);
    cache.delete(file);
    cache.set(file, {size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, value});
    if (cache.size > MAX_CACHE_FILES) cache.delete(cache.keys().next().value);
    return value;
  } catch {
    return null;
  }
}

function congestionSamples(root, directory, since) {
  if (!directory) return [];
  let entries;
  try {
    if (!isExpectedPath(root, directory)) return [];
    entries = fs.readdirSync(directory, {withFileTypes: true});
  }
  catch { return []; }
  return entries.flatMap(entry => {
    const name = entry.isFile() && /^congestion-(\d+)\.rpt$/.exec(entry.name);
    return name ? [{file: entry.name, iteration: Number(name[1])}] : [];
  }).sort((a,b) => a.iteration - b.iteration).slice(-MAX_REPORTS).flatMap(sample => {
    const value = readCached(root, path.join(directory, sample.file), parseCongestionReport, {since, wholeFile: true});
    return value === null ? [] : [{iteration: sample.iteration, value}];
  });
}

export function readRoutingConvergence(root, {progress, since, orfsLogs, reports} = {}) {
  const step = progress?.current_step;
  if (step && !['global_route', 'pin_access', 'congestion', 'ndr_fallback', 'incremental_timing',
    'detailed_route', 'OpenROAD.DetailedRouting'].includes(step)) return null;
  const wrapper = readCached(root, path.join(root, 'route.log'), parseRoutingLog, {since});
  if (wrapper?.phase === 'fill') return null;
  const detailedStep = step === 'detailed_route' || step === 'OpenROAD.DetailedRouting';
  const phase = detailedStep ? 'detailed' : wrapper?.phase ?? (step ? 'global' : null);
  if (phase === 'detailed') {
    const legacy = /^input\/runs\/flow\/\d+-openroad-detailedrouting\/[\w.-]+\.log$/.test(progress?.source) ? progress.source : null;
    const file = legacy ? path.join(root, legacy) : orfsLogs && path.join(orfsLogs, '5_2_route.log');
    const tool = file && readCached(root, file, parseRoutingLog, {since});
    const samples = tool?.detailed.length > (wrapper?.detailed.length ?? 0) ? tool.detailed : wrapper?.detailed;
    return samples?.length ? {phase, series: [{metric: 'drc', samples}]} : null;
  }
  if (phase === 'global') {
    const tool = orfsLogs && readCached(root, path.join(orfsLogs, '5_1_grt.log'), parseRoutingLog, {since});
    const totals = tool?.global.length > (wrapper?.global.length ?? 0) ? tool.global : wrapper?.global;
    const iterations = congestionSamples(root, reports, since);
    const series = [];
    if (iterations.length) series.push({metric: 'reportedOverflow', samples: iterations});
    if (totals?.length) series.push({metric: 'totalOverflow', samples: totals});
    return series.length ? {phase, series} : null;
  }
  return null;
}
