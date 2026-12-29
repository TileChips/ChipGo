"""Choose another repair family only from adjacent failed attempt receipts."""

import re
from types import SimpleNamespace

from flow_contract import stages
from stage_failure import execution_failure
from tool_runtime import manifest_path, read


def _stage_class(failure):
    category = failure.get('category')
    if category in ('cancelled', 'interrupted'):
        return None
    code = (failure.get('diagnosis') or {}).get('code')
    log = ' '.join(str(failure.get(field) or '') for field in ('error', 'tail'))
    if category == 'power_grid_connectivity' or code in ('PSM-0043', 'PSM-0069') or re.search(r'\bPSM-00(?:43|69)\b', log):
        return 'power_grid_connectivity'
    if category in ('global_route_congestion', 'global_route_timeout'):
        return 'routing_congestion'
    if category and category not in ('tool_failure', 'unknown'):
        return category
    # Two unrelated nonzero tool exits must not be treated as a repeated fault.
    match = re.search(r'\bERROR\s+([A-Z]+-\d{4})\b', log)
    return match[1] if match else None


def _signoff_classes(verdict):
    if (not verdict or verdict.get('passed') is not False
            or verdict.get('result_status') not in (None, 'FAIL') or verdict.get('rtl2gds_complete') is False):
        return set()
    classes = set()
    physical = verdict.get('failed_physical') or []
    rules = (verdict.get('layout_verification') or {}).get('categories') or {}
    antenna = (verdict.get('antenna_check') or {}).get('status') == 'violations'
    if antenna or (verdict.get('antenna_sources') or {}).get('markers') or any(
        'ANTENNA' in rule.upper() and count for rule, count in rules.items()
    ):
        classes.add('antenna')
    elif 'route_or_klayout_drc' in physical:
        classes.add('layout_drc')
    if verdict.get('electrical_pass') is False or 'electrical' in physical:
        classes.add('electrical')
    if verdict.get('timing_pass') is False:
        classes.add('timing')
    if verdict.get('lvs_pass') is False:
        classes.add('lvs')
    return classes


_PIVOTS = {
    'power_grid_connectivity': 'Stop iterating on PDN_TCL. Locate the reported supply and macro pins, check rail access, orientation and macro spacing. Change unlocked MACRO_PLACEMENTS or the automatic channel size and recheck the grid at floorplan. Consider PLACE_DENSITY only for a placement bottleneck.',
    'routing_congestion': 'Switch from capacity-only retries to measured congestion hotspots, macro channels and legal placement density. Keep the I/O windows fixed.',
    'cts_hold_buffer_budget': 'Check propagated clocks and skew. Evaluate deferred hold repair with routed parasitics instead of raising the CTS buffer budget again.',
    'antenna': 'Switch from individual markers to isolation of the affected source class when supported. Check residual source placement against the routed antenna markers.',
    'electrical': 'Change repair stage. Inspect extracted loads and use targeted driver sizing or global-route repair margins instead of repeating placement margins.',
    'timing': 'Trace the critical arcs and clock skew before choosing a different optimization stage. Preserve the clock, SDC and verification limits.',
    'layout_drc': 'Classify the recurring geometry by layer and cell. Check macro access and local routing before another run.',
    'lvs': 'Inspect the native comparison, connectivity and source views before changing implementation settings.',
}


def _receipt(path):
    if path.is_symlink():
        raise ValueError('Linked repair evidence')
    return read(path)


def _previous_attempt(e):
    if e.attempt > 1:
        return e.job, e.attempt - 1
    # Re-admitting an edited Tcl file creates a fresh job even when no
    # checkpoint can be reused. Follow only its direct, session-owned parent.
    current = _receipt(e.job / 'manifest.json')
    harness = current.get('harness') or {}
    tag = harness.get('supersedes')
    if (not harness.get('recovery_reason') or harness.get('rerun_of') or harness.get('optimization')
            or not isinstance(tag, str) or not re.fullmatch(r'dsh-\d+-[0-9a-f]+', tag) or tag == e.job.name):
        return None
    job = e.job.parent / tag
    if job.is_symlink() or job.resolve() != e.job.resolve().parent / tag:
        return None
    session = _receipt(e.job / 'desktop-task.json').get('sessionId')
    if not session or session != _receipt(job / 'desktop-task.json').get('sessionId'):
        return None
    prior = _receipt(job / 'manifest.json')
    task, old = current.get('task') or {}, prior.get('task') or {}
    if any(not task.get(k) or task[k] != old.get(k) for k in ('id', 'version', 'requirementHash')):
        return None
    if (any(current.get(k) != prior.get(k) for k in ('verificationPolicy', 'flowSchema', 'flowProfile'))
            or (current.get('pins') or {}).get('platform') != (prior.get('pins') or {}).get('platform')):
        return None
    desktop = job / 'desktop-status.json'
    if desktop.is_file() and _receipt(desktop).get('state') != 'failed':
        return None
    # A review can overwrite status.last_event, but it does not replace
    # the failed stage or independent verification receipt for this attempt.
    status = _receipt(job / 'status.json')
    if status.get('passed') is True:
        return None
    ordinal = status['attempt']
    if type(ordinal) is int and ordinal > 0 and not (job / f'attempt-{ordinal + 1:02d}').exists():
        return job, ordinal
    return None


def strategy_change(e, failure, verdict):
    """Never skip over a success, an interrupted run or a different failure."""
    if (not getattr(e, 'physical_only', False) or not getattr(e, 'job', None)
            or getattr(e, 'attempt', 0) < 1 or not (failure or verdict)):
        return None
    try:
        adjacent = _previous_attempt(e)
        if not adjacent:
            return None
        job, ordinal = adjacent
        previous = job / f'attempt-{ordinal:02d}'
        proof = previous / 'verdict.json'
        if previous.is_symlink() or proof.is_symlink():
            return None
        if failure:
            if proof.is_file() or any((previous / f'{stage}-execution.json').is_symlink() for stage in stages(e)):
                return None
            last = execution_failure(SimpleNamespace(
                job=job, work=previous, physical_only=True, flow_schema=getattr(e, 'flow_schema', 1)))
            category = _stage_class(failure)
            if not category or not last or _stage_class(last) != category:
                return None
            prior_report, report = last['report'], failure['report']
        else:
            current = _signoff_classes(verdict)
            if not current or not proof.is_file():
                return None
            common = current & _signoff_classes(read(proof))
            category = next((key for key in _PIVOTS if key in common), None)
            if not category:
                return None
            prior_report, report = proof.relative_to(job).as_posix(), f'attempt-{e.attempt:02d}/verdict.json'
        if manifest_path(e.job, report).parent != e.job.resolve() / f'attempt-{e.attempt:02d}':
            return None
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RuntimeError):
        return None
    pivot = dict(category=category, attempts=[ordinal, e.attempt], evidence_refs=[report],
                 instruction=_PIVOTS.get(category, 'Review both receipts. Change the causal hypothesis and the repair family before retrying.'))
    if job == e.job:
        pivot['evidence_refs'].insert(0, prior_report)
    else:
        pivot['previous_run'] = dict(tag=job.name, attempt=ordinal, report=prior_report)
    return pivot
