"""EQY driver for the pinned ORFS digital flow."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from threading import Lock
import time

from toolchain import YOSYS
from common import LIBRARY, PLATFORM, PLATFORM_DIR, TECHNOLOGY
from gate_parameters import verilog_defines


def run(*argv):
    return subprocess.run(argv, check=True)


def prepare(out, inputs, reference, candidate, group_output_buses=False):
    config = json.loads((inputs / 'config.json').read_text())
    if config.get('PDK', PLATFORM) != PLATFORM or config.get('STD_CELL_LIBRARY', LIBRARY) != LIBRARY:
        raise ValueError('Unsupported formal cell library')
    if config.get('CHIPGO_MACRO_BINDINGS') or config.get('EXTRA_VERILOG_MODELS') or config.get('VERILOG_POWER_DEFINE'):
        raise ValueError('Formal proof requires executable models for every functional cell and macro')
    model = out / 'formal-pdk.v'
    # Yosys scripts use double-quoted filenames; keep generated scripts within
    # the confined input and reject script delimiters in defines and names.
    def ys(path):
        if any(ch in str(path) for ch in ('"', '\\', '\n', '\r', ';')):
            raise ValueError('Unsupported filename in EQY script')
        return '"' + str(path) + '"'

    def files(key):
        for item in config.get(key, []):
            if not item.startswith('dir::'):
                raise ValueError('Formal input must use a confined dir:: path')
            found = sorted(inputs.glob(item[5:]))
            if not found or any(not p.resolve().is_relative_to(inputs) for p in found):
                raise ValueError('Invalid formal input: ' + item)
            yield from found

    top = config['DESIGN_NAME']
    if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_$]*', top):
        raise ValueError('Unsupported formal top name')
    liberty = PLATFORM_DIR / TECHNOLOGY['files']['liberty']
    yosys = YOSYS
    run(str(yosys), '-Q', '-p',
        f'read_liberty -ignore_miss_func -ignore_miss_dir {ys(liberty)}; write_verilog -noattr {ys(model)}')
    defines = verilog_defines(config)
    if any(not re.fullmatch(r'-D[A-Za-z_][A-Za-z0-9_]*(?:=[A-Za-z0-9_.+-]+)?', item) for item in defines):
        raise ValueError('Unsupported formal define')
    if config.get('SYNTH_PARAMETERS') or config.get('VERILOG_TOP_PARAMS'):
        raise ValueError('Non-default parameters require a qualified formal elaboration')
    includes = ['-I' + ys(inputs), *('-I' + ys(p) for p in files('VERILOG_INCLUDE_DIRS'))]
    if config.get('USE_SYNLIG') and reference is None:
        raise ValueError('Synlig elaboration is not yet qualified for RTL equivalence')
    gold = [ys(model), ys(reference)] if reference else [*includes, *defines, *(ys(p) for p in files('VERILOG_FILES'))]
    gate = [ys(model), ys(candidate)]
    collect = ''
    if group_output_buses:
        # The library read is solely for port discovery. The real EQY scripts
        # below still elaborate both functional designs with full models.
        declarations = out/'interface.json'
        discover = out/'interface.ys'
        discover.write_text(f"read_verilog -sv -lib {' '.join(gold)}\nhierarchy -top {top}\nwrite_json {ys(declarations)}\n")
        run('yosys', '-Q', '-q', '-s', str(discover))
        port_map = json.loads(declarations.read_text())['modules'][top]['ports']
        buses = sorted(name for name, port in port_map.items() if port['direction']=='output' and
                       len(port['bits'])>1 and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_$]*', name))
        if buses:
            collect = f'[collect {top}]\n'+''.join(f'join {name}\n' for name in buses)+'\n'
    script = out / 'equivalence.eqy'
    script.write_text(f"""[gold]
read_verilog -sv {' '.join(gold)}

[gate]
read_verilog -sv {' '.join(gate)}

[script]
hierarchy -check -top {top}
proc
prep -top {top} -flatten
hierarchy -simcheck -top {top} -purge_lib
memory -nomap
async2sync
check -assert

[gold]
write_json {ys(out / 'gold-ports.json')}
formalff -clk2ff

[gate]
write_json {ys(out / 'gate-ports.json')}
formalff -clk2ff

{collect}[strategy pdr]
use sby
engine abc pdr
""")
    return script


def ports(file, top, clock):
    modules = json.loads(file.read_text())['modules']
    if any(any(int(module.get('attributes', {}).get(k, '0'), 2)
               for k in ('blackbox', 'whitebox')) for module in modules.values()):
        raise ValueError('Opaque functional module in formal design')
    if any(cell['type'] in ('$assume', '$anyconst', '$anyseq', '$allconst', '$allseq')
           for module in modules.values() for cell in module.get('cells', {}).values()):
        raise ValueError('Unqualified assumptions or nondeterministic cells in formal design')
    module = modules[top]
    port_map = module['ports']
    clock_bits = port_map.get(clock, {}).get('bits')
    for cell in module.get('cells', {}).values():
        if cell['type'].startswith(('$dff', '$adff', '$sdff', '$aldff')) and cell['connections']['CLK'] != clock_bits:
            raise ValueError('Formal model requires one directly sampled clock: '+clock)
        if cell['type'].startswith(('$dlatch','$adlatch','$sr')):
            raise ValueError('Latch or asynchronous set/reset model is not qualified for this proof')
    return {k: (p['direction'], len(p['bits']), p.get('offset',0), p.get('upto',0)) for k, p in port_map.items()}


def run_pdr(config, run_dir, active_log):
    with subprocess.Popen(['sby','-f',config.name], cwd=config.parent, stdout=subprocess.DEVNULL) as process:
        while True:
            try:
                return process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                # The scratch volume disappears on container cleanup. Retain a
                # bounded tail even when a running strategy never exits itself.
                chunks = []
                for file in (run_dir/'logfile.txt',run_dir/'engine_0/logfile.txt'):
                    try:
                        with file.open('rb') as stream:
                            stream.seek(max(0,file.stat().st_size-16384))
                            chunks.append(f'[{file.relative_to(run_dir)}]\n'.encode()+stream.read(16384))
                    except FileNotFoundError:
                        continue
                for name in ('design','design_prep','design_aiger'):
                    snapshot_log(run_dir/'model'/f'{name}.log',active_log.parent/f'{name}.log')
                if chunks:
                    active_log.parent.mkdir(parents=True,exist_ok=True)
                    tmp=active_log.with_suffix('.tmp')
                    tmp.write_bytes(b'\n'.join(chunks))
                    tmp.replace(active_log)


def prove_partition(proof, name, out, event):
    strategy = proof/'strategies'/name
    started = time.monotonic()
    pdr = strategy/'pdr'
    pdr_config = pdr/(name+'.sby')
    selected = 'pdr'
    status = 'ERROR'
    event('strategy_start', partition=name, strategy=selected)
    returncode = None
    if pdr_config.is_file():
        config = pdr_config.read_text()
        anchor = 'hierarchy -top miter; proc\n'
        if config.count(anchor) == 1:
            # The pinned xprop pass cannot consume $mem_v2. Lower each
            # partition's memory before EQY's original formalff/xprop script.
            pdr_config.write_text(config.replace(anchor, anchor+'memory_map\n'))
            run_dir = pdr/name
            returncode = run_pdr(pdr_config,run_dir,out/'proof/strategies'/name/'active-pdr.log')
            status_file = run_dir/'status'
            fields = status_file.read_text().split() if status_file.is_file() else []
            status = fields[0] if fields else 'ERROR'
            if status != 'PASS':
                vcd = list(run_dir.glob('**/trace*.vcd'))
                # ABC has already found the counterexample even if the
                # image lacks the optional SMT witness-to-VCD toolchain.
                raw = [run_dir/p for p in ('engine_0/trace.aiw','model/design_aiger.aig','model/design_aiger.ywa')]
                engine_failed = (run_dir/'logfile.txt').is_file() and 'Status returned by engine: FAIL' in (run_dir/'logfile.txt').read_text()
                raw_witness = engine_failed and all(p.is_file() and p.stat().st_size for p in raw)
                if raw_witness:
                    status = 'FAIL'
                elif status == 'FAIL' and not vcd:
                    status = 'ERROR'
    event('strategy_end', partition=name, strategy=selected, status=status, returncode=returncode)
    if status != 'PASS':
        target = out/'proof/strategies'/name
        patterns = ('*/*.sby','*/**/trace*.vcd','*/**/logfile.txt')
        if status == 'FAIL':
            patterns += ('*/**/trace.aiw','*/**/design_aiger.aig','*/**/design_aiger.ywa')
        for pattern in patterns:
            for file in strategy.glob(pattern):
                dest = target/file.relative_to(strategy)
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(file,dest)
    proof_files = [p.relative_to(out).as_posix() for p in (out/'proof/strategies'/name).rglob('trace.*') if p.is_file()]
    return name, status, selected, round(time.monotonic()-started, 3), sorted(proof_files)


def snapshot_log(source, target):
    try:
        with source.open('rb') as stream:
            stream.seek(max(0,source.stat().st_size-16384))
            content=stream.read(16384)
    except FileNotFoundError:
        return
    target.parent.mkdir(parents=True,exist_ok=True)
    tmp=target.with_suffix('.tmp')
    tmp.write_bytes(content)
    tmp.replace(target)


def execute_proof(a, scratch):
    out = a.output
    started = time.monotonic()
    lock = Lock()

    def event(phase, **fields):
        with lock, (out/'formal-events.jsonl').open('a') as stream:
            stream.write(json.dumps(dict(event=phase, elapsed_seconds=round(time.monotonic()-started, 3), **fields))+'\n')

    event('setup_start')
    script = prepare(scratch, a.input, a.reference, a.candidate, a.group_output_buses)
    shutil.copyfile(script,out/'equivalence.eqy')
    proof = scratch/'proof'
    with subprocess.Popen(['eqy','--setup','-d',str(proof),str(script)]) as setup:
        previous = None
        while setup.poll() is None:
            # Keep a small durable record even when the time budget expires
            # during partition generation, before any partition can be proved.
            generated = sorted(p.stem for p in (proof/'partitions').glob('*.json'))
            if generated != previous:
                tmp = out/'setup-progress.tmp'
                tmp.write_text(json.dumps(dict(generated=generated)))
                tmp.replace(out/'setup-progress.json')
                previous = generated
            for phase in ('gold','gate','combine','partition'):
                snapshot_log(proof/f'{phase}.log',out/'setup-logs'/f'{phase}.log')
            time.sleep(2)
        for phase in ('gold','gate','combine','partition'):
            snapshot_log(proof/f'{phase}.log',out/'setup-logs'/f'{phase}.log')
        if setup.returncode:
            raise subprocess.CalledProcessError(setup.returncode, 'eqy --setup')
    event('setup_end')
    config = json.loads((a.input/'config.json').read_text())
    top, clock = config['DESIGN_NAME'], config.get('CLOCK_PORT', 'clk')
    gold = ports(scratch/'gold-ports.json', top, clock)
    gate = ports(scratch/'gate-ports.json', top, clock)
    if gold != gate or not any(p[0] == 'output' for p in gold.values()) or any(p[0] == 'inout' for p in gold.values()):
        raise ValueError('Formal top interfaces differ or contain inout ports')
    rows = [line.split(maxsplit=3) for line in (proof/'partition.list').read_text().splitlines() if line.strip()]
    names = [row[1] for row in rows]
    if not names or len(set(names)) != len(names) or any(row[0] != top or Path(row[1]).name != row[1] for row in rows):
        raise ValueError('Invalid or empty EQY partition list')
    (out/'proof').mkdir()
    for name in ('partition.list','matched.ids','logfile.txt'):
        shutil.copyfile(proof/name,out/'proof'/name)
    output_bits = {}
    for name in names:
        partition = json.loads((proof/'partitions'/f'{name}.json').read_text())['partition']
        for port,bits in partition['outbits'].items():
            output_bits.setdefault(port,set()).update(bits)
    for port, (direction,width,*_) in gold.items():
        if direction == 'output' and output_bits.get(port) != set(range(width)):
            raise ValueError('Formal output is not fully covered: '+port)
    # Run the generated ABC PDR strategy for every partition. The pinned SAT
    # strategy can accept changed data on an uninitialized sequential output.
    counts = dict(partitions_total=len(names), partitions_proved=0, partitions_failed=0, partitions_errors=0)
    last = 0
    results = {}
    with ThreadPoolExecutor(max_workers=a.jobs) as pool:
        from concurrent.futures import as_completed
        event('solve_start', partitions=len(names))
        if a.largest_partitions_first:
            names.sort(key=lambda name: (-(proof/'partitions'/f'{name}.il').stat().st_size, name))
        pending = [pool.submit(prove_partition,proof,name,out,event) for name in names]
        for future in as_completed(pending):
            name, status, strategy, seconds, witnesses = future.result()
            results[name] = status
            counts['partitions_proved'] += status == 'PASS'
            counts['partitions_failed'] += status == 'FAIL'
            counts['partitions_errors'] += status == 'ERROR'
            with (out/'partition-results.jsonl').open('a') as f:
                f.write(json.dumps(dict(name=name,status=status,strategy=strategy,seconds=seconds,witnesses=witnesses))+'\n')
            if time.monotonic()-last >= 1:
                print('CHIPGO_FORMAL_PROGRESS '+json.dumps(counts),flush=True)
                last=time.monotonic()
    event('solve_end', **counts)
    passed = len(results)==len(names) and all(v=='PASS' for v in results.values())
    (out/'proof-result.json').write_text(json.dumps(dict(passed=passed, top=top, ports=gold, **counts)))
    if passed:
        (out/'proof/PASS').write_text('Every EQY-generated partition proved with ABC PDR.\n')
    return 0 if passed else 1


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--input', type=Path, required=True)
    p.add_argument('--candidate', type=Path, required=True)
    p.add_argument('--reference', type=Path)
    p.add_argument('--output', type=Path, required=True)
    p.add_argument('--jobs', type=int, default=4)
    p.add_argument('--group-output-buses', action='store_true')
    p.add_argument('--largest-partitions-first', action='store_true')
    a = p.parse_args()
    a.output.mkdir(parents=True, exist_ok=True)
    try:
        with tempfile.TemporaryDirectory(prefix='chipgo-eqy-') as directory:
            return execute_proof(a,Path(directory))
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as e:
        status = 'tool_error' if isinstance(e, (OSError, subprocess.CalledProcessError)) else 'unsupported'
        (a.output/'proof-result.json').write_text(json.dumps(dict(passed=False,status=status,error=str(e))))
        print('CHIPGO_FORMAL_'+status.upper()+':', e, flush=True)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
