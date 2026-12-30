"""Bounded, evidence-preserving failure summaries for tools and saved runs."""
from pathlib import Path


def classify_failure(problems):
    """Map raw verifier reasons to recovery actions understood by the host."""
    categories = set()
    for problem in problems or []:
        value = str(problem).lower()
        if any(token in value for token in ('benchmark_contract', 'test_count_mismatch', 'oracle_hash_mismatch', 'contract_changed')):
            categories.add('contract_inconsistency')
        elif value.startswith('unconstrained_paths:'):
            categories.add('constraint_coverage_failure')
        elif any(token in value for token in ('missing_', 'stale', 'expired', 'path')):
            categories.add('evidence_expired_or_path_error')
        elif any(token in value for token in ('returncode', 'tool', 'execution', 'functional_failed')):
            categories.add('tool_failure')
        else:
            categories.add('acceptance_failure')
    return sorted(categories)


def log_tail(path, limit=3000):
    try:
        with Path(path).open('rb') as stream:
            stream.seek(0, 2)
            stream.seek(max(0, stream.tell() - limit))
            return stream.read(limit).decode('utf-8', errors='replace')
    except OSError:
        return ''


def compact_verdict(result):
    value = {k: v for k, v in result.items() if k not in ('rtl', 'gate', 'artifacts', 'step_evidence', 'benchmark_spec')}
    failures = []
    for category, key in (('contract', 'problems'), ('physical', 'failed_physical'), ('timing', 'failed_timing')):
        for reason in result.get(key) or []:
            failures.append(dict(category=category, reason=str(reason)))
    for phase in ('rtl', 'gate'):
        check = result.get(phase)
        if result.get('verification_policy') == 'physical-signoff' or not isinstance(check, dict) or check.get('passed') is True:
            continue
        failures.append(dict(category='functional', phase=phase,
                             reason=check.get('error') or 'Functional regression did not pass',
                             simulation_returncode=check.get('simulation_returncode'),
                             logs=[{k: log[k] for k in ('log', 'returncode') if k in log}
                                   for log in check.get('logs', [])[-4:]],
                             tail=str(check.get('failure_tail') or '')[-3000:]))
    if result.get('passed') is False and not failures:
        failures.append(dict(category='verification', reason=result.get('error') or
                             'No acceptance proof; inspect the full verdict and execution log'))
    value['failures'] = failures[:200]
    value['failure_count'] = len(failures)
    value['failures_truncated'] = len(failures) > 200
    value['artifact_index'] = result.get('artifacts', {})
    reasons = ' '.join(item['reason'] for item in failures)
    hints = []
    if (result.get('timing_diagnosis') or {}).get('reset_release_review_required'):
        hints.append('Reset release check failed. Review reset behavior, SDC provenance and measured clock and reset paths. Do not increase hold margins automatically or waive recovery or removal.')
    if 'unconstrained_paths:' in reasons:
        hints.append('Unconstrained endpoints require a coverage check. Inspect constant proofs in the final netlist.')
    sizing = result.get('electrical_repair') or {}
    if sizing.get('guidance'):
        hints.append(sizing['guidance'])
    elif 'slew' in reasons or 'cap_violation' in reasons:
        hints.append('Inspect failing corner, final SPEF provenance, actual Resizer Liberty/parasitic corner order and repair margins. Follow the task SDC policy and retain acceptance checks; record one hypothesis per attempt.')
    if any((result.get('electrical_checks') or {}).get(k, {}).get('status') == 'violations'
           for k in ('max_cap', 'max_slew')):
        hints.append('GRT_CAP_MARGIN_PCT and GRT_SLEW_MARGIN_PCT are reserved percentages. '
                     'For a 75% target use 25. Preserve Liberty limits for acceptance.')
    scope = result.get('verification_scope') or {}
    sources = result.get('antenna_sources') or {}
    categories = (result.get('layout_verification') or {}).get('categories') or {}
    if ('antenna' in reasons.lower() or sources.get('markers')
            or any('ANTENNA' in key.upper() and count for key, count in categories.items())):
        mode = scope.get('antenna_repair_mode')
        if mode == 'buffer_isolation' or scope.get('platform', result.get('platform')) == 'nangate45':
            hints.append('Inspect antenna_sources. Prefer ["*"] on the first retry for each affected class: '
                         'ANTENNA_BUFFER_PORTS for inputs, ANTENNA_BUFFER_MACRO_OUTPUTS for hard macro outputs, '
                         'ANTENNA_BUFFER_MACRO_TIES for tie-driven macro inputs. '
                         'If wildcard isolation still leaves port or macro output markers, try '
                         'ANTENNA_BUFFER_INSET_UM=0. Keep die/core and SDC fixed. '
                         'Recheck detailed routing and KLayout DRC.')
        elif mode == 'diode':
            hints.append('Check the platform antenna diode, its placement and actual violating nets. Verify zero antenna violations after routing.')
        else:
            hints.append('Check antenna markers against routed nets and use the repair mode supported by the platform.')
    if any(item.get('phase') == 'gate' for item in failures):
        hints.append('Compare RTL and gate logs with the same frozen oracle. Inspect signed expectations, cycle sampling, frontend multidimensional port lowering and official cell models before changing RTL or tests.')
    value['repair_hints'] = hints
    return value


def next_actions(stage_index, failed, functional_ok, plan, reviewed, verdict):
    """Advice mirrors controller prerequisites; never grants execution authority."""
    if verdict and verdict.get('passed'):
        return ['state', 'read', 'power']
    actions = ['state', 'inspect', 'read']
    if failed or (verdict and verdict.get('passed') is False):
        return actions + (['restart'] if 'failure' in reviewed else ['review:failure'])
    if not plan:
        return actions + ['plan']
    if not functional_ok:
        return actions + ['functional']
    if stage_index == 0:
        return actions + ['stage:synthesis']
    if stage_index == 1:
        return actions + ['stage:route']
    if stage_index == 2:
        return actions + (['stage:signoff'] if 'route' in reviewed else ['review:route'])
    return actions + (['power', 'verify'] if 'signoff' in reviewed else ['review:signoff'])
