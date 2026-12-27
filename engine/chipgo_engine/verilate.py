"""Build a timed/asserting simulation using the image's Verilator and GCC.

Compile generated translation units directly to report per-file progress.
Never substitute a missing test, alter its assertions or fetch a compiler.
"""
import concurrent.futures
import glob
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import time

args=sys.argv[1:]
started=time.monotonic()
cpp_mode='--cpp-testbench' in args
if cpp_mode: args.remove('--cpp-testbench')
destination=Path(args[args.index('--Mdir')+1])
out=Path(os.environ.get('CHIPGO_COMPILE_DIR',destination))
args[args.index('--Mdir')+1]=str(out)
binary=args[args.index('-o')+1]
compilers=sorted(glob.glob('/nix/store/*-gcc-wrapper-*/bin'))
os.environ['PATH']=os.pathsep.join(compilers+[os.environ.get('PATH','')])
# Never suppress mixed-assignment errors: simply dropping delays can introduce
# an edge race that corrupts a downstream register even when macro reads pass.
release = subprocess.check_output(['verilator','--version'], text=True)
major = int(re.search(r'Verilator (\d+)\.', release)[1])
if major < 5 and not cpp_mode:
    raise RuntimeError('Timed HDL testbenches require Verilator 5 or later. The pinned image has '+release.strip())
# The C++ testbench controls time. 4.x already uses untimed evaluation
# and does not recognize the 5.x --no-timing switch.
mode = ['--main','--timing']
if cpp_mode:
    mode = (['--no-timing'] if major >= 5 else []) + ['--x-initial','unique']
subprocess.run(['verilator','--cc','--exe',*mode,'--assert','-Wno-fatal','-Werror-MODDUP',*args],check=True)
print('EDA_BUILD elaboration completed',flush=True)
version=subprocess.check_output(['verilator','-V'],text=True)
root=Path(re.search(r'^\s*VERILATOR_ROOT\s*=\s*(\S+)',version,re.M)[1])/'include'
sources=sorted(out.glob('*.cpp'))+[root/'verilated.cpp']
if major >= 5: sources.extend([root/'verilated_threads.cpp',root/'verilated_timing.cpp'])
if cpp_mode:sources += [Path(a).resolve() for a in args if a.endswith(('.cpp','.cc','.cxx'))]
def compile_one(source):
    obj=out/(source.name+'-'+hashlib.sha256(str(source).encode()).hexdigest()[:12]+'.o')
    subprocess.run(['g++','-std=c++20','-O1','-pthread','-I'+str(out),'-I'+str(root),'-I'+str(root/'vltstd'),'-c',str(source),'-o',str(obj)],check=True)
    return str(obj)
with concurrent.futures.ThreadPoolExecutor(max_workers=int(os.environ.get('EDA_BUILD_JOBS','2'))) as pool:
    futures={pool.submit(compile_one,s):s for s in sources};objects=[]
    for f in concurrent.futures.as_completed(futures):
        objects.append(f.result())
        print(f'EDA_BUILD CXX {len(objects)}/{len(sources)} {futures[f].name}',flush=True)
destination.mkdir(exist_ok=True,parents=True)
subprocess.run(['g++','-pthread',*objects,'-latomic','-o',str(destination/binary)],check=True)
print(f'EDA_BUILD linked {destination/binary}; elapsed {time.monotonic()-started:.1f}s',flush=True)
