import {feedbackEvent} from './feedback.mjs';
import {hydratePower} from './adapters/power.mjs';
import {lifecycle, roundState, enriched, evaluateVersion} from './state/evaluation.mjs';
import {deliveryReceipt} from './adapters/delivery.mjs';
import {checked} from './contracts/index.mjs';
import path from 'node:path';
import {Database, event, hash} from './state/database.mjs';
import {matchesExperiment} from '../harness/optimization-binding.mjs';
import {confirmedFlow} from '../harness/flow-profiles.mjs';
import {scopeOf} from './scope.mjs';
import {snapshots, summary, compare, validate, checkpointChoices} from './adapters/evidence.mjs';
import {frontier, promotion, delta, propose, termination} from './optimization/search.mjs';
import {graphFor, mappings} from './perception/graph.mjs';
import {atomicJsonWrite, readJson} from '../dsh-shell/eda/state.mjs';
import {engineRunDir, runPaths} from '../dsh-shell/eda/runs.mjs';
import {readOperations} from '../dsh-shell/eda/tool-operations.mjs';
import {costBudget} from '../harness/cost-budget.mjs';
import {attemptBudget} from '../harness/execution-policy.mjs';
import {evidenceRoots} from '../dsh-shell/eda/session-evidence.mjs';

const pointer = (k, value) => event('pointer', {value}, k);
const find = (rows, key) => rows.find((r) => r.id === key);
const pendingWork = (v) =>
  v.reservation.some((r) => !r.closed && r.physical) ||
  v.outbox.some((c) => c.status === 'pending') ||
  v.experiment.some((e) => ['pending', 'running'].includes(e.status));
const terminal = (s) => ['sealed', 'execution-failed', 'cancelled'].includes(lifecycle(s));
// Keep model-facing pages below the DSH spill threshold. The UI projection
// and journal remain independent of the model's current page.
export function page(rows, {offset = 0, limit = 6} = {}, maxBytes = 24000) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 30
  )
    throw Error('Invalid SDS range');
  const items = [];
  let bytes = 0;
  for (const row of rows.slice(offset, offset + limit)) {
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes + size > maxBytes && items.length) break;
    items.push(row);
    bytes += size;
  }
  const next = offset + items.length;
  return {items, total: rows.length, nextOffset: next < rows.length ? next : null};
}
function publicView(v) {
  return {
    scope: v.scope,
    deliveryValid: v.deliveryValid,
    delivery: v.delivery,
    pointers: v.pointers,
    sequence: v.sequence,
    totals: {
      experiments: v.experiment.length,
      hypotheses: v.hypothesis.length,
      supported: v.conclusion.filter((c) => c.status === 'SUPPORTED').length,
      refuted: v.conclusion.filter((c) => c.status === 'REFUTED').length,
      inconclusive: v.conclusion.filter((c) => c.status === 'INCONCLUSIVE').length,
    },
    frontier: v.frontier,
    stop: v.stop[0],
  };
}
class AgentCore {
  constructor(ctx, session, scope) {
    this.ctx = ctx;
    this.session = session;
    this.scope = scope;
    this.dir = path.join(session.taskDir, 'design-state', 'v' + this.scope.version);
    this.db = new Database(this.dir, this.scope);
    this.queue = Promise.resolve();
  }
  task() {
    const t = this.session.task();
    if (hash(scopeOf(this.session, t)) !== hash(this.scope)) throw Error('Expired task scope');
    return t;
  }
  graph(s) {
    if (this.cached?.snapshot !== s.id) this.cached = graphFor(this.session, s);
    return this.cached;
  }
  budget() {
    const t = this.task(),
      s = this.session;
    return {
      attempts: attemptBudget(
        t,
        s.taskDir,
        evidenceRoots(s)
          .filter((r) => r.tag)
          .map((r) => r.root),
      ),
      cost: costBudget(s.taskDir, t),
    };
  }
  async readView() {
    const v = await this.db.view();
    const unique = new Map();
    for (const r of v.snapshot)
      if (!unique.has(r.tag + '/' + r.attempt)) unique.set(r.tag + '/' + r.attempt, r);
    v.frontier = frontier(
      [...unique.values()],
      this.task().definition.optimization ?? {mode: 'pareto'},
    );
    v.deliveryValid = null;
    if (v.pointers.accepted) {
      try {
        v.delivery = deliveryReceipt(this.session, v);
        v.deliveryValid = true;
      } catch {
        v.deliveryValid = false;
      }
    }
    return v;
  }
  async project() {
    const v = await this.readView();
    atomicJsonWrite(path.join(this.dir, 'monitor.json'), {
      ...publicView(v),
      budget: this.budget(),
    });
    return v;
  }
  sync(feedback) {
    const job = this.queue.then(() => this.refresh(feedback));
    this.queue = job.catch(() => {});
    return job;
  }
  async refresh(feedback) {
    const task = this.task(),
      v = await this.db.view(),
      events = [],
      p = v.pointers;
    let rows = snapshots(this.session, this.scope);
    const current = readJson(this.session.sessionFile)?.currentRunId;
    const pendingPower = rows.find(
      (r) => r.runId === current && lifecycle(r) === 'sealed' && !Number.isFinite(r.metrics.powerW),
    );
    if (
      pendingPower &&
      (this.powerChecked !== pendingPower.id || Date.now() >= this.powerRetryAt)
    ) {
      try {
        if (await hydratePower(this.session, pendingPower))
          rows = snapshots(this.session, this.scope);
        this.powerChecked = pendingPower.id;
        this.powerRetryAt = Date.now() + 15000;
      } catch (error) {
        this.session.log('Missing SSH power evidence: ' + error.message);
      }
      this.task();
    }
    let active,
      reference = p.reference,
      accepted = p.accepted;
    for (const row of rows) {
      const existing = find(v.snapshot, row.id);
      const previous = v.snapshot.find((old) => old.tag === row.tag && old.attempt === row.attempt);
      const exp = v.experiment.find((e) => e.tag === row.tag);
      const base = exp?.base ?? v.snapshot.find((s) => s.tag === row.priorTag)?.id;
      row.parent = existing?.parent ?? previous?.id ?? base ?? null;
      row.checkpoint =
        existing?.checkpoint ??
        (row.reused
          ? (base ??
            v.snapshot.find(
              (s) => s.tag === row.reused.sourceTag && s.attempt === row.reused.sourceAttempt,
            )?.id)
          : null);
      if (!existing) events.push(event('snapshot', checked('snapshot', row), row.id));
      if (row.runId === current && (!active || row.attempt > active.attempt)) active = row;
      if (row.accepted && !reference) {
        validate(this.session, row);
        reference = accepted = row.id;
        events.push(
          pointer('reference', reference),
          pointer('accepted', accepted),
          pointer('baselineRevision', 1),
          event('decision', {kind: 'first-independent-pass', candidate: reference}),
        );
      }
      if (exp && lifecycle(row) !== 'pending') {
        if (terminal(row) && v.reservation.some((r) => r.id === exp.id && !r.closed))
          events.push(event('reservation', {closed: true}, exp.id));
        const old = v.conclusion.find((c) => c.experiment === exp.id);
        const h = find(v.hypothesis, exp.hypothesis);
        const before = find(v.snapshot, exp.base);
        const control = enriched(h.control ? find(v.snapshot, h.control) : before, rows);
        let applied = false,
          formal = null;
        try {
          validate(this.session, row);
          validate(this.session, before);
          if (control !== before) validate(this.session, control);
          if (control.accepted && row.accepted) formal = compare(this.session, control, row);
          applied =
            hash(row.changes ?? {}) === hash(h.changes) &&
            matchesExperiment(
              confirmedFlow(this.session.taskDir, task),
              before.config,
              row.config,
              h.changes,
            ) &&
            (!exp.checkpoint ||
              (row.reused?.sourceTag === before.tag &&
                row.reused?.sourceAttempt === before.attempt &&
                row.checkpointDigest ===
                  before.evidence.find(
                    (e) => e.path === 'checkpoints/' + exp.checkpoint.checkpoint_stage + '.json',
                  )?.sha)) &&
            (!h.control || formal?.basis === 'matched');
        } catch {
          applied = false;
        }
        const result = evaluateVersion(exp, h, control, row, applied, old, formal);
        if (result.id !== old?.id) {
          events.push(
            event('conclusion', result, result.id),
            event('evaluationHead', {version: result.id}, exp.id),
            event(
              'experiment',
              {...exp, status: row.status, phase: result.phase, result: row.id},
              exp.id,
            ),
          );
        }
      }
    }
    // A supervisor can stop before the engine writes its first task receipt.
    // Release only a matching run with a terminal acknowledgement, never a lost connection.
    for (const exp of v.experiment.filter((e) => e.status === 'running')) {
      if (!exp.runId || rows.some((r) => r.tag === exp.tag)) continue;
      const paths = runPaths(this.session, exp.runId);
      const run = readJson(paths.runFile);
      const state = readJson(paths.stateFile);
      if (
        run?.sessionId !== this.session.sessionId ||
        run.tag !== exp.tag ||
        run.runId !== exp.runId ||
        run.begin?.optimization_experiment?.request_id !== exp.id ||
        !['cancelled', 'failed'].includes(state?.status)
      )
        continue;
      if (run.begin.flowProfile?.runtime === 'ssh') {
        const root = engineRunDir(this.session.workspace, exp.tag);
        if (readJson(path.join(root, 'ssh-status.json'))?.state !== 'cancel_confirmed') continue;
      }
      events.push(
        event('reservation', {closed: true}, exp.id),
        event(
          'experiment',
          {
            ...exp,
            status: state.status,
            phase: state.status === 'failed' ? 'execution-failed' : 'cancelled',
          },
          exp.id,
        ),
      );
    }
    for (const cmd of v.outbox.filter((c) => c.status === 'pending')) {
      const op = readOperations(this.session, {operation_id: cmd.operationId});
      const row = rows.find((r) => r.tag === cmd.tag);
      if (row || op?.executionStatus === 'failed') {
        events.push(
          event(
            'outbox',
            {...cmd, status: row ? 'linked' : 'failed', runId: row?.runId, links: op?.actions},
            cmd.id,
          ),
          ...(!row || terminal(row) ? [event('reservation', {closed: true}, cmd.id)] : []),
          ...(!row ? [event('experiment', {...cmd, status: 'dispatch-failed'}, cmd.id)] : []),
        );
      }
    }
    const delivered = enriched(find(v.snapshot, accepted) ?? find(rows, accepted), rows);
    if (delivered && p.delivery !== delivered.id) events.push(pointer('delivery', delivered.id));
    if (active && p.active !== active.id) {
      events.push(pointer('active', active.id), pointer('revision', (p.revision ?? 0) + 1));
    }
    if (feedback || (active && active.id !== p.active)) {
      const before = find(v.snapshot, p.active);
      events.push(
        feedbackEvent(
          this.scope,
          feedback ?? {tool: 'receipt', transport: 'async', execution: 'received'},
          before,
          active,
        ),
      );
    }
    this.task();
    if (events.length)
      await this.db.commit(events, {
        evaluations: events
          .filter((e) => e.kind === 'evaluationHead')
          .map((e) => [e.key, v.evaluationHead.find((h) => h.id === e.key)?.version ?? null]),
        revision: p.revision ?? null,
        baselineRevision: p.baselineRevision ?? null,
      });
    const view = await this.db.view();
    const budget = this.budget();
    if (accepted) {
      try {
        deliveryReceipt(this.session, view);
      } catch {
        accepted = null;
      }
    }
    const rounds = roundState(view.conclusion, view.experiment);
    const inFlight = pendingWork(view);
    const optimize = !!task.definition.optimization;
    const stop = termination({
      accepted: !!accepted,
      optimize,
      exhausted: !inFlight && !budget.attempts.remaining && active && terminal(active),
      cancelled: active?.status === 'cancelled',
      blocked: view.pointers.accepted && !accepted ? 'EXECUTION_FAILED' : null,
      complete:
        !!view.pointers.completed &&
        view.pointers.completed === view.pointers.revision &&
        !inFlight,
      noProgress: inFlight ? 0 : rounds.stagnant,
    });
    if (
      (view.stop[0]?.reason ?? null) !== stop ||
      (stop && view.stop[0]?.delivery !== (accepted ?? null))
    )
      await this.db.commit([event('stop', {reason: stop, delivery: accepted ?? null, rounds})], {
        revision: view.pointers.revision ?? null,
        baselineRevision: view.pointers.baselineRevision ?? null,
      });
    return this.project();
  }
  async execute(name, q, exec, dispatch, analysis = false) {
    if (analysis && !analysisTools.has(name)) throw Error('ANALYST_READ_ONLY');
    const v = analysis ? await this.readView() : await this.sync(),
      p = v.pointers,
      task = this.task(),
      s = find(v.snapshot, q.snapshot ?? p.active);
    if (name === 'design_summary') {
      const {scope, pointers, deliveryValid, sequence, totals, stop, frontier} = publicView(v);
      const header = {
        scope,
        pointers,
        deliveryValid,
        delivery: v.delivery,
        sequence,
        totals,
        frontier,
        stop,
      };
      if (q.section) {
        if (
          ![
            'hypothesis',
            'experiment',
            'conclusion',
            'evaluationHistory',
            'decision',
            'feedback',
            'timeline',
            'reservation',
          ].includes(q.section)
        )
          throw Error('Invalid SDS section');
        return {...header, section: q.section, ...page(v[q.section], q)};
      }
      const {items, ...paging} = page(v.snapshot.map(summary), q, 16000);
      const budget = this.budget();
      const {runs, ...attempts} = budget.attempts;
      return {...header, budget: {attempts, cost: budget.cost}, snapshots: items, ...paging};
    }
    if (!s) throw Error('No snapshot. Complete eda_begin first.');
    const directory = validate(this.session, s);
    if (name === 'design_metrics') {
      const {items, ...paging} = page(
        s.evidence.map((e, i) => ({...e, ref: 'E' + (i + 1)})),
        {limit: 30, ...q},
      );
      return {...summary(s), evidence: items, ...paging};
    }
    if (name === 'graph_trace_origin' && q.base) {
      const source = find(v.snapshot, q.base);
      if (!source) throw Error('Unknown origin snapshot');
      validate(this.session, source);
      const graph = this.graph(s),
        object = graph.nodes.get(q.object);
      if (!object) throw Error('Unknown graph object');
      const base = graphFor(this.session, source);
      return {
        ...graph.query(name, q),
        base: q.base,
        alignment: mappings([object], base.nodes.values())[0],
      };
    }
    if (/^(graph_|layout_|analyze_)/.test(name)) return this.graph(s).query(name, q);
    if (name === 'experiment_compare') {
      const before = find(v.snapshot, q.base ?? p.reference);
      if (!before) throw Error('Select an existing base');
      validate(this.session, before);
      return {
        exploration: delta(before, s),
        delivery: s.accepted && before.accepted ? compare(this.session, before, s) : null,
      };
    }
    if (name === 'experiment_finish') {
      if (!task.definition.optimization || typeof q.reason !== 'string' || !q.reason.trim())
        throw Error('A confirmed optimization objective and finish reason are required');
      if (!v.deliveryValid || pendingWork(v) || !terminal(s))
        throw Error('A verified delivery and no pending physical work are required');
      await this.db.commit(
        [
          pointer('completed', p.revision),
          event('decision', {kind: 'finish', reason: String(q.reason ?? '').slice(0, 500)}),
        ],
        {active: p.active, revision: p.revision, sequence: v.sequence},
      );
      return (await this.sync()).stop[0];
    }
    if (name === 'baseline_promote' || name === 'baseline_rollback') {
      if (pendingWork(v)) throw Error('Pending physical work');
      if (q.revision !== p.baselineRevision) throw Error('Use current baseline revision');
      deliveryReceipt(this.session, {...v, pointers: {accepted: s.id}});
      if (name === 'baseline_rollback') {
        if (
          !v.decision.some(
            (d) =>
              d.candidate === s.id ||
              (d.candidate ===
                v.snapshot.find((r) => r.id === s.parent && r.acceptanceId === s.acceptanceId)
                  ?.id &&
                !!d.candidate),
          ) ||
          !s.accepted
        )
          throw Error('Rollback requires a previously accepted delivery');
        const check = compare(this.session, find(v.snapshot, p.reference), s);
        if (check.basis !== 'matched' || check.objectiveDecision.violations.length)
          throw Error('Invalid rollback evidence');
        const rollback = {kind: 'rollback', previous: p.accepted, candidate: s.id};
        await this.db.commit(
          [
            event('decision', rollback),
            pointer('accepted', s.id),
            pointer('delivery', s.id),
            pointer('baselineRevision', q.revision + 1),
          ],
          {baselineRevision: q.revision},
        );
        await this.sync();
        return rollback;
      }
      const experiment = v.experiment.find((e) => e.tag === s.tag);
      if (experiment) {
        const assessed = v.conclusion.find((c) => c.experiment === experiment.id);
        if (assessed?.snapshot !== s.id || assessed.phase !== 'evaluated' || !assessed.applied)
          throw Error('Experiment evidence incomplete');
        if (assessed.status !== 'SUPPORTED')
          throw Error('Experiment failed its expected gain or guardrails');
      }
      const decision = promotion(
        find(v.snapshot, p.reference),
        find(v.snapshot, p.accepted),
        s,
        (a, b) => compare(this.session, a, b),
      );
      await this.db.commit(
        [
          event('decision', decision),
          pointer('accepted', s.id),
          pointer('delivery', s.id),
          pointer('baselineRevision', p.baselineRevision + 1),
        ],
        {baselineRevision: q.revision},
      );
      await this.sync();
      return decision;
    }
    const profile = confirmedFlow(this.session.taskDir, task);
    if (name === 'hypothesis_propose') {
      // Resolve compact aliases only against an explicit, validated frozen snapshot.
      const evidence =
        q.snapshot === s.id && Array.isArray(q.evidence)
          ? q.evidence.map((ref) =>
              typeof ref === 'string' && /^E[1-9]\d{0,4}$/.test(ref)
                ? s.evidence[Number(ref.slice(1)) - 1]?.id
                : ref,
            )
          : q.evidence;
      const h = propose(
        {...q, evidence},
        {...s, objects: q.target && q.target !== 'design' ? [...this.graph(s).nodes.keys()] : []},
        task,
        this.scope.owner,
        profile,
      );
      if (q.control) {
        const control = find(v.snapshot, q.control);
        if (!control?.accepted) throw Error('Choose an independently accepted control');
        validate(this.session, control);
        h.control = control.id;
      }
      const key = hash(checked('hypothesis', h));
      await this.db.commit([event('hypothesis', h, key)], {active: p.active});
      return {
        id: key,
        ...h,
        checkpointChoices: checkpointChoices(s, h.changes, directory, profile),
      };
    }
    if (name !== 'experiment_fork') throw Error('Unknown design tool');
    const h = find(v.hypothesis, q.hypothesis);
    if (!h || h.snapshot !== s.id) throw Error('Select a hypothesis for this snapshot');
    if (h.control) validate(this.session, find(v.snapshot, h.control));
    if (!this.budget().attempts.remaining || v.stop[0]?.reason)
      throw Error('Experiment stopped or budget exhausted');
    if (
      q.checkpoint_stage !== undefined &&
      !checkpointChoices(s, h.changes, directory, profile).includes(q.checkpoint_stage)
    )
      throw Error('Choose a compatible checkpoint from the hypothesis snapshot');
    return dispatch({core: this, exec, s, h, p, checkpointStage: q.checkpoint_stage});
  }
}
export const analysisTools = new Set([
  'design_summary',
  'design_metrics',
  'graph_query',
  'graph_trace_path',
  'graph_trace_origin',
  'layout_region',
  'layout_heatmap',
  'layout_overlay',
  'analyze_critical_path',
  'analyze_congestion',
  'analyze_clock_tree',
  'experiment_compare',
]);

export function coreFor(ctx, store, session, analysis = false) {
  const scope = scopeOf(session);
  if (!scope) return null;
  const key = hash(scope);
  // Opening a DB may replay the journal. Only the lead initializes it.
  if (analysis && !store.cores.has(key)) throw Error('Lead must open design_summary first');
  if (!store.cores.has(key)) store.cores.set(key, new AgentCore(ctx, session, scope));
  return store.cores.get(key);
}
