"""Shared RTL and mapped-netlist VCD compiler for the power workload only."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time


def options(contract, stage):
    settings = contract.get('simulation', {})
    if not isinstance(settings, dict) or set(settings) - {'rtl','gate','power','fallback','four_state','stall_seconds'}:
        raise ValueError('Invalid workload simulation settings')
    mode = settings.get(stage, settings.get('power', 'auto'))
    fallback = settings.get('fallback', True)
    four_state = settings.get('four_state', False)
    stall = settings.get('stall_seconds', 180)
    if (any(settings.get(key,'auto') not in ('auto','iverilog','verilator') for key in ('rtl','gate','power'))
            or type(fallback) is not bool
            or type(four_state) is not bool or type(stall) is not int or not 1 <= stall <= 86400):
        raise ValueError('Invalid power simulation mode, fallback or stall interval')
    if four_state and mode == 'verilator':
        raise ValueError('Four-state checks require Icarus')
    return ('iverilog' if four_state else mode), fallback and mode == 'auto' and not four_state, stall


def prefer_verilator(stage, sources, models):
    files = [Path(s) for s in sources if not str(s).startswith('-')]
    size = sum(f.stat().st_size for f in files)
    # Flattened gate netlists scale with cell count. Large RTL models may
    # instead spend most of their runtime on several independent memories.
    if stage == 'gate':
        return size >= 16*1024**2
    return (size >= 16*1024**2 or (size >= 4*1024**2 and len(models) >= 4)
            or any(f.suffix == '.sv' for f in files))


def supports(*args):
    try:
        return subprocess.run(['verilator', *args, '--version'], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=10).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def commands(tool, stage, top, period, sources, models, tb, build):
    flags = [f'-DPERIOD_NS={float(period)}', '-I'+str(Path(tb).parent)]
    if tool == 'iverilog':
        return (['iverilog','-g2012','-grelative-include','-s',top,*flags,'-o',str(build/'sim'),
                 *sources,*models,tb], ['vvp','-i',str(build/'sim')])
    # Omit an RTL black box only when the corresponding functional module is present.
    modules = {name for model in models for name in
               re.findall(r'(?m)^\s*module\s+([\w$]+)', Path(model).read_text(errors='replace'))}
    inputs = []
    for source in sources:
        if not source.startswith('-') and source.endswith(('.v','.sv')) and modules:
            text = Path(source).read_text(errors='replace')
            names = set(re.findall(r'\bmodule\s+([\w$]+)', text))
            if '(* blackbox *)' in text and names and names <= modules:
                continue
        inputs.append(source)
    jobs = min(4, max(1, int(os.environ.get('EDA_BUILD_JOBS', '2'))))
    make = ['OPT_FAST=-O0','PYTHON3=python3']
    extra = ['--output-split','12500','--trace-underscore']
    if stage == 'gate' and supports('--comp-limit-members','600000','--output-groups','36'):
        extra += ['--comp-limit-members','600000','--output-groups','36']
        if shutil.which('clang++'):
            make += ['CXX=clang++','LINK=clang++','LDLIBS=-latomic','CFG_CXXFLAGS_PCH_I=-include-pch','CFG_GCH_IF_CLANG=.gch']
    if 'CXX=clang++' not in make:
        make.append('CFG_CXXFLAGS_PCH_I=-include')
    return (['verilator','--binary','--timing','--assert','--trace','--relative-includes',
             '--timescale','1ns/1ps','-Wno-fatal','-Werror-MODDUP','--top-module',top,
             '-j',str(jobs),'-CFLAGS','-std=c++20','-MAKEFLAGS',' '.join(make),*extra,
             '--Mdir',str(build),'-o','sim',*flags,*inputs,*models,tb], [str(build/'sim')])


FAILED = re.compile(r'(?im)^\s*(?:ERROR:|FATAL:|WORKLOAD_FAIL\b|%Error|.*\bAssertion failed\b)')


def execute(args, cwd, log, stall, timeout):
    """Only lack of progress counts as a stall. Any simulation error is terminal."""
    with log.open('w') as stream, subprocess.Popen(args, cwd=cwd, stdout=stream, stderr=subprocess.STDOUT) as proc:
        start = last = time.monotonic()
        previous = None
        wave = cwd/'power.vcd'
        while proc.poll() is None:
            try:
                return proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                now = time.monotonic()
                current = (log.stat().st_size, wave.stat().st_size if wave.exists() else 0)
                if current != previous:
                    last, previous = now, current
                if (stall and now-last >= stall) or now-start >= timeout:
                    proc.kill()
                    proc.wait()
                    return 'stall' if stall and now-last >= stall else 'timeout'
        return proc.returncode


def run(runtime, out, stage, scope, period, sources, models, tb, contract, timeout):
    runtime, out = Path(runtime), Path(out)
    mode, fallback, stall = options(contract, stage)
    if mode == 'auto' and re.search(r'\$isunknown\s*\(', Path(tb).read_text(errors='replace')):
        mode, fallback = 'iverilog', False
    preferred = mode if mode != 'auto' else ('verilator' if prefer_verilator(stage, sources, models) else 'iverilog')
    order = [preferred]
    if fallback:
        order.append('iverilog' if preferred == 'verilator' else 'verilator')
    receipt = dict(stage=stage, mode=mode, attempts=[])
    def record(**data):
        receipt.update(data)
        (out/'simulator.json').write_text(json.dumps(receipt, indent=2))
    for index, tool in enumerate(order):
        attempt = dict(tool=tool)
        receipt['attempts'].append(attempt)
        record()
        if not (supports('--binary','--timing') if tool == 'verilator' else shutil.which('iverilog') and shutil.which('vvp')):
            attempt['status'] = 'unavailable'
            record()
            continue
        with tempfile.TemporaryDirectory(dir=out) as tmp:
            build = Path(tmp)
            work = build/'run'
            shutil.copytree(runtime, work)
            compile_cmd, sim_cmd = commands(tool, stage, scope.split('/')[0], period, sources, models, tb, build)
            compile_log = out/'compile.log'
            rc = execute(compile_cmd, work, compile_log, None, timeout)
            if rc:
                attempt.update(status='compile_failed', returncode=rc)
                record()
                if index+1 < len(order):
                    compile_log.replace(out/(tool+'-compile.log'))
                    continue
                raise ValueError(compile_log.read_text(errors='replace')[-1200:])
            log = out/'simulation.log'
            rc = execute(sim_cmd, work, log, stall if index+1 < len(order) else None, timeout)
            lines = log.read_text(errors='replace')
            if rc == 'stall' and not FAILED.search(lines) and 'WORKLOAD_PASS' not in lines:
                attempt.update(status='stalled')
                record()
                log.replace(out/(tool+'-simulation.log'))
                compile_log.replace(out/(tool+'-compile.log'))
                continue
            if rc or FAILED.search(lines) or not re.search(r'(?m)^WORKLOAD_PASS\b', lines):
                attempt.update(status='simulation_failed', returncode=rc)
                record()
                raise ValueError('Workload did not complete: '+lines[-1000:])
            (work/'power.vcd').replace(runtime/'power.vcd')
            attempt.update(status='completed')
            record(tool=tool)
            return receipt
    raise OSError('No compatible workload simulator completed: '+json.dumps(receipt))


if __name__ == '__main__':
    try:
        run(**json.loads(sys.argv[1]))
    except OSError as error:
        print(error, file=sys.stderr)
        sys.exit(127)
