import path from 'node:path';
import fs from 'node:fs';
import {adapterCheckpoints, optimizationPatch} from '../../harness/optimization-binding.mjs';
import {orfsCheckpointOrder, checkpointPlan} from '../../harness/implementation-changes.mjs';
import {digest, confined} from '../../harness/project.mjs';
import {
  powerIdentity,
  exploratoryPower,
  singleImplementationEvidence,
  compareImplementationEvidence,
} from '../../harness/engineering-evidence.mjs';
import {refreshAttemptLedger} from '../../dsh-shell/eda/attempt-ledger.mjs';
import {readJson} from '../../dsh-shell/eda/state.mjs';
import {evidenceRoots} from '../../dsh-shell/eda/session-evidence.mjs';
import {hash} from '../state/database.mjs';

const attempt = (n) => 'attempt-' + String(n).padStart(2, '0');
const stages = ['synthesis', 'floorplan', 'placement', 'cts', 'route', 'extracted_sta', 'signoff'];
const evidenceNames = [
  'input-lock.json',
  'input/config.json',
  'input/task-requirements.json',
  'checkpoint-reuse.json',
  'attempt-change.json',
  'verdict.json',
  'physical-evidence.json',
  'input/runs/flow/final/metrics.json',
  'power-estimate.json',
  'workbench-evidence.json',
  'analysis-evidence.json',
  'design-graph.json.gz',
  'layout-view.json.gz',
  ...stages.flatMap((stage) => [stage + '-execution.json', 'ssh-layout-' + stage + '.json.gz']),
];

export function checkpointChoices(snapshot, changes, directory, profile) {
  if (profile?.adapters) {
    const {latestAllowed} = optimizationPatch(profile, snapshot.config, changes);
    return adapterCheckpoints(directory, profile, latestAllowed)
      .filter((cp) =>
        snapshot.evidence.some(
          (e) => e.path === 'checkpoints/' + cp.stage + '.json' && e.sha === cp.sha256,
        ),
      )
      .map((cp) => cp.stage);
  }
  const plan = checkpointPlan(Object.keys(changes), {...snapshot.config, ...changes});
  const checkpointOrder = orfsCheckpointOrder();
  const keys = checkpointOrder.slice(0, checkpointOrder.indexOf(plan.latestAllowed) + 1);
  return keys.reverse().filter((key) => {
    const file = 'checkpoints/' + key + '.json';
    if (!snapshot.evidence.some((row) => row.path === file)) return false;
    const record = readJson(confined(directory, file));
    return (
      record?.stage === key &&
      !Object.keys(changes).some(
        (name) =>
          record.script_uses?.[name] &&
          checkpointOrder.indexOf(key) >= checkpointOrder.indexOf(record.script_uses[name]),
      )
    );
  });
}

export function resolveWork(session, s) {
  const root = evidenceRoots(session).find((r) => r.tag === s.tag && r.runId === s.runId)?.root;
  if (!root) throw Error('Unknown run');
  return confined(root, attempt(s.attempt));
}
export function validate(session, s) {
  const dir = resolveWork(session, s);
  for (const e of s.evidence)
    if (digest(confined(dir, e.path)) !== e.sha) throw Error('Stale evidence: ' + e.path);
  if (s.accepted) {
    const facts = singleImplementationEvidence(dir);
    if (
      facts.accepted !== true ||
      (s.powerBasis &&
        facts.power?.record === undefined &&
        readJson(path.join(dir, '../manifest.json'))?.flowProfile?.adapters)
    )
      throw Error('Invalid acceptance');
  }
  return dir;
}
export function compare(session, a, b) {
  return compareImplementationEvidence(validate(session, a), validate(session, b));
}
export function snapshots(session, scope, options) {
  const {roots, rows} = refreshAttemptLedger(session, options);
  return rows
    .filter((r) => r.version === scope.version && r.runId)
    .sort((a, b) => a.time - b.time)
    .flatMap((row) => {
      const dir = confined(roots.find((r) => r.tag === row.tag).root, attempt(row.attempt));
      const meta = readJson(path.join(dir, 'input/task-requirements.json'));
      if (meta?.id !== scope.task || meta.requirementHash !== scope.hash) return [];
      const profile = readJson(path.join(dir, '../manifest.json'))?.flowProfile;
      const frozen = session.task()?.definition;
      if (
        profile?.adapters &&
        (profile.testOnly ||
          profile.digest !== frozen?.flowDigest ||
          profile.id !== frozen?.flowProfile)
      )
        return [];
      const evidence = [],
        geometry = [];
      for (const receipt of [
        'layout-view-source.json',
        ...['route', 'cts', 'placement', 'floorplan'].map(
          (stage) => 'ssh-layout-' + stage + '-source.json',
        ),
      ]) {
        const folder = readJson(path.join(dir, receipt))?.directory;
        if (!/^layout-data-[0-9a-f]{24}$/.test(folder) || !fs.existsSync(path.join(dir, folder)))
          continue;
        geometry.push(
          receipt,
          ...fs
            .readdirSync(confined(dir, folder))
            .filter((n) => /^(summary|instances-\d+)\.json(\.gz)?$/.test(n))
            .map((n) => folder + '/' + n),
        );
        break;
      }
      const corners = readJson(path.join(dir, 'power-estimate.json'))?.corners;
      if (Array.isArray(corners))
        for (const c of corners.slice(0, 16))
          if (/^power-[\w-]+\/[\w.-]+\/power\.rpt$/.test(c.path)) geometry.push(c.path);
      for (const name of [
        ...new Set([
          ...evidenceNames,
          ...(profile?.adapters ? stages : orfsCheckpointOrder()).map(
            (key) => 'checkpoints/' + key + '.json',
          ),
          ...geometry,
          ...(row.evidence ? [row.evidence.path.slice(attempt(row.attempt).length + 1)] : []),
        ]),
      ]) {
        if (!fs.existsSync(path.join(dir, name))) continue;
        const sha = digest(confined(dir, name));
        evidence.push({id: hash([scope, row.tag, row.attempt, name, sha]), path: name, sha});
      }
      const {
        tag,
        runId,
        stage,
        status,
        config,
        changes,
        platform,
        designIdentity,
        toolchain,
        controller,
        verificationPolicy,
        failure,
        reused,
        priorTag,
      } = row;
      const metrics = Object.fromEntries(
        Object.entries(row.metrics ?? {}).map(([k, v]) => [k, v?.value ?? null]),
      );
      let facts;
      try {
        facts = singleImplementationEvidence(dir);
        if (!facts.accepted && row.failure?.category === 'independent_acceptance_failed')
          facts.power = exploratoryPower(dir);
      } catch {
        /* Still executing. */
      }
      if (facts?.metrics) Object.assign(metrics, facts.metrics);
      if (facts?.power?.available) metrics.powerW = facts.power.totalW;
      const stageMetrics = stage && readJson(path.join(dir, stage + '-execution.json'))?.metrics;
      const names = {
        setup_ns: 'setupNs',
        hold_ns: 'holdNs',
        area_um2: 'areaUm2',
        wirelength_um: 'wirelengthUm',
        drc_count: 'drc',
        drc: 'drc',
      };
      if (!profile?.adapters && Array.isArray(stageMetrics))
        for (const item of stageMetrics) {
          const k = names[item.key];
          if (k && Number.isFinite(item.value) && !Number.isFinite(metrics[k]))
            metrics[k] = item.value;
        }
      const overflow = readJson(path.join(dir, 'route-execution.json'))?.final_congestion
        ?.overflow_sum;
      if (Number.isSafeInteger(overflow) && overflow >= 0) metrics.overflow = overflow;
      const verdict = readJson(path.join(dir, 'verdict.json'));
      if (profile?.adapters && Number.isSafeInteger(facts?.checks?.drc))
        metrics.drc = facts.checks.drc;
      if (Number.isFinite(verdict?.physical_metrics?.klayout__drc_error__count))
        metrics.drc = verdict.physical_metrics.klayout__drc_error__count;
      const issues = verdict?.layout_verification?.categories;
      const timing = Object.fromEntries(
        Object.entries(row.metrics ?? {}).map(([k, v]) => [k, v?.corners ?? null]),
      );
      const basis =
        designIdentity &&
        toolchain &&
        controller &&
        config &&
        hash({
          scope,
          designIdentity,
          toolchain,
          controller,
          platform,
          verificationPolicy,
          period: config.CLOCK_PERIOD,
          library: config.STD_CELL_LIBRARY,
          timing,
          sdc: meta.timingConditions,
          // Directory traversal order can differ after restoring a checkpoint.
          // Canonical hashing sorts object keys while preserving each file's digest.
          constraints: Object.fromEntries(
            Object.entries(readJson(path.join(dir, 'input-lock.json'), {})).filter(([k]) =>
              /\.sdc$/i.test(k),
            ),
          ),
        });
      const accepted = row.accepted === true && facts?.accepted === true;
      const identity = {
        schema: 3,
        powerBasis: facts?.power?.available
          ? powerIdentity(facts.power.record ?? readJson(path.join(dir, 'power-estimate.json')))
          : null,
        controller,
        scope,
        tag,
        runId,
        attempt: row.attempt,
        stage,
        status,
        accepted,
        evidence,
        basis,
      };
      return [
        {
          ...identity,
          id: hash(identity),
          metrics,
          issues,
          config,
          changes,
          platform,
          designIdentity,
          toolchain,
          verificationPolicy,
          failure,
          reused,
          priorTag,
          checkpointDigest: readJson(path.join(dir, 'checkpoint-reuse.json'))?.manifest_sha256,
          acceptanceId: verdict?.acceptance_id ?? null,
          cost: stages
            .filter((stage) => !reused?.stages.includes(stage))
            .map((stage) => readJson(path.join(dir, stage + '-execution.json'))?.seconds)
            .concat(verdict?.verification_seconds)
            .filter(Number.isFinite)
            .reduce((n, v) => n + v, 0),
        },
      ];
    });
}
export function summary(s) {
  if (!s) return null;
  const {
    id,
    runId,
    tag,
    attempt,
    stage,
    status,
    metrics,
    issues,
    accepted,
    acceptanceId,
    failure,
    parent,
    checkpoint,
    changes,
    cost,
    verificationPolicy,
  } = s;
  return {
    id,
    runId,
    tag,
    attempt,
    stage,
    status,
    metrics,
    issues,
    accepted,
    acceptanceId,
    failure,
    parent,
    checkpoint,
    changes,
    cost,
    verificationPolicy,
  };
}
