"""One reviewed batch of local ORFS diagnostics. Never publishes a formal attempt."""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import time
from uuid import uuid4

import checkpoints
import model_supervision
from common import IMAGE, copy_verified, manifest_path, read, save, sha
from flow_contract import STAGES, stages
from file_lock import exclusive_lock
from orfs_flow import GRT_REPAIR_MARGINS, config_text, effective_parameters, run_stage
from repair_policy import NUMERIC, canonical_parameters, change_plan, validate_changes
from resources import resource_policy
from optimization import exploration_records as records
from optimization.pruning import RoutePatrol, prune
from task_cost import CostExhausted, check_wall, effective_budget

START = ('synthesis', 'floorplan', 'placement', 'cts')
REPORTS = records.REPORTS
MAX_CANDIDATES = 3
MAX_STAGE_SECONDS = 600
MIN_MEMORY_MIB = 1536


def supported(e):
    return (getattr(e, 'physical_only', False) and stages(e) == STAGES and
            not getattr(e, 'adapter', None) and (getattr(e, 'flow_profile', None) or {}).get('runtime') != 'ssh')


def options(e, supervised, changes=None):
    if not supervised or not supported(e):
        return None
    return dict(checkpoints=[dict(baseline_attempt=e.attempt, checkpoint_stage=s)
                             for s in START if (e.work/'checkpoints'/f'{s}.json').is_file()],
                through=[*REPORTS, 'global_route'], max_candidates=MAX_CANDIDATES,
                remaining=remaining_slots(e.work),
                **records.history(e, changes))


def used_slots(work):
    used = 0
    for root in work.glob('explorations/*'):
        if not root.is_dir():
            continue
        try:
            fixture = read(root/'fixture.json')
            if records.fingerprint(fixture) != root.name:
                return MAX_CANDIDATES
            used += len(fixture['plan']['candidates'])
        except (OSError, ValueError, TypeError, KeyError):
            return MAX_CANDIDATES
    return used


def remaining_slots(work):
    singles = len(list(work.glob('route-probes/*/fixture.json')))
    return max(0, MAX_CANDIDATES - singles - used_slots(work))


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
    locks = canonical_parameters(locks)
    configs, parameters = [], []
    for changes in candidates:
        if not isinstance(changes, dict) or len(changes) > 3 or not changes.keys() <= NUMERIC.keys():
            raise ValueError('Use up to three numeric implementation parameters per candidate')
        config = {**e.config, **changes}
        validate_changes(changes, config, base=e.config)
        if any(k in locks and locks[k] != v for k, v in canonical_parameters(changes).items()):
            raise ValueError('Exploration cannot change a locked parameter')
        if any(change_plan({k: v})['earliest_stage'] not in steps for k, v in changes.items()
               if e.config.get(k) != v):
            raise ValueError('Parameter first use must fall inside the selected stages')
        if plan['through'] == 'global_route' and any(
                k in GRT_REPAIR_MARGINS and e.config.get(k) != v for k, v in changes.items()):
            raise ValueError('Post-route repair parameters require a full route stage')
        effective = effective_parameters(config)
        if effective in parameters:
            raise ValueError('Duplicate effective configuration')
        config_text(config, e.work/'input')
        configs.append(config)
        parameters.append(effective)
    digests = {checkpoints.restore(e, e.work, selection, cfg, copy=False) for cfg in configs}
    if len(digests) != 1:
        raise ValueError('Checkpoint changed while admitting candidates')
    return steps, width, configs, digests.pop()


def _advance(work, config, stage, receipt, patrol, seconds):
    cancel = os.environ.get('EDA_CANCEL_FILE')
    if cancel and Path(cancel).exists():
        return dict(stage=stage, returncode=125, failure_category='cancelled')
    if seconds <= 0:
        raise CostExhausted('TASK_COST_BUDGET_EXHAUSTED: edaCoreHours')
    check_wall()
    short = receipt['plan']['through'] == 'global_route'
    probe = short and stage == 'route'
    try:
        result = run_stage(work, config, stage, seconds, policy=receipt['per_candidate'],
                           probe_flow=short, probe_progress=work/'probe-progress.json' if probe else None,
                           patrol=patrol.observe if patrol else None)
    except Exception:
        if patrol:
            patrol.exclude(work.name)
        raise
    if patrol:
        if result['returncode']:
            patrol.exclude(work.name)
        else:
            patrol.observe(work/'route.log', finished=True)
    if seconds < receipt['timeout_seconds'] and result.get('failure_category') == 'timeout':
        result.update(failure_category='task_cost_budget_exhausted', reason='Candidate core-hour share exhausted')
    save(work/(stage+'-execution.json'), result)
    return records.summarize(work, config, stage, probe, result)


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
            # Share remaining core-hours before workers race to reserve their command.
            # Each command still checks the live ledger and settles actual consumption.
            seconds = receipt['timeout_seconds']
            cores = receipt['per_candidate']['cpus'] * len(active)
            hours = effective_budget(cores, seconds)['remainingCoreHours']
            if hours is not None:
                seconds = min(seconds, hours * 3600 / cores)
            jobs = [(r, pool.submit(_advance, root/r['id'], configs[r['index']], stage, receipt, patrol, seconds))
                    for r in active]
            for row, future in jobs:
                try:
                    step = future.result()
                except CostExhausted as error:
                    step = dict(stage=stage, returncode=125, failure_category='task_cost_budget_exhausted', error=str(error))
                except (OSError, ValueError, RuntimeError, TypeError, KeyError) as error:
                    step = dict(stage=stage, returncode=1, failure_category='diagnostic_error', error=str(error)[:400])
                row['history'].append(step)
                if step.get('failure_category') == 'exploration_pruned':
                    row.update(status='pruned', dominated_by=step['dominated_by'], evidence_stages=['route'])
                elif step['returncode'] != 0:
                    row['status'] = 'cancelled' if step.get('failure_category') == 'cancelled' else 'failed'
                elif i == len(steps)-1:
                    row['status'] = 'completed'
            # Both consecutive samples must reflect the tested changes.
            pending = set(steps[i:])
            if plan.get('prune') and not any(
                    change_plan({k: v})['earliest_stage'] in pending
                    for r in active for k, v in r['changes'].items() if e.config.get(k) != v):
                prune(rows)
            receipt.pop('active_stage')
            save(e.work/'exploration-progress.json', receipt)


def _prepare(e, root, fixture, rows, configs):
    save(root/'fixture.json', fixture)
    selection = fixture['checkpoint']
    digest = fixture['checkpoint_sha256']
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


def _admit(e, args, root, fixture, rows, configs, stage_count):
    # Staging is outside the slot ledger until every input and checkpoint is ready.
    with TemporaryDirectory(dir=e.work, prefix='.preparing-') as temp:
        prepared = Path(temp)/'batch'
        _prepare(e, prepared, fixture, rows, configs)
        root.parent.mkdir(exist_ok=True)
        previous = None
        if root.exists():
            # Only a newly reviewed plan can replace interrupted work.
            previous = e.work/'interrupted-explorations'/(root.name+'-'+uuid4().hex)
            previous.parent.mkdir(exist_ok=True)
            root.rename(previous)
        try:
            prepared.rename(root)
            model_supervision.authorize(e, 'route_probe', args, units=len(configs)*stage_count)
        except Exception:
            if not prepared.exists():
                root.rename(prepared)
            if previous:
                previous.rename(root)
            raise


def run(e, args):
    # Only one batch may publish or recover an interrupted directory at a time.
    with exclusive_lock(e.work/'exploration.lock'):
        return _run(e, args)


def _run(e, args):
    steps, requested, configs, digest = _validate(e, args)
    selection, plan = args['checkpoint'], args['exploration']
    deadline = min(MAX_STAGE_SECONDS, e.timeout)
    fixture = dict(checkpoint=selection, checkpoint_sha256=digest, plan=plan, image=IMAGE,
                   config=e.config, timeout_seconds=deadline)
    key = records.fingerprint(fixture)
    root = manifest_path(e.work, 'explorations/'+key)
    if root != e.work/'explorations'/key:
        raise ValueError('Invalid exploration directory')
    file = root/'receipt.json'
    if file.is_file():
        return {**records.load(e, root, fixture), 'reused': True}
    if root.exists() and read(root/'fixture.json') != fixture:
        raise ValueError('Invalid interrupted exploration fixture')
    if not root.exists() and len(configs) > remaining_slots(e.work):
        raise ValueError('Per-attempt diagnostic budget exhausted')

    model_supervision.require_review(e, 'route_probe', args)
    capacity = resource_policy()
    width = min(requested, capacity['cpus'], max(1, capacity['memoryMiB']//MIN_MEMORY_MIB))
    policy = {k: capacity.get(k, 0)//width for k in ('cpus', 'memoryMiB', 'swapMiB')}
    rows = [dict(id=f'candidate-{i+1}', index=i, changes=c, status='running', history=[])
            for i, c in enumerate(plan['candidates'])]
    receipt = dict(scope='orfs-exploration', plan=plan, checkpoint=selection, checkpoint_sha256=digest,
                   image=IMAGE, status='preparing', parallelism=width, per_candidate=policy,
                   timeout_seconds=deadline, candidates=rows, receipt=file.relative_to(e.job).as_posix())
    progress = e.work/'exploration-progress.json'
    start = time.monotonic()
    save(progress, receipt)
    try:
        if getattr(e, '_orfs_worker', None):
            e.release_worker()
        _admit(e, args, root, fixture, rows, configs, len(steps))
        receipt['status'] = 'running'
        _schedule(e, root, configs, steps, receipt)
        success = sum(r['status'] == 'completed' for r in rows)
        status = 'completed' if success == len(rows) else 'partial' if success else 'failed'
        if all(r['status'] == 'cancelled' for r in rows):
            status = 'cancelled'
        receipt.update(status=status, returncode=0 if success else 1, seconds=round(time.monotonic()-start, 3))
        records.publish(root, receipt)
    except Exception:
        receipt['status'] = 'preparation_failed' if receipt['status'] == 'preparing' else 'interrupted'
        save(progress, receipt)
        raise
    save(progress, receipt)
    e.event('exploration', {k: receipt[k] for k in ('status', 'receipt', 'seconds')})
    return receipt
