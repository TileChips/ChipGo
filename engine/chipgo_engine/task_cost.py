"""Task-version cost receipts shared by the ORFS and project workers."""
import contextlib
import json
import os
from pathlib import Path
import time
import uuid
from file_lock import exclusive_lock


class CostExhausted(RuntimeError):
    pass


def configure(config):
    if config:
        os.environ['CHIPGO_TASK_COST'] = json.dumps(config)


@contextlib.contextmanager
def phase(value, action=None):
    previous = os.environ.get('CHIPGO_COST_PHASE')
    os.environ['CHIPGO_COST_PHASE'] = value
    started = time.time()*1000
    try:
        yield
    finally:
        if previous is None:
            os.environ.pop('CHIPGO_COST_PHASE', None)
        else:
            os.environ['CHIPGO_COST_PHASE'] = previous
        config = json.loads(os.environ.get('CHIPGO_TASK_COST', '{}'))
        if config and action:
            directory = Path(config['directory'])
            directory.mkdir(parents=True, exist_ok=True)
            _save(directory/('action-'+uuid.uuid4().hex+'.json'),
                  dict(kind='tool', phase=value, tool=action, startedAt=started, endedAt=time.time()*1000))


def available_wall():
    config = json.loads(os.environ.get('CHIPGO_TASK_COST', '{}'))
    limit = config.get('limits', {}).get('wallSeconds')
    if limit is None:
        return None
    reserve = 0 if os.environ.get('CHIPGO_COST_PHASE') == 'delivery' else config['reserve'].get('wallSeconds', 0)
    return limit - reserve - (time.time() - config['startedAt'] / 1000)


def check_wall():
    remaining = available_wall()
    if remaining is not None and remaining <= 0:
        raise CostExhausted('TASK_COST_BUDGET_EXHAUSTED: wallSeconds')


def _save(file, row):
    temporary = file.with_suffix('.tmp')
    temporary.write_text(json.dumps(row, allow_nan=False), encoding='utf-8')
    temporary.replace(file)


@contextlib.contextmanager
def command_budget(cores, timeout):
    """Reserve capacity atomically, then settle against command wall time."""
    config = json.loads(os.environ.get('CHIPGO_TASK_COST', '{}'))
    if not config:
        yield timeout, None
        return
    started = time.monotonic()
    remaining = available_wall()
    if remaining is not None and remaining <= 0:
        check_wall()
    if not cores:
        yield timeout, started + remaining if remaining is not None else None
        return
    directory = Path(config['directory'])
    directory.mkdir(parents=True, exist_ok=True)
    cost_phase = os.environ.get('CHIPGO_COST_PHASE', 'implementation')
    limit = config['limits'].get('edaCoreHours')
    file = directory / ('eda-' + uuid.uuid4().hex + '.json')
    with exclusive_lock(directory / 'eda.lock'):
        if limit is not None:
            used = sum(json.loads(p.read_text(encoding='utf-8'))['edaCoreHours'] for p in directory.glob('eda-*.json'))
            reserve = 0 if cost_phase == 'delivery' else config['reserve'].get('edaCoreHours', 0)
            seconds = (limit - reserve - used) * 3600 / cores
            remaining = seconds if remaining is None else min(remaining, seconds)
        if remaining is not None and remaining <= 0:
            raise CostExhausted('TASK_COST_BUDGET_EXHAUSTED: edaCoreHours')
        # A hard stop bounds the reservation even for renewable EDA commands.
        hard_stop = started + remaining if remaining is not None and (timeout is None or remaining < timeout) else None
        reserved = remaining if timeout is None else timeout if remaining is None else min(timeout,remaining)
        row = dict(kind='eda', phase=cost_phase, startedAt=time.time()*1000,
                   reservedSeconds=reserved, edaCoreHours=cores*(reserved or 0)/3600)
        _save(file,row)
    try:
        yield timeout, hard_stop
    finally:
        seconds = time.monotonic()-started
        # Charge elapsed capacity, including clean shutdown when it took longer
        # than the execution deadline.
        row.update(endedAt=time.time()*1000, edaCoreHours=cores*seconds/3600)
        _save(file,row)


def effective_budget(cores, timeout):
    config = json.loads(os.environ.get('CHIPGO_TASK_COST', '{}'))
    limits = config.get('limits', {})
    reserve = {} if os.environ.get('CHIPGO_COST_PHASE') == 'delivery' else config.get('reserve', {})
    wall = available_wall()
    caps = {'stage_timeout': timeout}
    remaining_hours = None
    if wall is not None:
        caps['project_wall'] = wall
    if limits.get('edaCoreHours') is not None and cores:
        used = sum(
            json.loads(p.read_text())['edaCoreHours'] for p in Path(config['directory']).glob('eda-*.json')
        )
        remaining_hours = max(0, limits['edaCoreHours'] - used - reserve.get('edaCoreHours', 0))
        caps['core_hours'] = remaining_hours * 3600 / cores
    limiting = min(caps, key=caps.get)
    return dict(
        stageSeconds=timeout,
        remainingWallSeconds=wall,
        remainingCoreHours=remaining_hours,
        projectDeadlineMs=config['startedAt'] + limits['wallSeconds'] * 1000 if wall is not None else None,
        effectiveSeconds=max(0, caps[limiting]),
        limitingConstraint=limiting,
    )


def reserve_remote(job_id, cores, timeout, minimum=0, receipt=None):
    """Reserve once under the durable remote job identity, across Host restarts."""
    config=json.loads(os.environ.get('CHIPGO_TASK_COST','{}'))
    if not config:
        if timeout < minimum:raise CostExhausted('stage_timeout below adapter minimum')
        return timeout
    directory=Path(config['directory'])
    directory.mkdir(parents=True,exist_ok=True)
    file=directory/('eda-'+job_id+'.json')
    with exclusive_lock(directory/'eda.lock'):
        if file.exists():
            row = json.loads(file.read_text())
            if receipt is not None:
                receipt.update(row.get('budget', {}))
            return row['reservedSeconds']
        phase_name=os.environ.get('CHIPGO_COST_PHASE','implementation')
        budget = effective_budget(cores, timeout)
        if receipt is not None:
            receipt.update(budget)
        seconds = budget['effectiveSeconds']
        if seconds <= 0 or seconds < minimum:
            raise CostExhausted('Available stage budget below minimum: ' + str(seconds))
        _save(file,dict(kind='eda',phase=phase_name,startedAt=time.time()*1000,cores=cores,
                        budget=budget,reservedSeconds=seconds,edaCoreHours=seconds*cores/3600))
        return seconds


def settle_remote(job_id,seconds):
    config=json.loads(os.environ.get('CHIPGO_TASK_COST','{}'))
    if not config:return
    directory=Path(config['directory'])
    file=directory/('eda-'+job_id+'.json')
    with exclusive_lock(directory/'eda.lock'):
        row=json.loads(file.read_text())
        if 'endedAt' not in row:
            row.update(endedAt=time.time()*1000,edaCoreHours=seconds*row['cores']/3600)
            _save(file,row)


def allocated_cores(argv):
    if list(argv[:2]) == ['docker','run']:
        return float(argv[argv.index('--cpus')+1]) if '--cpus' in argv else 0
    return 0
