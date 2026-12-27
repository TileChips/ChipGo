"""Verify immutable handoffs against independent registered-adapter measurements."""

import math
import time
from uuid import uuid4

from adapter_reports import artifact, drc_coverage
import signoff_protocol
from tool_runtime import read, save, sha

CHECKS = ('setup', 'hold', 'electrical', 'antenna', 'drc', 'lvs')


def validate_measurement(name, measurement, work, directory, corners):
    """Distinguish a measured violation from missing or unauthenticated data."""
    if not isinstance(measurement, dict):
        return dict(accepted=None, reason='missing measurement')
    try:
        source = artifact(directory, measurement['report'])
        if sha(source) != measurement.get('sha256'):
            raise ValueError('report hash mismatch')
    except (ValueError, TypeError, KeyError, OSError) as error:
        return dict(accepted=None, reason=str(error))
    row = {**measurement, 'report': source.relative_to(work).as_posix()}
    if name in ('setup', 'hold'):
        slacks = measurement.get('slackNs')
        if not isinstance(slacks, dict) or any(
            type(slacks.get(c)) not in (int, float) or not math.isfinite(slacks[c]) for c in corners
        ):
            return dict(row, accepted=None, reason='missing slack at a required corner')
        compliant = all(slacks[c] >= 0 for c in corners)
    else:
        count = measurement.get('violations')
        if type(count) is not int or count < 0:
            return dict(row, accepted=None, reason='missing violation count')
        compliant = count == 0
    if type(measurement.get('passed')) is not bool:
        return dict(row, accepted=None, reason='missing checker conclusion')
    return dict(row, accepted=compliant and measurement['passed'], reason='independent check')


def verify_delivery(flow, engine):
    handoffs = {}
    receipt = {}
    checks = {}
    coverage = {}
    observations = []
    checker = flow.profile['verifier']
    portable = flow.profile['adapters'][checker].get('signoffEvidence') == 1
    failures = []
    try:
        handoffs = read(engine.work / 'handoffs.json')
        delivery = read(engine.work / 'signoff-execution.json')
        required = {'layout', 'netlist', 'constraints', 'parasitics'}
        if (
            not isinstance(handoffs, dict)
            or not required.issubset(handoffs)
            or delivery.get('passed') is not True
            or handoffs != delivery.get('handoffs')
        ):
            raise ValueError('Incomplete or changed signoff delivery')
        with flow.execution(engine.job):
            receipt, report = flow.invoke(
                engine, 'verify', checker, str(uuid4()), handoffs, time.monotonic() + engine.timeout
            )
        if receipt['returncode']:
            raise ValueError(
                f'{checker}: independent check exited {receipt["returncode"]} ({receipt.get("log")})'
            )
        # Bind each independent report to the complete frozen delivery set.
        hashes = {role: row['sha256'] for role, row in handoffs.items()}
        if report.get('artifactHashes') != hashes:
            raise ValueError('Independent report identifies different artifacts')
        handoffs = flow.local_delivery(engine, handoffs)
        for file, digest in read(engine.work / 'input-lock.json').items():
            if sha(artifact(engine.work / 'input', file, allow_empty=True)) != digest:
                raise ValueError('Frozen input changed during verification: ' + file)
        contract = read(engine.work / 'input/task-requirements.json')
        requirements = contract.get('requirements') or contract
        definition = requirements.get('definition') or requirements
        config = read(engine.work / 'input/config.json')
        design = report.get('verifiedDesign') or {}
        pins = {
            'top': config['DESIGN_NAME'],
            'clock': config['CLOCK_PORT'],
            'periodNs': config['CLOCK_PERIOD'],
        }
        if not isinstance(design, dict) or any(design.get(key) != value for key, value in pins.items()):
            raise ValueError('Verified design or clock does not match the contract')
        if report.get('inputManifestSha256') != sha(engine.work / 'input-lock.json') or design.get(
            'sdc'
        ) != requirements.get('sdc'):
            raise ValueError('Verified input or SDC identity differs')
        measurements = report.get('checks')
        if not isinstance(measurements, dict):
            raise ValueError('Independent checks missing')
        for check in CHECKS:
            row = validate_measurement(
                check,
                measurements.get(check),
                engine.work,
                (engine.work / receipt['report']).parent,
                flow.profile['technology']['corners'],
            )
            checks[check] = row
            if row['accepted'] is not True:
                failures.append(check + ': ' + row['reason'])
        if portable:
            directory = (engine.work / receipt['report']).parent
            verified_sources = {}

            def verified_source(relative, digest):
                key = (relative, digest)
                if key not in verified_sources:
                    source = artifact(directory, relative)
                    if sha(source) != digest:
                        raise ValueError('Signoff observation source hash changed: ' + relative)
                    verified_sources[key] = source.relative_to(engine.work).as_posix()
                return verified_sources[key]

            coverage = signoff_protocol.coverage(report, checks)
            observations = signoff_protocol.observations(report, verified_source, flow.profile['technology']['corners'])
        interface = (definition.get('benchmark') or {}).get('boundary', {}).get('ports')
        if interface:
            expected = {p['name']: [p['direction'], p['width']] for p in interface}
            if design.get('ports') != expected:
                failures.append('design interface')
        ceiling = (definition.get('limits') or {}).get('max_area')
        boundary = (definition.get('physical') or {}).get('die_area_um')
        if boundary and report.get('dieAreaUm') != boundary:
            failures.append('die_area_um')
        if ceiling is not None and not (
            type(report.get('areaUm2')) in (float, int) and 0 < report['areaUm2'] <= ceiling
        ):
            failures.append('area')
    except (OSError, ValueError, TypeError, KeyError) as error:
        failures.append(str(error))
    if not portable and all(checks.get(k, {}).get('sha256') for k in ('drc', 'antenna')):
        try:
            coverage = drc_coverage(engine.work, checks)
        except (ValueError, OSError) as error:
            failures.append('DRC coverage evidence: ' + str(error))
    test = flow.profile['testOnly']
    passed = not failures and not test
    report_path = receipt.get('report')

    def conclusion(*names):
        observed = [checks.get(name, {}).get('accepted') for name in names]
        if test:
            return None
        if False in observed:
            return False
        return True if all(value is True for value in observed) else None

    result = dict(
        acceptance_schema=2,
        acceptance_id=str(uuid4()),
        passed=passed,
        electrical_pass=conclusion('electrical'),
        timing_pass=conclusion('setup', 'hold'),
        rtl2gds_complete=passed,
        result_status='TEST_ONLY' if test and not failures else 'PASS' if passed else 'FAIL',
        verification_policy='physical-signoff',
        physical_pass=conclusion('electrical', 'antenna', 'drc', 'lvs'),
        lvs_pass=conclusion('lvs'),
        failures=failures,
        artifacts={role:row for role,row in handoffs.items() if not row.get('remoteOnly')},
        checks=checks,
        checkCoverage=coverage,
        verification_receipt=report_path,
        verification_sha256=sha(engine.work / report_path)
        if report_path and (engine.work / report_path).is_file()
        else None,
        verification_seconds=receipt.get('seconds'),
        test_only=test,
        verifier=checker,
        problems=failures,
        verifier_exit=0 if passed else 1,
        flowProfile=flow.profile['id'],
        **({'evidenceSchema': 1, 'observations': observations} if portable else {}),
    )
    save(engine.work / 'verdict.json', result)
    return result
