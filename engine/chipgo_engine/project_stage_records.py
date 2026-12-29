"""Publish a project-local index of the artifacts produced by an EDA attempt."""
import math
import os
import json
from pathlib import Path, PureWindowsPath
import shutil
from tempfile import NamedTemporaryFile

from common import PINS, read, sha


BULKY_SUFFIXES = {'.odb', '.gds', '.oas', '.spef', '.def', '.lvsdb', '.lyrdb'}
PHYSICAL_METRICS = {
    'area': ('design__instance__area__stdcell', 'um2'),
    'cells': ('design__instance__count__stdcell', 'count'),
}
TIMING_METRICS = {
    'setup_wns': ('timing__setup__ws', 'ns'),
    'setup_tns': ('timing__setup__tns', 'ns'),
    'hold_wns': ('timing__hold__ws', 'ns'),
    'hold_tns': ('timing__hold__tns', 'ns'),
}
ROUTING_METRICS = {
    'wirelength': ('route__wirelength', 'um'),
    'routing_drc_errors': ('route__drc_errors', 'count'),
    'antenna_violating_nets': ('antenna__violating__nets', 'count'),
    'antenna_violating_pins': ('antenna__violating__pins', 'count'),
}
STAGE_METRICS = {
    'synthesis': PHYSICAL_METRICS,
    'floorplan': {**PHYSICAL_METRICS, **TIMING_METRICS},
    'placement': {**PHYSICAL_METRICS, **TIMING_METRICS},
    'cts': {**TIMING_METRICS, 'clock_skew_setup': ('clock__skew__setup', 'ns'),
            'clock_skew_hold': ('clock__skew__hold', 'ns')},
    'route': {**TIMING_METRICS, **ROUTING_METRICS},
    'extracted_sta': {**PHYSICAL_METRICS, **TIMING_METRICS},
    'signoff': {**PHYSICAL_METRICS, **TIMING_METRICS,
                'total_power': ('power__total', 'W'),
                'klayout_drc_violations': ('drc_violations', 'count'),
                'klayout_lvs_match': ('lvs_match', 'boolean')},
}


def reference_large(file):
    return file.suffix.lower() in BULKY_SUFFIXES or file.stat().st_size >= 1024 * 1024


def atomic_copy(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=destination.parent, delete=False) as temporary:
        tmp = Path(temporary.name)
    try:
        shutil.copyfile(source, tmp)
        os.replace(tmp, destination)
    finally:
        tmp.unlink(missing_ok=True)


def atomic_json(destination, value):
    with NamedTemporaryFile(mode='w', encoding='utf-8', dir=destination.parent, delete=False) as temporary:
        tmp = Path(temporary.name)
        try:
            json.dump(value, temporary, ensure_ascii=False, indent=2, allow_nan=False)
            temporary.write('\n')
        except BaseException:
            temporary.close()
            tmp.unlink()
            raise
    try:
        os.replace(tmp, destination)
    finally:
        tmp.unlink(missing_ok=True)


def generated_directory(root, relative, checked=None):
    """Never follow project-controlled links below the registered workspace."""
    if relative.is_absolute() or '..' in relative.parts:
        raise ValueError('Invalid project artifact path')
    directory = root
    for segment in relative.parts:
        directory /= segment
        if checked is not None and directory in checked:
            continue
        if directory.is_symlink():
            raise ValueError('Linked project artifact directory: ' + str(directory))
        directory.mkdir(exist_ok=True)
        if directory.resolve() != directory:
            raise ValueError('Project artifact directory escapes its root: ' + str(directory))
        if checked is not None:
            checked.add(directory)
    return directory


def read_metrics(path):
    try:
        data = read(path)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def metrics_for(work, stage, state, sources, execution):
    reports = [(name, read_metrics(work/name)) for name in sources]
    canonical = {native:key for key,native in PINS.get('metricKeys',{}).items()}
    rows = []
    for key, (native, unit) in STAGE_METRICS[stage].items():
        row = dict(key=key, value=None, unit=unit, corner=None, status='not_measured', source=None)
        aliases = [native]
        if native.endswith('__stdcell'):
            aliases.append(native.removesuffix('__stdcell'))
        for name, report in reports:
            if key == 'total_power' and (work/'input/power-policy.json').exists() and name != 'power-estimate.json':
                continue
            matches = []
            for raw, value in report.items():
                field, _, corner = canonical.get(raw,raw).partition('__corner:')
                match = next((alias for alias in aliases if field == alias or field.endswith('__'+alias)), None)
                if match and (type(value) in (int, float) and math.isfinite(value)
                              or unit == 'boolean' and type(value) is bool):
                    matches.append((aliases.index(match), raw, value, corner))
            if matches:
                _, raw, value, corner = min(matches)
                uses_corner = key.startswith(('setup_', 'hold_', 'clock_skew_')) or key == 'total_power'
                row.update(value=value, corner=corner or (PINS['corner'] if uses_corner else None),
                           status='measured', source=dict(path=name, field=raw))
                break
            if name == 'verdict.json' and key == 'klayout_drc_violations':
                value = (report.get('layout_verification') or {}).get('violations')
                if type(value) is int:
                    row.update(value=value, status='measured',
                               source=dict(path=name, field='layout_verification.violations'))
                    break
            if name == 'verdict.json' and key == 'klayout_lvs_match':
                mode = report.get('lvs_mode')
                if mode in ('skipped_non_native', 'skipped_drc_failed'):
                    row.update(status='skipped', reason=mode, source=dict(path=name, field='lvs_mode'))
                    break
                proof = report.get('lvs_verification') or {}
                value = proof.get('passed')
                if type(value) is bool:
                    row.update(value=value, status='measured', source=dict(path=name, field='lvs_verification.passed'))
                    break
            if name == 'power-estimate.json' and key == 'total_power' and report.get('status') == 'estimated':
                value = report.get('total_w')
                if type(value) in (int, float) and math.isfinite(value):
                    row.update(value=value, corner=report.get('corner'), status='measured',
                               source=dict(path=name, field='total_w'))
                    break
        rows.append(row)
    elapsed = execution.get('seconds')
    rows.append(dict(key='elapsed', value=elapsed, unit='s', corner=None,
                     status='measured' if elapsed is not None else 'not_measured',
                     source=dict(path='execution.json', field='seconds') if elapsed is not None else None))
    return dict(schema=1, stage=stage, status=state, metrics=rows)


class ProjectStages:
    def __init__(self, spec, work_job):
        self.root = Path(spec['root']).resolve(strict=True)
        if not self.root.is_dir():
            raise ValueError('Project artifact workspace is not a directory')
        self.run_id = spec['runId']
        if not self.run_id.isascii() or not self.run_id.startswith('run-') or not self.run_id.replace('-', '').isalnum():
            raise ValueError('Invalid project artifact run ID')
        self.engine_run = spec['engineRun']
        self.job = work_job
        self.hashes = {}

    def directory(self, *parts):
        return generated_directory(self.root, Path('.chipgo', 'runs', self.run_id, *parts))

    def reference(self, source, digest):
        relative = source.relative_to(self.job).as_posix()
        native_root = PureWindowsPath(self.engine_run)
        native_path = native_root/relative if native_root.is_absolute() else Path(self.engine_run)/relative
        return dict(storage='reference', path=relative, engine_run=self.engine_run,
                    absolute_path=str(native_path), bytes=source.stat().st_size, sha256=digest)

    def digest(self, source):
        stat = source.stat()
        identity = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
        cached = self.hashes.get(source)
        if cached is None or cached[0] != identity:
            cached = (identity, sha(source))
            self.hashes[source] = cached
        return cached[1]

    def publish(self, work, directory, manifest):
        destination = self.directory(work.name, directory.name)
        checked = set()
        for category in ('inputs', 'outputs', 'scripts'):
            generated_directory(destination, Path(category), checked)
        for path in sorted(manifest['files']):
            item = directory/path
            parent = generated_directory(destination, Path(path).parent, checked)
            public = parent/item.name
            if public.is_symlink():
                raise ValueError('Linked project artifact: '+str(public))
            atomic_copy(item, public)
        for name in ('README.md', 'execution.json', 'metrics.json', 'manifest.json'):
            atomic_copy(directory/name, destination/name)
        self.index()

    def index(self):
        root = self.directory()
        attempts = []
        state_rows = []
        for attempt in sorted(self.job.glob('attempt-*')):
            stages = []
            for file in sorted(attempt.glob('stages/*/metrics.json')):
                data = read_metrics(file)
                if data:
                    stages.append(dict(directory=file.parent.name, **data))
            if not stages:
                continue
            section = dict(schema=1, attempt=attempt.name, stages=stages)
            atomic_json(self.directory(attempt.name)/'metrics.json', section)
            state_rows.append(section)
            attempts.append(dict(attempt=attempt.name, metrics=attempt.name+'/metrics.json',
                                 stages=[dict(stage=row['stage'], status=row['status']) for row in stages]))
        atomic_json(root/'run.json', dict(schema=1, run_id=self.run_id, backend_run=self.job.name,
                                         engine_run=self.engine_run, attempts=attempts))
        atomic_json(root/'metrics.json', dict(schema=1, run_id=self.run_id, attempts=state_rows))
