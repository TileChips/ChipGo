"""Normalize authenticated stage measurements without vendor report conventions."""
from flow_contract import STAGES
from tool_runtime import manifest_path, read, sha
from engineering import finite, validate_claims

UNITS = {
    'setup_ns': 'ns', 'hold_ns': 'ns', 'setup_tns_ns': 'ns', 'hold_tns_ns': 'ns',
    'setup_endpoints': 'count', 'hold_endpoints': 'count', 'area_um2': 'um2',
    'cells': 'count', 'wirelength_um': 'um', 'power_w': 'W', 'occupancy_pct': 'percent',
    'core_util_pct': 'percent', 'target_density_pct': 'percent',
}


def stage_rows(engine, stage, corners):
    work = engine.work
    seal = read(manifest_path(work, 'checkpoints/' + stage + '.json'))
    file = manifest_path(work, stage + '-execution.json')
    digest = sha(file)
    if (seal['stage'] != stage or seal['completedReceipts'][stage] != digest
            or seal['inputLock'] != sha(work/'input-lock.json')
            or seal['toolIdentity'] != read(engine.job/'manifest.json')['tool_identity']):
        raise ValueError('Stage identity changed: ' + stage)
    receipt = read(file)
    if receipt['stage'] != stage or receipt['passed'] is not True:
        raise ValueError('Uncompleted stage: ' + stage)
    source = dict(path=file.relative_to(engine.job).as_posix(), sha256=digest)
    rows = []
    verified = {}
    for index, metric in enumerate(receipt['metrics']):
        key, value, unit = metric['key'], metric['value'], metric['unit']
        corner = metric.get('corner')
        if key not in UNITS or UNITS[key] != unit or not finite(value):
            continue
        if (corner is not None or key.startswith(('setup_', 'hold_'))) and corner not in corners:
            continue
        if unit in ('W', 'um2', 'count', 'um') and value < 0:
            continue
        name = metric['report']
        if name not in verified:
            report = manifest_path(work, name)
            if not name.startswith('steps/' + stage + '/') or not report.is_file():
                raise ValueError('Missing stage report: ' + name)
            verified[name] = dict(path=report.relative_to(engine.job).as_posix(), sha256=sha(report))
        if verified[name]['sha256'] != metric['sha256'] or seal['files'][name] != metric['sha256']:
            raise ValueError('Stage report changed: ' + name)
        rows.append(dict(stage=stage, index=index, key=key, value=value, unit=unit,
                         corner=corner, source=source, report=verified[name]))
    return rows


def projection(rows):
    facts, timing = {}, {}
    for stage in STAGES:
        current, corners = {}, {}
        for row in rows:
            if row['stage'] != stage:
                continue
            key, value = row['key'], row['value']
            worst = min if key.endswith('_ns') else max
            current[key] = worst(current.get(key, value), value)
            if key in ('setup_ns', 'hold_ns'):
                fields = corners.setdefault(row['corner'], {})
                fields[key] = min(fields.get(key, value), value)
        if corners:
            # Never combine setup and hold from different timing analyses.
            timing = corners
            for key in ('setup_ns', 'hold_ns'):
                facts.pop(key, None)
        facts.update(current)
    return facts, timing


class RegisteredReview:
    """Stage receipts are the index. Reading state never writes a new receipt."""
    requires_power = False

    def metric_index(self, engine, phase, *, verify=False):
        completed = STAGES[:engine.physical_stage_index]
        if phase in STAGES:
            if phase not in completed:
                return []
            completed = completed[:completed.index(phase)+1]
        rows = []
        for stage in completed:
            try:
                measured = stage_rows(engine, stage, self.profile['technology']['corners'])
            except (OSError, KeyError, TypeError, ValueError, OverflowError) as exc:
                if verify:
                    raise ValueError('Unverified stage measurements: ' + stage) from exc
                continue
            for row in measured:
                row.update(phase=phase, attempt=engine.attempt,
                           id=f"{engine.job.name}:{engine.attempt}:{phase}:{stage}:{row['index']}:{row['key']}")
                rows.append(row)
        return rows

    def review_metric_files(self, engine, phase):
        files = {}
        for row in self.metric_index(engine, phase):
            source = row['source']
            entry = files.setdefault(source['path'], dict(**source, count=0))
            entry['count'] += 1
        return list(files.values())

    def metrics(self, engine):
        return projection(self.metric_index(engine, 'current'))[0]

    def review_metrics(self, engine, phase, claims):
        facts, corners = projection(self.metric_index(engine, phase, verify=True))
        return validate_claims(facts, corners, '', claims)

    def timing_evidence(self, engine):
        rows = self.metric_index(engine, 'current')
        _, corners = projection(rows)
        last = next((row for row in reversed(rows) if row['key'] in ('setup_ns', 'hold_ns')), None)
        if not last:
            return dict(scope=engine.phase, source=None, corners={})
        return dict(scope=last['stage'], source=last['source']['path'], corners=corners,
                    violations=[dict(corner=corner, check=key, value=value)
                                for corner, fields in corners.items()
                                for key, value in fields.items() if value < 0])

    def power_evidence(self, engine):
        rows = [row for row in self.metric_index(engine, 'current') if row['key'] == 'power_w']
        if not rows:
            return None
        latest = [row for row in rows if row['stage'] == rows[-1]['stage']]
        return dict(status='measured', stage=rows[-1]['stage'], total_w=max(r['value'] for r in latest),
                    corners=[dict(corner=r['corner'], total_w=r['value'], report=r['report']) for r in latest])

    @staticmethod
    def review_sources(engine, phase):
        if phase == 'failure':
            return ['verdict.json', *[stage+'-execution.json' for stage in reversed(STAGES)]][:6]
        return [phase + '-execution.json']
