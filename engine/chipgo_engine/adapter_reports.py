"""Inspect registered adapter reports in the step that produced them."""

import re
from collections import Counter
from pathlib import Path
from xml.etree import ElementTree

from tool_runtime import sha

DEFAULT_LOGS = ('lvs.log', 'tool.log')
FATAL = re.compile(r'^\s*(?:\*\*ERROR:|Error:|Fatal:|FATAL:)', re.IGNORECASE)
CODE = re.compile(r'\(([A-Z][A-Z0-9_]+-\d+)\)')
SOURCE = re.compile(r'(\S+\.(?:svh?|vhd|v)):(\d+)\b', re.IGNORECASE)
ROUTING = re.compile(r'\+\s+(?:ROUTED|FIXED|COVER)\s')
STAGE_TAG = re.compile(r'DESIGN\s+flow_implementation_stage\s+STRING\s+"([^"]+)"', re.IGNORECASE)


def artifact(root, relative, *, allow_empty=False):
    p = Path(relative)
    if p.is_absolute() or '..' in p.parts:
        raise ValueError('Invalid adapter artifact path: ' + str(relative))
    file = (root / p).resolve(strict=True)
    if (
        not file.is_relative_to(root.resolve())
        or not file.is_file()
        or (not allow_empty and not file.stat().st_size)
    ):
        raise ValueError('Missing adapter artifact: ' + str(relative))
    return file


def step_file(directory, name):
    path = Path(name)
    if path.is_absolute() or '..' in path.parts:
        raise ValueError('Invalid evidence path: ' + name)
    file = (directory / path).resolve()
    if not file.is_relative_to(directory.resolve()):
        raise ValueError('Evidence outside step: ' + name)
    return file


def diagnose(work, directory, spec, stage):
    observed, files, missing = [], [], []
    vendor_exit = None
    wrapper_failure = None
    routing = {}
    parsers = spec.get('diagnosticParsers', {})
    for name in dict.fromkeys(
        [
            *spec.get('diagnosticLogs', []),
            *parsers,
            *DEFAULT_LOGS,
            *(['after-connectivity.rpt', 'connectivity.rpt'] if stage == 'route' else []),
        ]
    ):
        file = step_file(directory, name)
        if not file.is_file():
            if name in spec.get('diagnosticLogs', []):
                missing.append(name)
            continue
        row = {'path': file.relative_to(work).as_posix(), 'sha256': sha(file)}
        files.append(row)
        with file.open(encoding='utf8', errors='replace') as stream:
            first = True
            for number, line in enumerate(stream, 1):
                if name == 'tool.log':
                    rc = re.search(r'RuntimeError: Tool \S+ rc=(-?\d+)', line)
                    if rc:
                        vendor_exit = int(rc.group(1))
                    if re.match(r'^(ValueError|RuntimeError|FileNotFoundError|AssertionError):', line):
                        wrapper_failure = {
                            **row,
                            'line': number,
                            'text': line.strip()[:750],
                            'code': None,
                            'source': None,
                        }
                if (
                    stage == 'route'
                    and name.endswith('connectivity.rpt')
                    and re.search(
                        r'(?:open|short|unconnected|no problems|no violations)', line, re.IGNORECASE
                    )
                ):
                    routing.setdefault('connectivity', {**row, 'line': number, 'text': line.strip()[:500]})
                if parsers.get(name) == 'report':
                    continue
                if first and (FATAL.match(line) or line.startswith('ValueError: Undefined LVS subcircuit')):
                    code, source = CODE.search(line), SOURCE.search(line)
                    observed.append(
                        {
                            **row,
                            'line': number,
                            'text': line.strip()[:750],
                            'code': code.group(1) if code else None,
                            'source': source.group(0) if source else None,
                        }
                    )
                    if line.startswith('ValueError: Undefined LVS subcircuit'):
                        observed[-1]['category'] = 'signoff_input_invalid'
                        position = re.search(r' at (reference\.sp):(\d+) ', line)
                        if position:
                            observed[-1]['source'] = f'{position[1]}:{position[2]}'
                            generated = step_file(directory, position[1])
                            if generated.is_file():
                                report_path = generated.relative_to(work).as_posix()
                                observed[-1].update(sourcePath=report_path, sourceLine=int(position[2]))
                                if not any(entry['path'] == report_path for entry in files):
                                    files.append({'path':report_path, 'sha256':sha(generated)})
                    if source:
                        target = Path(source.group(1)).resolve()
                        if target.is_relative_to((work/'input').resolve()) and target.is_file():
                            observed[-1]['sourcePath'] = target.relative_to(work).as_posix()
                            observed[-1]['sourceLine'] = int(source.group(2))
                    first = False
                if stage == 'route' and 'Start Detail Routing' in line:
                    routing['detailRoutingStarted'] = True
                if stage == 'route' and '#Total number of vias' in line:
                    match = re.search(r'=\s*(\d+)', line)
                    if match:
                        routing['vias'] = int(match.group(1))
                if stage == 'route' and 'Found no problems or warnings.' in line:
                    routing['toolSummary'] = line.strip()[:250]
    if stage == 'route' and 'connectivity' not in routing:
        missing.append('connectivity report for delivered geometry')
    return {
        'observations': observed,
        'wrapperFailure': wrapper_failure,
        'files': files,
        'missingEvidence': missing,
        'hypotheses': [],
        'routing': routing,
        'vendorExitCode': vendor_exit,
    }


def routed_geometry(file):
    """Count normal DEF nets with explicit routing geometry; exclude SPECIALNETS."""
    inside = geometry = False
    total = routed = 0
    tag = None
    with file.open(encoding='utf8', errors='replace') as stream:
        for line in stream:
            line = line.strip()
            if not inside:
                match = STAGE_TAG.search(line)
                if match:
                    tag = match.group(1)
                inside = re.match(r'^NETS\s+\d+\s*;', line) is not None
                continue
            if line.startswith('END NETS'):
                break
            if line.startswith('- '):
                total += 1
                geometry = False
            if not geometry and ROUTING.search(line):
                routed += 1
                geometry = True
    return {
        'path': file.name,
        'sha256': sha(file),
        'designStageProperty': tag,
        'normalNets': total,
        'netsWithGeometry': routed,
    }


def drc_coverage(directory, checks):
    drc, antenna = checks.get('drc', {}), checks.get('antenna', {})
    if not drc.get('sha256') or drc.get('sha256') != antenna.get('sha256'):
        return {}
    report = step_file(directory, drc['report'])
    if report.suffix.lower() != '.lyrdb':
        return {'sharedReport': True, 'sha256': drc['sha256'], 'uniqueDrcResults': None}
    try:
        root = ElementTree.parse(report).getroot()
    except ElementTree.ParseError as error:
        raise ValueError('Invalid KLayout report database') from error
    if root.tag != 'report-database' or root.find('items') is None:
        raise ValueError('Missing KLayout DRC results')
    rules = Counter(item.findtext('category','').strip("'") for item in root.findall('./items/item'))
    if '' in rules:
        raise ValueError('Missing rule identifier in KLayout DRC results')
    subset = sum(n for key, n in rules.items() if key.lower().startswith('antenna.'))
    if sum(rules.values()) == drc.get('violations') and subset == antenna.get('violations'):
        return {
            'antennaSubsetOfDrc': True,
            'uniqueDrcResults': drc['violations'],
            'antennaResults': subset,
            'sha256': drc['sha256'],
            'rules': {k: v for k, v in rules.items() if v},
        }
    return {'sharedReport': True, 'sha256': drc['sha256'], 'uniqueDrcResults': None}
