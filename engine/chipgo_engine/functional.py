"""Independent behavioral oracle; can test RTL or the exact final mapped netlist."""
import argparse
import re
from pathlib import Path
import shutil
import subprocess
import time
import uuid
from common import HERE, PINS, command, read, save, sha
from gate_parameters import simulation_netlist, verilog_defines
from resources import resource_policy, docker_resources
from diagnostics import log_tail
from simulation_protocol import PROTOCOL, parse_simulation_checks
from benchmark_spec import load as load_benchmark_spec, oracle_identity_errors
from coverage_results import parse_coverage_bins

from controller_runtime import effective_timeout as effective_timeout

def simulation_summary(text, returncode, marker, contract, *, lightweight=False):
    checks = parse_simulation_checks(text)
    warnings = []
    error = re.search(r'(?im)^\s*(?:ERROR:|FATAL:|%Error:|%Fatal:|ASSERT(?:ION)?_FAIL(?:_[A-Za-z0-9_]+)?(?:\s|:|$))|\$readmem[hb].*Unable to open|\bFUNCTIONAL_FAIL\b', text)
    failed_counts = any(e in ('failed_checks','partial_checks') for e in checks['errors'])
    passed = returncode == 0 and marker in text and not error and not failed_counts and checks['count'] != 0
    try:
        coverage = parse_coverage_bins(contract or {}, text)
    except ValueError as exc:
        coverage = dict(passed=False, hits={}, missing=list((contract or {}).get('coverage_bins') or {}), error=str(exc))
    expected = (contract or {}).get('expected_checks')
    if checks['errors']: warnings.extend(checks['errors'])
    if expected is not None and checks['count'] != expected: warnings.append('declared_check_count_not_matched')
    if not coverage['passed']: warnings.append('coverage_summary_incomplete')
    if not lightweight and warnings: passed = False
    return dict(passed=bool(passed), observed_checks=checks['count'], check_evidence=checks,
                coverage_evidence=coverage, diagnostics=warnings,
                simulation_error=bool(error or failed_counts), simulation_returncode=returncode)


def verify(bench, out, netlist=None, acceptance=False, cancel_event=None, container_callback=None, cell_models=None, *, execution_timeout=None, mapped_simulator='iverilog', deadline=None, smoke_contract=None, monitor=None, lease_factory=None, observer=None):
    bench, out = Path(bench).resolve(), Path(out).resolve()
    out.mkdir(parents=True, exist_ok=False)
    config = read(bench/'config.json')
    contract_path=bench/('acceptance-contract.json' if acceptance else 'verification-contract.json')
    contract=smoke_contract if smoke_contract is not None else read(contract_path) if contract_path.exists() else None
    benchmark_spec = load_benchmark_spec(bench, contract) if smoke_contract is None else dict(expected_checks=contract['expected_checks'])
    if acceptance and not contract: raise ValueError('Missing fixed acceptance contract')
    isolated=(bench/'task-requirements.json').exists()
    lightweight=isolated and read(bench/'task-requirements.json').get('verificationPolicy')=='rtl-simulation-before-synthesis'
    policy=resource_policy() if isolated else None
    timeout=effective_timeout(contract, execution_timeout)
    def execute(args, name):
        if cancel_event is not None and cancel_event.is_set():raise RuntimeError('Functional check cancelled')
        remaining = min(timeout, deadline-time.monotonic()) if deadline is not None else timeout
        if remaining <= 0:
            return dict(returncode=124, seconds=0, failure_category='timeout')
        observe = (lambda: monitor(out/name)) if monitor and name=='simulation.log' else None
        if lease_factory:
            observe = lease_factory(name)
            remaining = None
        if not isolated:return command(args,out/name,timeout=remaining,monitor=observe)
        cname='eda-functional-'+uuid.uuid4().hex
        mounts=[(bench,'/input'),(out,'/out')]
        if netlist: mounts.append((Path(netlist).resolve().parent,'/mapped'))
        for index,model in enumerate(cell_models or []):
            model=Path(model).resolve()
            if not any(model.is_relative_to(source) for source,_ in mounts):
                mounts.append((model,f'/nangate-model-{index}.v'))
        def mapped(value):
            value=str(value)
            for source,target in sorted(mounts,key=lambda x:len(str(x[0])),reverse=True):value=value.replace(str(source),target)
            return value
        argv=['docker','run','--name',cname,'--network','none','--read-only','--cap-drop=ALL','--security-opt','no-new-privileges','--pids-limit','256',*docker_resources(policy),'--tmpfs','/tmp:rw,nosuid,size=256m','-w','/out']
        for source,target in mounts:argv+=['-v',f'{source}:{target}:'+('rw' if target=='/out' else 'ro')]
        if observer is not None:
            argv += ['-v',f'{HERE / "chipgo_progress.c"}:/chipgo_progress.c:ro']
            for key in ('scenario','outputs','checks'):
                if observer.get(key):argv += ['-e',f'CHIPGO_OBSERVE_{key.upper()}={observer[key]}']
        argv+=['--entrypoint','python3',PINS['simulation_image'],'-c',(HERE/'tool_environment.py').read_text(),*[mapped(a) for a in args]]
        if container_callback:container_callback(cname)
        try:
            result=command(argv,out/name,timeout=remaining,monitor=observe)
            if result.get('container_removed') is False:
                result.update(returncode=result['returncode'] or 125, failure_category='cleanup_error')
            return result
        finally:
            if container_callback:container_callback(None)
    logs=[]
    def run(args, name):
        result=execute(args,name)
        logs.append(result)
        if result['returncode']:
            verdict['failure_tail'] = log_tail(out/name)
            raise RuntimeError(f'{name}: exit {result["returncode"]}')
    verdict=dict(passed=False, resources=policy, kind='gate_level_zero_delay' if netlist else 'rtl', logs=logs,
                 execution_timeout_seconds=timeout,
                 expected_checks=benchmark_spec.get('expected_checks'),
                 task_expected_checks=benchmark_spec.get('task_expected_checks'),
                 oracle_hash=benchmark_spec.get('oracle_hash'),
                 oracle_hash_mismatch=benchmark_spec.get('oracle_hash_mismatch', False),
                 contract_hash=benchmark_spec.get('contract_hash'))
    try:
        if config.get('CHIPGO_MACRO_BINDINGS'):
            raise ValueError('External PDK macro bindings are unsupported')
        if not contract:
            raise ValueError('TESTBENCH_REQUIRED: provide a spec-based self-checking testbench before synthesis')
        identity_errors = oracle_identity_errors(bench, contract)
        if identity_errors:
            verdict['contract_mismatch'] = 'oracle_identity'
            detail = ('Test data escapes input or simulation directory' if any(e.startswith('data_target:') for e in identity_errors)
                      else 'Test data identity mismatch')
            raise ValueError('ORACLE_IDENTITY_INVALID: '+detail+': '+', '.join(identity_errors))
        if contract and contract.get('kind')=='cpp-python':
            from cpp_verifier import verify_cpp
            verify_cpp(bench,out,config,contract,netlist,run,execute,verdict)
            if isolated and read(bench/'task-requirements.json').get('verificationPolicy')=='pre-pnr':
                previous_pass=verdict.get('passed') is True
                summary=simulation_summary((out/'simulation.log').read_text(),verdict['simulation_returncode'],contract['pass_marker'],contract)
                verdict.update(summary)
                verdict['passed']=previous_pass and summary['passed']
            verdict['inputs']={str(p.relative_to(bench)):sha(p) for p in bench.rglob('*') if p.is_file() and 'runs' not in p.relative_to(bench).parts}
            verdict['verifier_sha256']=sha(__file__)
            save(out/'verdict.json',verdict)
            return verdict
        if contract:
            staged=[]
            for item in contract.get('data_files', []):
                if any(Path(item[k]).is_absolute() or '..' in Path(item[k]).parts for k in ('source','target')):
                    raise ValueError('Test data escapes input or simulation directory')
                source=(bench/item['source']).resolve()
                target=(out/item['target']).resolve()
                if not source.is_relative_to(bench) or not target.is_relative_to(out):
                    raise ValueError('Test data escapes input or simulation directory')
                if source.is_symlink() or not source.is_file() or sha(source)!=item['sha256']:
                    raise ValueError('Test data identity mismatch')
                if target.exists() or target.name in ('tb.vvp','verdict.json','simulation.log','iverilog.log','compile.log','link.log'):
                    raise ValueError('Test data overlaps verification output')
                target.parent.mkdir(parents=True,exist_ok=True)
                shutil.copyfile(source,target)
                staged.append(dict(source=item['source'],target=item['target'],sha256=sha(target)))
            verdict['test_data']=staged
            files=[]
            for source in config['VERILOG_FILES']:
                if not source.startswith('dir::'): raise ValueError('Functional sources must stay inside input')
                for p in bench.glob(source[5:]):
                    if not p.resolve().is_relative_to(bench): raise ValueError('Source escapes input')
                    files.append(p)
        else: files=sorted((bench/'src').glob('*.v'))
        flags=[]
        if netlist:
            mapped_netlist,adaptation=simulation_netlist(bench,Path(netlist).resolve(),out,config['DESIGN_NAME'])
            if mapped_simulator == 'verilator':
                if cell_models:
                    raise ValueError('Fast mapped replay supports standard-cell netlists only')
                from cpp_verifier import liberty_gate_models
                selected_models = liberty_gate_models(netlist,out,run,verdict)
                verdict['simulation_limitation'] = 'Two-state zero-delay functional replay; X/Z behavior is not covered'
            else:
                if not cell_models:
                    raise ValueError('Mapped replay requires cell models generated from the selected platform’s pinned Liberty')
                selected_models = [Path(p) for p in cell_models]
            files=[*selected_models,mapped_netlist]
            if adaptation:
                verdict['elaboration_adapter']=adaptation
                verdict['elaboration_adapter_sha256']=sha(HERE/'gate_parameters.py')
            if mapped_simulator == 'iverilog':
                flags=['-DFUNCTIONAL','-DUNIT_DELAY=#0']
            verdict['netlist_sha256']=sha(netlist)
            verdict['model_sha256']={str(p):sha(p) for p in selected_models}
        flags.extend(verilog_defines(config))
        tb=bench/contract['testbench']
        if not tb.resolve().is_relative_to(bench): raise ValueError('Testbench escapes input')
        include_flags=['-I'+str(bench)]
        for folder in config.get('VERILOG_INCLUDE_DIRS',[]):
            if not folder.startswith('dir::') or not (bench/folder[5:]).resolve().is_relative_to(bench): raise ValueError('Include escapes input')
            include_flags.append('-I'+str(bench/folder[5:]))
        # Gate models are generated from the platform Liberty and run without delays.
        simulator=mapped_simulator if netlist else contract.get('simulator','iverilog')
        if simulator not in ('iverilog','verilator'): raise ValueError('Unsupported simulator')
        verdict['simulator']=simulator
        top=contract['top']
        if simulator=='verilator':
            verilator_driver=(HERE/'verilate.py').read_text()
            verdict['verilator_driver_sha256']=sha(HERE/'verilate.py')
            run(['python3','-c',verilator_driver,'--top-module',top,'--Mdir',out/'obj','-o','sim',*include_flags,*flags,*files,tb],'verilator.log')
            simulation=[str(out/'obj/sim')]
        else:
            run(['iverilog','-g2012',*include_flags,*flags,'-s',top,'-o',out/'tb.vvp',*files,tb],'iverilog.log')
            simulation=['vvp','-i',str(out/'tb.vvp')]
            if observer is not None:
                run(['iverilog-vpi','/chipgo_progress.c'],'vpi-build.log')
                simulation[1:1]=['-M',str(out),'-m','chipgo_progress']
        # vvp reads firmware relative to cwd; avoid global chdir in the controller.
        if isolated:
            result=execute(simulation,'simulation.log')
            verdict['simulation_execution']={k:result[k] for k in ('seconds','wall_seconds','returncode','failure_category','container_removed','cleanup_seconds') if k in result}
            if not (out/'simulation.log').exists():
                (out/'simulation.log').write_text('')
            result=subprocess.CompletedProcess([],result['returncode'],(out/'simulation.log').read_text())
        else:
            result=subprocess.run(simulation,cwd=out,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,timeout=timeout)
            (out/'simulation.log').write_text(result.stdout)
        marker=contract['pass_marker']
        if lightweight:
            summary = simulation_summary(result.stdout, result.returncode, marker, contract, lightweight=True)
            verdict.update(summary)
            verdict['verification_mode'] = 'spec-testbench-simulation'
            verdict['evidence_protocol'] = PROTOCOL
            if not verdict['passed']:
                verdict['error'] = 'Functional simulation failed: inspect simulation.log for assertion errors, missing completion, zero executed checks or tool failure'
        else:
            verdict['passed']=result.returncode==0 and marker in result.stdout
            verdict['evidence_protocol']=PROTOCOL
            verdict['check_evidence']=parse_simulation_checks(result.stdout)
            verdict['observed_checks']=verdict['check_evidence']['count']
            simulation_error = re.search(r'(?im)^\s*(?:ERROR:|FATAL:)|\$readmem[hb].*Unable to open|\bFUNCTIONAL_FAIL\b', result.stdout)
            if simulation_error or verdict['observed_checks'] == 0 or verdict['check_evidence']['errors']:
                verdict['passed'] = False
                verdict['contract_mismatch'] = 'simulation_error' if simulation_error else 'zero_checks'
                verdict['error'] = 'Simulation reported an error or executed zero checks; a pass marker alone is insufficient'
            if result.returncode == 0 and not simulation_error and not verdict['check_evidence']['errors'] and verdict['expected_checks'] is not None and verdict['observed_checks'] is None:
                verdict['passed'] = False
                verdict['contract_mismatch'] = 'test_count_missing'
                verdict['error'] = 'Check count missing, unrecognized or conflicting'
            elif (result.returncode == 0 and verdict['expected_checks'] is not None and
                  verdict['observed_checks'] is not None and
                  verdict['expected_checks'] != verdict['observed_checks']):
                verdict['passed'] = False
                verdict['contract_mismatch'] = 'test_count'
                verdict['error'] = (f"test contract expects {verdict['expected_checks']} checks, "
                                    f"but the frozen testbench emitted {verdict['observed_checks']}")
            verdict['simulation_returncode']=result.returncode
            verdict['coverage_evidence']=parse_coverage_bins(contract or {},result.stdout)
            if result.returncode == 0 and verdict['coverage_evidence']['missing']:
                verdict['passed']=False
                verdict['contract_mismatch']='required_coverage_missing'
                verdict['error']='Required coverage bins not hit: '+','.join(verdict['coverage_evidence']['missing'])+'; emit COVERAGE_HIT <bin_name> count=<actual_hits> once per bin'
        if not verdict['passed']:
            if not verdict.get('contract_mismatch') and not verdict.get('error'):
                verdict['error'] = f'simulation.log: exit {result.returncode}' if result.returncode else f'simulation.log: missing required pass marker {marker!r}'
            verdict['failure_tail'] = log_tail(out/'simulation.log')
        verdict['coverage']=contract.get('scope','frozen self-checking testbench')
        verdict['simulation_sha256']=sha(out/'simulation.log')
    except Exception as error:
        verdict['passed']=False
        verdict['error']=str(error)
        if logs and logs[-1]['returncode'] in (124,125):
            verdict['failure_category']=logs[-1].get('failure_category','timeout')
    verdict['inputs']={str(p.relative_to(bench)):sha(p) for p in sorted(bench.rglob('*')) if p.is_file() and 'runs' not in p.relative_to(bench).parts}
    verdict['verifier_sha256']=sha(__file__)
    save(out/'verdict.json',verdict)
    return verdict

if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('--bench',type=Path,required=True)
    p.add_argument('--out',type=Path,required=True)
    p.add_argument('--netlist',type=Path)
    a=p.parse_args()
    v=verify(a.bench,a.out,a.netlist)
    print(v)
    raise SystemExit(0 if v['passed'] else 1)
