// Only the administrator's registry may supply commands and converter code.
// The resolved adapter (including script sources) is part of the frozen flow.
import fs from 'node:fs';
import path from 'node:path';

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const string = (v) => typeof v === 'string' && v.trim().length > 0 && !v.includes('\0');
const reserved =
  /^(?:(?:request|execution|result|memory-inputs)\.json|chipgo-driver\.tcl|(?:tool|postprocess)\.log|(?:adapter|postprocess)-script(?:\.[^/]*)?)(?:\/|$)/i;
const relative = (v) =>
  string(v) &&
  !reserved.test(v) &&
  /^[\w.-]+(?:\/[\w.-]+)*$/.test(v) &&
  v.split('/').every((part) => part !== '.' && part !== '..');
const only = (v, keys) => record(v) && Object.keys(v).every((k) => keys.includes(k));

export function bindTool(adapter, name, registryFile, technology) {
  const binding = adapter.binding;
  if (binding === undefined) return;
  const invalid = (field) => {
    throw Error('Invalid tool binding for ' + name + ': ' + field);
  };
  if (
    !only(binding, ['driver', 'artifacts', 'reports', 'layout', 'postprocess']) ||
    !['request', 'tcl'].includes(binding.driver ?? 'request')
  )
    invalid('driver');
  if (
    binding.driver === 'tcl' &&
    (adapter.command.filter((arg) => arg === '{script}').length !== 1 ||
      adapter.command[0] === '{script}')
  )
    invalid('Tcl requires a tool command with a standalone {script}');
  if (binding.artifacts !== undefined) {
    if (
      !record(binding.artifacts) ||
      Object.keys(binding.artifacts).length !== Object.keys(adapter.outputs).length ||
      Object.keys(adapter.outputs).some(
        (role) => !Object.hasOwn(binding.artifacts, role) || !relative(binding.artifacts[role]),
      )
    )
      invalid('artifacts must map every declared output to a relative file');
  }
  if (binding.reports !== undefined) {
    if (!Array.isArray(binding.reports) || !binding.reports.length) invalid('reports');
    for (const report of binding.reports) {
      if (['timing-paths-v1', 'markers-v1'].includes(report?.format)) {
        if (!only(report, ['file', 'format']) || !relative(report.file))
          invalid('observation file');
        continue;
      }
      if (
        !only(report, ['file', 'format', 'metrics']) ||
        !relative(report.file) ||
        !['text', 'json'].includes(report.format) ||
        !Array.isArray(report.metrics) ||
        !report.metrics.length
      )
        invalid('report');
      for (const metric of report.metrics) {
        if (
          !only(metric, ['key', 'unit', 'field', 'scale', 'corner', 'coverage']) ||
          !string(metric.key) ||
          !string(metric.unit) ||
          (metric.scale !== undefined && (!Number.isFinite(metric.scale) || metric.scale <= 0)) ||
          (metric.corner !== undefined && !technology.corners.includes(metric.corner)) ||
          (metric.coverage !== undefined && !string(metric.coverage))
        )
          invalid('metric');
        if (
          report.format === 'json'
            ? !Array.isArray(metric.field) || !metric.field.length || !metric.field.every(string)
            : !string(metric.field) ||
              /[\n\r:=]/.test(metric.field) ||
              metric.field.trim() !== metric.field
        )
          invalid('report field');
        if (
          ['setup_ns', 'hold_ns'].includes(metric.key) &&
          (metric.unit !== 'ns' || !metric.corner)
        )
          invalid('timing corner/unit');
      }
    }
  }
  if (
    binding.layout !== undefined &&
    (!only(binding.layout, ['file', 'format']) ||
      !['chipgo-v1', 'chipmind-v1'].includes(binding.layout.format) ||
      !relative(binding.layout.file))
  )
    invalid('layout');
  if (binding.postprocess !== undefined) {
    const p = binding.postprocess;
    if (
      !only(p, ['script', 'command']) ||
      !string(p.script) ||
      !Array.isArray(p.command) ||
      !p.command.every(string) ||
      !p.command.includes('{script}')
    )
      invalid('postprocess');
    p.scriptContent = fs.readFileSync(path.resolve(path.dirname(registryFile), p.script), 'utf8');
  }
}

export function bindingCapabilities(adapters) {
  return Object.fromEntries(
    Object.entries(adapters)
      .filter(([, a]) => a.binding)
      .map(([name, {binding: b}]) => [
        name,
        {
          driver: b.driver ?? 'request',
          postprocess: !!b.postprocess,
          reportFormats: [...new Set((b.reports ?? []).map((r) => r.format))],
          metrics: (b.reports ?? []).flatMap((report) =>
            (report.metrics ?? []).map(({key, unit, corner}) => ({
              key,
              unit,
              ...(corner ? {corner} : {}),
            })),
          ),
          ...(b.layout ? {layout: b.layout.format} : {}),
        },
      ]),
  );
}
