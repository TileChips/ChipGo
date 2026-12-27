import {canonical} from '../canonical.mjs';

// The caller supplies the input snapshots. No file reads, timestamps or mutation.
export function clockPolicy(task, config, sdcAdjustment) {
  const adaptive = task.definition.sdcPolicy === 'adaptive';
  const adjusting = adaptive && Boolean(sdcAdjustment?.reason?.trim());
  const expectedPeriod = adaptive
    ? (task.requirements?.period ?? task.definition.period)
    : task.definition.period;
  if (!adjusting && expectedPeriod != null && expectedPeriod !== config.CLOCK_PERIOD)
    throw Error(
      `Task requires ${expectedPeriod} ns but implementation uses ${config.CLOCK_PERIOD} ns. ${adaptive ? 'Admit at the initial period first. Readmit timing repairs with eda_restart(design, reason).' : 'Changing a fixed period requires a new version via task_revise.'}`,
    );

  return {adaptive, adjusting};
}

export function checkAcceptanceRevision(task, acceptance, physical) {
  if (
    task.revisionBaseRequirements &&
    canonical(task.revisionBaseRequirements.acceptance) !== canonical(acceptance) &&
    !Object.hasOwn(task.revision?.changes ?? {}, 'acceptance') &&
    !(physical && Object.hasOwn(task.revision?.changes ?? {}, 'benchmark'))
  )
    throw Error(
      'Changing objectives does not authorize replacing fixed acceptance criteria. Preserve the original tests or ask the user to select a new reference package.',
    );
}

function changedFields(before, after) {
  const changed = [];
  const compare = (a, b, key = '') => {
    if (canonical(a) === canonical(b)) return;
    if (
      a &&
      b &&
      typeof a === 'object' &&
      typeof b === 'object' &&
      !Array.isArray(a) &&
      !Array.isArray(b)
    ) {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
        compare(a[k], b[k], key ? key + '.' + k : k);
    } else changed.push(key);
  };

  compare(before, after);
  return changed;
}

export function constraintRevision(
  task,
  requirements,
  {adjusting, constraintRepair, sdcAdjustment},
) {
  const changed = changedFields(task.requirements, requirements);
  const acceptanceChanged = changed.some((k) => k.startsWith('acceptance.'));
  const onlySdc = changed.length > 0 && changed.every((k) => k.startsWith('sdc.'));
  const userSdc = changed.some(
    (k) =>
      task.sdcUserProvided?.[k.slice(4)] ||
      Object.values(task.sourceHashes || {}).includes(task.requirements.sdc?.[k.slice(4)]),
  );
  const timingAdjustment =
    adjusting && changed.every((k) => k === 'period' || k.startsWith('sdc.'));
  const compatibilityRepair =
    task.definition.sdcPolicy !== 'fixed' &&
    onlySdc &&
    !userSdc &&
    constraintRepair?.allowed === true &&
    changed.every((k) => constraintRepair.keys?.includes(k.slice(4)));

  if (!timingAdjustment && !compatibilityRepair) {
    throw Error(
      'Task requirements changed: ' +
        changed.join(', ') +
        '. ' +
        (acceptanceChanged
          ? 'Frozen acceptance tests or contract changed. Restore the original files from the current run input using eda_read. Avoid repeated changes to clocks, SDC or includes. For verifier compatibility issues keep frozen inputs and rerun eda_verify after the maintainer fixes the verifier.'
          : 'Same-version retry rejected. Use task_revise only for explicit user changes.'),
    );
  }
  return {
    before: task.requirements.sdc,
    after: requirements.sdc,
    beforePeriodNs: task.requirements.period,
    afterPeriodNs: requirements.period,
    evidence: timingAdjustment ? sdcAdjustment : constraintRepair,
    reason: timingAdjustment
      ? sdcAdjustment.reason
      : 'Repair generated constraints before their first successful tool admission; functional contract unchanged',
  };
}

export function observerProbes(manifest) {
  const probes = manifest.probes ?? {};
  if (
    Object.keys(manifest).some((key) => !['probes', 'watchdog_ns'].includes(key)) ||
    typeof probes !== 'object' ||
    Array.isArray(probes) ||
    Object.entries(probes).some(
      ([key, name]) =>
        !['scenario', 'outputs', 'checks'].includes(key) ||
        typeof name !== 'string' ||
        name.length > 128 ||
        !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(name),
    ) ||
    (manifest.watchdog_ns !== undefined &&
      (!Number.isSafeInteger(manifest.watchdog_ns) || manifest.watchdog_ns <= 0))
  )
    throw Error('Invalid simulation observer manifest');

  return probes;
}

export function checkPhysicalLocks(config, locks) {
  for (const [key, value] of Object.entries(locks || {})) {
    if (JSON.stringify(config[key]) !== JSON.stringify(value))
      throw Error('USER_PHYSICAL_LOCK: ' + key + ' differs from the confirmed requirement');
  }
}
