"""Evidence-derived execution checks; these never manufacture an acceptance PASS."""
import math
import re


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def validate_claims(facts, corners, findings, claims):
    """Validate quantitative statements against the selected provider's evidence."""
    claim_corner = None
    if claims is not None:
        if not isinstance(claims,dict):
            raise ValueError('Invalid metric claims')
        claims = dict(claims)
        claim_corner = claims.pop('timing_corner', None)
        if claim_corner is not None and (not isinstance(claim_corner,str) or claim_corner not in corners or not ({'setup_ns','hold_ns'} & claims.keys())):
            raise ValueError('METRIC_CORNER_NOT_AVAILABLE: use a measured corner from timing_evidence')
        for key,value in claims.items():
            if key not in facts or not finite(value):
                raise ValueError('Invalid metric claims')
            expected = corners[claim_corner].get(key) if claim_corner and key in ('setup_ns','hold_ns') else facts[key]
            if not finite(expected) or not math.isclose(value,expected,rel_tol=1e-6,abs_tol=1e-9):
                raise ValueError('METRIC_VALUE_MISMATCH: '+key)
    number=r'([+-]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)'
    patterns=[('area_um2',r'(?:area|面积)\s*[:=为是]?\s*'+number+r'\s*(?:um2|um²|µm²|μm²)'),
              ('setup_ns',r'(?:setup|建立)(?:\s+(?:slack|WS|余量))?\s*[:=为是]?\s*'+number+r'\s*ns'),
              ('hold_ns',r'(?:hold|保持)(?:\s+(?:slack|WS|余量))?\s*[:=为是]?\s*'+number+r'\s*ns'),
              ('target_density_pct',r'(?:PL_TARGET_DENSITY_PCT|target (?:placement )?density|目标(?:放置)?密度)\s*[:=为是]?\s*'+number+r'\s*[%％]'),
              ('core_util_pct',r'(?:FP_CORE_UTIL|target core util(?:ization)?|目标核心利用率)\s*[:=为是]?\s*'+number+r'\s*[%％]'),
              ('occupancy_pct',r'(?:cell occupancy|standard-cell utilization|(?<!target )core utilization|单元占用率)\s*[:=为是]?\s*'+number+r'\s*[%％]')]
    for clause in re.split(r'[;；。\n]|(?<!\.)\.(?=\s+\S)', findings):
        percentage=number+r'\s*[%％]'
        comparison=r'基线|相较|相比|增加|下降|降低|提升|减少|差值|\b(?:vs\.?|versus|baseline|increase\w*|reduc\w*|improv\w*|decreas\w*|drop\w*|delta)\b'
        ppa_percentage=r'(?:area|wirelength|power|面积|线长|功耗)\s*[:=为是]?\s*'+percentage
        if (re.search(percentage,clause) and re.search(comparison,clause,re.I)) or re.search(ppa_percentage,clause,re.I):
            raise ValueError('CROSS_RUN_CLAIM_REQUIRES_COMPARE: use eda_compare for percentage changes between runs')
        named = re.findall(r'\b(?:min|nom|max)_(?:ss|tt|ff)_\w+\b',clause)
        for key,pattern in patterns:
            for match in re.finditer(pattern,clause,re.I):
                expected = facts[key]
                if key in ('setup_ns','hold_ns') and (named or claim_corner):
                    if named and (len(set(named)) != 1 or named[0] not in corners):
                        raise ValueError('METRIC_CORNER_NOT_AVAILABLE: state one measured timing corner per clause')
                    expected = corners[named[0] if named else claim_corner].get(key)
                literal = match[1].replace(',','')
                value = float(literal)
                mantissa, _, exponent = literal.lower().partition('e')
                resolution = 10.0**max(-300, min(300, int(exponent or 0)-len(mantissa.partition('.')[2])))
                if not finite(value) or not finite(expected) or abs(value-expected)>max(.51*resolution,abs(expected)*.00001):
                    raise ValueError('METRIC_VALUE_MISMATCH: '+key+'; see timing_evidence or use structured claims')
    return facts


def verification_scope(contract, task, rtl, gate):
    source = (task or {}).get('acceptanceSource')
    maintainer = source == 'maintainer' or (source == 'specification-reference' and (task or {}).get('acceptanceQualified') is True)
    a, b = rtl.get('coverage_evidence', {}), gate.get('coverage_evidence', {})
    required = contract.get('coverage_bins') or {}
    measured = (maintainer and bool(required) and rtl.get('passed') is True and gate.get('passed') is True
                and a.get('passed') is True and b.get('passed') is True)
    hits = {key: min(a.get('hits',{}).get(key,0),b.get('hits',{}).get(key,0)) for key in required}
    effective = dict(covered=[key for key,limit in required.items() if measured and hits[key]>=limit],
                     unverified=list((contract.get('coverage') or {}).get('unverified',[])),
                     declared_only=list((contract.get('coverage') or {}).get('covered',[])),
                     source='trusted-reference-witnesses' if measured else 'unmeasured-declaration')
    return dict(verification_method='frozen-test-regression', independent_process=True,
                oracle_source=source if maintainer else 'self-test-only',
                independent_oracle=maintainer, expected_checks=contract.get('expected_checks'),
                observed_rtl_checks=rtl.get('observed_checks'), observed_gate_checks=gate.get('observed_checks'),
                declared_coverage=contract.get('coverage'), coverage_measured=bool(measured),
                effective_coverage=effective, coverage_hits=hits,
                limitations=['No exhaustive input/protocol coverage proof', 'No formal equivalence proof',
                             'Zero-delay gate regression; no SDF gate-level signoff',
                             'Check count is not a coverage percentage'])


def physical_contract_check(config, definition, layout):
    contract = (definition or {}).get('physical')
    if not contract:
        return [], dict(status='unspecified', integration_boundary_verified=False,
                        note='No frozen die boundary; GDS structure PASS does not establish Tiny Tapeout/tile integration compliance')
    expected = contract['die_area_um']
    actual = layout.get('bbox_um')
    if actual is None and layout.get('bbox') and finite(layout.get('dbu')):
        numbers = re.findall(r'-?\d+(?:\.\d+)?', layout['bbox'])
        if len(numbers) == 4:
            actual = [float(v) * layout['dbu'] for v in numbers]
    passed = isinstance(actual, list) and len(actual) == 4 and all(
        finite(v) and abs(v - e) <= .002 for v, e in zip(actual, expected))
    return ([] if passed else ['physical_boundary_mismatch']), dict(
        status='passed' if passed else 'failed', expected_die_area_um=expected, actual_die_area_um=actual,
        integration_boundary_verified=passed, pin_placement_verified=False,
        note='Die boundary only; pin placement and full integration signoff are not established')


def metric_index(engine, phase, *, verify=False):
    from physical_flow import backend_for
    return backend_for(engine).metric_index(engine, phase, verify=verify)


def select_metrics(engine, phase, ids):
    from tool_runtime import sha
    available = metric_index(engine,phase,verify=True)
    index = {row['id']:row for row in available}
    if ids is None:
        ids = list(index)
    if not isinstance(ids,list) or any(not isinstance(key,str) for key in ids):
        raise ValueError('metric_ids must contain current-phase metric identifiers')
    if any(key not in index for key in ids):
        raise ValueError('Metric does not belong to the current run, attempt and phase')
    selected = [index[key] for key in dict.fromkeys(ids)]
    checked = set()
    for row in selected:
        for ref in (row['source'],row.get('report')):
            if not ref or ref['path'] in checked:
                continue
            file = (engine.job/ref['path']).resolve()
            if not file.is_relative_to(engine.work) or not file.is_file() or sha(file)!=ref['sha256']:
                raise ValueError('Metric source is missing or changed: '+ref['path'])
            checked.add(ref['path'])
    return selected


def review_metric_files(engine, phase):
    from physical_flow import backend_for
    return backend_for(engine).review_metric_files(engine, phase)
