"""Trusted compilation of the selected RTL/exact final netlist, then frozen Python oracle.

The Python runner receives the binary path, input snapshot and writable output.
It must not build a substitute DUT. Its source and dependencies are frozen;
the result explicitly remains self-test unless supplied as maintainer acceptance.
"""
from pathlib import Path
import json
from common import HERE, TECHNOLOGY, sha
from gate_parameters import verilog_defines

def liberty_gate_models(netlist, out, run, verdict):
    from orfs_flow import gate_models
    files=gate_models(out,out)
    verdict['cell_model'] = {'model_sha256':sha(files[0]),'method':f'{TECHNOLOGY["label"]} Liberty zero-delay simulation'}
    return files


def verify_cpp(bench, out, config, contract, netlist, run, execute, verdict):
    for rel, digest in {**contract['asset_hashes'],**contract.get('implementation_hashes',{})}.items():
        p = (bench/rel).resolve()
        if not p.is_relative_to(bench) or not p.is_file() or sha(p) != digest:
            raise ValueError('Frozen verification asset changed: '+rel)
    def local(rel):
        p=(bench/rel).resolve()
        if not p.is_relative_to(bench) or not p.is_file(): raise ValueError('Missing confined verification input: '+rel)
        return p
    files=[]
    if netlist:
        files=[*liberty_gate_models(netlist,out,run,verdict),Path(netlist).resolve(),
               *[local(p) for p in contract.get('gate_models',[])]]
        verdict['netlist_sha256']=sha(netlist)
    else:
        for item in config['VERILOG_FILES']:
            if not item.startswith('dir::'):raise ValueError('RTL must use dir::')
            files += [local(str(p.relative_to(bench))) for p in bench.glob(item[5:])]
        files += [local(p) for p in contract.get('rtl_models',[])]
    includes=['-I'+str(bench)]
    for item in config.get('VERILOG_INCLUDE_DIRS',[]):
        p=(bench/item.removeprefix('dir::')).resolve()
        if not item.startswith('dir::') or not p.is_relative_to(bench):raise ValueError('Include escapes input')
        includes.append('-I'+str(p))
    binary=out/'obj/sim'
    cache=None;key=None
    if (bench/'task-requirements.json').exists():
        from build_cache import identity,restore,store
        key,build_inputs=identity(bench,config,files,contract)
        cache=restore(key,binary)
    if cache is None:
        run(['python3','-c',(HERE/'verilate.py').read_text(),'--cpp-testbench','--top-module',config['DESIGN_NAME'],
             '--Mdir',out/'obj','-o','sim',*includes,*verilog_defines(config),*files,*[local(p) for p in contract['cpp_sources']]],'verilator.log')
        if key:cache=store(key,build_inputs,binary)
    else:(out/'verilator.log').write_text(json.dumps(cache,indent=2))
    verdict['build_cache']=cache
    verdict['compiled_inputs']={str(p):sha(p) for p in files}
    verdict['binary_sha256']=sha(binary)
    verdict['verilator_driver_sha256']=sha(HERE/'verilate.py')
    result=execute(['python3',local(contract['runner']),'--binary',binary,'--input',bench,'--output',out,
                    '--phase','gate' if netlist else 'rtl'],'simulation.log')
    text=(out/'simulation.log').read_text(errors='replace')
    verdict.update(simulator='verilator-cpp-python',simulation_returncode=result['returncode'],
                   coverage=contract['scope'],simulation_sha256=sha(out/'simulation.log'),
                   passed=result['returncode']==0 and contract['pass_marker'] in text)
    if not verdict['passed']:
        verdict['error'] = f'simulation.log: exit {result["returncode"]}' if result['returncode'] else 'simulation.log: missing required pass marker'
        verdict['failure_tail'] = text[-3000:]
    verdict['cpp_verifier_sha256']=sha(__file__)
    return verdict
