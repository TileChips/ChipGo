"""Raw report compatibility for previously frozen signoff profiles."""

import math
import re

from adapter_evidence import drc_coverage
from signoff_protocol import pinned_file


def findings(work, verdict):
    """Read only the reports identified by the accepted verifier receipt."""
    measurements = verdict.get('checks', {})
    facts = {}
    for check in ('hold', 'antenna', 'lvs'):
        row = measurements.get(check, {})
        if row.get('accepted') is not False or not row.get('report'):
            continue
        try:
            report = pinned_file(work, row['report'], row['sha256'])
        except (OSError, ValueError, KeyError):
            continue
        fact = {'path': row['report'], 'sha256': row['sha256']}
        if check == 'hold':
            paths = []
            current = {}
            if not any(type(slack) in (int, float) and slack < 0 for slack in row.get('slackNs', {}).values()):
                continue
            with report.open(encoding='utf8', errors='replace') as stream:
                for number, line in enumerate(stream, 1):
                    line = line.strip()
                    if line.startswith('Startpoint:'):
                        current = {'line': number, 'startpoint': line.split(':', 1)[1].strip()}
                    elif current and ':' in line:
                        label, value = line.split(':', 1)
                        if label in ('Endpoint', 'Path Group', 'Path Type'):
                            current[label] = value.strip()
                    match = re.search(r'^slack\s+\(VIOLATED\)\s+(-\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b', line, re.I)
                    if match and current.get('Endpoint') and current.get('Path Type') == 'min' and current.get('Path Group'):
                        current['slackNs'] = float(match[1])
                        if not math.isfinite(current['slackNs']) or current['slackNs'] >= 0:
                            continue
                        is_removal = current.pop('removal', False) or current['Path Group'].lower() == '**async_default**'
                        current['kind'] = 'async_removal' if is_removal else 'data_hold'
                        if all(path['kind'] != current['kind'] for path in paths):
                            paths.append(current)
                        if len(paths) == 2:
                            break
                    elif current and re.match(r'^library removal time\b', line, re.I):
                        current['removal'] = True
            fact['paths'] = paths
        elif check == 'antenna':
            drc = measurements.get('drc', {})
            try:
                pinned_file(work, drc.get('report'), drc.get('sha256'))
                coverage = verdict.get('checkCoverage') or {}
                if (not coverage.get('antennaSubsetOfDrc') or coverage.get('sha256') != drc.get('sha256')
                        or coverage.get('sha256') != row['sha256']
                        or coverage.get('uniqueDrcResults') != drc.get('violations')
                        or coverage.get('antennaResults') != row.get('violations')):
                    coverage = drc_coverage(work, measurements)
            except (OSError, ValueError):
                continue
            fact['rules'] = {name: n for name, n in coverage.get('rules', {}).items()
                             if name.lower().startswith('antenna.') and n > 0}
        else:
            with report.open(encoding='utf8', errors='replace') as stream:
                for number, line in enumerate(stream, 1):
                    if re.search(r'Different numbers of|unmatched|property errors|connectivity errors', line, re.I):
                        fact.update(line=number, discrepancy=line.strip()[:400])
                        break
        facts[check] = fact
    return facts
