"""Validate portable signoff observations against the verifier's raw files."""

import math
from pathlib import Path
import re

from tool_runtime import sha


KINDS = {
    'setup': {'setup', 'async_recovery'},
    'hold': {'data_hold', 'async_removal'},
    'electrical': {'capacitance', 'transition', 'fanout'},
    'antenna': {'antenna'},
    'drc': {'drc'},
    'lvs': {'lvs_export', 'lvs_connectivity'},
}
MAX_OBSERVATIONS = 256


def pinned_file(work, relative, digest):
    if not isinstance(relative, str) or not isinstance(digest, str) or Path(relative).is_absolute():
        raise ValueError('Missing report identity')
    file = (work / relative).resolve(strict=True)
    if not file.is_relative_to(work.resolve()) or not file.is_file() or sha(file) != digest:
        raise ValueError('Report identity changed: ' + relative)
    return file


def observations(report, prepare_source, corners):
    """Return normalized findings; prepare_source verifies and resolves a raw reference."""
    if report.get('evidenceSchema') != 1:
        raise ValueError('Missing verifier evidence schema 1')
    rows = report.get('observations')
    if not isinstance(rows, list) or len(rows) > MAX_OBSERVATIONS:
        raise ValueError('Invalid number of signoff observations')
    findings = []
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError('Invalid signoff observation')
        check, kind = row.get('check'), row.get('kind')
        if not isinstance(check, str) or not isinstance(kind, str) or kind not in KINDS.get(check, ()):
            raise ValueError('Unknown signoff observation kind')
        target = row.get('target')
        if not isinstance(target, dict) or not target or len(target) > 16 or any(
            not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,31}', key)
            or not (isinstance(value, str) and 0 < len(value) <= 512 and value.isprintable()
                    or type(value) in (int, float) and math.isfinite(value))
            for key, value in target.items()
        ):
            raise ValueError('Invalid signoff observation target')
        line = row.get('line')
        if not isinstance(row.get('report'), str) or not isinstance(row.get('sha256'), str) or (
            line is not None and (type(line) is not int or line < 1)
        ):
            raise ValueError('Missing signoff observation source')
        metric = row.get('metric')
        if not isinstance(metric, dict) or type(metric.get('value')) not in (int, float) or not math.isfinite(metric['value']):
            raise ValueError('Invalid signoff observation metric')
        unit, corner = metric.get('unit'), metric.get('corner')
        if check in ('setup', 'hold'):
            if unit != 'ns' or corner not in corners or metric['value'] >= 0:
                raise ValueError('Invalid signoff timing observation')
        elif unit not in ('count', 'fF', 'ns') or metric['value'] <= 0 or (corner is not None and corner not in corners):
            raise ValueError('Invalid signoff violation observation')
        source = prepare_source(row['report'], row['sha256'])
        findings.append(dict(check=check, kind=kind, target=target, metric=metric,
                             report=source, sha256=row['sha256'], line=line))
    return findings


def coverage(report, checks):
    """Deduplicate only when the same raw report accounts for a complete rule partition."""
    rules = report.get('drcRules')
    if rules is None:
        return {}
    drc, antenna = checks['drc'], checks['antenna']
    if (not isinstance(rules, list) or not rules or drc.get('accepted') is None
            or antenna.get('accepted') is None or drc['sha256'] != antenna['sha256']):
        raise ValueError('DRC rule partition is not bound to a shared report')
    counts, antenna_total = {}, 0
    for row in rules:
        rule = row.get('rule') if isinstance(row, dict) else None
        if (not isinstance(rule, str) or not rule or rule in counts
                or type(row.get('count')) is not int or row['count'] < 0
                or row.get('kind') not in ('antenna', 'drc')):
            raise ValueError('Invalid or duplicate DRC coverage rule')
        counts[rule] = row['count']
        if row['kind'] == 'antenna':
            antenna_total += row['count']
    if sum(counts.values()) != drc['violations'] or antenna_total != antenna['violations']:
        raise ValueError('DRC rule coverage counts differ from independently measured checks')
    return dict(antennaSubsetOfDrc=True, uniqueDrcResults=drc['violations'], antennaResults=antenna_total,
                sha256=drc['sha256'], rules={rule: count for rule, count in counts.items() if count})


def comparison(before, after):
    result = {}
    for check in KINDS:
        earlier, later = before['checks'].get(check, {}), after['checks'].get(check, {})
        row = dict(before=earlier.get('accepted'), after=later.get('accepted'))
        if row['before'] is not None and row['after'] is not None:
            if check in ('setup', 'hold'):
                a, b = earlier['slackNs'], later['slackNs']
                row['slackDeltaNs'] = {corner: b[corner] - a[corner] for corner in a.keys() & b.keys()
                                       if all(type(v) in (int, float) and math.isfinite(v) for v in (a[corner], b[corner]))}
            else:
                row['violationDelta'] = later['violations'] - earlier['violations']
        result[check] = row
    return dict(parentAcceptanceId=before['acceptance_id'], checks=result)
