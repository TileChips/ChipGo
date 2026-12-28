"""One reviewed batch of local ORFS diagnostics. Never publishes a formal attempt."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import os
from pathlib import Path
from threading import Lock
import time

import checkpoints
import model_supervision
from common import IMAGE, TECHNOLOGY, copy_verified, manifest_path, read, save, sha
from flow_contract import STAGES, stages
from orfs_flow import config_text, number, output_path, run_stage
from repair_policy import NUMERIC, change_plan, validate_changes
from resources import resource_policy
from routing_progress import iterations
from task_cost import check_wall

START = ('synthesis', 'floorplan', 'placement', 'cts')
REPORTS = {'floorplan': '2_4_floorplan_pdn', 'placement': '3_5_place_dp', 'cts': '4_1_cts',
           'route': '5_2_route', 'extracted_sta': '6_report'}
FIELDS = {'setup_ns': 'timing__setup__ws', 'hold_ns': 'timing__hold__ws',
          'area_um2': 'design__instance__area__stdcell', 'drc': 'route__drc_errors',
          'wirelength_um': 'route__wirelength', 'overflow': 'route__overflow'}
MAX_CANDIDATES = 3


def supported(e):
    return (getattr(e, 'physical_only', False) and stages(e) == STAGES and
            not getattr(e, 'adapter', None) and (getattr(e, 'flow_profile', None) or {}).get('runtime') != 'ssh')


def options(e, supervised):
    if not supervised or not supported(e):
        return None
    return dict(checkpoints=[dict(baseline_attempt=e.attempt, checkpoint_stage=s)
                             for s in START if (e.work/'checkpoints'/f'{s}.json').is_file()],
                through=[*REPORTS, 'global_route'], max_candidates=MAX_CANDIDATES,
                remaining=max(0, MAX_CANDIDATES-len(list(e.work.glob('route-probes/*/fixture.json')))
                              - used_slots(e.work)),
                results=[read(f) for f in sorted(e.work.glob('explorations/*/receipt.json'))])


def used_slots(work):
    return sum(len(read(f)['plan']['candidates']) for f in work.glob('explorations/*/fixture.json'))


def _validate(e, args):
    if not supported(e):
        raise ValueError('Exploration requires local built-in ORFS with separate CTS')
    selection, plan = args.get('checkpoint'), args['exploration']
    if (not isinstance(selection, dict) or set(selection) != {'baseline_attempt', 'checkpoint_stage'}
            or type(selection['baseline_attempt']) is not int or selection['baseline_attempt'] != e.attempt
            or selection['checkpoint_stage'] not in START):
        raise ValueError('Use a sealed checkpoint from this attempt')
    if (not isinstance(plan, dict) or set(plan)-{'through', 'candidates', 'parallelism', 'prune'}
            or not isinstance(plan.get('through'), str) or plan['through'] not in (*REPORTS, 'global_route')
            or type(plan.get('prune', False)) is not bool
            or args.get('routing_layer_adjustment') is not None or args.get('parameters') is not None):
        raise ValueError('Expected exploration {through, candidates, parallelism?, prune?}')
    candidates = plan.get('candidates')
    if not isinstance(candidates, list) or not 1 <= len(candidates) <= MAX_CANDIDATES:
        raise ValueError('Provide one to three parameter maps')
    width = plan.get('parallelism', len(candidates))
    if type(width) is not int or not 1 <= width <= len(candidates):
        raise ValueError('Invalid candidate parallelism')
    end = 'route' if plan['through'] == 'global_route' else plan['through']
    steps = STAGES[STAGES.index(selection['checkpoint_stage'])+1:STAGES.index(end)+1]
    if not steps:
        raise ValueError('Stop stage must follow the checkpoint')
    lock = read(e.work/'input-lock.json')
    if sha(e.work/'input/task-requirements.json') != lock.get('task-requirements.json'):
        raise ValueError('Frozen task requirements changed')
    locks = read(e.work/'input/task-requirements.json').get('executionPolicy', {}).get('physical_locks', {})
    configs = []
    for changes in candidates:
        if not isinstance(changes, dict) or len(changes) > 3 or not changes.keys() <= NUMERIC.keys():
            raise ValueError('Use up to three numeric implementation parameters per candidate')
        config = {**e.config, **changes}
        validate_changes(changes, config, base=e.config)
        if any(k in locks and locks[k] != v for k, v in changes.items()):
            raise ValueError('Exploration cannot change a locked parameter')
        if any(change_plan({k: v})['earliest_stage'] not in steps for k, v in changes.items()
               if e.config.get(k) != v):
            raise ValueError('Parameter first use must fall inside the selected stages')
        if config in configs:
            raise ValueError('Duplicate effective configuration')
        config_text(config, e.work/'input')
        configs.append(config)
    digests = {checkpoints.restore(e, e.work, selection, cfg, copy=False) for cfg in configs}
    if len(digests) != 1:
        raise ValueError('Checkpoint changed while admitting candidates')
    return steps, width, configs, digests.pop()


def _measure(work, config, stage):
    report = output_path(work, config, 'logs')/(REPORTS[stage]+'.json')
    if not report.is_file():
        return {}
    if report.resolve() != report or report.stat().st_size > 16*1024*1024:
        raise ValueError('Invalid exploration report')
    raw = read(report)
    if not isinstance(raw, dict):
        raise ValueError('Expected an ORFS metrics object')
    metrics = {}
    for field, suffix in FIELDS.items():
        matches = [(k, number(v)) for k, v in raw.items() if k.endswith('__'+suffix)]
        if len(matches) == 1 and matches[0][1] is not None:
            metrics[field] = dict(key=matches[0][0], value=matches[0][1])
    return dict(metrics=metrics, corner=TECHNOLOGY['corner'], report=report.relative_to(work).as_posix(),
                sha256=sha(report))


def _worse(a, b):
    """A timing deficit and a physical disadvantage, with no observed tradeoff."""
    if a['stage'] != b['stage'] or not a.get('corner') or a['corner'] != b.get('corner'):
        return False
    left, right = a['metrics'], b['metrics']
    if 'setup_ns' not in left or left.keys() != right.keys():
        return False
    if any(left[k]['key'] != right[k]['key'] for k in left):
        return False
    delta = {k: (left[k]['value']-right[k]['value']) * (-1 if k.endswith('_ns') else 1)
             for k in left}
    return (all(v >= 0 for v in delta.values()) and delta['setup_ns'] > 0
            and any(delta.get(k, 0) > 0 for k in ('area_um2', 'overflow', 'drc', 'wirelength_um')))


def prune(rows):
    active = [row for row in rows if row['status'] == 'running' and len(row['history']) >= 2]
    for row in active:
        for peer in active:
            if peer is row or peer['status'] != 'running':
                continue
            if all(_worse(row['history'][i], peer['history'][i]) for i in (-2, -1)):
                row.update(status='pruned', dominated_by=peer['id'],
                           evidence_stages=[step['stage'] for step in row['history'][-2:]])
                break


class RoutePatrol:
    """Stop a stalled detailed router only against a live or successful peer."""

    def __init__(self, active, shared_cts):
        self.lock = Lock()
        self.shared_cts = shared_cts
        self.timing = {r['id']: r['history'][-1] if r['history'] else {} for r in active}
        self.windows = {}
        self.excluded = set()
        self.last = {}

    def compatible(self, candidate, peer):
        if self.shared_cts:
            return True
        a, b = self.timing[candidate], self.timing[peer]
        if a.get('stage') != 'cts' or b.get('stage') != 'cts' or not a.get('corner') or a['corner'] != b.get('corner'):
            return False
        for key in ('setup_ns', 'hold_ns'):
            x, y = a['metrics'].get(key), b['metrics'].get(key)
            if not x and not y and key == 'hold_ns':
                continue
            if not x or not y or x['key'] != y['key'] or x['value'] > y['value']:
                return False
        return True

    def exclude(self, name):
        with self.lock:
            self.excluded.add(name)

    def observe(self, log):
        name = log.parent.name
        now = time.monotonic()
        if now-self.last.get(name, -10) < 5:
            return
        self.last[name] = now
        try:
            with log.open('rb') as stream:
                # Only trust complete, ordered reports from the first detailed routing round.
                data = stream.read(8*1024*1024)
        except OSError:
            return
        if len(data) == 8*1024*1024:
            self.exclude(name)
            return
        rows = iterations(data[:data.rfind(b'\n')+1].decode(errors='replace'))
        if not rows:
            return
        indices = [r['iteration'] for r in rows]
        if any(b <= a for a, b in zip(indices, indices[1:])):
            self.exclude(name)
            return
        samples = {r['iteration']: r['violations'] for r in rows[-32:]}
        with self.lock:
            self.windows[name] = samples
            if name in self.excluded or len(samples) < 3:
                return
            last = indices[-3:]
            current = [samples[i] for i in last]
            if last[-1]-last[0] != 2 or current[0] > current[1] or current[1] > current[2]:
                return
            for peer, other in self.windows.items():
                if peer == name or peer in self.excluded or not self.compatible(name, peer):
                    continue
                if all(i in other and samples[i] > other[i] for i in last):
                    self.excluded.add(name)
                    return dict(failure_category='exploration_pruned', dominated_by=peer,
                                reason='Stalled detailed routing with more violations than peer',
                                comparison=dict(iterations=last, violations=current,
                                                peer_violations=[other[i] for i in last]))


def _advance(work, config, stage, receipt, patrol):
    cancel = os.environ.get('EDA_CANCEL_FILE')
    if cancel and Path(cancel).exists():
        return dict(stage=stage, returncode=125, failure_category='cancelled')
    check_wall()
    short = receipt['plan']['through'] == 'global_route'
    probe = short and stage == 'route'
    try:
        result = run_stage(work, config, stage, receipt['timeout_seconds'], policy=receipt['per_candidate'],
                           probe_flow=short, probe_progress=work/'probe-progress.json' if probe else None,
                           patrol=patrol.observe if patrol else None)
    except Exception:
        if patrol:
            patrol.exclude(work.name)
        raise
    if patrol and result['returncode']:
        patrol.exclude(work.name)
    save(work/(stage+'-execution.json'), result)
    step = {key: result[key] for key in ('returncode', 'seconds', 'failure_category', 'dominated_by',
                                        'comparison', 'status', 'final_congestion') if key in result}
    if probe:
        stage = 'global_route'
        step['reports'] = result.get('reports', [])[-5:]
        if step['returncode'] == 0 and result.get('status') != 'initial_route_complete':
            step.update(returncode=1, failure_category='missing_global_route_evidence')
    elif result['returncode'] == 0:
        step.update(_measure(work, config, stage))
    return dict(step, stage=stage)


def _schedule(e, root, configs, steps, receipt):
    plan = receipt['plan']
    rows = receipt['candidates']
    with ThreadPoolExecutor(max_workers=receipt['parallelism']) as pool:
        for i, stage in enumerate(steps):
            active = [row for row in rows if row['status'] == 'running']
            if not active:
                break
            receipt['active_stage'] = 'global_route' if stage == 'route' and plan['through'] == 'global_route' else stage
            save(e.work/'exploration-progress.json', receipt)
            e.activity('EDA · exploration · '+stage)
            watch = stage == 'route' and plan.get('prune') and plan['through'] != 'global_route'
            patrol = RoutePatrol(active, receipt['checkpoint']['checkpoint_stage'] == 'cts') if watch else None
            jobs = [(r, pool.submit(_advance, root/r['id'], configs[r['index']], stage, receipt, patrol))
                    for r in active]
            for row, future in jobs:
                try:
                    step = future.result()
                except (OSError, ValueError, RuntimeError, TypeError, KeyError) as error:
                    step = dict(stage=stage, returncode=1, failure_category='diagnostic_error', error=str(error)[:400])
                row['history'].append(step)
                if step.get('failure_category') == 'exploration_pruned':
                    row.update(status='pruned', dominated_by=step['dominated_by'], evidence_stages=['route'])
                elif step['returncode'] != 0:
                    row['status'] = 'cancelled' if step.get('failure_category') == 'cancelled' else 'failed'
                elif i == len(steps)-1:
                    row['status'] = 'completed'
            # A branch which has yet to apply a requested downstream change
            # has not tested its hypothesis, even if earlier metrics are worse.
            pending = set(steps[i+1:])
            if plan.get('prune') and not any(
                    change_plan({k: v})['earliest_stage'] in pending for r in active for k, v in r['changes'].items()):
                prune(rows)
            receipt.pop('active_stage')
            save(e.work/'exploration-progress.json', receipt)


def run(e, args):
    steps, requested, configs, digest = _validate(e, args)
    selection, plan = args['checkpoint'], args['exploration']
    deadline = min(600, e.timeout)
    fixture = dict(checkpoint=selection, checkpoint_sha256=digest, plan=plan, image=IMAGE,
                   config=e.config, timeout_seconds=deadline)
    key = sha256(json.dumps(fixture, sort_keys=True, allow_nan=False).encode()).hexdigest()
    root = manifest_path(e.work, 'explorations/'+key)
    file = root/'receipt.json'
    if file.is_file() and read(root/'fixture.json') == fixture:
        cached = read(file)
        if (cached.get('receipt') != file.relative_to(e.job).as_posix()
                or any(cached.get(k) != fixture[k] for k in ('checkpoint', 'checkpoint_sha256', 'plan', 'image', 'timeout_seconds'))):
            raise ValueError('Exploration receipt no longer matches the sealed plan')
        return {**cached, 'reused': True}
    if root.exists():
        raise ValueError('Incomplete exploration, inspect progress before retrying')
    if len(configs) > options(e, True)['remaining']:
        raise ValueError('Per-attempt diagnostic budget exhausted')
    capacity = resource_policy()
    width = min(requested, capacity['cpus'], max(1, capacity['memoryMiB']//1536))
    policy = {k: capacity.get(k, 0)//width for k in ('cpus', 'memoryMiB', 'swapMiB')}
    model_supervision.authorize(e, 'route_probe', args, units=len(configs)*len(steps))
    if getattr(e, '_orfs_worker', None):
        e.release_worker()
    root.mkdir(parents=True, exist_ok=False)
    save(root/'fixture.json', fixture)
    rows = [dict(id=f'candidate-{i+1}', index=i, changes=c, status='running', history=[])
            for i, c in enumerate(plan['candidates'])]
    receipt = dict(scope='orfs-exploration', plan=plan, checkpoint=selection, checkpoint_sha256=digest,
                   image=IMAGE, status='running', parallelism=width, per_candidate=policy,
                   timeout_seconds=deadline, candidates=rows, receipt=file.relative_to(e.job).as_posix())
    start = time.monotonic()
    lock = read(e.work/'input-lock.json')
    for row, cfg in zip(rows, configs):
        work = root/row['id']
        for name, expected in lock.items():
            copy_verified(manifest_path(e.work/'input', name), manifest_path(work/'input', name), expected)
        save(work/'input/config.json', cfg)
        save(work/'input-lock.json', {**lock, 'config.json': sha(work/'input/config.json')})
        reuse = checkpoints.restore(e, work, selection, cfg)
        if reuse['manifest_sha256'] != digest:
            raise ValueError('Exploration checkpoint changed')
    _schedule(e, root, configs, steps, receipt)
    success = sum(r['status'] == 'completed' for r in rows)
    status = 'completed' if success == len(rows) else 'partial' if success else 'failed'
    if all(r['status'] == 'cancelled' for r in rows):
        status = 'cancelled'
    receipt.update(status=status, returncode=0 if success else 1, seconds=round(time.monotonic()-start, 3))
    save(file, receipt)
    save(e.work/'exploration-progress.json', receipt)
    e.event('exploration', {k: receipt[k] for k in ('status', 'receipt', 'seconds')})
    return receipt
