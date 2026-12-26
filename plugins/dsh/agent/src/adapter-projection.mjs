import {createHash} from 'node:crypto';
import definition from '../../../../engine/chipgo_engine/flow-stages.json' with {type: 'json'};

// This layer consumes only canonical observations. Tool-specific report names
// and units are resolved on the execution host by the frozen adapter.
const fields = new Map([
  ['setup_ns', ['setup', 'ns']],
  ['hold_ns', ['hold', 'ns']],
  ['setup_tns_ns', ['setupTns', 'ns']],
  ['hold_tns_ns', ['holdTns', 'ns']],
  ['setup_endpoints', ['setupEndpoints', 'count']],
  ['hold_endpoints', ['holdEndpoints', 'count']],
  ['area_um2', ['area', 'um2']],
  ['power_w', ['totalW', 'W']],
]);
function canonical(metric) {
  const rule = fields.get(metric?.key);
  if (!rule || metric.unit !== rule[1] || !Number.isFinite(metric.value)) return;
  return rule[0];
}

export function applyStageMetrics(metrics, receipt) {
  if (!Array.isArray(receipt?.metrics)) return;
  const stage = {};
  for (const metric of receipt.metrics) {
    const field = canonical(metric);
    if (!['setup', 'hold', 'area'].includes(field)) continue;
    stage[field] = Math.min(stage[field] ?? Infinity, metric.value);
  }
  Object.assign(metrics, stage);
}

// The UI and eda_qor consume the same phase order and worst-corner values.
// Retain a field until a later stage measures it. No metric implies signoff.
const comparisons = new Map([
  ['setup', ['setup_wns', Math.min]],
  ['hold', ['hold_wns', Math.min]],
  ['setupTns', ['setup_tns', Math.min]],
  ['holdTns', ['hold_tns', Math.min]],
  ['setupEndpoints', ['setup_endpoints', Math.max]],
  ['holdEndpoints', ['hold_endpoints', Math.max]],
  ['area', ['area', Math.min]],
  ['totalW', ['total_power', Math.max]],
]);

export function adapterMeasurements(attempt, readReceipt) {
  const metrics = {},
    stages = {};
  let power = null;
  for (const stage of definition.stages) {
    const file = stage + '-execution.json';
    const receipt = readReceipt(file);
    if (!receipt || (receipt.stage && receipt.stage !== stage)) continue;
    const values = {};
    const rows = Array.isArray(receipt.metrics) ? receipt.metrics : [];
    const powerRows = [];
    for (const [i, row] of rows.entries()) {
      const field = canonical(row);
      if (!field) continue;
      if (field === 'totalW') {
        if (row.value < 0) continue;
        powerRows.push({
          corner: row.corner ?? null,
          total_w: row.value,
          coverage_scope: row.coverage ?? null,
        });
      }
      const [key, worst] = comparisons.get(field);
      if (values[key] && worst(values[key].value, row.value) === values[key].value) continue;
      values[key] = {
        value: row.value,
        unit: row.unit,
        corner: row.corner ?? null,
        source: {path: attempt + '/' + file, field: `metrics[${i}].value`},
      };
    }
    if (powerRows.length)
      power = {
        ...powerRows.reduce((a, b) => (a.total_w >= b.total_w ? a : b)),
        measurement_type: 'adapter',
        corners: powerRows,
      };
    applyStageMetrics(metrics, receipt);
    stages[stage] = {status: receipt.status ?? null, metrics: values};
  }
  return {metrics, power, stages, violations: null, physicalDetails: {}};
}

export function adapterStepDirs(profile, stage) {
  const names = profile?.stages?.[stage];
  if (!definition.stages.includes(stage) || !Array.isArray(names)) return [];
  return names.flatMap((name, index) =>
    typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name)
      ? [`steps/${stage}/${index}-${name}`]
      : [],
  );
}

function readObservations(step, prefix, attempt, readText, stage) {
  const label = (value) => (typeof value === 'string' ? value : null);
  const names = (value) =>
    Array.isArray(value) ? value.filter((v) => typeof v === 'string').slice(0, 512) : [];
  for (const source of step.observationReports ?? []) {
    if (
      typeof source?.path !== 'string' ||
      !source.path.startsWith(prefix) ||
      source.path.split('/').includes('..')
    )
      continue;
    if (source.format === 'timing-paths-v1') stage.paths ??= [];
    else if (source.format === 'markers-v1') stage.markers ??= [];
    else continue;
    const {paths, markers} = stage;
    const reportPath = attempt + '/' + source.path;
    const text = readText(reportPath);
    if (!text || createHash('sha256').update(text).digest('hex') !== source.sha256) continue;
    let rows;
    try {
      rows = JSON.parse(text);
    } catch {
      continue;
    }
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (
        source.format === 'timing-paths-v1' &&
        paths.length < 20 &&
        Number.isFinite(row?.slackNs)
      ) {
        paths.push({
          startpoint: label(row.startpoint),
          endpoint: label(row.endpoint),
          slack: row.slackNs,
          corner: label(row.corner),
          type: label(row.type),
          group: label(row.group),
          nets: names(row.nets),
          instances: names(row.instances),
          reportPath,
        });
      } else if (
        source.format === 'markers-v1' &&
        markers.length < 40 &&
        Number.isFinite(row?.xUm) &&
        Number.isFinite(row?.yUm)
      ) {
        markers.push({
          x: row.xUm,
          y: row.yUm,
          rule: label(row.rule),
          layer: label(row.layer),
          net: label(row.net),
          instance: label(row.instance),
          reportPath,
        });
      }
    }
  }
}

export function adapterProjection(profile, attempt, readReceipt, statFile, readText) {
  const observations = {paths: [], markers: []};
  const steps = [],
    corners = new Map(),
    stageViews = [];
  let power = null;
  for (const [stage, names] of Object.entries(profile.stages ?? {})) {
    if (!Array.isArray(names)) continue;
    const reportPath = attempt + '/' + stage + '-execution.json',
      receipt = readReceipt(reportPath);
    if (!receipt) continue;
    let latest = null;
    const stageObservations = {};
    for (const [index, step] of (Array.isArray(receipt.steps) ? receipt.steps : []).entries()) {
      if (!step) continue;
      const row = {
        name: stage + ' (' + step.adapter + ')',
        status: step.returncode ? 'failed' : 'output-recorded',
        seconds: step.seconds ?? null,
        reportPath: step.report ? attempt + '/' + step.report : reportPath,
      };
      steps.push(row);
      if (step.layoutWarning) row.layoutWarning = step.layoutWarning;
      const prefix = 'steps/' + stage + '/' + index + '-' + step.adapter + '/';
      if (
        !step.returncode &&
        names[index] === step.adapter &&
        Array.isArray(step.observationReports)
      )
        readObservations(step, prefix, attempt, readText, stageObservations);
      const view = step.layoutView;
      if (
        !view ||
        step.returncode ||
        receipt.passed !== true ||
        names[index] !== step.adapter ||
        !['chipgo-v1', 'chipmind-v1'].includes(view.format) ||
        !/^[a-f0-9]{64}$/.test(view.sha256)
      )
        continue;
      const expected = prefix + 'layout-data-' + view.sha256.slice(0, 24) + '/summary.json.gz';
      if (view.path !== expected) continue;
      const file = statFile(attempt + '/' + expected);
      if (file)
        latest = {...file, stage, adapter: step.adapter, format: 'chipgo-v1', sha256: view.sha256};
    }
    // An explicit empty report supersedes earlier violations of the same kind.
    Object.assign(observations, stageObservations);
    if (latest) stageViews.push(latest);
    const powerRows = [];
    for (const metric of Array.isArray(receipt.metrics) ? receipt.metrics : []) {
      const field = canonical(metric);
      if (!field || field === 'area') continue;
      const source = attempt + '/' + metric.report;
      if (field === 'totalW') {
        if (metric.value >= 0)
          powerRows.push({
            totalW: metric.value,
            corner: metric.corner ?? null,
            activityAssumption: metric.coverage ?? null,
            reportPath: source,
          });
        continue;
      }
      if (!metric.corner) continue;
      const row = corners.get(metric.corner) ?? {corner: metric.corner};
      row[field] = metric.value;
      row.reportPath = source;
      corners.set(metric.corner, row);
    }
    if (powerRows.length)
      power = {...powerRows.reduce((a, b) => (a.totalW >= b.totalW ? a : b)), corners: powerRows};
  }
  return {
    steps,
    timing: [...corners.values()],
    ...observations,
    power,
    stageViews,
    layoutAvailable: !!stageViews.length,
    layoutProvider: 'adapter',
    provenance: {
      pdk: profile.technology?.pdk,
      library: profile.technology?.library,
      corners: profile.technology?.corners,
      inputLockPath: attempt + '/input-lock.json',
      configPath: attempt + '/input/config.json',
    },
  };
}
