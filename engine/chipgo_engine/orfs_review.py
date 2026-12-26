"""Decode legacy OpenROAD metrics and the built-in post-route power reports."""
import math
import re

from engineering import finite, validate_claims
from tool_runtime import read


TIMING_METRICS = {'setup_ns':'timing__setup__ws', 'hold_ns':'timing__hold__ws',
                  'setup_violations':'timing__setup_vio__count', 'hold_violations':'timing__hold_vio__count',
                  'slew_violations':'design__max_slew_violation__count', 'cap_violations':'design__max_cap_violation__count'}


def timing_corners(metrics):
    corners = {}
    for key, value in metrics.items():
        metric, sep, corner = key.partition('__corner:')
        if sep and finite(value):
            for name, prefix in TIMING_METRICS.items():
                if metric == prefix:
                    corners.setdefault(corner, {})[name] = value
    return corners


def review_metric_evidence(metrics, findings, claims=None, config=None):
    """Quantitative review claims must match current-attempt metrics."""
    facts={'area_um2':metrics.get('design__instance__area'),
           'cells':metrics.get('design__instance__count'),'wirelength_um':metrics.get('route__wirelength')}
    corners = timing_corners(metrics)
    for kind in ('setup','hold'):
        values=[row[kind+'_ns'] for row in corners.values() if kind+'_ns' in row]
        facts[kind+'_ns']=min(values) if values else metrics.get('timing__'+kind+'__ws')
    config = config or {}
    facts.update(target_density_pct=config.get('PL_TARGET_DENSITY_PCT'),
                 core_util_pct=config.get('FP_CORE_UTIL'), occupancy_pct=placement_admission(config, metrics)['occupancy_pct'])
    return validate_claims(facts, corners, findings, claims)


def placement_admission(config, metrics=None):
    metrics = metrics or {}
    density = config.get('PL_TARGET_DENSITY_PCT')
    core = metrics.get('design__core__area')
    cells = metrics.get('design__instance__area')
    measured = finite(core) and core > 0 and finite(cells) and cells > 0
    occupancy = cells / core * 100 if measured else None
    # Dynamic floorplanning cannot place the synthesized cells below the
    # requested core utilization. Absolute floorplans need measured geometry.
    floor = occupancy if measured else config.get('FP_CORE_UTIL') if config.get('FP_SIZING') != 'absolute' else None
    known = finite(density) and finite(floor)
    ready = density > floor if known else None
    return dict(ready=ready, status='ready' if ready else 'infeasible' if ready is False else 'unknown',
                target_density_pct=density, occupancy_pct=occupancy, minimum_density_pct=floor,
                basis='measured-cell-area/core-area' if measured else 'dynamic-core-utilization-lower-bound' if known else 'geometry-required',
                suggested_density_pct=min(65, math.ceil(floor + 5)) if known and floor < 65 else None,
                failure_category='placement_density_infeasible' if ready is False else None)


def review_power_evidence(power, findings):
    """Numeric review claims must be traceable to a named analyzed corner."""
    number=r'[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?'
    claims=[dict(start=m.start(),end=m.end(),literal=m[1],unit=m[2],component=None)
            for m in re.finditer(r'(?<![\w.])('+number+r')\s*(mW|uW|µW|nW|W)\b',findings)]
    # Structured-looking prose such as "total_w: 0.0018" also asserts Watts.
    claims.extend(dict(start=m.start(2),end=m.end(2),literal=m[2],unit='W',component=m[1])
                  for m in re.finditer(r'\b(total_w|internal_w|switching_w|leakage_w)\s*[:=]?\s*('+number+r')',findings))
    claims.sort(key=lambda c:c['start'])
    if not claims:
        return
    if not power or power.get('status')!='estimated':
        raise ValueError('POWER_EVIDENCE_REQUIRED: call eda_power before numeric power findings; raw metrics.power__total has no reliable corner label')
    corners=[c for c in power.get('corners',[]) if c.get('corner') and c['corner'] in findings]
    if not corners:
        raise ValueError('POWER_CORNER_REQUIRED: cite the explicit eda_power corner (e.g. '+str(power.get('corner'))+'); use eda_compare for cross-run percentages')
    positions=[(m.start(),c) for c in corners for m in re.finditer(re.escape(c['corner']),findings)]
    for claim in claims:
        preceding=[(pos,c) for pos,c in positions if pos<=claim['start']]
        following=sorted((pos,c) for pos,c in positions if pos>=claim['end'])
        after=following[0] if following else None
        # "1.82 mW at max_ff..." binds to the immediately following corner,
        # not a distant hold/setup corner in the preceding narrative.
        after_binding=r'(?:\s*(?:[,，]\s*)?(?:(?:at|in)\s+(?:the\s+)?(?:corner\s*[:=]?\s*)?|(?:对应|于|在)\s*|corner\s*[:=]?\s*)|\s*[(（]\s*(?:(?:corner|角)\s*[:=]?\s*)?)'
        if after and re.fullmatch(after_binding,findings[claim['end']:after[0]],re.I):
            corner=after[1]
        else:
            corner=max(preceding,key=lambda x:x[0])[1] if preceding else min(positions,key=lambda x:x[0])[1]
        scale={'W':1,'mW':1e-3,'uW':1e-6,'µW':1e-6,'nW':1e-9}[claim['unit']]
        amount=float(claim['literal'])*scale
        # Allow ordinary displayed rounding, not a mislabeled worst/TT corner.
        mantissa=claim['literal'].lower().split('e')[0]
        digits=len(mantissa.split('.')[1]) if '.' in mantissa else 0
        exponent=int(claim['literal'].lower().split('e')[1]) if 'e' in claim['literal'].lower() else 0
        rounding=.51*10**(exponent-digits)*scale
        prefix=findings[max(0,claim['start']-90):claim['start']]
        component=claim['component']
        label=re.search(r'\b(total|internal|switching|leakage)(?:_w)?\s*[:=]?\s*$',prefix,re.I)
        if not component and label:component=label[1].lower()+'_w'
        group=re.search(r'(clock|sequential|combinational|macro|pad|时钟组|时序组|组合组)\s*(?:group\s*)?(?:(?:power|功耗|is|为|是)\s*)*(?:(total|internal|switching|leakage)(?:_w)?\s*)?(?:(?:power|功耗|is|为|是)\s*)*[:：=]?\s*$',prefix,re.I)
        if group:
            key={'时钟组':'clock','时序组':'sequential','组合组':'combinational'}.get(group[1],group[1].lower())
            values=(corner.get('groups') or {}).get(key,{})
            keys=(component or (group[2].lower()+'_w' if group[2] else 'total_w'),)
        else:
            values=corner; keys=(component,) if component else ('total_w','internal_w','switching_w','leakage_w')
        if not any(finite(values.get(k)) and (values[k]==0 if amount==0 else abs(amount-values[k])<=max(rounding,abs(values[k])*.001)) for k in keys):
            raise ValueError('POWER_VALUE_MISMATCH: numeric power does not match the cited current-attempt corner/components; use eda_compare for cross-run claims')


def metric_index(engine, phase, *, verify=False):
    from tool_runtime import read, save, sha
    work = engine.work
    records = []
    if phase == 'route' and engine.stage_index >= 2:
        paths = list(engine.flow.glob('*-openroad-detailedrouting/state_out.json'))
        sources = [('physical', paths[0])] if len(paths)==1 else []
        paths = list(engine.flow.glob('*-openroad-stamidpnr*/or_metrics_out.json'))
        if paths:
            sources.append(('timing',max(paths,key=lambda p:int(p.parent.name.split('-')[0]))))
    elif phase == 'signoff' and engine.stage_index == 3:
        sources = [('physical',engine.flow/'final/metrics.json'),('timing',engine.flow/'final/metrics.json'),
                   ('power',work/'power-estimate.json')]
    else:
        sources = []
    for kind, file in sources:
        if not file.is_file():
            continue
        snapshot = work/f'metrics-{phase}-{kind}.json'
        if snapshot.is_file() and not verify:
            records.extend(read(snapshot)['metrics'])
            continue
        source = dict(path=file.relative_to(engine.job).as_posix(),sha256=sha(file))
        raw = read(file)
        values = raw.get('metrics',raw)
        rows = []

        def add(key, value, unit, corner=None, report=None):
            if finite(value):
                rows.append(dict(id=f'{engine.job.name}:{engine.attempt}:{phase}:{key}'+(f':{corner}' if corner else ''),
                    key=key,value=value,unit=unit,attempt=engine.attempt,phase=phase,corner=corner,
                    source=source, **({'report':report} if report else {})))

        if kind == 'physical':
            for key, raw_key, unit in (('area_um2','design__instance__area','um2'),
                                       ('cells','design__instance__count','count'),('wirelength_um','route__wirelength','um')):
                add(key,values.get(raw_key),unit)
            admission = placement_admission(engine.config,values)
            add('occupancy_pct',admission['occupancy_pct'],'percent')
            add('target_density_pct',admission['target_density_pct'],'percent')
            add('core_util_pct',engine.config.get('FP_CORE_UTIL'),'percent')
        elif kind == 'timing':
            for corner, fields in timing_corners(values).items():
                for key,value in fields.items():
                    add(key,value,'ns' if key.endswith('_ns') else 'count',corner)
            for key,value in values.items():
                metric, _, corner = key.partition('__corner:')
                if metric in ('clock__skew__worst_setup','clock__skew__worst_hold'):
                    add(metric.replace('clock__skew__worst_','clock_skew_')+'_ns',value,'ns',corner or None)
        else:
            for corner in raw.get('corners',[]):
                file_path = corner.get('path')
                report = dict(path=(work/file_path).relative_to(engine.job).as_posix(),sha256=corner['sha256']) if file_path and corner.get('sha256') else None
                for key in ('total_w','internal_w','switching_w','leakage_w'):
                    add('power_'+key,corner.get(key),'W',corner.get('corner'),report)
                for group, fields in corner.get('groups',{}).items():
                    for key,value in fields.items():
                        add('power_'+group+'_'+key,value,'W',corner.get('corner'),report)
        expected=dict(schema=1,source=source,metrics=rows)
        if snapshot.is_file():
            if read(snapshot)!=expected:
                raise ValueError('Metric source is missing or changed: '+source['path'])
        else:
            save(snapshot,expected)
        records.extend(rows)
    return records


def review_metric_files(engine, phase):
    from tool_runtime import read, sha
    metric_index(engine,phase)
    return [dict(path=file.relative_to(engine.job).as_posix(), sha256=sha(file),
                 count=len(read(file)['metrics']))
            for file in sorted(engine.work.glob(f'metrics-{phase}-*.json'))]


def review_metrics(engine, phase, claims):
    metrics = engine.metrics()
    if phase == 'route':
        files = list(engine.flow.glob('*-openroad-detailedrouting/state_out.json'))
        if len(files) == 1:
            metrics = read(files[0]).get('metrics', {})
            timing = list(engine.flow.glob('*-openroad-stamidpnr*/or_metrics_out.json'))
            if timing:
                metrics = {k:v for k,v in metrics.items() if '__corner:' not in k}
                metrics.update(read(max(timing, key=lambda p:int(p.parent.name.split('-')[0]))))
    return review_metric_evidence(metrics, '', claims, engine.config)
