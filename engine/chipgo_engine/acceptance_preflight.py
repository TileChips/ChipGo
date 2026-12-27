"""Qualify acceptance before synthesis; never produces a physical signoff PASS."""
import argparse
import hashlib
import json
import re
import shutil
from pathlib import Path
from common import read, save, sha, IMAGE, PINS
from functional import verify
from verification.simulation_protocol import PROTOCOL
from benchmark_spec import oracle_identity_errors


def snapshot(inputs):
    values = {}
    for p in sorted(inputs.rglob('*')):
        rel = p.relative_to(inputs)
        if not p.is_file() or 'runs' in rel.parts or rel.as_posix() == 'acceptance-preflight.json':
            continue
        if p.is_symlink() or not p.resolve().is_relative_to(inputs.resolve()):
            raise ValueError('Preflight input escapes root')
        # Engine rewrites JSON formatting when creating an attempt.
        values[rel.as_posix()] = (hashlib.sha256(json.dumps(read(p), sort_keys=True).encode()).hexdigest()
                                 if rel.as_posix() == 'config.json' else sha(p))
    return values


def controller():
    return {name: sha(Path(__file__).parent / name) for name in
            ('acceptance_preflight.py', 'functional.py', 'benchmark_spec.py', 'reference_model.py',
             'verification/__init__.py', 'verification/coverage_results.py', 'verification/results.py',
             'verification/simulation_protocol.py', 'simulation-protocol.json')}


def receipt_valid(inputs, receipt):
    return (receipt.get('ready') is True and receipt.get('schema') == 1 and
            receipt.get('inputs') == snapshot(inputs) and receipt.get('controller') == controller() and
            receipt.get('image') == IMAGE and receipt.get('pins') == PINS)


def fault_detected(verdict, log, failure_marker, pass_marker):
    code = verdict.get('simulation_returncode')
    # Verilator $fatal exits through SIGABRT. Accept it only with a real
    # assertion diagnostic carrying the requested marker, never an arbitrary crash.
    assertion_abort = (code in (-6, 134) and verdict.get('simulator') == 'verilator' and
        re.search(r'(?m)^.*%(?:Fatal|Error):[^\r\n]*Assertion failed\b', log))
    return bool(verdict.get('passed') is False and (code in (0, 1) or assertion_abort) and
                failure_marker in log and pass_marker not in log)


def qualify(inputs, out, timeout=None):
    inputs, out = Path(inputs).resolve(), Path(out).resolve()
    out.mkdir(parents=True, exist_ok=False)
    result = dict(schema=1, ready=False, status='blocked', blockers=[], checks=[], evidence_protocol=PROTOCOL,
                  scope='Acceptance preparation only; gate, physical and timing signoff still required',
                  controller=controller(), image=IMAGE, pins=PINS)
    def block(code, detail, verdict=None):
        item = dict(code=code, detail=detail)
        if verdict is not None:
            item['diagnostics'] = {k: verdict.get(k) for k in
                ('simulator', 'simulation_returncode', 'expected_checks', 'observed_checks', 'check_evidence', 'coverage_evidence', 'contract_mismatch')}
            if verdict.get('contract_mismatch') in ('test_count_missing', 'required_coverage_missing'):
                item['next_action'] = 'Inspect actual counters/coverage and reporting protocol'
        result['blockers'].append(item)
    try:
        result['inputs'] = snapshot(inputs)
        task = read(inputs/'task-requirements.json')
        definition = task.get('requirements', {}).get('definition', {})
        if not all(isinstance(definition.get(k), str) and definition[k].strip() for k in ('functionalSpec', 'interfaceSpec')) or not isinstance(definition.get('period'), (int, float)) or definition['period'] <= 0:
            raise ValueError('CONTRACT_INCOMPLETE: functionalSpec/interfaceSpec/period required')
        if task.get('acceptanceSource') not in ('maintainer', 'specification-reference'):
            raise ValueError('INDEPENDENT_REFERENCE_MISSING: use eda_reference_prepare / eda_reference_register')
        assets = task.get('acceptanceAssets') or {}
        if not assets or 'acceptance.json' not in assets:
            raise ValueError('REFERENCE_ASSETS_MISSING')
        for name, digest in assets.items():
            p = (inputs/'_acceptance'/name).resolve()
            if not p.is_relative_to(inputs/'_acceptance') or sha(p) != digest:
                raise ValueError('REFERENCE_ASSET_CHANGED: '+name)
        contract = read(inputs/'acceptance-contract.json')
        for name in ('verification-contract.json', 'acceptance-contract.json'):
            errors = oracle_identity_errors(inputs, read(inputs/name))
            if errors: raise ValueError('ORACLE_IDENTITY_INVALID: '+name+': '+', '.join(errors))
        if (not contract.get('scope') or
                contract.get('design_name') != read(inputs/'config.json')['DESIGN_NAME']):
            raise ValueError('REFERENCE_CONTRACT_INCOMPLETE')
        controls = read(inputs/'_acceptance/preflight.json').get('negative_controls', []) if (inputs/'_acceptance/preflight.json').exists() else []
        if not isinstance(controls, list):
            raise ValueError('NEGATIVE_CONTROL_MISSING')
        if task.get('acceptanceSource') == 'specification-reference':
            from reference_model import qualify_model
            result['checks'].append(qualify_model(inputs, out/'model', timeout))
        # Preserve the original tests as an additional gate when supplied.
        original = verify(inputs, out/'original', execution_timeout=timeout)
        result['checks'].append(dict(kind='original-rtl', verdict=original))
        if not original.get('passed') or original.get('oracle_hash_mismatch') or original.get('contract_mismatch'):
            block('ORIGINAL_RTL_FAILED', original.get('error') or 'oracle/contract mismatch', original)
        positive = verify(inputs, out/'reference', acceptance=True, execution_timeout=timeout)
        result['checks'].append(dict(kind='reference-rtl', verdict=positive))
        if (not positive.get('passed') or positive.get('oracle_hash_mismatch') or positive.get('contract_mismatch') or (contract.get('expected_checks') is not None and positive.get('observed_checks') != contract['expected_checks']) or
                not (positive.get('coverage_evidence') or {}).get('passed')):
            block('REFERENCE_RTL_FAILED', positive.get('error'), positive)
        if result['blockers']:
            save(out/'preflight.json', result)
            return result
        for index, control in enumerate(controls):
            if not re.fullmatch(r'[A-Za-z0-9_-]{1,80}', control.get('id', '')) or not control.get('failure_marker'):
                raise ValueError('NEGATIVE_CONTROL_INVALID')
            stage = out/f'negative-{index}'/'input'
            shutil.copytree(inputs, stage, ignore=shutil.ignore_patterns('runs', 'acceptance-preflight.json'))
            if task.get('acceptanceSource') == 'specification-reference':
                # Untrusted candidates may not turn assertions into unconditional
                # failures. The backend injects a stuck-at DUT signal itself.
                force=control.get('force') or {}
                instance=contract.get('dut_instance','dut')
                signal=force.get('signal','');value=force.get('value','')
                if (control.get('edits') or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*',instance) or
                        not re.fullmatch(re.escape(instance)+r'\.[A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?',signal) or
                        value not in ("1'b0","1'b1")):
                    raise ValueError('NEGATIVE_CONTROL_REQUIRES_DUT_FORCE')
                tb=stage/contract['testbench'];text=tb.read_text()
                headers=list(re.finditer(r'\bmodule\s+'+re.escape(contract['top'])+r'\b[^;]*;',text))
                if len(headers)!=1: raise ValueError('NEGATIVE_CONTROL_TOP_AMBIGUOUS')
                at=headers[0].end()
                # Verilator may initialize force-enable masks after time-zero initial blocks.
                # Activate after initialization, without touching the DUT or assertions.
                delay = '#1 ' if contract.get('simulator') == 'verilator' else ''
                tb.write_text(text[:at]+'\ninitial '+delay+'force '+signal+' = '+value+';\n'+text[at:])
            for edit in control.get('edits', []):
                p = (stage/'_acceptance'/edit['file']).resolve()
                if not p.is_relative_to(stage/'_acceptance') or edit['file'] != Path(contract['testbench']).relative_to('_acceptance').as_posix():
                    raise ValueError('Negative controls may edit only the isolated reference testbench')
                text = p.read_text()
                if not edit.get('find') or text.count(edit['find']) != 1 or edit['find'] == edit['replace']:
                    raise ValueError('Negative-control edit must uniquely change the reference driver')
                p.write_text(text.replace(edit['find'], edit['replace']))
            if task.get('acceptanceSource') != 'specification-reference' and not control.get('edits'): raise ValueError('Empty negative control')
            logdir = out/f'negative-{index}'/'result'
            negative = verify(stage, logdir, acceptance=True, execution_timeout=timeout)
            log = (logdir/'simulation.log').read_text(errors='replace') if (logdir/'simulation.log').is_file() else ''
            # A compile error, timeout or infrastructure failure is not a killed fault.
            killed = fault_detected(negative, log, control['failure_marker'], contract['pass_marker'])
            result['checks'].append(dict(kind='negative-control', id=control['id'], detected=killed, verdict=negative, injection_activation=('after-one-testbench-time-unit' if contract.get('simulator') == 'verilator' else 'time-zero')))
            if not killed:
                block('NEGATIVE_CONTROL_NOT_DETECTED', control['id']+': inspect fault activation, checked outputs and failure_marker', negative)
                result['blockers'][-1]['expected_failure_marker'] = control['failure_marker']
                result['blockers'][-1]['observed_failure_excerpt'] = '\n'.join(line for line in log.splitlines() if re.search(r'FAIL|Fatal|FATAL|Assertion|%Error', line))[-2000:]
        if snapshot(inputs) != result['inputs']: block('INPUTS_CHANGED', 'Inputs changed during preflight')
        result['ready'] = not result['blockers']
        result['status'] = 'ready' if result['ready'] else 'blocked'
    except (OSError, ValueError, KeyError, TypeError) as exc:
        block('ACCEPTANCE_PREFLIGHT_INVALID', str(exc))
    save(out/'preflight.json', result)
    return result


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('--input', type=Path, required=True)
    p.add_argument('--output', type=Path, required=True)
    p.add_argument('--timeout', type=int)
    args = p.parse_args()
    result = qualify(args.input, args.output, args.timeout)
    print(json.dumps({k: result[k] for k in ('ready', 'status', 'blockers')}))
    raise SystemExit(0 if result['ready'] else 1)
