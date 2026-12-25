"""Translate frozen administrator bindings into the standard stage protocol.

There is no vendor selection here. Drivers consume the same request as a JSON
wrapper, and all results still pass through ScriptFlow's handoff and signoff checks.
"""

import gzip
import hashlib
import json
import math
import re

from tool_runtime import read, save


def _tcl(value):
    # Tcl 8.5-compatible dict/list construction. No path, parameter, identifier
    # or report text is ever interpolated as Tcl source.
    if isinstance(value, dict):
        return '[dict create ' + ' '.join(_tcl(k) + ' ' + _tcl(v) for k, v in value.items()) + ']'
    if isinstance(value, list):
        return '[list ' + ' '.join(map(_tcl, value)) + ']'
    if isinstance(value, bool):
        return '1' if value else '0'
    data = ('' if value is None else str(value)).encode('utf-8').hex()
    return '[encoding convertfrom utf-8 [binary format H* {' + data + '}]]'


def request_files(binding):
    """Expose declared relative filenames only to adapters opting into a binding."""
    files = {}
    if 'artifacts' in binding:
        files['outputFiles'] = binding['artifacts']
    if 'reports' in binding:
        files['reportFiles'] = [r['file'] for r in binding['reports']]
    if 'layout' in binding:
        files['layoutFile'] = binding['layout']['file']
    return files


def stage_command(spec, argv, request):
    if spec.get('binding', {}).get('driver', 'request') == 'request':
        return [*argv, str(request)]
    if spec['binding']['driver'] != 'tcl':
        raise ValueError('Unknown adapter driver')
    wrapper = request.with_name('chipgo-driver.tcl')
    index = spec['command'].index('{script}')
    wrapper.write_text(
        'namespace eval ::chipgo {}\n'
        'set ::chipgo::request ' + _tcl(read(request)) + '\n'
        'set ::chipgo::requestFile ' + _tcl(request) + '\n'
        # Existing external Tcl drivers read these names from the original protocol.
        'namespace eval ::chipmind {}\n'
        'set ::chipmind::request $::chipgo::request\n'
        'set ::chipmind::requestFile $::chipgo::requestFile\n'
        'source -encoding utf-8 ' + _tcl(argv[index]) + '\n',
        encoding='ascii',
    )
    return [
        str(wrapper) if token == '{script}' else arg for token, arg in zip(spec['command'], argv)
    ]


def _json_fields(file, fields):
    if file.stat().st_size > 32 * 1024**2:
        raise ValueError('JSON metric report exceeds 32 MiB')
    obj = read(file)
    for field in fields:
        item = obj
        for key in field['field']:
            if not isinstance(item, dict) or key not in item:
                raise ValueError('Missing JSON metric: ' + field['key'])
            item = item[key]
        yield item


def _text_fields(file, fields):
    # Scan once. Exact labels avoid silently matching "hold WNS" for "WNS".
    wanted = {f['field'] for f in fields}
    values = {}
    with file.open(encoding='utf-8') as stream:
        for line in stream:
            pair = re.split('[:=]', line, maxsplit=1)
            if len(pair) != 2 or pair[0].strip() not in wanted:
                continue
            label, raw = (s.strip() for s in pair)
            if label in values or not re.fullmatch(
                r'[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?', raw
            ):
                raise ValueError('Ambiguous or invalid report field: ' + label)
            values[label] = float(raw)
    for field in fields:
        label = field['field']
        if label not in values:
            raise ValueError('Missing report field: ' + label)
        yield values[label]


READERS = {'text': _text_fields, 'json': _json_fields}


def observation_reports(binding, directory, work, artifact):
    # Bounded sidecars allow vendor converters to expose detailed evidence
    # without bloating checkpoint receipts or replacing signoff verdicts.
    for spec in binding.get('reports', []):
        if spec['format'] in READERS:
            continue
        file = artifact(directory, spec['file'])
        if file.stat().st_size > 1024**2:
            raise ValueError('Observation report exceeds 1 MiB')
        raw = file.read_bytes()
        rows = json.loads(raw)
        if not isinstance(rows, list):
            raise ValueError('Expected an array of observations')
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError('Invalid observation')
            if spec['format'] == 'timing-paths-v1':
                valid = (
                    _name(row.get('startpoint'))
                    and _name(row.get('endpoint'))
                    and _number(row.get('slackNs'))
                    and all(
                        isinstance(row.get(k, []), list) and all(map(_name, row.get(k, [])))
                        for k in ('nets', 'instances')
                    )
                )
            elif spec['format'] == 'markers-v1':
                valid = (
                    _name(row.get('rule')) and _number(row.get('xUm')) and _number(row.get('yUm'))
                )
            else:
                raise ValueError('Unknown observation format')
            if not valid:
                raise ValueError('Invalid observation in ' + spec['file'])
        yield dict(
            format=spec['format'],
            path=file.relative_to(work).as_posix(),
            sha256=hashlib.sha256(raw).hexdigest(),
        )


def stage_report(binding, directory, artifact):
    result = directory / 'result.json'
    mapped = binding.get('artifacts')
    report = read(artifact(directory, 'result.json')) if mapped is None or result.exists() else {}
    if not isinstance(report, dict) or not isinstance(report.get('metrics', []), list):
        raise ValueError('Invalid adapter result')
    if mapped is not None:
        if report.get('artifacts', mapped) != mapped:
            raise ValueError('Tool result conflicts with declared artifacts')
        report['artifacts'] = mapped
    for source in binding.get('reports', []):
        if source['format'] not in READERS:
            continue
        file = artifact(directory, source['file'])
        fields = source['metrics']
        values = READERS[source['format']](file, fields)
        for field, value in zip(fields, values, strict=True):
            if not _number(value):
                raise ValueError('Invalid numeric measurement: ' + field['key'])
            metric = {k: field[k] for k in ('key', 'unit', 'corner', 'coverage') if k in field}
            metric.update(value=value * field.get('scale', 1), report=source['file'])
            if not _number(metric['value']):
                raise ValueError('Invalid scaled measurement: ' + field['key'])
            report.setdefault('metrics', []).append(metric)
    if mapped is not None or binding.get('reports'):
        save(result, report)
    return report


def _number(value):
    try:
        return type(value) in (float, int) and math.isfinite(value)
    except OverflowError:
        return False


def _box(coords):
    return (
        isinstance(coords, list)
        and len(coords) == 4
        and all(map(_number, coords))
        and coords[0] < coords[2]
        and coords[1] < coords[3]
    )


def _name(value):
    return isinstance(value, str) and bool(value.strip())


def _geometry(data):
    if (
        not isinstance(data, dict)
        or data.get('version') != 1
        or not _number(data.get('units'))
        or data['units'] <= 0
    ):
        raise ValueError('Invalid layout version or DBU per micron')
    die = data.get('die')
    core = data.get('core', die)
    if not _box(die) or not _box(core):
        raise ValueError('Invalid die or core')
    layers, instances, nets = (data.get(key, []) for key in ('layers', 'instances', 'nets'))
    if not all(isinstance(rows, list) for rows in (layers, instances, nets)) or not (
        nets or instances
    ):
        raise ValueError('Missing layout geometry')
    if not all(map(_name, layers)) or len(set(layers)) != len(layers):
        raise ValueError('Invalid layout layers')
    for row in instances:
        if not isinstance(row, list) or len(row) != 5 or not _name(row[0]) or not _box(row[1:]):
            raise ValueError('Invalid instance geometry')
    for row in nets:
        if (
            not isinstance(row, list)
            or len(row) != 2
            or not _name(row[0])
            or not isinstance(row[1], list)
        ):
            raise ValueError('Invalid layout net')
        for segment in row[1]:
            if (
                not isinstance(segment, list)
                or len(segment) != 2
                or type(segment[0]) is not int
                or not 0 <= segment[0] < len(layers)
                or not isinstance(segment[1], list)
                or not segment[1]
                or len(segment[1]) % 4
                or any(not _box(segment[1][i : i + 4]) for i in range(0, len(segment[1]), 4))
            ):
                raise ValueError('Invalid layer or wire geometry')
    # Strip unrelated fields, especially client page references.
    return dict(
        version=1,
        units=data['units'],
        die=die,
        core=core,
        layers=layers,
        instances=instances,
        nets=nets,
        congestion=[],
        placementTruncated=data.get('placementTruncated') is True,
    )


def layout_view(layout, directory, work, artifact):
    if layout['format'] not in ('chipgo-v1', 'chipmind-v1'):
        raise ValueError('Unsupported layout format')
    source = artifact(directory, layout['file'])
    if source.stat().st_size > 32 * 1024**2:
        raise ValueError('Export a bounded layout view (32 MiB maximum)')
    raw = source.read_bytes()
    model = _geometry(json.loads(raw))
    content = gzip.compress(
        json.dumps(model, separators=(',', ':'), ensure_ascii=False).encode(), mtime=0
    )
    digest = hashlib.sha256(content).hexdigest()
    folder = directory / ('layout-data-' + digest[:24])
    folder.mkdir()
    target = folder / 'summary.json.gz'
    target.write_bytes(content)
    return dict(
        format=layout['format'],
        path=target.relative_to(work).as_posix(),
        sha256=digest,
        source=source.relative_to(work).as_posix(),
        sourceSha256=hashlib.sha256(raw).hexdigest(),
    )
