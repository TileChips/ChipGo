"""Gate-level workload activity and post-route average power for a single attempt."""
import math
import re
import hashlib
import json
from shutil import copyfile
from pathlib import Path
from tempfile import mkdtemp
from toolchain import OPENROAD
from common import HERE, IMAGE, PLATFORM_DIR, PINS, TECHNOLOGY, command, docker, read, save, sha
from power_window import export_window
from power_activity import clock_activity


def requires_vector_power(work):
    return (work/'input/power-policy.json').is_file() or (work/'input/tests/power/tb.sv').is_file()

def dut_scope(contract):
    value = contract.get('scope', 'tb/dut')
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z_][\w$]*(?:[./][A-Za-z_][\w$]*)+', value, re.ASCII):
        raise ValueError('Invalid workload DUT scope: expected a hierarchical instance path such as tb/dut')
    return value.replace('.', '/')


def simulate_workload(engine, out, scope, source_args, stage):
    work = engine.work
    runtime = out/'workload'
    runtime.mkdir()
    policy_path = work/'input/power-policy.json'
    policy = read(policy_path) if policy_path.is_file() else {}
    stage_workload_data(work/'input', runtime, policy.get('data_files', {}))
    folder = work/'input/tests/power'
    manifest = folder/'workload.json'
    contract = read(manifest) if manifest.is_file() else {}
    timeout = getattr(engine,'timeout',300)
    request = dict(runtime='/out/workload', out='/out', stage=stage, scope=scope,
                   period=float(engine.config['CLOCK_PERIOD']), sources=source_args,
                   models=['/work/input/'+rel for rel in policy.get('models',[])],
                   tb='/work/input/tests/power/tb.sv', contract={'simulation':contract.get('simulation',{})},
                   timeout=timeout)
    sim = docker(work)[:-5] + ['-v',f'{work}:/work:ro','-v',f'{out}:/out','-w','/out',
        '-v',f'{HERE/"workload_sim.py"}:/workload_sim.py:ro','--entrypoint','python3',
        PINS['simulation_image_id'],'/workload_sim.py',json.dumps(request)]
    driver = out/'driver.log'
    result = command(sim, driver, timeout)
    if result['returncode']:
        detail = f'{driver.relative_to(work)}: '+driver.read_text(errors='replace')[-1600:]
        if result['returncode'] in (125,126,127):
            raise OSError(detail)
        raise ValueError(detail)
    log = (out/'simulation.log').read_text(errors='replace')
    if not re.search(r'(?m)^WORKLOAD_PASS\b',log) or re.search(r'(?im)^(?:ERROR:|FATAL:|WORKLOAD_FAIL\b)',log):
        raise ValueError('Workload did not complete: '+str((out/'simulation.log').relative_to(work))+' '+log[-1000:])
    vcd = out/'window.vcd'
    window = export_window(runtime/'power.vcd',vcd,log)
    return window, clock_activity(vcd,scope,engine.config['CLOCK_PORT'],request['period'],window['vcd_tick_ns'])


def check_rtl_workload(engine, *, required=False):
    from orfs_flow import input_path
    work = engine.work
    inputs = work/'input'
    manifest = inputs/'tests/power/workload.json'
    contract = read(manifest) if manifest.is_file() else {}
    if not required and contract.get('rtl_smoke') is not True:
        return
    out = Path(mkdtemp(prefix='power-preflight-', dir=work))
    sources = ['-I/work'+input_path(inputs,rel,directory=True) for rel in engine.config.get('VERILOG_INCLUDE_DIRS',[])]
    sources.extend('/work'+input_path(inputs,rel) for rel in engine.config['VERILOG_FILES'])
    window, clock = simulate_workload(engine,out,dut_scope(contract),sources,'rtl')
    save(work/'power-preflight.json',dict(passed=True,scope=dut_scope(contract),window=window,clock_activity=clock,
                                         simulator=read(out/'simulator.json'),simulation=(out/'simulation.log').relative_to(work).as_posix()))
    # The final power receipt keeps the gate waveform. The RTL check only needs its log and measurements.
    (out/'window.vcd').unlink()
    (out/'workload/power.vcd').unlink()

def stage_workload_data(input_dir, runtime, files):
    for name, relative in files.items():
        for value in (name, relative):
            if (not value or re.search(r'[\\:\x00]', value)
                    or any(part in ('', '.', '..') for part in value.split('/'))):
                raise ValueError('Invalid frozen workload data path: '+value)
        source = input_dir/relative
        target = runtime/name
        if not source.is_file() or name.split('/')[0].lower() == 'power.vcd' or target.exists():
            raise ValueError('Missing workload data or conflicting simulation path: '+name)
        target.parent.mkdir(parents=True, exist_ok=True)
        copyfile(source, target)


def run_power(engine):
    from orfs_flow import gate_models, macro_view_paths
    from power import collect
    work = engine.work
    top = engine.config['DESIGN_NAME']
    input_dir = work/'input'
    folder = input_dir/'tests/power'
    policy_path = input_dir/'power-policy.json'
    policy = read(policy_path) if policy_path.is_file() else {'method':'gate_vcd'}
    if policy.get('method') != 'gate_vcd':
        raise ValueError('Unsupported frozen power measurement method')
    tb = folder/'tb.sv'
    if not tb.is_file():
        raise ValueError('Missing tests/power/tb.sv: prepare the gate-level workload before synthesis')
    contract = read(folder/'workload.json') if (folder/'workload.json').is_file() else {}
    scope = dut_scope(contract)
    final = work/'input/runs/flow/final'
    netlist = final/'nl'/(top+'.nl.v')
    out = Path(mkdtemp(prefix='power-', dir=work))
    data_files = policy.get('data_files', {})
    corner = TECHNOLOGY['corner']
    reports = out/corner
    reports.mkdir()
    def execute(argv, name):
        log = out/name
        if command(argv, log, getattr(engine,'timeout',300))['returncode']:
            raise ValueError('Workload power failed: '+str(log.relative_to(work))+' '+log.read_text(errors='replace')[-1200:])
    models = gate_models(work,out)
    model_args = ['/out/'+model.name for model in models]
    model_args.append('/work/'+netlist.relative_to(work).as_posix())
    window, clock = simulate_workload(engine,out,scope,model_args,'gate')
    vcd = out/'window.vcd'
    report = reports/'power.rpt'
    annotation = out/'annotation.rpt'
    def mounted(file):
        return '/work/'+file.relative_to(work).as_posix()
    libraries = macro_view_paths(engine.config,work/'input','ADDITIONAL_LIBS','.lib')
    env = dict(LIB=str(PLATFORM_DIR/TECHNOLOGY['files']['liberty']), MACRO_LIBS=' '.join('/work'+p for p in libraries),
               ODB=mounted(final/'odb'/(top+'.odb')), SDC=mounted(final/'sdc'/(top+'.sdc')),
               SPEF=mounted(final/'spef'/(top+'.spef')), SCOPE=scope, VCD=mounted(vcd),
               REPORT=mounted(report), ANNOTATION=mounted(annotation))
    args = docker(work)[:-1]+['-v',f'{HERE/"workload-power.tcl"}:/power.tcl:ro']
    for key,value in env.items():
        args.extend(['-e',f'CHIPGO_{key}={value}'])
    execute(args+['--entrypoint',OPENROAD,IMAGE,
                  '-no_init','-exit','/power.tcl'],'opensta.log')
    counts = dict((kind,int(count)) for kind,count in re.findall(
        r'(?mi)^\s*(vcd|unannotated)\s+(\d+)\s*$',annotation.read_text()))
    if not counts.get('vcd') or 'unannotated' not in counts:
        raise ValueError('Missing VCD annotation coverage: '+str(annotation))
    save(out/'config.json',dict(STA_CORNERS=[corner]))
    result = collect(work,out)
    workload_hash = hashlib.sha256()
    if 'sources' in policy:
        workload_hash.update(json.dumps(policy, sort_keys=True).encode() + b'\0')
        sources = {input_dir/rel for rel in (*policy['sources'], *data_files.values())}
        if (folder/'workload.json').is_file():
            sources.add(folder/'workload.json')
        for file in sorted(sources):
            workload_hash.update(file.relative_to(input_dir).as_posix().encode() + b'\0' + sha(file).encode())
    else:
        for file in sorted(folder.rglob('*')):
            if file.is_file() and file.suffix in {'.sv','.v','.vh','.svh','.json','.mem','.hex','.dat'}:
                workload_hash.update(file.relative_to(folder).as_posix().encode() + b'\0' + sha(file).encode())
    scenario = contract.get('description') or ('tests/power/tb.sv '+sha(tb)[:12])
    result.update(measurement_type='gate_vcd',method='OpenSTA report_power / VCD',
                  activity_assumption=scenario, activity='VCD', coverage_scope='post-route standard cells and extracted parasitics',
                  workload_sha256=workload_hash.hexdigest(), netlist_sha256=sha(netlist),vcd_sha256=sha(vcd),scope=scope,
                  window=window,simulator=read(out/'simulator.json'),annotation=counts,clock_activity=clock)
    for file in (tb,netlist,vcd,annotation,out/'simulator.json',out/'simulation.log'):
        result['evidence_refs'].append(dict(path=file.relative_to(engine.job).as_posix(),sha256=sha(file)))
    return result


if __name__ == '__main__':
    import sys
    from shutil import copytree
    from tempfile import TemporaryDirectory
    from types import SimpleNamespace

    # Operate on the admission snapshot before allocating the first attempt.
    with TemporaryDirectory(prefix='chipgo-workload-') as tmp:
        work = Path(tmp)
        inputs = copytree(Path(sys.argv[1]), work/'input')
        try:
            check_rtl_workload(SimpleNamespace(work=work, config=read(inputs/'config.json'),
                                              timeout=int(sys.argv[2]) if len(sys.argv)>2 else 300), required=True)
            receipt = read(work/'power-preflight.json')
            receipt['simulation_tail'] = (work/receipt.pop('simulation')).read_text(errors='replace')[-1000:]
            print(json.dumps(receipt))
        except (OSError, RuntimeError) as error:
            print(json.dumps(dict(passed=False, failure_category='power_preflight_unavailable', error=str(error))))
        except ValueError as error:
            print(json.dumps(dict(passed=False, failure_category='power_workload_preflight', error=str(error))))


def evaluate_power(engine):
    from orfs_flow import read_flow_metrics, number
    if requires_vector_power(engine.work):
        estimate = run_power(engine)
        save(engine.work/'power-estimate.json', estimate)
        return engine.event('power', estimate)
    # Frozen attempts created before workload admission retain their original policy.
    metrics, source = read_flow_metrics(engine.work, engine.config, final=True)
    value = metrics.get('power__total')
    estimate = dict(status='unavailable', total_w=None)
    if value is not None and value >= 0:
        raw=read(source)
        components={name+'_w':number(raw.get('finish__power__'+name+'__total'))
                    for name in ('internal','switching','leakage')}
        if all(component is not None and component>=0 for component in components.values()):
            total=sum(components.values())
            if math.isclose(total,value,rel_tol=1e-5,abs_tol=1e-12):
                relative=source.relative_to(engine.job).as_posix()
                digest=sha(source)
                corner=dict(corner=TECHNOLOGY['corner'],total_w=value,**components,
                            path=source.relative_to(engine.work).as_posix(),sha256=digest)
                estimate=dict(status='estimated',measurement_type='vectorless',method='ORFS / OpenSTA',
                              unit='W',corner=TECHNOLOGY['corner'],expected_corners=[TECHNOLOGY['corner']],corners=[corner],
                              total_w=value,activity_assumption='default vectorless activity',
                              coverage_scope='post-route standard cells and extracted parasitics',
                              period_ns=engine.config['CLOCK_PERIOD'],
                              evidence_refs=[dict(path=relative,sha256=digest)])
    save(engine.work/'power-estimate.json',estimate)
    return engine.event('power',estimate)
