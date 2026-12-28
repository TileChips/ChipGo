"""Persist diagnostic results separately from independently accepted experiments."""
from hashlib import sha256
import json

import checkpoints
from common import IMAGE, TECHNOLOGY, manifest_path, read, save, sha
from orfs_flow import effective_parameters, number, output_path, verified_inputs
from repair_policy import NUMERIC
from routing_progress import compare_congestion

REPORTS = {'floorplan': '2_4_floorplan_pdn', 'placement': '3_5_place_dp', 'cts': '4_1_cts',
           'route': '5_2_route', 'extracted_sta': '6_report'}
FIELDS = {'setup_ns': 'timing__setup__ws', 'hold_ns': 'timing__hold__ws',
          'area_um2': 'design__instance__area__stdcell', 'drc': 'route__drc_errors',
          'wirelength_um': 'route__wirelength', 'overflow': 'route__overflow'}


def fingerprint(record):
    return sha256(json.dumps(record, sort_keys=True, allow_nan=False).encode()).hexdigest()


def _measure(work, config, stage):
    report = output_path(work, config, 'logs')/(REPORTS[stage]+'.json')
    if not report.is_file():
        return {}
    if report.resolve() != report or report.stat().st_size > 16*1024*1024:
        raise ValueError('Invalid exploration report')
    contents = report.read_bytes()
    raw = json.loads(contents)
    if not isinstance(raw, dict):
        raise ValueError('Expected an ORFS metrics object')
    metrics = {}
    for field, suffix in FIELDS.items():
        matches = [(k, number(v)) for k, v in raw.items() if k.endswith('__'+suffix)]
        if len(matches) == 1 and matches[0][1] is not None:
            metrics[field] = dict(key=matches[0][0], value=matches[0][1])
    return dict(metrics=metrics, corner=TECHNOLOGY['corner'], report=report.relative_to(work).as_posix(),
                sha256=sha256(contents).hexdigest())


def summarize(work, config, stage, probe, result):
    step = {key: result[key] for key in ('returncode', 'seconds', 'failure_category', 'dominated_by',
                                        'comparison', 'status', 'final_congestion') if key in result}
    if probe:
        stage = 'global_route'
        for sample in result.get('reports', []):
            report = manifest_path(work, sample['path'])
            if report != work/sample['path'] or sha(report) != sample['sha256']:
                raise ValueError('Global routing evidence changed')
        step['reports'] = result.get('reports', [])[-5:]
        for key in ('probe_deadline_seconds', 'probe_iterations'):
            if key in result:
                step[key] = result[key]
        if step['returncode'] == 0 and result.get('status') != 'initial_route_complete':
            step.update(returncode=1, failure_category='missing_global_route_evidence')
    elif result['returncode'] == 0:
        step.update(_measure(work, config, stage))
    return dict(step, stage=stage, execution_sha256=fingerprint(result))


def comparisons(receipt):
    """Use the single-probe matching rules within the same reviewed batch."""
    probes = []
    pairs = []
    for row in receipt['candidates']:
        step = row['history'][-1] if row['history'] else {}
        if step.get('stage') != 'global_route' or not step.get('probe_iterations') or not step.get('probe_deadline_seconds'):
            continue
        current = dict(step, checkpoint_sha256=receipt['checkpoint_sha256'], image=receipt['image'])
        for peer, previous in probes:
            sample = compare_congestion(previous, current)
            pairs.append(dict(baseline=peer, candidate=row['id'], measurements=sample,
                              status='comparable' if sample else 'insufficient_evidence'))
        probes.append((row['id'], current))
    return pairs


def publish(root, receipt):
    # Publish receipt.json last. A partial write must never become a cache hit.
    if receipt['plan']['through'] == 'global_route':
        receipt['comparisons'] = comparisons(receipt)
    save(root/'integrity.json', {'receipt_sha256': fingerprint(receipt)})
    save(root/'receipt.json', receipt)


def _check(condition):
    if not condition:
        raise ValueError('Exploration evidence changed')


def _load(engine, root, expected):
    def record(path):
        _check(path.resolve() == path)
        return read(path)

    fixture = record(root/'fixture.json')
    file = root/'receipt.json'
    receipt = record(file)
    _check(fingerprint(fixture) == root.name and fixture['config'] == engine.config
           and fixture['image'] == IMAGE and fixture['checkpoint']['baseline_attempt'] == engine.attempt)
    _check(fingerprint(receipt) == record(root/'integrity.json')['receipt_sha256'])
    _check(receipt['receipt'] == file.relative_to(engine.job).as_posix()
           and all(receipt[k] == fixture[k] for k in ('checkpoint', 'checkpoint_sha256', 'plan', 'image', 'timeout_seconds')))
    if expected is None:
        # A direct replay has already validated the source during admission.
        digest = checkpoints.restore(engine, engine.work, fixture['checkpoint'], engine.config, copy=False)
        _check(digest == fixture['checkpoint_sha256'])
    else:
        _check(fixture == expected)
    plan = fixture['plan']
    inputs = read(engine.work/'input-lock.json')
    for i, (row, changes) in enumerate(zip(receipt['candidates'], plan['candidates'], strict=True)):
        work = root/f'candidate-{i+1}'
        _check(row['id'] == work.name and row['index'] == i and row['changes'] == changes)
        config = record(work/'input/config.json')
        _check(config == {**fixture['config'], **changes})
        _check(record(work/'input-lock.json') == {**inputs, 'config.json': sha(work/'input/config.json')})
        verified_inputs(work)
        for step in row['history']:
            if 'execution_sha256' not in step:
                _check(step['returncode'] != 0 and step['failure_category'] in
                       ('cancelled', 'diagnostic_error', 'task_cost_budget_exhausted'))
                continue
            probe = step['stage'] == 'global_route'
            stage = 'route' if probe else step['stage']
            _check(stage in REPORTS)
            execution = record(work/(stage+'-execution.json'))
            _check(step == summarize(work, config, stage, probe, execution))
    _check(receipt.get('comparisons', []) == comparisons(receipt))
    return receipt


def load(engine, root, expected=None):
    try:
        return _load(engine, root, expected)
    except (OSError, ValueError, KeyError, IndexError, AttributeError, TypeError) as error:
        raise ValueError('Stale or invalid exploration receipt: '+root.name) from error


def history(engine, changes):
    results, invalid, matches = [], [], []
    target = None
    if isinstance(changes, dict) and changes.keys() <= NUMERIC.keys() and all(
            number(v) is not None for v in changes.values()):
        target = effective_parameters({**engine.config, **changes})
    for file in sorted(engine.work.glob('explorations/*/receipt.json')):
        try:
            receipt = load(engine, file.parent)
        except ValueError:
            invalid.append(dict(receipt=file.relative_to(engine.job).as_posix(), status='invalid'))
            continue
        results.append(receipt)
        for row in receipt['candidates']:
            if target == effective_parameters({**engine.config, **row['changes']}):
                matches.append(dict(receipt=receipt['receipt'], candidate=row['id'], status=row['status'],
                                    checkpoint_sha256=receipt['checkpoint_sha256'],
                                    through=receipt['plan']['through'],
                                    stages=[step['stage'] for step in row['history'] if step['returncode'] == 0]))
    return dict(results=results, invalid=invalid, matching_candidates=matches)
